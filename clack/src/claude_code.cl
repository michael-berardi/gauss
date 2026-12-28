use crate::j::Blank;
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
    let raw = j::trimmed(output.stdout_str);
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

// The plan of this login is used up. Claude Code has already waited and tried again when it says so.
pub fn is_limit_error(msg: String) -> bool {
    let low = msg.to_lowercase();
    if low.contains("hit your") && low.contains("limit") { return true; }
    let signs = "weekly limit|session limit|usage limit|limit reached|out of extra usage|out of usage credits|credit balance|insufficient_quota|billing_error|rate_limit_error|api error: 429|api 429".split("|");
    let mut i: usize = 0;
    while i < signs.len() {
        if low.contains(signs[i].clone()) { return true; }
        i = i + 1;
    }
    false
}

fn credits_allowed() -> bool { j::env("GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS") == "1" }

// Tell the router what Claude Code said about the limits of this login, so that every program on this computer chooses well.
// Without "wait" nothing here waits for it.
fn report_limits(cfg: &Json, info: &Json, wait: bool) {
    let router = j::text(cfg,"router");
    let id = j::text(cfg,"routed-account-id");
    if router == "" || id == "" || !info.get("unifiedWindows").is_object() { return; }
    let known = j::obj();
    let keys = "status resetsAt rateLimitType overageStatus overageDisabledReason isUsingOverage unifiedWindows".split(" ");
    let mut i: usize = 0;
    while i < keys.len() {
        if info.has(keys[i].clone()) { known.set(keys[i].clone(),j::field(info,keys[i].clone())); }
        i = i + 1;
    }
    known.set("isUsingOverage",j::flag(j::truth(info,"isUsingOverage")));
    let event = j::obj();
    j::put(&event,"account",id.clone());
    event.set("observedAt",j::num(std::time::unix_ms() / 1000));
    j::put(&event,"type","rate_limit_event");
    event.set("rate_limit_info",known);
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(format!("{{ printf '%s' \"$2\" | \"$0\" ingest --provider claude --account \"$1\"; }} >/dev/null 2>&1{}",if wait { "" } else { " &" }));
    args.push(router);
    args.push(id);
    args.push(j::dump(&event));
    let _ = std::process::run_timeout("/bin/sh",args,"/",5000);
}

// Until when a login that failed is not asked again. Only a refusal, or the change to paid credits, is about the window that
// Claude Code named; anything else is over soon. A limit that seems to be over already gets a minute: the clocks may differ.
fn asleep_until(limits: &Json, credits: bool, now: i64) -> i64 {
    let resets = j::int(limits,"resetsAt") * 1000;
    if resets <= 0 || !(credits || j::text(limits,"status") == "rejected") { return now + 600000; }
    if resets < now + 60000 { now + 60000 } else { resets }
}

// Logins that failed in this session, each with the time until which it is not asked again. A time that is over removes it.
fn set_aside(cfg: &Json, id: String, until: i64) {
    let now = std::time::unix_ms();
    let rows = j::field(cfg,"spent-logins");
    let kept = j::arr();
    let mut i: usize = 0;
    while rows.is_array() && i < rows.len() {
        let row = j::item(&rows,i);
        if j::text(&row,"id") != id && j::int(&row,"until") > now { kept.push(row); }
        i = i + 1;
    }
    if until > now {
        let row = j::obj();
        j::put(&row,"id",id);
        row.set("until",j::num(until));
        kept.push(row);
    }
    cfg.set("spent-logins",kept);
}

fn not_now(cfg: &Json, excluded: &Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < excluded.len() { out.push(excluded[i].clone()); i = i + 1; }
    let rows = j::field(cfg,"spent-logins");
    i = 0;
    while rows.is_array() && i < rows.len() {
        let row = j::item(&rows,i);
        let id = j::text(&row,"id");
        if j::int(&row,"until") > std::time::unix_ms() && !is_excluded(&out,id.clone()) { out.push(id); }
        i = i + 1;
    }
    out
}

