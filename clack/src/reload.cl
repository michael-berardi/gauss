// Puts another program in the place of this one: same process id, terminal, folder and environment.
use std::io::Write;
extern "C" {
    #[axiom] #[link_name("strdup")] fn c_copy(text: &Vec<u8>) -> i64;
    #[axiom] #[link_name("free")] fn c_free(at: i64);
    #[axiom] #[link_name("execv")] fn c_execv(path: &Vec<u8>, argv: &Vec<i64>) -> i32;
}

// The text as C reads it, with a zero at its end. None when it has a zero inside: C would cut it there.
fn c_text(s: &String) -> Option<Vec<u8>> {
    let mut bytes: Vec<u8> = s.as_bytes().to_vec();
    if bytes.contains(&0u8) { return None; }
    bytes.push(0u8);
    Some(bytes)
}

/// Runs `binary` (an absolute path) in place of this program. `args` leaves out the program's own name. No shell and no PATH.
/// Comes back only when that failed, with false, and then this program goes on as before.
/// Give the terminal its usual mode and save what must be kept first: nothing of this program runs after it.
// Not `Command::exec`: when it fails it leaves SIGPIPE at its default, which would end Gauss at the next broken pipe.
pub fn replace(binary: String, args: Vec<String>) -> bool {
    if !binary.starts_with("/") { return false; }
    let mut texts: Vec<Vec<u8>> = Vec::new();
    match c_text(&binary) { Some(t) => texts.push(t), None => { return false; } }
    for a in args.iter() {
        match c_text(a) { Some(t) => texts.push(t), None => { return false; } }
    }
    let mut argv: Vec<i64> = Vec::new();
    for t in texts.iter() { argv.push(unsafe { c_copy(t) }); }
    let complete = !argv.contains(&0);
    argv.push(0);
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().flush();
    if complete { let _ = unsafe { c_execv(&texts[0],&argv) }; }
    for at in argv.iter() { unsafe { c_free(*at); } }
    false
}

// Only a running TUI creates this one-exec record. Never read instructions, a
// command or an instruction to continue work from a saved conversation.
const HANDOFF: String = "GAUSS_RELOAD_ONCE";
const FIELDS: String = "began first-provider fg_pushes fg_reminded pending_draft pending_draft_pastes pending_draft_paste_seq pending_cursor pending_input";

fn copy_fields(from: &Json, into: &Json, fields: String) {
    for key in fields.split(" ") {
        if from.has(key.clone()) { into.set(key.clone(),j::field(from,key)); }
    }
}

pub fn take_handoff(cfg: &Json) {
    let raw = j::env(HANDOFF);
    if raw == "" { return; }
    std::env::set_var(HANDOFF,"");
    let parsed = std::json::parse(raw);
    if parsed.is_err() { return; }
    let saved: Json = parsed.unwrap();
    if j::int(&saved,"pid") != store::current_pid() || !tui::is_interactive() || j::truth(cfg,"json") || cfg.has("prompt") { return; }
    let path = j::text(cfg,"resume");
    if path == "" || path != j::text(&saved,"session") { return; }
    copy_fields(&saved,cfg,FIELDS);
    if saved.get("shown").is_object() { cfg.set("reload_shown",j::field(&saved,"shown")); }
    if saved.get("input_history").is_array() {
        cfg.set("input_history",j::field(&saved,"input_history"));
        cfg.set("reload_history",j::field(&saved,"input_history"));
    }
    if saved.get("queue").is_array() {
        let st = j::obj();
        st.set("queue",j::field(&saved,"queue"));
        cfg.set("steer",st);
    }
    if saved.get("checkpoint").is_object() && store::reattach_turn(cfg,path) {
        cfg.set("checkpoint",j::field(&saved,"checkpoint"));
    }
    cfg.set("redraw",j::flag(true));
}

pub fn busy(cfg: &Json) -> bool {
    if usap::active_runs_snapshot(cfg).len() > 0 { return true; }
    // /new and /resume can leave workers updating a previous conversation.
    let dirs = j::field(cfg,"past-runs");
    let mut i: usize = 0;
    while i < dirs.len() {
        if usap::active_runs_in(cfg,j::item(&dirs,i).as_str()).len() > 0 { return true; }
        i = i + 1;
    }
    false
}

