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

fn build_mcp_config(bridge: &Json) -> Json {
    let srv = j::field(bridge,"server");
    let headers_arr = j::field(&srv,"headers");
    let headers_obj = j::obj();
    let mut i: usize = 0;
    while i < headers_arr.len() {
        let h = j::item(&headers_arr,i);
        let k = j::text(&h,"name");
        if k != "" { j::put(&headers_obj,k,j::text(&h,"value")); }
        i = i + 1;
    }
    let entry = j::obj();
    j::put(&entry,"type","http");
    j::put(&entry,"url",j::text(&srv,"url"));
    entry.set("headers",headers_obj);
    let servers = j::obj();
    servers.set("gauss-tools",entry);
    let root_cfg = j::obj();
    root_cfg.set("mcpServers",servers);
    root_cfg
}

// Per-child configuration avoids racing setenv with a running USAP pool,
// captures stderr to a private temp file so child warnings never corrupt the live TUI,
// and attaches Gauss's loopback HTTP MCP bridge so Claude Code has Gauss's tools.
fn launch(cfg: &Json, dir: String, stderr_path: String, input_path: String, mcp_path: String, sys_path: String, live: bool) -> i64 {
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    if live {
        argv.push(feeder());
        argv.push(stderr_path);
        argv.push(std::path::parent(input_path));
    } else {
    // The shell stays as the parent and keeps stdout open, so the end of the stream means the CLI has exited. finish_pipe
    // waits under the shared pipe lock, and a CLI that closed stdout while its tool still ran would never let go of it.
    // The input is a file, not a pipe: writing a long conversation or a picture to a CLI that is not reading yet would block
    // Gauss, and with it the stop key. It is unlinked before the CLI starts, so a killed worker leaves no copy of the prompt.
    argv.push("exec 2>\"$0\" <\"$1\" || exit 1; /bin/rm -f \"$1\"; shift; /usr/bin/env \"$@\"; exit $?");
    argv.push(stderr_path);
    argv.push(input_path);
    }
    if dir != "" { argv.push(format!("CLAUDE_CONFIG_DIR={}",dir)); }
    argv.push(binary());
    argv.push("-p");
    argv.push("--output-format");
    argv.push("stream-json");
    argv.push("--verbose");
    argv.push("--input-format");
    argv.push("stream-json");
    if live { argv.push("--replay-user-messages"); }
    argv.push("--tools");
    argv.push("");
    argv.push("--strict-mcp-config");
    argv.push("--no-session-persistence");
    if j::text(cfg,"model") != "" { argv.push("--model"); argv.push(j::text(cfg,"model")); }
    if j::text(cfg,"effort") != "" { argv.push("--effort"); argv.push(j::text(cfg,"effort")); }
    if mcp_path != "" {
        argv.push("--mcp-config");
        argv.push(mcp_path);
        argv.push("--allowedTools");
        argv.push("mcp__gauss-tools__bash,mcp__gauss-tools__todo,mcp__gauss-tools__usap_subagents,mcp__gauss-tools__usap_hub");
    }
    if sys_path != "" {
        argv.push("--system-prompt-file");
        argv.push(sys_path);
    }
    usap::spawn_pipe(cfg,if live { "/bin/bash" } else { "/bin/sh" },argv,j::text(cfg,"cwd"))
}

// In a session at a terminal the CLI's input stays open, so a message typed during the run reaches the model as a real user
// message at its next step. Gauss writes each input to a file and names it here, so it never waits for a CLI that is slow to
// read. The feeder stops when told to, or when Gauss is gone: a command Gauss started may hold this pipe open much longer.
// It is a plain pipe, never a named one: Claude Code stops hearing a named pipe once a message is larger than its buffer, so a
// pasted log or a picture sent during a turn never arrived.
fn feeder() -> String {
    let mut s = String::from("exec 2>\"$0\" 4<&0; d=$1; shift; { /bin/sh -c 'echo $PPID' >\"$d/feeder\"; ");
    s.push_str("while :; do if IFS= read -r -t 5 f <&4; then [ \"$f\" = end ] && break; ");
    s.push_str("exec 5<\"$f\"; /bin/rm -f \"$f\"; /bin/cat <&5; exec 5<&-; ");
    s.push_str("else kill -0 $PPID 2>/dev/null || break; /bin/sleep 0.1; fi; done; } </dev/null | ");
    s.push_str("{ until [ -s \"$d/feeder\" ]; do /bin/sleep 0.01; done; /usr/bin/env \"$@\" 4<&-; code=$?; ");
    s.push_str("kill \"$(/bin/cat \"$d/feeder\")\" 2>/dev/null; exit $code; }");
    s
}