fn say_moved(cfg: &Json, why: String, from: String, to: String) {
    let note = format!("Going on with {}. {}: {}",to,if from == "" { String::from("The login before") } else { from },why);
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,note,"warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln(format!("gauss: {}",note)); }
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
    // Claude Code gives up on a call that shows no result for five minutes, whatever Gauss allows. Gauss ends its commands itself,
    // and a call that waits for workers may take hours.
    entry.set("timeout",j::num(86400000));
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
    // The user's hooks stay on, guards among them. A hook that describes Claude Code to the model can tell this run by it.
    argv.push("GAUSS_CLAUDE_CODE_RUN=1");
    argv.push(binary());
    argv.push("-p");
    argv.push("--output-format");
    argv.push("stream-json");
    argv.push("--verbose");
    // Only the partial messages carry the output tokens of a step; the whole ones repeat what was known at its start.
    argv.push("--include-partial-messages");
    argv.push("--input-format");
    argv.push("stream-json");
    if live { argv.push("--replay-user-messages"); }
    argv.push("--tools");
    argv.push("");
    argv.push("--strict-mcp-config");
    argv.push("--no-session-persistence");
    if j::text(cfg,"model") != "" { argv.push("--model"); argv.push(j::text(cfg,"model")); }
    if j::text(cfg,"effort") != "" { argv.push("--effort"); argv.push(j::text(cfg,"effort")); }
    if j::truth(cfg,"turns-given") {
        let cap = core::turn_cap(j::int(cfg,"max-turns"));
        if cap > 0 { argv.push("--max-turns"); argv.push(format!("{}",cap)); }
    }
    if mcp_path != "" {
        argv.push("--mcp-config");
        argv.push(mcp_path);
        argv.push("--allowedTools");
        argv.push("mcp__gauss-tools__bash,mcp__gauss-tools__todo,mcp__gauss-tools__view_image,mcp__gauss-tools__usap_subagents,mcp__gauss-tools__usap_hub");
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
    s.push_str("while :; do s=$SECONDS; if IFS= read -r -t 5 f <&4; then [ \"$f\" = end ] && break; ");
    s.push_str("exec 5<\"$f\"; /bin/rm -f \"$f\"; /bin/cat <&5; exec 5<&-; ");
    s.push_str("else [ $((SECONDS-s)) -ge 3 ] || break; kill -0 $PPID 2>/dev/null || break; fi; done; } </dev/null | ");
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
        // Claude Code runs a message that starts with one of its own commands instead of passing it on.
        let content = j::single(j::block(if text.starts_with("/") { format!(" {}",text) } else { text.clone() }));
        let pictures = images::conversation_images(&j::single(j::message("user",images::user_content_blocks(text))),20);
        let mut n: usize = 0;
        while n < pictures.len() { content.push(j::item(&pictures,n)); n = n + 1; }
        let _ = hand_over(h,state,user_line(content,id));
        i = i + 1;
    }
    if typed.len() > 0 { let _ = std::fs::write_atomic(unread_mark(state),"1"); }
    state.set("sent",sent);
}

fn unread_mark(state: &Json) -> String { agy::typed_mark(std::path::join(j::text(state,"dir"),"bridge.cancel")) }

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
    if rest.len() == 0 && j::text(state,"dir") != "" { let _ = std::fs::remove_file(unread_mark(state)); }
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
    j::put(state,"latest",piece.trim_c());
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
    let mut count_now: i64 = ids.len() as i64;
    if id != "" {
        ids.set(id.clone(),counts);
        count_now = ids.len() as i64;
        state.set("usage_ids",ids);
    }
    if !known && id != "" {
        j::put(state,"usage_last",id);
        cfg.set("live_turns",j::num(count_now));
        agent::report_worker_progress(cfg,"",false);
        if j::env("GAUSS_WORKER") == "1" && j::truth(cfg,"turns-given") {
            let max_t = core::turn_cap(j::int(cfg,"max-turns"));
            let cfile = j::text(state,"cancel_file");
            if max_t >= 4 && cfile != "" {
                let rem = max_t - count_now;
                if rem <= 1 && !j::truth(state,"budget_warn_1") {
                    state.set("budget_warn_1",j::flag(true));
                    state.set("budget_warn_3",j::flag(true));
                    let _ = std::fs::write_atomic(agy::budget_mark(cfile),format!("[turn budget] Final turn ({}/{} used). Stop starting new work and return your concise final summary now.",count_now,max_t));
                } else if rem <= 3 && !j::truth(state,"budget_warn_3") {
                    state.set("budget_warn_3",j::flag(true));
                    let _ = std::fs::write_atomic(agy::budget_mark(cfile),format!("[turn budget] {} turns remaining ({}/{} used). Wrap up final checks and reserve your last turn for a concise final summary.",rem,count_now,max_t));
                }
            }
        }
    }
    if j::truth(cfg,"tui") {
        tui_chrome::sync_live_usage(cfg,base_ui,state);
        store::write_meta(cfg,root,"running");
    }
}