// Only the updater writes this signal. Don't exec a different binary, poll the
// network, or restart a checkout merely because some other copy got updated.
pub fn requested(cfg: &Json) -> bool {
    if j::truth(cfg,"reload_pending") { return true; }
    if !j::truth(cfg,"tui") || j::text(cfg,"session") == "" { return false; }
    let now = std::time::monotonic_ns() / 1000000000;
    if now == j::int(cfg,"reload_poll") { return false; }
    cfg.set("reload_poll",j::num(now));
    if update::replacement(cfg) == "" { return false; }
    cfg.set("reload_pending",j::flag(true));
    true
}

fn program() -> String {
    let name = std::env::args()[0].clone();
    let path = if name.contains("/") { name } else { config::on_path(name) };
    if path == "" || !store::can_run(path.clone()) { return ""; }
    let resolved = std::fs::canonicalize(path).unwrap_or("");
    resolved
}

fn is_kept_value_flag(key: String) -> bool {
    key == "--api-key" || key == "--api-key-env" || key == "--base-url" || key == "--api-base"
        || key == "--config-dir" || key == "--tool-gate" || key.starts_with("--max-") || key == "--context-window"
}

fn is_dropped_value_flag(key: String) -> bool {
    key == "--prompt" || key == "-p" || key == "-m" || key == "--model"
        || key == "--thinking" || key == "--effort" || key == "-C" || key == "--cwd"
        || key == "-r" || key == "--resume" || key == "--conversation"
        || key == "--session-id" || key == "--session" || key == "--provider"
        || key == "--output-format" || key == "--atif"
}

// Launch flags stay on their original provider. In particular a /model switch
// must not hand the next provider the first one's key or endpoint.
fn arguments_from(args: &Vec<String>, cfg: &Json, session_path: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 1;
    while i < args.len() {
        let tok = args[i].clone();
        i += 1;
        let eq = tok.find("=");
        if eq > 0 {
            let key = tok.slice(0, eq as usize);
            let val = tok.slice((eq + 1) as usize, tok.len());
            if is_kept_value_flag(key.clone()) {
                out.push(key);
                out.push(val);
            }
            continue;
        }
        if is_kept_value_flag(tok.clone()) {
            if i < args.len() {
                out.push(tok);
                out.push(args[i].clone());
                i += 1;
            }
            continue;
        }
        if is_dropped_value_flag(tok.clone()) {
            if i < args.len() { i += 1; }
            continue;
        }
        if (tok == "--print" || tok == "--auto") && i < args.len() && !args[i].starts_with("-") {
            i += 1;
        }
    }
    for k in "provider model effort cwd".split(" ") {
        out.push(format!("--{}",k)); out.push(j::text(cfg,k));
    }
    if cfg.has("atif") { out.push("--atif"); out.push(j::text(cfg,"atif")); }
    out.push("--resume"); out.push(session_path);
    out
}

fn swap(cfg: &Json, history: &Json, checkpoint: &Json) -> String {
    cfg.remove("reload_pending");
    let raw_path = j::text(cfg,"session");
    if raw_path == "" { return "Reload needs a saved session; this one is in memory only."; }
    let path = config::abs_path(raw_path);
    if !std::fs::is_file(path.clone()) || store::behind(cfg) || store::busy_elsewhere(path.clone()) { return "The session changed or is busy. Reload skipped."; }
    let bin = program();
    if bin == "" { return "Gauss is not executable. Keeping this session open."; }
    let mut probe: Vec<String> = Vec::new(); probe.push("--version");
    let check = std::process::run_timeout(bin.clone(),probe,"/",3000);
    if !check.ok || !check.stdout_str.starts_with("gauss ") { return "The new Gauss did not start. Keeping this version."; }
    let args = arguments_from(&std::env::args(),cfg,path.clone());
    let saved = j::obj();
    saved.set("pid",j::num(store::current_pid()));
    j::put(&saved,"session",path);
    copy_fields(cfg,&saved,FIELDS);
    saved.set("shown",usap::seen_results(cfg));
    if checkpoint.is_object() { saved.set("checkpoint",j::copy(checkpoint)); }
    saved.set("queue",j::field(&j::field(cfg,"steer"),"queue"));
    if j::dump(history).len() < 32768 { saved.set("input_history",j::copy(history)); }
    let record = j::dump(&saved);
    if record.len() > 96000 { return "Finish the pending input before reloading."; }
    tui_chrome::save_screen(cfg);
    let ui = j::field(cfg,"ui_transcript");
    if ui.is_object() {
        std::env::set_var("ULTRATERM_UI_TRANSCRIPT_FILE",j::text(&ui,"file"));
        std::env::set_var("ULTRATERM_UI_SESSION_ID",j::text(&ui,"id"));
    }
    std::env::set_var(HANDOFF,record);
    let raw = j::truth(cfg,"session_raw");
    if raw { std::term::raw_exit(); }
    let _ = replace(bin,args);
    if raw { cfg.set("session_raw",j::flag(std::term::raw_enter())); }
    std::env::set_var(HANDOFF,"");
    std::env::set_var("ULTRATERM_UI_TRANSCRIPT_FILE","");
    std::env::set_var("ULTRATERM_UI_SESSION_ID","");
    "Reload failed; the current Gauss is still running."
}

