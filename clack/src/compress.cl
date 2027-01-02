use crate::j::Blank;
fn resolve(program: String) -> String {
    if program.contains("/") {
        if std::fs::is_file(program.clone()) { return program; }
        return "";
    }
    let paths = j::env("PATH").split(":");
    let mut i: usize = 0;
    while i < paths.len() {
        let file = std::path::join(paths[i].clone(),program.clone());
        if std::fs::is_file(file.clone()) { return file; }
        i = i + 1;
    }
    ""
}

pub fn discover() -> String {
    let custom = j::env("GAUSS_ULTRACOMPRESS_BIN");
    if custom != "" { return resolve(custom); }
    let home = std::env::home_dir();
    let local = std::path::join(home.clone(),".local/bin/ultracompress");
    if std::fs::is_file(local.clone()) { return local; }
    let ultra = std::path::join(home,".ultraterm/bin/ultracompress");
    if std::fs::is_file(ultra.clone()) { return ultra; }
    resolve("ultracompress")
}

// The native `ultracompress compact` protocol accepts a bare message array
// on stdin. Keep its cut aligned with the first retained user turn; never
// strand a tool result or promote a generated summary to system authority.
fn external(cfg: &Json, msgs: &Json, limit: i64) -> Json {
    let bin = j::text(cfg,"ultracompress");
    if bin == "" || msgs.len() == 0 { return j::arr(); }
    // write_atomic creates a private 0600 file. A timeout also bounds hooks
    // that exit without consuming their stdin (no blocking pipe_write).
    let file = std::path::join(std::env::temp_dir(),format!("gauss-compress-{}.json",agy::nonce()));
    if std::fs::write_atomic(file.clone(),j::dump(msgs)).is_err() { return j::arr(); }
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("exec \"$1\" compact < \"$2\"");
    args.push("gauss-compress");
    args.push(bin);
    args.push(file.clone());
    let output = std::process::run_timeout("/bin/sh",args,j::text(cfg,"cwd"),10000);
    std::fs::remove_file(file);
    if !output.ok { return j::arr(); }
    let parsed = std::json::parse(output.stdout_str);
    if parsed.is_err() { return j::arr(); }
    let response: Json = parsed.unwrap();
    let stats = j::field(&response,"stats");
    let summary = j::text(&response,"summary");
    let asked = j::int(&stats,"summarized_messages");
    let cut = if asked > 0 && asked < (msgs.len() as i64) { store::turn_start(msgs,asked as usize,0) as i64 } else { asked };
    if summary != "" && cut > 0 && cut < (msgs.len() as i64) {
        let retained = j::item(msgs,cut as usize);
        if j::text(&retained,"role") != "user" { return j::arr(); }
        let compacted = j::arr();
        let mut n: usize = 0;
        while n < msgs.len() {
            let m = j::item(msgs,n);
            if (n as i64) == cut {
                let text = format!("[compacted: UltraCompress]\n{}",summary);
                compacted.push(j::message("user",j::single(j::block(text))));
                store::keep_requests(&compacted,msgs,0,n,limit);
            }
            if (n as i64) >= cut || j::text(&m,"role") == "system" { compacted.push(m); }
            n = n + 1;
        }
        return compacted;
    }
    let mut next: Json = response.get("messages");
    if response.is_array() { next = response; }
    if !next.is_array() { return j::arr(); }
    let mut i: usize = 0;
    while i < next.len() {
        let m = j::item(&next,i);
        if j::text(&m,"role") == "" || !m.has("content") { return j::arr(); }
        i = i + 1;
    }
    // A hook returning a replacement history must retain the requests in
    // order. Otherwise use the bounded built-in compactor instead.
    i = 0;
    let mut at: usize = 0;
    while i < msgs.len() {
        let text = store::request_text(&j::item(msgs,i));
        i = i + 1;
        if text == "" { continue; }
        while at < next.len() && store::request_text(&j::item(&next,at)) != text { at = at + 1; }
        if at == next.len() { return j::arr(); }
        at = at + 1;
    }
    next
}

pub fn fit_context(cfg: &Json, msgs: &Json, force: bool) -> Json {
    let size = core::window(j::int(cfg,"context"));
    let raw_out = j::int(cfg,"max-output");
    let eff_out = if raw_out > 0 { raw_out } else if j::text(cfg,"provider") == "anthropic" { 16384 } else { 0 };
    let sys_toks = store::estimate(request::instructions(cfg,msgs).len() as i64);
    let base_limit = if size >= 8192 && size <= 2000000 {
        let reserve = core::reply_reserve(size,eff_out);
        if reserve >= 1 && reserve <= 1000000 && reserve <= size - 4096 { core::budget(size,reserve) } else { size - 4096 }
    } else { size - 4096 };
    let limit = if base_limit > sys_toks + 4096 { base_limit - sys_toks } else { 4096 };
    if force || store::estimate(j::dump(msgs).len() as i64) > limit {
        let next = external(cfg,msgs,limit);
        if next.len() > 0 {
            if force || store::estimate(j::dump(&next).len() as i64) <= limit { return next; }
        }
        if force { return store::compact(msgs,limit); }
        return store::fit_limit(msgs,limit);
    }
    j::copy(msgs)
}