fn is_piece(line: String) -> bool {
    line.starts_with("{\"type\":\"stream_event\"") && !line.contains("\"type\":\"message_start\"") && !line.contains("\"type\":\"message_delta\"")
}

// The start of a step names its prompt, the end its whole output.
fn note_stream(cfg: &Json, root: &Json, state: &Json, base_ui: &Json, event: &Json) {
    let part = j::field(event,"event");
    let kind = j::text(&part,"type");
    if kind == "message_start" { note_usage(cfg,root,state,base_ui,&j::field(&part,"message")); }
    else if kind == "message_delta" && part.get("usage").is_object() {
        let msg = j::obj();
        let id = j::text(event,"api_message_id");
        j::put(&msg,"id",if id != "" { id } else { j::text(state,"usage_last") });
        msg.set("usage",j::field(&part,"usage"));
        note_usage(cfg,root,state,base_ui,&msg);
    }
}

// Only Claude Code knows what a run cost, and it says so when the run ends. Asked to stop, it answers within milliseconds.
fn ask_totals(cfg: &Json, root: &Json, h: i64, state: &Json, base_ui: &Json) {
    if !j::truth(state,"open") { return; }
    let ask = j::parse_json("{\"type\":\"control_request\",\"request\":{\"subtype\":\"interrupt\"}}");
    j::put(&ask,"request_id",agy::uuid());
    if !hand_over(h,state,format!("{}\n",j::dump(&ask))) { return; }
    let until = std::time::unix_ms() + 700;
    let mut empty: i64 = 0;
    while std::time::unix_ms() < until && empty < 3 {
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,50) {
            Some(line) => {
                empty = 0;
                if is_piece(line.clone()) { continue; }
                let parsed = std::json::parse(line);
                if parsed.is_err() { continue; }
                let event: Json = parsed.unwrap();
                if j::text(&event,"type") == "stream_event" { note_stream(cfg,root,state,base_ui,&event); }
                if j::text(&event,"type") == "result" { run_totals(state,&event); return; }
            }
            None => { if std::time::monotonic_ns() - began < 25000000 { empty = empty + 1; } else { empty = 0; } }
        }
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
    let hour = j::int(&j::field(&u,"cache_creation"),"ephemeral_1h_input_tokens");
    if hour > 0 { state.set("cacheWrite1h",j::num(j::int(state,"cacheWrite1h") + hour)); }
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
                if is_piece(line.clone()) { continue; }
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let event: Json = parsed.unwrap();
                    let kind = j::text(&event,"type");
                    if kind == "stream_event" { note_stream(cfg,root,state,base_ui,&event); }
                    else if kind == "rate_limit_event" {
                        let info = j::field(&event,"rate_limit_info");
                        state.set("limits",info.clone());
                        if j::truth(&info,"isUsingOverage") && !credits_allowed() {
                            state.set("credits",j::flag(true));
                            state.set("failed",j::flag(true));
                            j::put(state,"error_msg","its plan is used up and it would go on with paid usage credits; GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1 allows that");
                            break;
                        }
                        let now = std::time::unix_ms();
                        // A refusal ends the run, and the router hears of it before it is asked for the next login.
                        if j::text(&info,"status") != "rejected" && now - j::int(state,"told_ms") > 60000 { state.set("told_ms",j::num(now)); report_limits(cfg,&info,false); }
                    } else if kind == "assistant" {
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
                                if synthetic && piece.trim_c() != "" { j::put(state,"error_msg",piece.trim_c()); state.set("cli_said",j::flag(true)); }
                                if piece != "" {
                                    add_answer(state,piece.clone());
                                    // What the model said, without the CLI's own error messages.
                                    if !synthetic {
                                        j::put(cfg,"progress_said",store::tail_preview(piece.trim_c(),600));
                                        say(state,piece);
                                    }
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
                        let text = j::text(&event,"result").trim_c();
                        // The limit the user gave is an end like any other: what was said so far is the answer.
                        if j::text(&event,"subtype") == "error_max_turns" { state.set("turn_limit",j::flag(true)); }
                        else if j::truth(&event,"is_error") || j::text(&event,"subtype").starts_with("error") || j::text(&event,"terminal_reason") == "api_error" {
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
                        if !j::truth(state,"failed") && text != "" && j::text(state,"answer").trim_c() == "" && text != old && text != j::text(state,"latest") {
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
                        if em.trim_c() != "" { j::put(state,"error_msg",em.trim_c()); }
                    }
                }
            }
            None => { break; }
        }
    }
    if tui_chrome::steer_cancelled(cfg) { ask_totals(cfg,root,h,state,base_ui); }
    let lingers = j::truth(state,"lingers");
    let timeout = lingers || j::truth(state,"credits") || j::truth(state,"silent") || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive();
    let code = usap::finish_pipe(cfg,h,timeout);
    if code != 0 && !lingers && !j::truth(state,"turn_limit") { state.set("failed",j::flag(true)); }
    if j::truth(state,"silent") && j::text(state,"error_msg") == "" { j::put(state,"error_msg","claude printed nothing for 15 minutes and was stopped"); }
    let text = agent::run_answer(cfg,root,state);
    settle_messages(cfg,state);
    if text != "" || j::truth(state,"failed") { return text; }
    last_answer(cfg)
}