// One line of the CLI's JSON input. The CLI repeats the id when the model has the message.
fn user_line(content: Json, id: String) -> String {
    let line = j::obj();
    j::put(&line,"type","user");
    if id != "" { j::put(&line,"uuid",id); }
    line.set("message",j::message("user",content));
    format!("{}\n",j::dump(&line))
}

// The conversation, one message per line. A text block ends wherever a request can end, after a user message or the results of
// a step, so the blocks of the last request come back unchanged and the prompt cache serves them. One block for everything
// would be written again in full on every turn.
// No block ends with a line break: at the end of a request it joins with what follows, and the next turn misses the cache.
// The newest 20 pictures follow the message they belong to; in the text they are only a file name. System messages are in the
// system prompt.
fn cli_input(all: &Json) -> String {
    let msgs = j::arr();
    let mut older: usize = 0;
    let mut i: usize = 0;
    while i < all.len() {
        let msg = j::item(all,i);
        i = i + 1;
        if j::text(&msg,"role") == "system" { continue; }
        older = older + images::count(&msg);
        msgs.push(msg);
    }
    older = if older > 20 { older - 20 } else { 0 };
    let content = j::arr();
    let mut text = String::from("Transcript:");
    i = 0;
    while i < msgs.len() {
        let msg = j::item(&msgs,i);
        text.push_str("\n");
        text.push_str(j::dump(&images::names_only(&msg)));
        i = i + 1;
        let has = images::count(&msg);
        let skip = if has < older { has } else { older };
        older = older - skip;
        let role = j::text(&msg,"role");
        let ends = i == msgs.len() || role == "user" || (role == "tool" && j::text(&j::item(&msgs,i),"role") != "tool");
        if !ends && has == skip { continue; }
        content.push(j::block(text));
        text = String::new();
        let pictures = images::conversation_images(&j::single(msg),has - skip);
        let mut n: usize = 0;
        while n < pictures.len() { content.push(j::item(&pictures,n)); n = n + 1; }
    }
    user_line(content,"")
}

fn hand_over(h: i64, state: &Json, line: String) -> bool {
    let n = j::int(state,"files") + 1;
    state.set("files",j::num(n));
    let file = std::path::join(j::text(state,"dir"),format!("input-{}",n));
    std::fs::write_atomic(file.clone(),line).is_ok() && std::process::pipe_write(h,format!("{}\n",file))
}

// Send what was typed since the last look. "sent" holds what the model has not taken yet, so nothing is lost with the run.
fn send_typed(cfg: &Json, h: i64, state: &Json) {
    if !j::truth(state,"open") { return; }
    let typed = tui_chrome::pop_steering(cfg);
    let sent = j::field(state,"sent");
    let mut i: usize = 0;
    while i < typed.len() {
        let text = typed[i].clone();
        let id = agy::uuid();
        let row = j::obj();
        j::put(&row,"id",id.clone());
        j::put(&row,"text",text.clone());
        sent.push(row);
        let content = j::single(j::block(text.clone()));
        let pictures = images::conversation_images(&j::single(j::message("user",images::user_content_blocks(text))),20);
        let mut n: usize = 0;
        while n < pictures.len() { content.push(j::item(&pictures,n)); n = n + 1; }
        let _ = hand_over(h,state,user_line(content,id));
        i = i + 1;
    }
    state.set("sent",sent);
}

// The CLI repeats a message at the moment it goes to the model, which then has its usual time to answer.
fn taken(cfg: &Json, root: &Json, state: &Json, id: String) {
    let sent = j::field(state,"sent");
    let rest = j::arr();
    let mut i: usize = 0;
    while i < sent.len() {
        let row = j::item(&sent,i);
        if j::text(&row,"id") == id {
            let have = j::field(state,"taken");
            let before = agent::answer_before(cfg,root,state);
            if before.has("text") { have.push(before); }
            j::put(state,"echo",j::text(state,"latest"));
            j::put(state,"latest","");
            j::put(&row,"role","user");
            agent::log_message(cfg,j::text(&row,"text"));
            have.push(row);
            state.set("taken",have);
            cfg.set("reply_due",j::flag(true));
            state.set("done_ms",j::num(0));
        } else { rest.push(row); }
        i = i + 1;
    }
    state.set("sent",rest);
}