pub fn doctor(cfg: &Json) {
    let info = j::obj();
    j::put(&info,"version",format!("gauss {}",j::version()));
    j::put(&info,"runtime",format!("clack {}",j::clack_version()));
    j::put(&info,"ultracompress",j::text(cfg,"ultracompress"));
    info.set("clackFirst", j::field(cfg,"clackFirst"));
    info.set("clackBin", j::field(cfg,"clackPath"));
    info.set("clackCompiler", j::field(cfg,"clackCompiler"));
    info.set("clackiumFirst", j::field(cfg,"clackiumFirst"));
    let auth = codex_auth::read_auth();
    let providers = j::obj();
    providers.set("anthropic",j::flag(j::env("ANTHROPIC_API_KEY") != ""));
    providers.set("openai",j::flag(j::env("OPENAI_API_KEY") != ""));
    providers.set("openai-chat",j::flag(j::env("OPENAI_API_KEY") != ""));
    providers.set("gemini",j::flag(j::env("GEMINI_API_KEY") != ""));
    providers.set("openai-codex",j::flag(j::text(&auth,"api-key") != ""));
    providers.set("claude-code",j::flag(resolve(claude_code::binary()) != ""));
    providers.set("agy",j::flag(resolve(agy::agy_bin()) != ""));
    info.set("providers",j::copy(&providers));
    if j::truth(cfg,"json") { println!("{}",j::dump(&info)); return; }
    println!("gauss {} · clack {}",j::version(),j::clack_version());
    let cpath = j::text(cfg,"clackPath");
    println!("Clack first: {} ({}) · Clackium first: {}",j::truth(cfg,"clackFirst"),if cpath != "" { cpath } else { String::from("not installed") },j::truth(cfg,"clackiumFirst"));
    println!("Provider credentials / CLI availability:");
    let names = "anthropic openai openai-chat gemini openai-codex claude-code agy".split(" ");
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        let ready = if j::truth(&providers,name.clone()) { "ready" } else { "not configured" };
        println!("  {}: {}",name,ready);
        i = i + 1;
    }
    let path = j::text(cfg,"ultracompress");
    if path == "" { println!("ultracompress: built-in fallback"); }
    else { println!("ultracompress: {}",path); }
}

// Locks the session, catches up any newer turns written by another Gauss, runs real compaction,
// updates the context meter BEFORE saving so /reload does not restore a stale meter, and releases the lock.
pub fn compact_session(cfg: &Json, root: &Json) -> Json {
    let res = j::obj();
    let persist = !j::truth(cfg,"no-persist") && j::text(cfg,"session") != "";
    let mut kept: i64 = -1;
    let mut changed = false;
    if persist {
        if !store::acquire_turn_lock(cfg) {
            j::put(&res,"error","session is already running in another Gauss process");
            return res;
        }
        if store::behind(cfg) {
            let prev_msgs = j::field(root,"messages");
            let prev_len = if prev_msgs.is_array() { prev_msgs.len() } else { 0 };
            let was = j::dump(root);
            kept = agent::catch_up(cfg,root);
            if kept >= 0 || was != j::dump(root) {
                changed = true;
                let cur = j::field(root,"messages");
                let mut same_prefix = cur.is_array() && prev_msgs.is_array() && cur.len() >= prev_len;
                let mut pi: usize = 0;
                while same_prefix && pi < prev_len {
                    if j::dump(&j::item(&prev_msgs,pi)) != j::dump(&j::item(&cur,pi)) { same_prefix = false; }
                    pi = pi + 1;
                }
                let tail = j::arr();
                let mut ti: usize = if same_prefix { prev_len } else { 0 };
                while cur.is_array() && ti < cur.len() { tail.push(j::item(&cur,ti)); ti = ti + 1; }
                res.set("caught_up",tail);
                if !same_prefix { res.set("rebuilt",j::flag(true)); }
            }
        }
    }
    if changed {
        cfg.set("ui",store::saved_usage(root));
        cfg.set("live_todos",j::field(root,"todos"));
    } else if !cfg.get("ui").is_object() {
        cfg.set("ui",store::saved_usage(root));
    }
    let msgs = j::field(root,"messages");
    let before = store::stats(&msgs);
    let compacted = fit_context(cfg,&msgs,true);
    let after = store::stats(&compacted);
    let ui = j::field(cfg,"ui");
    ui.set("contextTokens",j::num(j::int(&after,"tokens")));
    cfg.set("ui",j::copy(&ui));
    root.set("messages",compacted.clone());
    root.set("sessionUsage",ui);
    if persist {
        store::save(j::text(cfg,"session"),root);
        store::note_saved(cfg);
        store::release_turn_lock(cfg);
    }
    if changed { ui_transcript::refresh(cfg,&compacted); }
    res.set("before",before);
    res.set("after",after);
    res.set("changed",j::flag(changed));
    res.set("kept",j::num(kept));
    res
}

