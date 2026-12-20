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

fn valid_uuid(id: String) -> bool {
    if id.len() != 36 { return false; }
    let allowed = "0123456789abcdefABCDEF-";
    let mut i: usize = 0;
    while i < 36 {
        if !allowed.contains(id.slice(i, i + 1)) { return false; }
        i = i + 1;
    }
    true
}

fn cut_text(s: String) -> String {
    if s.len() <= 262144 { return s; }
    format!("{}\n[truncated]", store::preview(s, 262144))
}

fn append_row(state: &Json, row: &Json) {
    let file = j::text(state, "file");
    if file == "" || j::truth(state, "broken") { return; }
    let mut body = String::new();
    if std::fs::is_file(file.clone()) {
        let cur = std::fs::read_to_string(file.clone());
        if cur.is_ok() { body = cur.unwrap(); }
    }
    body.push_str(j::dump(row));
    body.push_str("\n");
    if std::fs::write_atomic(file, body).is_err() {
        state.set("broken", j::flag(true));
    }
}

pub fn open_log(cfg: &Json) {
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
    j::put(&st, "id", id.clone());
    j::put(&st, "last_id", "");
    cfg.set("ui_transcript", st);

    let hdr = j::obj();
    j::put(&hdr, "type", "session");
    hdr.set("version", j::num(3));
    j::put(&hdr, "id", id);
    j::put(&hdr, "cwd", j::text(cfg, "cwd"));
    let ref_st = j::field(cfg, "ui_transcript");
    append_row(&ref_st, &hdr);
    cfg.set("ui_transcript", ref_st);
}

fn emit_message(cfg: &Json, msg: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let st = j::field(cfg, "ui_transcript");
    if j::text(&st, "file") == "" || j::truth(&st, "broken") { return; }
    msg.set("timestamp", j::num(std::time::unix_ms()));
    let row_id = hex_id();
    let row = j::obj();
    j::put(&row, "type", "message");
    j::put(&row, "id", row_id.clone());
    let prev = j::text(&st, "last_id");
    if prev != "" { j::put(&row, "parentId", prev); }
    row.set("message", j::copy(msg));
    append_row(&st, &row);
    j::put(&st, "last_id", row_id);
    cfg.set("ui_transcript", st);
}

pub fn emit_user(cfg: &Json, text: String) {
    if !cfg.has("ui_transcript") { return; }
    let msg = j::obj();
    j::put(&msg, "role", "user");
    j::put(&msg, "content", cut_text(text));
    emit_message(cfg, &msg);
}

pub fn emit_tool_call(cfg: &Json, call_id: String, name: String, input: &Json) {
    if !cfg.has("ui_transcript") { return; }
    let p = j::obj();
    j::put(&p, "type", "toolCall");
    j::put(&p, "id", call_id);
    j::put(&p, "name", name);
    p.set("arguments", j::copy(input));
    let msg = j::obj();
    j::put(&msg, "role", "assistant");
    msg.set("content", j::single(p));
    j::put(&msg, "stopReason", "tool_use");
    emit_message(cfg, &msg);
}

pub fn emit_assistant(cfg: &Json, blocks: &Json, stop_reason: String) {
    if !cfg.has("ui_transcript") { return; }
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
    if parts.len() == 0 && stop_reason == "" { return; }
    let msg = j::obj();
    j::put(&msg, "role", "assistant");
    msg.set("content", parts);
    if stop_reason != "" { j::put(&msg, "stopReason", stop_reason); }
    emit_message(cfg, &msg);
}

pub fn emit_tool_result(cfg: &Json, call_id: String, name: String, content: String, is_error: bool) {
    if !cfg.has("ui_transcript") { return; }
    let p = j::obj();
    j::put(&p, "type", "text");
    j::put(&p, "text", cut_text(content));
    let msg = j::obj();
    j::put(&msg, "role", "toolResult");
    j::put(&msg, "toolCallId", call_id);
    j::put(&msg, "toolName", name);
    msg.set("isError", j::flag(is_error));
    msg.set("content", j::single(p));
    emit_message(cfg, &msg);
}

pub fn emit_end(cfg: &Json, stop_reason: String, error_msg: String) {
    if !cfg.has("ui_transcript") { return; }
    let msg = j::obj();
    j::put(&msg, "role", "assistant");
    msg.set("content", j::arr());
    if stop_reason != "" { j::put(&msg, "stopReason", stop_reason); }
    if error_msg != "" { j::put(&msg, "errorMessage", cut_text(error_msg)); }
    emit_message(cfg, &msg);
}

#[test]
fn ui_transcript_uuid_validation() {
    assert!(valid_uuid("12345678-1234-1234-1234-123456789abc"));
    assert!(!valid_uuid("not-a-uuid"));
    assert!(!valid_uuid(""));
}