// The model spoke or called a tool, so it has read every message it took, and the run is not over yet.
fn goes_on(cfg: &Json, state: &Json) {
    state.set("done_ms",j::num(0));
    j::put(state,"echo","");
    let have = j::field(state,"taken");
    let rows = j::arr();
    let mut i: usize = 0;
    while i < have.len() {
        let row = j::item(&have,i);
        if unread(&row) { ui_transcript::emit_user(cfg,j::text(&row,"text")); }
        row.set("read",j::flag(true));
        rows.push(row);
        i = i + 1;
    }
    state.set("taken",rows);
}

fn unread(row: &Json) -> bool { j::text(row,"role") == "user" && !j::truth(row,"read") }

fn owes_answer(state: &Json) -> bool {
    let have = j::field(state,"taken");
    !j::truth(state,"failed") && have.len() > 0 && unread(&j::item(&have,have.len() - 1))
}

fn say(state: &Json, piece: String) {
    j::put(state,"said",if j::text(state,"said") == "" { piece.clone() } else { format!("{}\n\n{}",j::text(state,"said"),piece) });
    j::put(state,"fresh",if j::text(state,"fresh") == "" { piece.clone() } else { format!("{}\n\n{}",j::text(state,"fresh"),piece) });
    j::put(state,"latest",piece.trim());
}

fn add_answer(state: &Json, piece: String) {
    let mut text = j::text(state,"answer");
    if text != "" {
        if !text.ends_with("\n") { text.push_str("\n\n"); }
        else if !text.ends_with("\n\n") { text.push_str("\n"); }
    }
    text.push_str(piece);
    j::put(state,"answer",text);
}

fn close_input(h: i64, state: &Json) {
    if !j::truth(state,"open") { return; }
    state.set("open",j::flag(false));
    let _ = std::process::pipe_write(h,"end\n");
}

// What the model read stays in the conversation. A message it never took, or took without any reaction, goes back in line;
// after the stop key a message it took stays with the stopped run.
fn settle_messages(cfg: &Json, state: &Json) {
    let stay = j::arr();
    let back = j::arr();
    let have = j::field(state,"taken");
    let mut i: usize = 0;
    while i < have.len() {
        let row = j::item(&have,i);
        if !unread(&row) { stay.push(row); }
        else if tui_chrome::steer_cancelled(cfg) { ui_transcript::emit_user(cfg,j::text(&row,"text")); stay.push(row); }
        else { back.push(j::strval(j::text(&row,"text"))); }
        i = i + 1;
    }
    let sent = j::field(state,"sent");
    i = 0;
    while i < sent.len() { back.push(j::strval(j::text(&j::item(&sent,i),"text"))); i = i + 1; }
    state.set("taken",j::arr());
    state.set("sent",j::arr());
    cfg.set("delivered",stay);
    tui_chrome::requeue(cfg,&back);
}

// The run may end right after an answer it was to go on from. Then that answer is the answer of the run.
fn last_answer(cfg: &Json) -> String {
    let rows = j::field(cfg,"delivered");
    let n = rows.len();
    if n == 0 || j::text(&j::item(&rows,n - 1),"role") != "assistant" || j::field(cfg,"work").len() > 0 { return ""; }
    let keep = j::arr();
    let mut i: usize = 0;
    while i + 1 < n { keep.push(j::item(&rows,i)); i = i + 1; }
    cfg.set("delivered",keep);
    agent::take_back(cfg,&j::item(&rows,n - 1))
}

// The CLI prints nothing while the model thinks or a tool runs, and its own request timeout is ten minutes with retries.
// Only a longer silence with no tool running means the process is stuck.
fn silence_ms() -> i64 { 900000 }

