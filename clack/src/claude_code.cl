pub fn binary() -> String {
    let bin = j::env("GAUSS_CLAUDE_BIN");
    if bin == "" { return "claude"; }
    bin
}

// Optional credential-free account router (same contract as src/providers/claude-code/accounts.js).
pub fn account_router_path() -> String {
    let explicit_gauss = j::env("GAUSS_CLAUDE_ACCOUNT_ROUTER");
    if explicit_gauss == "off" { return ""; }
    if explicit_gauss != "" {
        if std::fs::is_file(explicit_gauss.clone()) { return explicit_gauss; }
        return "";
    }
    let explicit_ut = j::env("ULTRATERM_ACCOUNT_ROUTER");
    if explicit_ut != "" {
        if std::fs::is_file(explicit_ut.clone()) { return explicit_ut; }
        return "";
    }
    let mut home = j::env("HOME");
    if home == "" { home = std::env::home_dir(); }
    let fallback = std::path::join(std::path::join(std::path::join(home, ".ultraterm"), "bin"), "ut-provider-accounts");
    if std::fs::is_file(fallback.clone()) { return fallback; }
    ""
}

fn safe_config_dir(dir: String) -> bool {
    dir.starts_with("/") && !dir.contains("\n") && !dir.contains("\r")
}

fn is_excluded(excluded: &Vec<String>, id: String) -> bool {
    let mut i: usize = 0;
    while i < excluded.len() {
        if excluded[i] == id { return true; }
        i = i + 1;
    }
    false
}

fn join_csv(items: &Vec<String>) -> String {
    let mut out = String::new();
    let mut i: usize = 0;
    while i < items.len() {
        if i > 0 { out.push_str(","); }
        out.push_str(items[i].clone());
        i = i + 1;
    }
    out
}

fn select_account(router: String, model: String, excluded: &Vec<String>) -> Json {
    let mut args: Vec<String> = Vec::new();
    args.push("select");
    args.push("--provider");
    args.push("claude");
    if model != "" {
        args.push("--model");
        args.push(model);
    }
    if excluded.len() > 0 {
        args.push("--exclude");
        args.push(join_csv(excluded));
    }
    let output = std::process::run_timeout(router, args, "/", 10000);
    let out = j::obj();
    let raw = output.stdout_str.trim();
    if raw == "" {
        out.set("ok", j::flag(false));
        let err_tail = tui_chrome::first_error_snippet(output.stderr_str, 180);
        j::put(&out, "error", if err_tail != "" { err_tail } else { "account router returned no JSON" });
        return out;
    }
    let parsed_res = std::json::parse(raw);
    if parsed_res.is_err() {
        out.set("ok", j::flag(false));
        j::put(&out, "error", "account router returned invalid JSON");
        return out;
    }
    let parsed: Json = parsed_res.unwrap();
    if !j::truth(&parsed, "ok") {
        out.set("ok", j::flag(false));
        let em = j::text(&parsed, "error");
        j::put(&out, "error", if em != "" { em } else { "the account router offered none" });
        return out;
    }
    let acct = j::field(&parsed, "account");
    let id = j::text(&acct, "id");
    let label = if j::text(&acct, "label") != "" { j::text(&acct, "label") } else { id.clone() };
    let env_set = j::field(&j::field(&acct, "launchEnv"), "set");
    let mut dir = j::text(&env_set, "CLAUDE_CONFIG_DIR");
    if dir == "" { dir = j::text(&acct, "configDir"); }
    if id == "" || !safe_config_dir(dir.clone()) {
        out.set("ok", j::flag(false));
        j::put(&out, "error", "account router returned an account without a valid login folder");
        return out;
    }
    if is_excluded(excluded, id.clone()) {
        out.set("ok", j::flag(false));
        j::put(&out, "error", format!("the account router offered {} again, which was excluded", label));
        return out;
    }
    out.set("ok", j::flag(true));
    j::put(&out, "id", id);
    j::put(&out, "label", label);
    j::put(&out, "configDir", dir);
    out
}

pub fn is_auth_error(msg: String) -> bool {
    let low = msg.to_lowercase();
    low.contains("failed to authenticate")
        || low.contains("oauth session expired")
        || low.contains("could not be refreshed")
        || low.contains("oauth_not_allowed")
        || low.contains("oauth authentication")
        || low.contains("authentication_error")
        || low.contains("permission_error")
        || low.contains("can't use your claude subscription")
        || low.contains("payment is past due")
        || low.contains("not logged in")
        || low.contains("please run /login")
        || low.contains("invalid api key")
        || low.contains("api 401")
        || low.contains("api 403")
}