fn attempt_claude(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64, dir: String) -> Json {
    let out = j::obj();
    j::put(cfg,"verdict","");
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
    gc::claim(tmp_dir.clone());
    let bridge = agy::bridge_start(cfg,root,cancel_file.clone());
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
    j::put(&state,"cancel_file",cancel_file);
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
    let limited = j::truth(&state,"turn_limit");
    agent::tally(cfg,j::field(&state,"usage_ids").len() as i64,if mcp_called || limited { pending.len() as i64 } else { 0 });
    if limited { cfg.set("turns_used",j::flag(true)); }
    if text == "" && pending.len() == 0 && !mcp_called && !limited { state.set("failed",j::flag(true)); }
    if !mcp_called && !limited && pending.len() > 0 {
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
    // What the CLI said about the login. The words of the model come after this and never count.
    let limits = j::field(&state,"limits");
    let spent = j::truth(&state,"credits") || is_limit_error(err_msg.clone()) || j::text(&limits,"status") == "rejected";
    out.set("spent",j::flag(spent));
    out.set("leave",j::flag(spent || is_auth_error(err_msg.clone())));
    out.set("until",j::num(asleep_until(&limits,j::truth(&state,"credits"),std::time::unix_ms())));
    if spent && !tui_chrome::steer_cancelled(cfg) { report_limits(cfg,&limits,true); }
    if err_msg == "" && partial_text.trim_c() != "" {
        err_msg = tui_chrome::first_error_snippet(partial_text, 180);
    }
    // An error whose text the model wrote says nothing about the login or the model, unless Claude Code said so in its own name.
    let said = j::text(&state,"said");
    let own = err_msg != "" && !j::truth(&state,"cli_said") && (said.contains(err_msg.clone()) || err_msg == tui_chrome::first_error_snippet(said,180));
    let gone = j::truth(&state,"credits") || j::text(&limits,"status") == "rejected" || (j::truth(&out,"leave") && !own);
    j::put(cfg,"verdict",if gone { "out" } else if own { "task" } else { "" });
    // Only a limit has a time after which this login works again.
    cfg.set("out_until",j::num(if gone && spent { j::int(&out,"until") } else { 0 }));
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

// The run did some work, so the turn goes on from there with the next login instead of starting over (see agent::run_prompt).
fn go_on(cfg: &Json) -> Json {
    cfg.set("go_on",j::flag(true));
    j::arr()
}

// More than anyone needs in one turn. A turn that comes this far goes round between logins.
fn moved_enough(cfg: &Json) -> bool { j::int(cfg,"moves") >= 20 }

// Choosing a login takes seconds, and the user may stop the turn meanwhile.
fn stopped(cfg: &Json) -> bool {
    tui_chrome::poll_steering(cfg);
    tui_chrome::steer_cancelled(cfg) || !usap::parent_alive()
}

// Often another program is renewing the same login at this moment, and it works again seconds later. With no other login left
// it is tried once more in each turn.
fn may_retry_login(cfg: &Json, res: &Json) -> bool {
    !j::truth(cfg,"auth_retried") && j::truth(res,"leave") && !j::truth(res,"spent")
}

// False when the user stopped the turn during the wait.
fn wait_for_login(cfg: &Json, why: String, who: String) -> bool {
    cfg.set("auth_retried",j::flag(true));
    let ms = j::env("GAUSS_AUTH_RETRY_MS").parse_i64().unwrap_or(5000);
    let note = format!("Trying {} again. {}",if who == "" { String::from("the login") } else { who },why);
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,note,"muted"); }
    else if !j::truth(cfg,"json") { std::io::eprintln(format!("gauss: {}",note)); }
    let until = std::time::unix_ms() + ms;
    while std::time::unix_ms() < until {
        if stopped(cfg) { return false; }
        std::time::sleep_ms(30);
    }
    !stopped(cfg)
}