pub fn attempt(cfg: &Json, history: &Json) {
    cfg.set("reload_history",j::copy(history));
    let error = swap(cfg,history,&j::arr());
    tui_chrome::render_note(cfg,error,"warning");
}

pub fn between_steps(cfg: &Json, root: &Json, msgs: &Json, usage: &Json, turn: i64, calls_home: i64) {
    let st = j::field(cfg,"steer");
    if j::text(&st,"buf") != "" || j::int(&st,"pasting") != 0 || j::field(&st,"queue").len() > 0 { return; }
    let checkpoint = j::obj();
    checkpoint.set("turn",j::num(turn));
    checkpoint.set("calls_home",j::num(calls_home));
    copy_fields(cfg,&checkpoint,"started tool_calls requests");
    root.set("messages",j::copy(msgs));
    root.set("usage",j::copy(usage));
    root.set("sessionUsage",j::field(cfg,"ui"));
    store::save(j::text(cfg,"session"),root);
    store::note_saved(cfg);
    store::end_steps(cfg);
    tui_chrome::finish_burst(cfg);
    let history = if cfg.get("reload_history").is_array() { j::field(cfg,"reload_history") } else { j::arr() };
    let error = swap(cfg,&history,&checkpoint);
    store::begin_steps(cfg,root);
    tui_chrome::render_note(cfg,error,"warning");
}

#[test]
fn reload_arguments_no_phase_shift() {
    let cfg = j::parse_json("{\"provider\":\"anthropic\",\"model\":\"m1\",\"effort\":\"high\",\"cwd\":\"/work\"}");
    let mut argv: Vec<String> = Vec::new();
    for a in "gauss --json --continue --max-turns=12 --model=old --base-url http://127.0.0.1:9 -r prev --context-window 128000".split(" ") {
        argv.push(a);
    }
    let out = arguments_from(&argv, &cfg, "/abs/sessions/s1/transcript.json");
    let joined = out.join(" ");
    assert!(joined.contains("--max-turns 12"));
    assert!(joined.contains("--base-url http://127.0.0.1:9"));
    assert!(joined.contains("--context-window 128000"));
    assert!(joined.contains("--provider anthropic"));
    assert!(joined.contains("--model m1"));
    assert!(joined.contains("--resume /abs/sessions/s1/transcript.json"));
    assert!(!joined.contains("prev"));
    assert!(!joined.contains("old"));
}

#[test]
fn reload_between_steps_restores_journaling_on_failure() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-reload-steps-{}", std::time::monotonic_ns()));
    let tpath = std::path::join(std::path::join(dir.clone(), "s1"), "transcript.json");
    let cfg = j::parse_json("{\"tui\":false,\"steer\":{\"buf\":\"\",\"pasting\":0,\"queue\":[]}}");
    j::put(&cfg, "session", tpath.clone());
    let root = j::parse_json("{\"version\":1,\"turn\":1,\"messages\":[],\"todos\":[]}");
    store::save(tpath.clone(), &root);
    store::note_saved(&cfg);
    store::begin_steps(&cfg, &root);
    assert!(cfg.has("steps_head"));
    // Force swap() to fail without exec by marking session busy/changed or using non-existent session after save:
    // Actually in `clack test`, `program()` returns test binary which does not print "gauss " on --version, so swap() fails cleanly!
    between_steps(&cfg, &root, &j::arr(), &j::obj(), 1, 0);
    assert!(cfg.has("steps_head"));
    let _ = std::fs::remove_dir_all(dir);
}