fn claude_line(cfg: &Json, root: &Json, bridge: &Json, h: i64, state: &Json) -> Option<String> {
    let mut start = std::time::monotonic_ns() / 1000000;
    let mut empty: i64 = 0;
    while std::time::monotonic_ns() / 1000000 - start < silence_ms() {
        if agy::drain_bridge(cfg,root,bridge) { state.set("mcp_called",j::flag(true)); start = std::time::monotonic_ns() / 1000000; }
        if j::int(bridge,"running") > 0 { start = std::time::monotonic_ns() / 1000000; }
        tui_chrome::poll_steering(cfg);
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() {
            let cancel_file = j::text(bridge,"cancel_file");
            if cancel_file != "" { let _ = std::fs::write_atomic(cancel_file,"1"); }
            return None;
        }
        send_typed(cfg,h,state);
        // The run has answered. A CLI that does not take up the next message in time is told to end, and one that does not end
        // has nothing more to say. The next turn gets the message.
        let done = j::int(state,"done_ms");
        if done > 0 && std::time::monotonic_ns() / 1000000 - done > 10000 && !owes_answer(state) {
            if !j::truth(state,"open") { state.set("lingers",j::flag(true)); return None; }
            state.set("done_ms",j::num(std::time::monotonic_ns() / 1000000));
            close_input(h,state);
        }
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,80) {
            Some(line) => {
                if agy::drain_bridge(cfg,root,bridge) { state.set("mcp_called",j::flag(true)); }
                return Some(line);
            }
            None => {
                if std::time::monotonic_ns() - began < 40000000 { empty = empty + 1; } else { empty = 0; }
                if empty >= 3 { return None; }
            }
        }
    }
    state.set("silent",j::flag(true));
    None
}

// One Claude Code run is many model calls. Sum them for the session totals and keep the last prompt as the context size.
// The CLI repeats a message once per content block, sometimes with newer counts, so each id adds only what it has gained.
fn note_usage(cfg: &Json, root: &Json, state: &Json, base_ui: &Json, msg: &Json) {
    let u = j::field(msg,"usage");
    // A cost on a message stands only until the result event reports the cost of the run.
    stream::reported_cost(state,&u);
    stream::reported_cost(state,msg);
    let id = j::text(msg,"id");
    let ids = if state.has("usage_ids") { j::field(state,"usage_ids") } else { j::obj() };
    let known = id != "" && ids.has(id.clone());
    let before = if known { j::field(&ids,id.clone()) } else { j::obj() };
    let counts = j::obj();
    let from = "input_tokens cache_read_input_tokens cache_creation_input_tokens output_tokens".split(" ");
    let to = "input cacheRead cacheWrite output".split(" ");
    let mut gained = false;
    let mut i: usize = 0;
    while i < from.len() {
        let was = j::int(&before,from[i].clone());
        let n = j::int(&u,from[i].clone());
        if n > was {
            gained = true;
            state.set(to[i].clone(),j::num(j::int(state,to[i].clone()) + n - was));
        }
        counts.set(from[i].clone(),j::num(if n > was { n } else { was }));
        i = i + 1;
    }
    if !gained { return; }
    let prompt = j::int(&counts,"input_tokens") + j::int(&counts,"cache_read_input_tokens") + j::int(&counts,"cache_creation_input_tokens");
    if prompt > 0 && (!known || j::text(state,"usage_last") == id) { state.set("contextTokens",j::num(prompt)); }
    if id != "" { ids.set(id.clone(),counts); state.set("usage_ids",ids); }
    if !known { j::put(state,"usage_last",id); }
    if j::truth(cfg,"tui") {
        tui_chrome::sync_live_usage(cfg,base_ui,state);
        store::write_meta(cfg,root,"running");
    }
}

// The result event reports the tokens of everything since the last result, so it replaces the live sums from there on, zeros
// included. Some errors report nothing but zeros after a run that did use tokens; those keep the sums. The cost is the total.
fn run_totals(state: &Json, event: &Json) {
    let u = j::field(event,"usage");
    stream::reported_cost(state,&u);
    stream::reported_cost(state,event);
    let from = "input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens".split(" ");
    let to = "input output cacheRead cacheWrite".split(" ");
    let mut sum: i64 = 0;
    let mut i: usize = 0;
    while i < from.len() { sum = sum + j::int(&u,from[i].clone()); i = i + 1; }
    if sum <= 0 { return; }
    let before = j::field(state,"before");
    i = 0;
    while i < from.len() {
        let n = j::int(&u,from[i].clone());
        if u.has(from[i].clone()) && n >= 0 && n <= 1000000000 { state.set(to[i].clone(),j::num(j::int(&before,to[i].clone()) + n)); }
        i = i + 1;
    }
}

