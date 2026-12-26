// Optional publisher for the harness-neutral UI transcript contract (ultraterm.transcript/1).
// Active only when ULTRATERM_UI_TRANSCRIPT_FILE + ULTRATERM_UI_SESSION_ID are exported.
// Scrubs UI env vars before any child bash tool runs so tools never inherit them.

fn hex_id() -> String {
    let digits = "0123456789abcdef";
    let mut v = std::time::monotonic_ns();
    if v < 0 { v = 0 - v; }
    let mut out = String::new();
    let mut k: i64 = 0;
    while k < 12 {
        let idx = (v % 16) as usize;
        out.push_str(digits.slice(idx, idx + 1));
        v = v / 16;
        k = k + 1;
    }
    out
}

pub fn valid_uuid(id: String) -> bool {
    if id.len() != 36 { return false; }
    let bytes = id.as_bytes();
    let mut i: usize = 0;
    while i < 36 {
        let b = bytes[i];
        if i == 8 || i == 13 || i == 18 || i == 23 {
            if b != 45 { return false; }
        } else if !((b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102)) { return false; }
        i = i + 1;
    }
    true
}

fn cut_text(s: String) -> String {
    if s.len() <= 262144 { return s; }
    format!("{}\n[truncated]", store::preview(s, 262144))
}

// The file stays open. When another conversation takes its name, late lines of this one go to the file that is gone.
fn append_row(state: &Json, line: String) {
    if j::truth(state, "broken") || !state.has("fd") { return; }
    if !store::add_line(j::int(state, "fd"), line) { state.set("broken", j::flag(true)); }
}

fn let_go(state: &Json) {
    if state.has("fd") { std::net::close(j::int(state, "fd")); state.remove("fd"); }
}

fn hold(state: &Json) -> bool {
    let_go(state);
    let fd = store::open_end(j::text(state, "file"));
    if fd < 0 { return false; }
    state.set("fd", j::num(fd));
    true
}

pub fn open_log(cfg: &Json, msgs: &Json) {
    let file = j::env("ULTRATERM_UI_TRANSCRIPT_FILE");
    let id = j::env("ULTRATERM_UI_SESSION_ID");
    // Always scrub UI transcript env vars so child bash commands never inherit them.
    std::env::set_var("ULTRATERM_UI_TRANSCRIPT_FILE", "");
    std::env::set_var("ULTRATERM_UI_SESSION_ID", "");
    std::env::set_var("ULTRATERM_MAIN_SCREEN", "");
    if file == "" || id == "" || !file.starts_with("/") || !file.ends_with(".jsonl") || !valid_uuid(id.clone()) {
        return;
    }
    let dir = std::path::parent(file.clone());
    if !std::fs::is_dir(dir.clone()) {
        if std::fs::create_dir_all(dir).is_err() { return; }
    }
    let st = j::obj();
    j::put(&st, "file", file.clone());
    j::put(&st, "id", id);
    j::put(&st, "last_id", "");
    cfg.set("ui_transcript", st);
    if !same_chat(cfg, file) { start_over(cfg, msgs); }
}

// The saved conversation this terminal shows. A terminal that is opened again finds it here.
fn conversation(cfg: &Json) -> String {
    let path = j::text(cfg, "session");
    if std::path::file_name(path.clone()) != "transcript.json" { return ""; }
    let id = std::path::file_name(std::path::parent(path));
    if config::is_valid_session_id(id.clone()) { id } else { "" }
}

// The first line of a terminal file names this terminal and this conversation.
fn is_ours(cfg: &Json, st: &Json, line: String) -> bool {
    let head = std::json::parse(line);
    if head.is_err() { return false; }
    let known: Json = head.unwrap();
    j::text(&known, "conversationId") == conversation(cfg) && j::text(&known, "id") == j::text(st, "id")
}

// A conversation at a path of its own has no name, so its first line carries a mark that no other one has.
fn still_ours(cfg: &Json, st: &Json, line: String) -> bool {
    if conversation(cfg) == "" { line == j::text(st, "head") } else { is_ours(cfg, st, line) }
}