fn rpc_line(cfg: &Json, root: &Json, raw: String) -> bool {
    let parsed = std::json::parse(raw);
    if parsed.is_err() {
        println!("{}","{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}");
        return false;
    }
    let req: Json = parsed.unwrap();
    let reply = agy::rpc_reply(&req);
    let method = j::text(&req,"method");
    let params = j::field(&req,"params");
    if method == "ping" { j::put(&reply,"result","pong"); }
    else if method == "shutdown" { reply.set("result",j::flag(true)); }
    else if method == "todos" { reply.set("result",j::field(root,"todos")); }
    else if method == "status" || method == "compact" {
        if method == "compact" {
            let res = compact_session(cfg,root);
            let err = j::text(&res,"error");
            if err != "" {
                agy::rpc_error(&reply,-32000,err);
                if req.has("id") || method == "" { println!("{}",j::dump(&reply)); }
                return false;
            }
        }
        let current = j::field(root,"messages");
        let info = store::stats(&current);
        j::put(&info,"provider",j::text(cfg,"provider"));
        j::put(&info,"model",j::text(cfg,"model"));
        j::put(&info,"session",j::text(cfg,"session"));
        info.set("turn",j::num(j::int(root,"turn")));
        reply.set("result",info);
    } else if method == "prompt" {
        let mut text = j::text(&params,"prompt");
        if text == "" { text = j::text(&params,"text"); }
        if params.is_str() { text = params.as_str(); }
        if text.trim_c() == "" { agy::rpc_error(&reply,-32602,"expected prompt text"); }
        else if j::text(cfg,"provider") == "" { agy::rpc_error(&reply,-32602,"specify --provider"); }
        else {
            agent::run_prompt(cfg,root,text);
            reply.set("result",j::field(cfg,"answer"));
        }
    } else if method == "" { agy::rpc_error(&reply,-32600,"Invalid request"); }
    else { agy::rpc_error(&reply,-32601,"Method not found"); }
    if req.has("id") || method == "" { println!("{}",j::dump(&reply)); }
    method == "shutdown"
}

pub fn rpc_loop(cfg: &Json, root: &Json) {
    while true {
        match std::io::read_line() {
            Some(raw) => {
                if signals::pending() { break; }
                let done = rpc_line(cfg,root,raw);
                std::io::flush();
                if done { break; }
            }
            None => { break; }
        }
    }
}


#[test]
fn compact_session_catches_up_and_updates_meter_before_save() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-compact-test-{}", std::time::monotonic_ns()));
    let sdir = std::path::join(dir.clone(), "s1");
    let tpath = std::path::join(sdir, "transcript.json");
    let root_a = j::parse_json("{\"version\":1,\"turn\":1,\"todos\":[],\"sessionUsage\":{\"contextTokens\":120000,\"contextWindow\":200000},\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"first\"}]} ,{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"one\"}]}]}");
    store::save(tpath.clone(), &root_a);
    let cfg = j::obj();
    j::put(&cfg, "session", tpath.clone());
    j::put(&cfg, "cwd", "/tmp");
    cfg.set("context", j::num(200000));
    store::note_saved(&cfg);
    cfg.set("ui", store::saved_usage(&root_a));
    // Process B appends newer turns to the same transcript.
    let root_b = store::load(tpath.clone());
    let msgs_b = j::field(&root_b, "messages");
    let mut k: i64 = 2;
    while k <= 5 {
        msgs_b.push(j::message("user", j::single(j::block(format!("u{}", k)))));
        msgs_b.push(j::message("assistant", j::single(j::block(format!("a{}", k)))));
        k = k + 1;
    }
    root_b.set("messages", msgs_b);
    root_b.set("turn", j::num(5));
    store::save(tpath.clone(), &root_b);
    // Process A compacts: must catch up B (10 messages), compact below 10, and persist updated contextTokens.
    let res = compact_session(&cfg, &root_a);
    assert_eq!(j::text(&res, "error"), "");
    assert!(j::truth(&res, "changed"));
    assert_eq!(j::int(&j::field(&res, "before"), "messages"), 10);
    let after_n = j::int(&j::field(&res, "after"), "messages");
    assert!(after_n < 10);
    let on_disk = store::load(tpath);
    assert_eq!(j::field(&on_disk, "messages").len() as i64, after_n);
    assert!(j::dump(&on_disk).contains("a5"));
    let saved_ctx = j::int(&store::saved_usage(&on_disk), "contextTokens");
    assert!(saved_ctx < 5000);
    assert_eq!(saved_ctx, j::int(&j::field(&res, "after"), "tokens"));
    let _ = std::fs::remove_dir_all(dir);
}