// The folders of the list, beginning with the one in use: those that did not fail lately, or all of them.
fn folders(cfg: &Json, dirs: &Vec<String>, all: bool) -> Vec<String> {
    let none: Vec<String> = Vec::new();
    let aside = if all { Vec::new() } else { not_now(cfg,&none) };
    let start = j::int(cfg,"account-index") as usize;
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < dirs.len() {
        let dir = usap::expand_home(dirs[(start + i) % dirs.len()].clone());
        if dir != "" && !is_excluded(&aside,dir.clone()) && !is_excluded(&out,dir.clone()) { out.push(dir); }
        i = i + 1;
    }
    out
}

fn use_folder(cfg: &Json, dirs: &Vec<String>, dir: String) {
    let mut i: usize = 0;
    while i < dirs.len() {
        if usap::expand_home(dirs[i].clone()) == dir { cfg.set("account-index",j::num(i as i64)); return; }
        i = i + 1;
    }
}

fn with_folders(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64, raw: String) -> Json {
    let dirs = raw.replace(":",",").split(",");
    let mut last_err = String::new();
    let mut order = folders(cfg,&dirs,false);
    // At the start of a turn a folder that failed earlier is better than none, as with the router.
    let spent = order.len() == 0;
    if spent { order = folders(cfg,&dirs,true); }
    let mut n: usize = 0;
    while n < order.len() {
        let dir = order[n].clone();
        j::put(cfg,"claude-login-dir",dir.clone());
        j::put(cfg,"claude-login-label",std::path::file_name(dir.clone()));
        let res = attempt_claude(cfg,root,msgs,total,turn,dir.clone());
        if j::truth(&res,"ok") {
            set_aside(cfg,dir.clone(),0);
            use_folder(cfg,&dirs,dir);
            return j::field(&res,"reply");
        }
        let em = j::text(&res,"error");
        if em != "" { last_err = em; }
        if stopped(cfg) { return j::arr(); }
        let leave = j::truth(&res,"leave");
        if leave { set_aside(cfg,dir.clone(),j::int(&res,"until")); }
        n = n + 1;
        if j::truth(&res,"final") {
            let next = folders(cfg,&dirs,false);
            if next.len() == 0 && may_retry_login(cfg,&res) {
                if !wait_for_login(cfg,last_err,std::path::file_name(dir.clone())) { return j::arr(); }
                set_aside(cfg,dir.clone(),0);
                use_folder(cfg,&dirs,dir);
                return go_on(cfg);
            }
            if !leave || next.len() == 0 { return failed_for_good(cfg,&res,last_err); }
            if moved_enough(cfg) { return failed_for_good(cfg,&res,format!("{} — and this turn changed logins 20 times already",last_err)); }
            say_moved(cfg,last_err,std::path::file_name(dir),std::path::file_name(next[0].clone()));
            use_folder(cfg,&dirs,next[0].clone());
            cfg.set("moves",j::num(j::int(cfg,"moves") + 1));
            return go_on(cfg);
        }
        // Another failure is no reason to ask a login again that is known to be spent.
        if spent && !leave { break; }
        if n == order.len() && may_retry_login(cfg,&res) {
            if !wait_for_login(cfg,last_err.clone(),std::path::file_name(dir.clone())) { return j::arr(); }
            set_aside(cfg,dir,0);
            n = n - 1;
            continue;
        }
        if n < order.len() { say_moved(cfg,last_err.clone(),std::path::file_name(dir),std::path::file_name(order[n].clone())); }
    }
    if last_err != "" { return stream::provider_error(cfg,format!("claude-code failed: {}",last_err)); }
    stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory")
}