// The saved conversation has changed, so its terminal file is written again. One that another conversation took stays as it is.
pub fn refresh(cfg: &Json, msgs: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let st = j::field(cfg, "ui_transcript");
    let raw = std::fs::read_to_string(j::text(&st, "file"));
    if raw.is_ok() && still_ours(cfg, &st, raw.unwrap().split("\n")[0].clone()) { start_over(cfg, msgs); return; }
    let_go(&st);
    st.set("broken", j::flag(true));
    cfg.set("ui_transcript", st);
}

// A terminal that reopens with the same conversation goes on in the same file.
fn same_chat(cfg: &Json, file: String) -> bool {
    let chat = conversation(cfg);
    let st = j::field(cfg, "ui_transcript");
    // Opened before it is read: when another file takes the name in between, no line of this conversation goes there.
    if chat == "" || !std::fs::is_file(file.clone()) || !hold(&st) { return false; }
    cfg.set("ui_transcript", j::copy(&st));
    let raw = std::fs::read_to_string(file.clone());
    if raw.is_err() { return false; }
    let body = raw.unwrap();
    let rows = body.split("\n");
    if !is_ours(cfg, &st, rows[0].clone()) { return false; }
    // A crash can leave half a line at the end. Then the file is written again from the conversation.
    if !body.ends_with("\n") { return false; }
    let mut cut = false;
    if rows.len() > 2 {
        let last = std::json::parse(rows[rows.len() - 2].clone());
        if last.is_err() { return false; }
        let row: Json = last.unwrap();
        let shown = j::text(&row, "type") == "message";
        j::put(&st, "last_id", if shown { j::text(&row, "id") } else { String::new() });
        // Nothing ended the last turn, so it was cut off and is not running any more.
        cut = shown && j::text(&j::field(&row, "message"), "stopReason") == "";
    }
    cfg.set("ui_transcript", st);
    if cut && !cfg.has("checkpoint") && !store::busy_elsewhere(j::text(cfg, "session")) { emit_end(cfg, "aborted", ""); }
    true
}

// Another conversation takes the terminal: its file is replaced as a whole and starts with the messages it already has.
pub fn start_over(cfg: &Json, msgs: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let st = j::field(cfg, "ui_transcript");
    let head = j::obj();
    j::put(&head, "type", "session");
    head.set("version", j::num(3));
    j::put(&head, "id", j::text(&st, "id"));
    j::put(&head, "cwd", j::text(cfg, "cwd"));
    let chat = conversation(cfg);
    if chat != "" { j::put(&head, "conversationId", chat); } else { j::put(&head, "mark", format!("{}-{}", store::current_pid(), hex_id())); }
    j::put(&st, "head", j::dump(&head));
    j::put(&st, "last_id", "");
    st.remove("broken");
    let_go(&st);
    let mut body = format!("{}\n", j::dump(&head));
    let mut i: usize = 0;
    let mut ended = true;
    while i < msgs.len() {
        let msg = j::item(msgs, i);
        let role = j::text(&msg, "role");
        let blocks = j::blocks(&msg);
        // Only replies carry a time; a message before one gets that of the reply.
        let mut at: i64 = 0;
        let mut n = i;
        while at == 0 && n < msgs.len() { at = j::int(&j::item(msgs, n), "timestamp"); n = n + 1; }
        if role == "assistant" {
            let said = assistant_msg(&blocks);
            if j::field(&said, "content").len() > 0 { body.push_str(message_line(&st, &said, at)); }
            ended = !has_call(&blocks);
            if ended { body.push_str(message_line(&st, &end_msg("stop", ""), at)); }
        } else if role == "tool" {
            ended = false;
            body.push_str(message_line(&st, &result_msg(j::text(&msg, "tool_use_id"), j::text(&msg, "name"), j::plain(&blocks), j::truth(&msg, "is_error")), at));
        } else if role == "user" && !j::truth(&msg, "interrupted") {
            let said = j::plain(&blocks);
            // Gauss wrote that one, not the user.
            if said != "" && !store::reminder(said.clone()) { body.push_str(message_line(&st, &user_msg(said), at)); ended = false; }
        }
        i = i + 1;
    }
    // A turn that was cut off is not running any more.
    if !ended { body.push_str(message_line(&st, &end_msg("aborted", ""), 0)); }
    if !store::replace_file(j::text(&st, "file"), body) || !hold(&st) { st.set("broken", j::flag(true)); }
    cfg.set("ui_transcript", st);
}