// Per-child configuration avoids racing setenv with a running USAP pool,
// and captures stderr to a private temp file so child warnings never corrupt the live TUI.
fn launch(cfg: &Json, dir: String, stderr_path: String) -> i64 {
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    argv.push("exec /usr/bin/env \"$@\" 2>\"$0\"");
    argv.push(stderr_path);
    if dir != "" { argv.push(format!("CLAUDE_CONFIG_DIR={}",dir)); }
    argv.push(binary());
    argv.push("-p");
    argv.push("--output-format");
    argv.push("stream-json");
    argv.push("--verbose");
    argv.push("--tools");
    argv.push("");
    argv.push("--strict-mcp-config");
    argv.push("--no-session-persistence");
    if j::text(cfg,"model") != "" { argv.push("--model"); argv.push(j::text(cfg,"model")); }
    if j::text(cfg,"effort") != "" { argv.push("--effort"); argv.push(j::text(cfg,"effort")); }
    usap::spawn_pipe(cfg,"/bin/sh",argv,j::text(cfg,"cwd"))
}

fn read_events(cfg: &Json, h: i64, state: &Json) -> String {
    let mut text = String::new();
    let mut fallback = String::new();
    let mut index: i64 = 0;
    let mut started = std::time::unix_ms();
    while true {
        match stream::provider_line(cfg,h) {
            Some(line) => {
                started = std::time::unix_ms();
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let event: Json = parsed.unwrap();
                    let kind = j::text(&event,"type");
                    if kind == "assistant" {
                        tui_chrome::set_phase(cfg,"responding");
                        let msg = j::field(&event,"message");
                        let synthetic = j::text(&msg,"model") == "<synthetic>";
                        stream::anthropic_usage(state,&msg);
                        let parts = j::blocks(&msg);
                        let mut i: usize = 0;
                        while i < parts.len() {
                            let b = j::item(&parts,i);
                            let name = j::text(&b,"name");
                            if name == "Bash" { j::put(&b,"name","bash"); }
                            if name.starts_with("mcp__gauss-tools__") { j::put(&b,"name",name.slice(18,name.len())); }
                            if name.starts_with("mcp__gauss__") { j::put(&b,"name",name.slice(12,name.len())); }
                            if j::text(&b,"type") == "tool_use" || j::text(&b,"type") == "text" {
                                let piece = stream::block_start(state,&b,index);
                                if synthetic && piece.trim() != "" { j::put(state,"error_msg",piece.trim()); }
                                text.push_str(piece);
                                index = index + 1;
                            }
                            i = i + 1;
                        }
                    } else if kind == "result" {
                        stream::anthropic_usage(state,&event);
                        fallback = j::text(&event,"result");
                        if j::truth(&event,"is_error") || j::text(&event,"subtype").starts_with("error") || j::text(&event,"terminal_reason") == "api_error" {
                            state.set("failed",j::flag(true));
                            if fallback.trim() != "" { j::put(state,"error_msg",fallback.trim()); }
                        }
                    } else if kind == "error" {
                        state.set("failed",j::flag(true));
                        let err_obj = j::field(&event,"error");
                        let em = if j::text(&err_obj,"message") != "" { j::text(&err_obj,"message") } else { j::text(&event,"message") };
                        if em.trim() != "" { j::put(state,"error_msg",em.trim()); }
                    }
                }
            }
            None => { break; }
        }
    }
    let timeout = std::time::unix_ms() - started >= 179000 || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive();
    let code = usap::finish_pipe(cfg,h,timeout);
    if code != 0 { state.set("failed",j::flag(true)); }
    if index == 0 { text = fallback; }
    if text == "" && index == 0 { state.set("failed",j::flag(true)); }
    text
}