fn read_events(cfg: &Json, root: &Json, bridge: &Json, h: i64, state: &Json, pending: &Json, base_ui: &Json) -> String {
    while true {
        match claude_line(cfg,root,bridge,h,state) {
            Some(line) => {
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let event: Json = parsed.unwrap();
                    let kind = j::text(&event,"type");
                    if kind == "assistant" {
                        tui_chrome::set_phase(cfg,"responding");
                        let msg = j::field(&event,"message");
                        let synthetic = j::text(&msg,"model") == "<synthetic>";
                        note_usage(cfg,root,state,base_ui,&msg);
                        let parts = j::blocks(&msg);
                        if !synthetic && parts.len() > 0 { goes_on(cfg,state); }
                        let mut i: usize = 0;
                        while i < parts.len() {
                            let b = j::item(&parts,i);
                            let name = j::text(&b,"name");
                            if name == "Bash" { j::put(&b,"name","bash"); }
                            if name.starts_with("mcp__gauss-tools__") { j::put(&b,"name",name.slice(18,name.len())); }
                            if name.starts_with("mcp__gauss__") { j::put(&b,"name",name.slice(12,name.len())); }
                            let btype = j::text(&b,"type");
                            if btype == "tool_use" {
                                agent::step_begins(cfg,root,state,j::text(&b,"name"));
                                if j::text(&b,"name") == "todo" { state.set(format!("todo-{}",j::text(&b,"id")),j::flag(true)); }
                                pending.push(b);
                            } else if btype == "text" {
                                let piece = j::text(&b,"text");
                                if synthetic && piece.trim() != "" { j::put(state,"error_msg",piece.trim()); }
                                if piece != "" {
                                    add_answer(state,piece.clone());
                                    // What the model said, without the CLI's own error messages.
                                    if !synthetic { say(state,piece); }
                                }
                            }
                            i = i + 1;
                        }
                    } else if kind == "user" && j::truth(&event,"isReplay") {
                        taken(cfg,root,state,j::text(&event,"uuid"));
                    } else if kind == "user" {
                        let msg = j::field(&event,"message");
                        let parts = j::blocks(&msg);
                        let mut i: usize = 0;
                        while i < parts.len() {
                            let b = j::item(&parts,i);
                            if j::text(&b,"type") == "tool_result" {
                                state.set("mcp_called",j::flag(true));
                                if j::truth(state,format!("todo-{}",j::text(&b,"tool_use_id"))) && !j::truth(&b,"is_error") { agent::list_result(state,&j::field(&b,"content")); }
                            }
                            i = i + 1;
                        }
                    } else if kind == "result" {
                        run_totals(state,&event);
                        let text = j::text(&event,"result").trim();
                        if j::truth(&event,"is_error") || j::text(&event,"subtype").starts_with("error") || j::text(&event,"terminal_reason") == "api_error" {
                            state.set("failed",j::flag(true));
                            if text != "" { j::put(state,"error_msg",text.clone()); }
                        }
                        let before = j::obj();
                        let kinds = "input output cacheRead cacheWrite".split(" ");
                        let mut k: usize = 0;
                        while k < kinds.len() { before.set(kinds[k].clone(),j::num(j::int(state,kinds[k].clone()))); k = k + 1; }
                        state.set("before",before);
                        // An answer may come in the result alone. The result of an answer that is already here only repeats it.
                        let old = j::text(state,"echo");
                        j::put(state,"echo","");
                        if !j::truth(state,"failed") && text != "" && j::text(state,"answer").trim() == "" && text != old && text != j::text(state,"latest") {
                            goes_on(cfg,state);
                            add_answer(state,text.clone());
                            say(state,text);
                        }
                        state.set("done_ms",j::num(std::time::monotonic_ns() / 1000000));
                        // A message that came in at the very end is answered by the same run, which still knows everything.
                        if !j::truth(state,"failed") { send_typed(cfg,h,state); }
                        if j::truth(state,"failed") || j::field(state,"sent").len() == 0 { close_input(h,state); }
                        else {
                            let row = agent::answer_and_go_on(cfg,root,state);
                            if row.has("text") {
                                let have = j::field(state,"taken");
                                have.push(row);
                                state.set("taken",have);
                            }
                            j::put(state,"latest","");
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
    let lingers = j::truth(state,"lingers");
    let timeout = lingers || j::truth(state,"silent") || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive();
    let code = usap::finish_pipe(cfg,h,timeout);
    if code != 0 && !lingers { state.set("failed",j::flag(true)); }
    if j::truth(state,"silent") && j::text(state,"error_msg") == "" { j::put(state,"error_msg","claude printed nothing for 15 minutes and was stopped"); }
    let text = agent::run_answer(cfg,root,state);
    settle_messages(cfg,state);
    if text != "" || j::truth(state,"failed") { return text; }
    last_answer(cfg)
}

fn attempt_claude(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64, dir: String) -> Json {
    let out = j::obj();
    let tmp_dir = std::path::join(std::env::temp_dir(),format!("gauss-claude-{}",agy::nonce()));
    if std::fs::create_dir_all(tmp_dir.clone()).is_err() {
        out.set("ok", j::flag(false));
        j::put(&out, "error", "cannot create temp directory for claude-code MCP config");
        return out;
    }
    let stderr_path = std::path::join(tmp_dir.clone(),"claude.err");
    let mcp_path = std::path::join(tmp_dir.clone(),"mcp.json");
    let sys_path = std::path::join(tmp_dir.clone(),"system.txt");
    let cancel_file = std::path::join(tmp_dir.clone(),"bridge.cancel");
    let bridge = agy::bridge_start(cfg,root,cancel_file);
    if !bridge.has("server") {
        std::fs::remove_dir_all(tmp_dir);
        out.set("ok", j::flag(false));
        j::put(&out, "error", "cannot start loopback MCP listener");
        return out;
    }
    let mcp_json = build_mcp_config(&bridge);
    let sys_text = request::instructions(cfg,msgs);
    let input_path = std::path::join(tmp_dir.clone(),"input");
    let live = cfg.has("steer") && j::truth(&j::field(cfg,"steer"),"raw");
    if std::fs::write_atomic(mcp_path.clone(),j::dump(&mcp_json)).is_err() || std::fs::write_atomic(sys_path.clone(),sys_text).is_err()
        || std::fs::write_atomic(input_path.clone(),cli_input(msgs)).is_err() {
        let _ = agy::bridge_end(&bridge,root,cfg);
        std::fs::remove_dir_all(tmp_dir);
        out.set("ok", j::flag(false));
        j::put(&out, "error", "cannot write the claude-code input files");
        return out;
    }
    let h = launch(cfg,dir,stderr_path.clone(),input_path.clone(),mcp_path,sys_path,live);
    if h <= 0 {
        let _ = agy::bridge_end(&bridge,root,cfg);
        std::fs::remove_dir_all(tmp_dir);
        out.set("ok", j::flag(false));
        j::put(&out, "error", "");
        return out;
    }
    let state = j::parse_json("{\"order\":[],\"sent\":[],\"taken\":[]}");
    state.set("list_open",j::num(tools::open_count(&j::field(root,"todos"))));
    let pending = j::arr();
    if live {
        j::put(&state,"dir",tmp_dir.clone());
        state.set("open",j::flag(true));
        bridge.set("own_messages",j::flag(true));
        let _ = std::process::pipe_write(h,format!("{}\n",input_path));
    } else { std::process::pipe_close_stdin(h); }
    let mut err_msg = String::new();
    let mut partial_text = String::new();
    let mut mcp_called = false;
    let base_ui = j::copy(&j::field(cfg,"ui"));
    let mut text = read_events(cfg,root,&bridge,h,&state,&pending,&base_ui);
    let bridge_called = agy::bridge_end(&bridge,root,cfg);
    tui_chrome::clear_active_tools(cfg);
    mcp_called = bridge_called || j::truth(&state,"mcp_called");
    if text == "" && pending.len() == 0 && !mcp_called { state.set("failed",j::flag(true)); }
    if !mcp_called && pending.len() > 0 {
        // Gauss runs these calls itself, so this is one ordinary model step and everything said belongs to it.
        text = j::text(&state,"said");
        j::put(cfg,"unshown",j::text(&state,"fresh"));
        j::put(cfg,"notes","");
        let mut ci: usize = 0;
        while ci < pending.len() {
            let cb = j::item(&pending,ci);
            let _ = stream::block_start(&state,&cb,ci as i64);
            ci = ci + 1;
        }
    }
    if !j::truth(&state,"failed") {
        std::fs::remove_dir_all(tmp_dir);
        agent::show_answer(cfg);
        out.set("ok", j::flag(true));
        // stream::finish adds the run's totals once, so drop the live copy first.
        if j::truth(cfg,"tui") { cfg.set("ui",base_ui); }
        out.set("reply", stream::finish(cfg,state,text,total,turn));
        return out;
    }
    // A stopped or failed run still used its tokens.
    if j::truth(cfg,"tui") { cfg.set("ui",base_ui); }
    stream::account(cfg,&state,total);
    let em = j::text(&state,"error_msg");
    if em != "" { err_msg = em; }
    j::put(cfg,"partial",j::text(&state,"said"));
    partial_text = text;
    if err_msg == "" && std::fs::is_file(stderr_path.clone()) {
        let er = std::fs::read_to_string(stderr_path.clone());
        if er.is_ok() { err_msg = tui_chrome::first_error_snippet(er.unwrap(), 180); }
    }
    if err_msg == "" && partial_text.trim() != "" {
        err_msg = tui_chrome::first_error_snippet(partial_text, 180);
    }
    std::fs::remove_dir_all(tmp_dir);
    out.set("ok", j::flag(false));
    out.set("mcp_called", j::flag(mcp_called));
    // Another account would start the request over, without the message this run has already dealt with.
    out.set("final", j::flag(mcp_called || j::field(cfg,"delivered").len() > 0));
    j::put(&out, "error", err_msg);
    out
}

fn failed_for_good(cfg: &Json, res: &Json, why: String) -> Json {
    let what = if j::truth(res,"mcp_called") { "claude-code failed after executing a tool" } else { "claude-code failed" };
    stream::provider_error(cfg,if why != "" { format!("{}: {}",what,why) } else { what })
}

pub fn claude_complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let raw_dirs = j::text(cfg,"config-dir").trim();
    if raw_dirs != "" {
        let dirs = raw_dirs.replace(":",",").split(",");
        let mut last_err = String::new();
        let mut n: usize = 0;
        while n < dirs.len() {
            let idx = ((j::int(cfg,"account-index") as usize) + n) % dirs.len();
            let res = attempt_claude(cfg,root,msgs,total,turn,dirs[idx].trim());
            if j::truth(&res,"ok") {
                cfg.set("account-index",j::num(idx as i64));
                return j::field(&res,"reply");
            }
            let em = j::text(&res,"error");
            if em != "" { last_err = em; }
            if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
            if j::truth(&res,"final") { return failed_for_good(cfg,&res,last_err); }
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
            let res = attempt_claude(cfg,root,msgs,total,turn,active_dir);
            if j::truth(&res,"ok") {
                return j::field(&res,"reply");
            }
            if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
            let em = j::text(&res,"error");
            if em != "" { last_err = em.clone(); }
            if j::truth(&res,"final") { return failed_for_good(cfg,&res,last_err); }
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

    let res = attempt_claude(cfg,root,msgs,total,turn,"");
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

#[test]
fn claude_mcp_config_uses_header_map() {
    let bridge = j::parse_json("{\"server\":{\"type\":\"http\",\"name\":\"gauss-tools\",\"url\":\"http://127.0.0.1:9999/mcp\",\"headers\":[{\"name\":\"Authorization\",\"value\":\"Bearer abc\"}]}}");
    let cfg = build_mcp_config(&bridge);
    let srv = j::field(&j::field(&cfg,"mcpServers"),"gauss-tools");
    assert_eq!(j::text(&srv,"type"), "http");
    assert_eq!(j::text(&srv,"url"), "http://127.0.0.1:9999/mcp");
    let headers = j::field(&srv,"headers");
    assert!(headers.is_object());
    assert_eq!(j::text(&headers,"Authorization"), "Bearer abc");
}