fn has_call(blocks: &Json) -> bool {
    let mut i: usize = 0;
    while i < blocks.len() {
        if j::text(&j::item(blocks, i), "type") == "tool_use" { return true; }
        i = i + 1;
    }
    false
}

fn message_line(st: &Json, msg: &Json, at: i64) -> String {
    msg.set("timestamp", j::num(if at > 0 { at } else { std::time::unix_ms() }));
    let row_id = hex_id();
    let row = j::obj();
    j::put(&row, "type", "message");
    j::put(&row, "id", row_id.clone());
    let prev = j::text(st, "last_id");
    if prev != "" { j::put(&row, "parentId", prev); }
    row.set("message", j::copy(msg));
    j::put(st, "last_id", row_id);
    format!("{}\n", j::dump(&row))
}

fn emit_message(cfg: &Json, msg: &Json) {
    let st = j::field(cfg, "ui_transcript");
    if j::text(&st, "file") == "" || j::truth(&st, "broken") { return; }
    append_row(&st, message_line(&st, msg, 0));
    cfg.set("ui_transcript", st);
}

fn user_msg(text: String) -> Json { j::message("user", j::strval(cut_text(text))) }

pub fn emit_user(cfg: &Json, text: String) {
    if cfg.has("ui_transcript") { emit_message(cfg, &user_msg(text)); }
}

pub fn emit_tool_call(cfg: &Json, call_id: String, name: String, input: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let call = j::obj();
    j::put(&call, "type", "tool_use");
    j::put(&call, "id", call_id);
    j::put(&call, "name", name);
    call.set("input", j::copy(input));
    emit_assistant(cfg, &j::single(call));
}

fn assistant_msg(blocks: &Json) -> Json {
    let parts = j::arr();
    let mut i: usize = 0;
    while i < blocks.len() {
        let b = j::item(blocks, i);
        let kind = j::text(&b, "type");
        if kind == "text" {
            let txt = j::text(&b, "text");
            if txt != "" {
                let p = j::obj();
                j::put(&p, "type", "text");
                j::put(&p, "text", cut_text(txt));
                parts.push(p);
            }
        } else if kind == "tool_use" {
            let p = j::obj();
            j::put(&p, "type", "toolCall");
            j::put(&p, "id", j::text(&b, "id"));
            j::put(&p, "name", j::text(&b, "name"));
            p.set("arguments", j::field(&b, "input"));
            parts.push(p);
        }
        i = i + 1;
    }
    j::message("assistant", parts)
}

// UltraTerm takes a turn for finished at a row with "stop", so a reply that may go on carries no reason.
pub fn emit_assistant(cfg: &Json, blocks: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let msg = assistant_msg(blocks);
    if j::field(&msg, "content").len() > 0 { emit_message(cfg, &msg); }
}

fn result_msg(call_id: String, name: String, content: String, is_error: bool) -> Json {
    let msg = j::message("toolResult", j::single(j::block(cut_text(content))));
    j::put(&msg, "toolCallId", call_id);
    j::put(&msg, "toolName", name);
    msg.set("isError", j::flag(is_error));
    msg
}

pub fn emit_tool_result(cfg: &Json, call_id: String, name: String, content: String, is_error: bool) {
    if cfg.has("ui_transcript") { emit_message(cfg, &result_msg(call_id, name, content, is_error)); }
}

// How the turn ended: "stop", "error" or "aborted".
fn end_msg(reason: String, error_msg: String) -> Json {
    let msg = j::message("assistant", j::arr());
    j::put(&msg, "stopReason", reason);
    if error_msg != "" { j::put(&msg, "errorMessage", cut_text(error_msg)); }
    msg
}

pub fn emit_end(cfg: &Json, reason: String, error_msg: String) {
    if cfg.has("ui_transcript") { emit_message(cfg, &end_msg(reason, error_msg)); }
}

#[test]
fn ui_transcript_uuid_validation() {
    assert!(valid_uuid("12345678-1234-1234-1234-123456789abc"));
    assert!(!valid_uuid("not-a-uuid"));
    assert!(!valid_uuid(""));
}