fn attempt_claude(cfg: &Json, msgs: &Json, total: &Json, turn: i64, dir: String) -> Json {
    let stderr_path = std::path::join(std::env::temp_dir(),format!("gauss-claude-{}.err",agy::nonce()));
    let h = launch(cfg,dir,stderr_path.clone());
    let out = j::obj();
    if h <= 0 {
        let _ = std::fs::remove_file(stderr_path);
        out.set("ok", j::flag(false));
        j::put(&out, "error", "");
        return out;
    }
    let state = j::parse_json("{\"order\":[]}");
    let prompt = format!("{}\nTranscript:\n{}\n",request::instructions(cfg,msgs),j::dump(msgs));
    let sent = std::process::pipe_write(h,prompt);
    std::process::pipe_close_stdin(h);
    let mut err_msg = String::new();
    if !sent { usap::finish_pipe(cfg,h,true); }
    else {
        let text = read_events(cfg,h,&state);
        if !j::truth(&state,"failed") {
            let _ = std::fs::remove_file(stderr_path);
            if !j::truth(cfg,"json") && text != "" { agent::display(cfg,text.clone()); }
            out.set("ok", j::flag(true));
            out.set("reply", stream::finish(cfg,state,text,total,turn));
            return out;
        }
        let em = j::text(&state,"error_msg");
        if em != "" { err_msg = em; }
        else if text.trim() != "" { err_msg = tui_chrome::first_error_snippet(text, 180); }
    }
    if err_msg == "" && std::fs::is_file(stderr_path.clone()) {
        let er = std::fs::read_to_string(stderr_path.clone());
        if er.is_ok() { err_msg = tui_chrome::first_error_snippet(er.unwrap(), 180); }
    }
    let _ = std::fs::remove_file(stderr_path);
    out.set("ok", j::flag(false));
    j::put(&out, "error", err_msg);
    out
}

pub fn claude_complete(cfg: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let raw_dirs = j::text(cfg,"config-dir").trim();
    if raw_dirs != "" {
        let dirs = raw_dirs.replace(":",",").split(",");
        let mut last_err = String::new();
        let mut n: usize = 0;
        while n < dirs.len() {
            let idx = ((j::int(cfg,"account-index") as usize) + n) % dirs.len();
            let res = attempt_claude(cfg,msgs,total,turn,dirs[idx].trim());
            if j::truth(&res,"ok") {
                cfg.set("account-index",j::num(idx as i64));
                return j::field(&res,"reply");
            }
            let em = j::text(&res,"error");
            if em != "" { last_err = em; }
            if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
            n = n + 1;
        }
        if last_err != "" { return stream::provider_error(cfg,format!("claude-code failed: {}",last_err)); }
        return stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory");
    }

    let router = account_router_path();
    if router != "" {
        let model = j::text(cfg,"model");
        let mut excluded: Vec<String> = Vec::new();
        let mut last_err = String::new();
        let mut attempt: i64 = 0;
        while attempt < 4 {
            let mut active_id = j::text(cfg,"routed-account-id");
            let mut active_dir = j::text(cfg,"routed-config-dir");
            if active_dir == "" {
                let sel = select_account(router.clone(),model.clone(),&excluded);
                if !j::truth(&sel,"ok") {
                    let sel_err = j::text(&sel,"error");
                    if last_err != "" {
                        return stream::provider_error(cfg,format!("claude-code failed: {} — and No Claude account is available: {}",last_err,sel_err));
                    }
                    return stream::provider_error(cfg,format!("claude-code failed: No Claude account is available: {}",sel_err));
                }
                active_id = j::text(&sel,"id");
                active_dir = j::text(&sel,"configDir");
                j::put(cfg,"routed-account-id",active_id.clone());
                j::put(cfg,"routed-config-dir",active_dir.clone());
            }
            let res = attempt_claude(cfg,msgs,total,turn,active_dir);
            if j::truth(&res,"ok") {
                return j::field(&res,"reply");
            }
            if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
            let em = j::text(&res,"error");
            if em != "" { last_err = em.clone(); }
            if !is_auth_error(em) {
                if last_err != "" { return stream::provider_error(cfg,format!("claude-code failed: {}",last_err)); }
                return stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory");
            }
            if active_id != "" && !is_excluded(&excluded,active_id.clone()) {
                excluded.push(active_id);
            }
            j::put(cfg,"routed-account-id","");
            j::put(cfg,"routed-config-dir","");
            attempt = attempt + 1;
        }
        if last_err != "" { return stream::provider_error(cfg,format!("claude-code failed: {}",last_err)); }
        return stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory");
    }

    let res = attempt_claude(cfg,msgs,total,turn,"");
    if j::truth(&res,"ok") {
        return j::field(&res,"reply");
    }
    let last_err = j::text(&res,"error");
    if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
    if last_err != "" { return stream::provider_error(cfg,format!("claude-code failed: {}",last_err)); }
    stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory")
}

#[test]
fn claude_auth_error_detection() {
    assert!(is_auth_error("Failed to authenticate: OAuth session expired and could not be refreshed"));
    assert!(is_auth_error("API 401: invalid key"));
    assert!(is_auth_error("Not logged in · Please run /login"));
    assert!(!is_auth_error("API 529: overloaded"));
}