// Ask the router for a login other than those that just failed. At the start of a turn one that failed earlier is better than
// none: its limit may have been raised, or the user may have signed in again.
fn choose(cfg: &Json, excluded: &Vec<String>, first: bool) -> Json {
    let router = j::text(cfg,"router");
    let model = j::text(cfg,"model");
    let mut aside = not_now(cfg,excluded);
    let mut sel = select_account(router.clone(),model.clone(),&aside);
    if !j::truth(&sel,"ok") && first && aside.len() > excluded.len() { sel = select_account(router,model,excluded); }
    if j::truth(&sel,"ok") {
        j::put(cfg,"routed-account-id",j::text(&sel,"id"));
        j::put(cfg,"routed-config-dir",j::text(&sel,"configDir"));
        j::put(cfg,"routed-label",j::text(&sel,"label"));
    }
    sel
}

fn with_router(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let mut excluded: Vec<String> = Vec::new();
    let mut last_err = String::new();
    let mut attempt: i64 = 0;
    while attempt < 4 {
        if j::text(cfg,"routed-config-dir") == "" {
            let sel = choose(cfg,&excluded,attempt == 0 && j::int(cfg,"moves") == 0);
            if stopped(cfg) { return j::arr(); }
            if !j::truth(&sel,"ok") { return stream::provider_error(cfg,format!("claude-code failed: No Claude account is available: {}",j::text(&sel,"error"))); }
        }
        let id = j::text(cfg,"routed-account-id");
        let label = j::text(cfg,"routed-label");
        let dir = j::text(cfg,"routed-config-dir");
        if dir != "" { j::put(cfg,"claude-login-dir",dir.clone()); j::put(cfg,"claude-login-label",label.clone()); }
        let res = attempt_claude(cfg,root,msgs,total,turn,dir.clone());
        if j::truth(&res,"ok") { set_aside(cfg,id,0); return j::field(&res,"reply"); }
        if stopped(cfg) { return j::arr(); }
        let em = j::text(&res,"error");
        if em != "" { last_err = em; }
        if !j::truth(&res,"leave") {
            if j::truth(&res,"final") || last_err != "" { return failed_for_good(cfg,&res,last_err); }
            return stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory");
        }
        // This login is over for now, for the next message as well.
        if id != "" { set_aside(cfg,id.clone(),j::int(&res,"until")); if !is_excluded(&excluded,id.clone()) { excluded.push(id.clone()); } }
        j::put(cfg,"routed-account-id","");
        j::put(cfg,"routed-config-dir","");
        attempt = attempt + 1;
        if attempt == 4 && !j::truth(&res,"final") { break; }
        if moved_enough(cfg) { return failed_for_good(cfg,&res,format!("{} — and this turn changed logins 20 times already",last_err)); }
        let sel = choose(cfg,&excluded,false);
        if stopped(cfg) { return j::arr(); }
        if !j::truth(&sel,"ok") && may_retry_login(cfg,&res) {
            if !wait_for_login(cfg,last_err.clone(),label) { return j::arr(); }
            set_aside(cfg,id.clone(),0);
            j::put(cfg,"routed-account-id",id.clone());
            j::put(cfg,"routed-config-dir",dir);
            if j::truth(&res,"final") { return go_on(cfg); }
            // The same login again; it is not one more of the four.
            let mut kept: Vec<String> = Vec::new();
            let mut i: usize = 0;
            while i < excluded.len() { if excluded[i] != id { kept.push(excluded[i].clone()); } i = i + 1; }
            excluded = kept;
            attempt = attempt - 1;
            continue;
        }
        if !j::truth(&sel,"ok") { return failed_for_good(cfg,&res,format!("{} — and No Claude account is available: {}",last_err,j::text(&sel,"error"))); }
        say_moved(cfg,last_err.clone(),label,j::text(&sel,"label"));
        if j::truth(&res,"final") {
            cfg.set("moves",j::num(j::int(cfg,"moves") + 1));
            return go_on(cfg);
        }
    }
    stream::provider_error(cfg,format!("claude-code failed: {}",last_err))
}

pub fn login_target(cfg: &Json, same_prov: bool) -> Json {
    let out = j::obj();
    j::put(&out,"bin",binary());
    let raw_dirs = if same_prov { j::text(cfg,"config-dir").trim_c() } else { String::new() };
    if raw_dirs != "" {
        let parts = raw_dirs.replace(":",",").split(",");
        let mut i: usize = 0;
        while i < parts.len() {
            let dir = usap::expand_home(parts[i].trim_c());
            if dir != "" {
                j::put(&out,"dir",dir.clone());
                j::put(&out,"label",std::path::file_name(dir));
                return out;
            }
            i = i + 1;
        }
    }
    let mut dir = if same_prov { j::text(cfg,"routed-config-dir") } else { String::new() };
    let mut label = if same_prov { j::text(cfg,"routed-label") } else { String::new() };
    if same_prov && dir == "" {
        dir = j::text(cfg,"claude-login-dir");
        label = j::text(cfg,"claude-login-label");
    }
    if dir == "" {
        let env_dir = j::env("CLAUDE_CONFIG_DIR").trim_c();
        if env_dir != "" {
            dir = usap::expand_home(env_dir);
            label = std::path::file_name(dir.clone());
        }
    }
    if dir == "" {
        let router = account_router_path();
        if router != "" {
            let none: Vec<String> = Vec::new();
            let sel = select_account(router,j::text(cfg,"model"),&none);
            if j::truth(&sel,"ok") {
                dir = j::text(&sel,"configDir");
                label = j::text(&sel,"label");
            }
        }
    }
    j::put(&out,"dir",dir);
    j::put(&out,"label",label);
    out
}

pub fn after_login_ok(cfg: &Json, dir: String) {
    cfg.set("spent-logins",j::arr());
    if dir != "" && j::text(cfg,"routed-config-dir") == "" && j::text(cfg,"config-dir") == "" {
        j::put(cfg,"routed-config-dir",dir);
    }
}

pub fn claude_complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let raw_dirs = j::text(cfg,"config-dir").trim_c();
    if raw_dirs != "" { return with_folders(cfg,root,msgs,total,turn,raw_dirs); }
    j::put(cfg,"router",account_router_path());
    if j::text(cfg,"router") != "" { return with_router(cfg,root,msgs,total,turn); }

    let mut res = attempt_claude(cfg,root,msgs,total,turn,"");
    if !j::truth(&res,"ok") && !stopped(cfg) && may_retry_login(cfg,&res) {
        if !wait_for_login(cfg,j::text(&res,"error"),"") { return j::arr(); }
        if j::truth(&res,"final") { return go_on(cfg); }
        res = attempt_claude(cfg,root,msgs,total,turn,"");
    }
    if j::truth(&res,"ok") {
        return j::field(&res,"reply");
    }
    let last_err = j::text(&res,"error");
    if stopped(cfg) { return j::arr(); }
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
fn claude_limit_detection() {
    assert!(is_limit_error("You've hit your weekly limit · resets 6pm (Etc/UTC)"));
    assert!(is_limit_error("You've hit your limit · resets 3am"));
    assert!(is_limit_error("Claude AI usage limit reached|1798570800"));
    assert!(is_limit_error("Credit balance is too low"));
    assert!(!is_limit_error("API Error: 529 overloaded"));
    assert!(!is_limit_error("Prompt is too long"));
    assert!(!is_limit_error("claude printed nothing for 15 minutes and was stopped"));
}

#[test]
fn a_login_rests_until_its_own_limit_is_over() {
    let refused = j::parse_json("{\"status\":\"rejected\",\"resetsAt\":9000}");
    let fine = j::parse_json("{\"status\":\"allowed\",\"resetsAt\":9000}");
    assert_eq!(asleep_until(&refused,false,1000000), 9000000);
    assert_eq!(asleep_until(&fine,true,1000000), 9000000);
    // A short refusal while the week is fine says nothing about the week.
    assert_eq!(asleep_until(&fine,false,1000000), 1600000);
    assert_eq!(asleep_until(&j::obj(),false,1000000), 1600000);
    assert_eq!(asleep_until(&refused,false,9000000), 9060000);
}

#[test]
fn only_pieces_of_text_are_skipped_unread() {
    assert!(is_piece("{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"text\":\"x\"}}}"));
    assert!(!is_piece("{\"type\":\"stream_event\",\"event\":{\"type\":\"message_delta\",\"usage\":{\"output_tokens\":5}}}"));
    assert!(!is_piece("{\"type\":\"user\",\"message\":{\"content\":\"a stream_event in a file\"}}"));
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
