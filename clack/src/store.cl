// On disk we use Gauss's provider-neutral message format (version 1).
// Never split a contiguous assistant/tool group, even when several commands ran at once.
use crate::j::Blank;
extern "C" {
    #[axiom] fn getpid() -> i32;
    #[axiom] fn wmemcpy(to: &Address, from: &String, wide: usize) -> i64;
    #[axiom] fn open(path: i64, flags: i32) -> i32;
    #[axiom] fn fsync(fd: i32) -> i32;
    #[axiom] fn flock(fd: i32, op: i32) -> i32;
    #[axiom] fn mkdir(path: i64, mode: i32) -> i32;
    #[axiom] fn creat(path: i64, mode: i32) -> i32;
    #[axiom] fn access(path: i64, mode: i32) -> i32;
    #[axiom] fn isatty(fd: i32) -> i32;
    #[axiom] fn writev(fd: i32, from: &String, parts: i32) -> i64;
}
// A String starts with the address of its text and its length, as writev(2) takes them.
struct Address { at: i64 }

fn address(s: &String) -> i64 {
    let a = Address { at: 0 };
    let _ = unsafe { wmemcpy(&a,s,2) };
    a.at
}

// Opens what is there already. No command that Gauss starts gets the open file.
fn open_file(path: String, flags: i32) -> i64 {
    let own: i32 = if std::fs::is_dir("/proc/self") { 524288 } else { 16777216 };
    unsafe { open(address(&path),flags + own) as i64 }
}

// Opens a file to add lines at its end, and keeps to that very file: when another one takes the name, the lines do not go there.
pub fn open_end(path: String) -> i64 {
    // Write only and append; on macOS not through a link either.
    open_file(path,if std::fs::is_dir("/proc/self") { 1025 } else { 265 })
}

pub fn add_line(fd: i64, line: String) -> bool {
    fd >= 0 && unsafe { writev(fd as i32,&line,1) } == line.len() as i64
}

// Hands a written file to the disk, so that it outlives a power cut.
pub fn flush_file(path: String) -> bool {
    let fd = open_file(path,0);
    if fd < 0 { return false; }
    let done = unsafe { fsync(fd as i32) } == 0;
    std::net::close(fd);
    done
}

fn fresh_name(path: String) -> String { format!("{}.{}.new",path,current_pid()) }

// Writes the new text beside the file and gives it the name when it is on disk.
fn fill(path: String, body: String) -> bool {
    let fresh = fresh_name(path.clone());
    if std::fs::append_str(fresh.clone(),body).is_ok() && flush_file(fresh.clone()) && std::fs::rename(fresh.clone(),path).is_ok() { return true; }
    let _ = std::fs::remove_file(fresh);
    false
}

// Replaces a file as a whole. The new text is on disk before it takes the name: a power cut leaves the old file or the new one,
// never an empty one.
pub fn replace_file(path: String, body: String) -> bool {
    let _ = std::fs::remove_file(fresh_name(path.clone()));
    fill(path,body)
}

// Makes a folder that only its owner may look into, and the ones above it that are missing.
pub fn private_folder(dir: String) -> bool {
    if dir == "" || std::fs::is_dir(dir.clone()) { return true; }
    let above = std::path::parent(dir.clone());
    if above != dir && !private_folder(above) { return false; }
    let made = unsafe { mkdir(address(&dir),448) } == 0;
    made || std::fs::is_dir(dir)
}

// The same as `replace_file` for a file that only its owner may read. One that is a link stays a link.
pub fn replace_private(path: String, body: String) -> bool {
    let place = if std::fs::exists(path.clone()) { std::fs::canonicalize(path) } else { path };
    if !private_folder(std::path::parent(place.clone())) { return false; }
    let fresh = fresh_name(place.clone());
    let _ = std::fs::remove_file(fresh.clone());
    let fd = unsafe { creat(address(&fresh),384) } as i64;
    if fd < 0 { return false; }
    std::net::close(fd);
    fill(place,body)
}

pub fn can_run(path: String) -> bool { std::fs::is_file(path.clone()) && unsafe { access(address(&path),1) } == 0 }

pub fn current_pid() -> i64 {
    let p = unsafe { getpid() };
    p as i64
}

fn load_inner(path: String, reconcile: bool) -> Json {
    if path == "" || !std::fs::exists(path.clone()) {
        return j::parse_json("{\"version\":1,\"messages\":[],\"todos\":[]}");
    }
    let data = std::fs::read_to_string(path.clone());
    if data.is_err() { j::fatal(format!("cannot read {}",path)); }
    let parsed = std::json::parse(data.unwrap());
    if parsed.is_err() { j::fatal(format!("invalid transcript: {}",path)); }
    let root: Json = parsed.unwrap();
    if !root.get("messages").is_array() { j::fatal("transcript must have a messages array"); }
    if !root.has("todos") { root.set("todos",j::arr()); }
    if !root.get("todos").is_array() { j::fatal("invalid todos array"); }
    if reconcile && is_dedicated_session_transcript(path.clone()) {
        let _ = reconcile_meta(std::path::join(std::path::parent(path),"meta.json"),Some(&root));
    }
    root.set("version",j::num(1));
    root
}

pub fn load(path: String) -> Json { load_inner(path,true) }

pub fn load_readonly(path: String) -> Json { load_inner(path,false) }

pub fn save(path: String, root: &Json) {
    if path == "" { return; }
    root.set("version",j::num(1));
    let dir = std::path::parent(path.clone());
    if std::fs::create_dir_all(dir).is_err() || !replace_file(path.clone(),j::dump(root)) {
        j::fatal(format!("cannot write {}",path));
    }
}

// Length and end of the saved conversation. The end holds the turn and the usage, so another turn never leaves both the same.
fn saved_look(cfg: &Json) -> String {
    let raw = std::fs::read_to_string(j::text(cfg,"session"));
    if raw.is_err() { return ""; }
    let body = raw.unwrap();
    format!("{} {}",body.len(),tail_preview(body.clone(),600))
}

// This Gauss holds what is saved now.
pub fn note_saved(cfg: &Json) { j::put(cfg,"seen",saved_look(cfg)); }

pub fn changed_by_another(cfg: &Json) -> bool {
    let seen = j::text(cfg,"seen");
    seen == "" || seen != saved_look(cfg)
}

// What was read of the conversation is not all there is of it.
pub fn behind(cfg: &Json) -> bool {
    let path = j::text(cfg,"session");
    path != "" && std::fs::is_file(path) && (has_steps(cfg) || changed_by_another(cfg))
}

fn is_dedicated_session_transcript(path: String) -> bool {
    if path == "" { return false; }
    if std::path::file_name(path.clone()) != "transcript.json" { return false; }
    let dir = std::path::parent(path);
    let sid = std::path::file_name(dir);
    config::is_valid_session_id(sid)
}

// Seconds in the elapsed time ps prints: [[days-]hours:]minutes:seconds. -1 when it is something else.
fn ps_seconds(shown: String) -> i64 {
    let mut days: i64 = 0;
    let mut clock = shown;
    if clock.contains("-") {
        let parts = clock.split("-");
        days = parts[0].parse_i64().unwrap_or(-1);
        clock = parts[1].clone();
    }
    let parts = clock.split(":");
    if days < 0 || days > 100000 || parts.len() < 2 || parts.len() > 3 { return -1; }
    let mut total = days;
    let mut i: usize = 0;
    if parts.len() == 2 { total = total * 24; }
    while i < parts.len() {
        let n = parts[i].parse_i64().unwrap_or(-1);
        if n < 0 || n > 59 { return -1; }
        total = total * (if i == 0 && parts.len() == 3 { 24 } else { 60 }) + n;
        i = i + 1;
    }
    total
}

// Is this process another Gauss that is still running, and the one that left its number at that time (0: not known)? After a
// restart the number may belong to any program, also to the Gauss of another terminal: that one started later.
fn exe_base(path: String) -> String {
    let p = path.trim_c();
    let parts = p.split("/");
    if parts.len() == 0 { return String::new(); }
    parts[parts.len() - 1].clone().to_lowercase()
}

pub fn other_gauss(pid: i64, since_ms: i64) -> bool {
    if pid == current_pid() || !signals::pid_alive(pid) { return false; }
    // Use the time before asking ps so a slow answer cannot make it look newer.
    let now = std::time::unix_ms();
    let mut args = "-o etime= -o stat= -o comm= -p".split(" ");
    args.push(format!("{}",pid));
    let r = std::process::run_timeout(if std::fs::is_file("/bin/ps") { "/bin/ps" } else { "/usr/bin/ps" },args,"/",2000);
    if r.code != 0 { return signals::pid_alive(pid); }
    let shown = j::trimmed(r.stdout);
    let first = shown.split(" ")[0].clone();
    let after1 = shown.slice(first.len(),shown.len()).trim_c();
    let stat = after1.split(" ")[0].clone();
    let comm = after1.slice(stat.len(),after1.len()).trim_c();
    // Ended, and only its parent has not noticed yet.
    if stat.starts_with("Z") { return false; }
    // When a timestamp is present, start-time comparison handles renamed binaries; only legacy timestamp-less records check the executable name.
    if since_ms <= 0 {
        let base = exe_base(comm);
        let mine = exe_base(shell::binary());
        if base != "" && !base.contains("gauss") && (mine == "" || base != mine) { return false; }
    }
    let age = ps_seconds(first);
    age < 0 || since_ms <= 0 || now - age * 1000 <= since_ms + 5000
}

fn active_other_owner(meta_path: String, my_pid: i64) -> bool {
    if !std::fs::is_file(meta_path.clone()) { return false; }
    let raw = std::fs::read_to_string(meta_path);
    if raw.is_err() { return false; }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return false; }
    let existing: Json = parsed.unwrap();
    if j::text(&existing,"turnState") != "running" { return false; }
    let other_pid = j::int(&existing,"pid");
    other_pid != my_pid && other_gauss(other_pid,j::int(&existing,"updatedAtMs"))
}

// A Gauss that was killed or crashed leaves its turn "running" for good. The time stays, so the order of sessions does too.
pub fn reconcile_dead_meta(meta_path: String) -> bool { reconcile_meta(meta_path,None) }

fn reconcile_meta(meta_path: String, loaded: Option<&Json>) -> bool {
    let raw = std::fs::read_to_string(meta_path.clone());
    if raw.is_err() { return false; }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return false; }
    let meta: Json = parsed.unwrap();
    // A transcript may have been restored independently of its metadata. Repair idle usage
    // in place, without changing session ordering, ownership, or any interrupted turn.
    let state = j::text(&meta,"turnState");
    if state == "idle" {
        if let Some(root) = loaded {
            if root.has("sessionUsage") {
                let ui = saved_usage(root);
                let previous = j::field(&meta,"usage");
                if j::int(&meta,"lastContextTokens") != j::int(&ui,"contextTokens") || j::int(&previous,"cacheRead") != j::int(&ui,"cacheRead")
                    || j::int(&previous,"input") != j::int(&ui,"input") || j::int(&previous,"output") != j::int(&ui,"output")
                    || j::int(&previous,"cacheWrite") != j::int(&ui,"cacheWrite") || j::decimal(&previous,"costUsd") != j::decimal(&ui,"costUsd") {
                    meta_usage(&meta,&ui);
                    return std::fs::write_atomic(meta_path,j::dump(&meta)).is_ok();
                }
            }
        }
        return false;
    }
    if state != "running" { return false; }
    let pid = j::int(&meta,"pid");
    if pid <= 0 || pid == current_pid() || other_gauss(pid,j::int(&meta,"updatedAtMs")) { return false; }
    j::put(&meta,"turnState","aborted");
    if j::text(&meta,"errorMessage") == "" { j::put(&meta,"errorMessage","process exited unexpectedly"); }
    j::put(&meta,"abortReason","process exited unexpectedly");
    std::fs::write_atomic(meta_path,j::dump(&meta)).is_ok()
}

// What this Gauss leaves behind when a signal ends it in the middle of something that cannot be stopped.
pub fn abandon(session: String, reason: String) {
    if session == "" { return; }
    if is_dedicated_session_transcript(session.clone()) {
        let path = std::path::join(std::path::parent(session.clone()),"meta.json");
        let parsed = std::json::parse(std::fs::read_to_string(path.clone()).unwrap_or(""));
        if parsed.is_ok() {
            let meta: Json = parsed.unwrap();
            if j::text(&meta,"turnState") == "running" && j::int(&meta,"pid") == current_pid() {
                j::put(&meta,"turnState","aborted");
                j::put(&meta,"abortReason",reason);
                let _ = std::fs::write_atomic(path,j::dump(&meta));
            }
        }
    }
    let lock = lock_path_for(session);
    if number_in(lock.clone(),"pid") == current_pid() { let _ = std::fs::remove_dir_all(lock); }
}

// Takes away the turn lock of a Gauss that has gone. Any Gauss takes such a lock over by itself; this is for a session nobody
// opens again. It is taken over the same way first, so one that another Gauss puts there meanwhile is kept.
pub fn clear_dead_lock(session: String) -> bool {
    let lock = lock_path_for(session);
    if lock == "" || !std::fs::is_dir(lock.clone()) || number_in(lock.clone(),"pid") == current_pid() || lock_holder(lock.clone()) > 0 { return false; }
    let held = lock_guard(std::path::parent(lock.clone()));
    let gone = std::fs::is_dir(lock.clone()) && take_lock(lock.clone(),held >= 0) && std::fs::remove_dir_all(lock).is_ok();
    unguard(held);
    gone
}

/// Everything a dead Gauss left marked as running in one session: the turn, its lock and the runs of its workers.
pub fn reconcile_dead_session(session: String) {
    let _ = reconcile_dead_meta(std::path::join(std::path::parent(session.clone()),"meta.json"));
    let _ = clear_dead_lock(session.clone());
    usap::reconcile_dead_runs(format!("{}.usap",session));
}

fn preserve_existing_aborted(meta_path: String, turn_state: String, cfg: &Json) -> bool {
    if turn_state != "idle" || j::text(cfg,"turn_lock_path") != "" || j::truth(cfg,"meta_force") { return false; }
    if !std::fs::is_file(meta_path.clone()) { return false; }
    let raw = std::fs::read_to_string(meta_path);
    if raw.is_err() { return false; }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return false; }
    let existing: Json = parsed.unwrap();
    let st = j::text(&existing,"turnState");
    st == "aborted" || st == "error" || st == "max_turns"
}

pub fn write_meta_state(cfg: &Json, root: &Json, turn_state: String, err_msg: String) {
    let path = j::text(cfg,"session");
    if !is_dedicated_session_transcript(path.clone()) { return; }
    let dir = std::path::parent(path.clone());
    let sid = std::path::file_name(dir.clone());
    if std::fs::create_dir_all(dir.clone()).is_err() { return; }
    let my_pid = unsafe { getpid() } as i64;
    let meta_path = std::path::join(dir,"meta.json");
    if active_other_owner(meta_path.clone(),my_pid) { return; }
    let _ = reconcile_dead_meta(meta_path.clone());
    if preserve_existing_aborted(meta_path.clone(),turn_state.clone(),cfg) { return; }
    let meta = j::obj();
    j::put(&meta,"sessionId",sid);
    meta.set("pid",j::num(my_pid));
    j::put(&meta,"cwd",j::text(cfg,"cwd"));
    j::put(&meta,"provider",j::text(cfg,"provider"));
    j::put(&meta,"model",j::text(cfg,"model"));
    j::put(&meta,"effort",j::text(cfg,"effort"));
    j::put(&meta,"turnState",turn_state.clone());
    if turn_state == "aborted" && j::text(cfg,"abort_reason") != "" { j::put(&meta,"abortReason",j::text(cfg,"abort_reason")); }
    if err_msg != "" { j::put(&meta,"errorMessage",err_msg); }
    meta.set("updatedAtMs",j::num(std::time::unix_ms()));
    meta_usage(&meta,&j::field(cfg,"ui"));
    meta.set("todos",j::field(root,"todos"));
    let _ = std::fs::write_atomic(meta_path,j::dump(&meta));
}

fn meta_usage(meta: &Json, ui: &Json) {
    let usage = j::obj();
    let inp = j::int(&ui,"input");
    let cr = j::int(&ui,"cacheRead");
    let cw = j::int(&ui,"cacheWrite");
    let out_tok = j::int(&ui,"output");
    usage.set("input",j::num(inp));
    usage.set("cacheRead",j::num(cr));
    usage.set("cacheWrite",j::num(cw));
    usage.set("output",j::num(out_tok));
    let usd = j::decimal(&ui,"costUsd");
    usage.set("costUsd",std::Json::float(usd));
    meta.set("usage",usage);
    let ctx = j::int(&ui,"contextTokens");
    meta.set("lastContextTokens",j::num(ctx));
    let prompt_tok = inp + cr + cw;
    let cached_pct = if prompt_tok > 0 && (cr + cw) > 0 { (cr * 100) / prompt_tok } else { 0 };
    meta.set("lastCachedPct",j::num(cached_pct));
}


// One turn at a time works on a conversation: mkdir(2) makes the lock, and the holder leaves its number and the time in it.
fn lock_path_for(session_path: String) -> String {
    if session_path == "" { return ""; }
    if is_dedicated_session_transcript(session_path.clone()) {
        return std::path::join(std::path::parent(session_path), ".turn.lock");
    }
    format!("{}.turn.lock", session_path)
}

fn number_in(lpath: String, name: String) -> i64 {
    let raw = std::fs::read_to_string(std::path::join(lpath, name));
    if raw.is_err() { return 0; }
    raw.unwrap().trim_c().parse_i64().unwrap_or(0)
}

// Who holds the lock: the number of a running Gauss, or 0 when it is free or its holder is gone. A new holder needs a moment to
// write its number. When none comes, a power cut emptied the file.
fn lock_holder(lpath: String) -> i64 {
    let mut waited: i64 = 0;
    while std::fs::is_dir(lpath.clone()) {
        let pid = number_in(lpath.clone(), "pid");
        if pid > 0 { return if other_gauss(pid, number_in(lpath.clone(), "at")) { pid } else { 0 }; }
        if waited >= 1000 { return 0; }
        std::time::sleep_ms(25);
        waited = waited + 25;
    }
    0
}

// Another Gauss works on this conversation right now.
pub fn busy_elsewhere(session: String) -> bool {
    let lpath = lock_path_for(session);
    lpath != "" && lock_holder(lpath) > 0
}

// One Gauss at a time looks at a turn lock and takes it. The system lets go of this guard when its holder ends, however that
// happens. A network drive may have no such guard; then the one of /tmp serves, since process numbers mean this computer only.
fn lock_guard(dir: String) -> i64 {
    let mut places: Vec<String> = Vec::new();
    places.push(dir);
    places.push("/tmp");
    let mut i: usize = 0;
    while i < places.len() {
        let fd = open_file(places[i].clone(),0);
        // Letting go of what is not held fails only where there are no such locks. A signal can end the wait early.
        let mut tries: i64 = if fd >= 0 && unsafe { flock(fd as i32,8) } == 0 { 10000 } else { 0 };
        while tries > 0 {
            if unsafe { flock(fd as i32,2) } == 0 { return fd; }
            std::time::sleep_ms(1);
            tries = tries - 1;
        }
        if fd >= 0 { std::net::close(fd); }
        i = i + 1;
    }
    -1
}

/// A person sees what is printed and can answer it.
pub fn at_a_terminal() -> bool { unsafe { isatty(0) == 1 && isatty(1) == 1 && isatty(2) == 1 } }

// Keep the previous lock until its replacement is held. The system releases the new one at exit or reload.
pub fn hold_session(path: String, existing: bool) -> bool {
    let mut fd: i64 = -1;
    if is_dedicated_session_transcript(path.clone()) {
        let dir = std::path::parent(path.clone());
        if !existing && !private_folder(dir.clone()) { return false; }
        fd = gc::open_session(dir,path,existing);
        if fd == -1 { return false; }
        if fd == -2 { fd = -1; }
    }
    let last = gc::held(fd);
    if last >= 0 { std::net::close(last); }
    true
}

// The lock of a file or folder that nobody else has, or -1. It never waits.
pub fn try_lock(path: String) -> i64 {
    let fd = open_file(path,0);
    if fd < 0 { return -1; }
    if unsafe { flock(fd as i32,6) } == 0 { return fd; }
    std::net::close(fd);
    -1
}

// Checked while holding .open exclusively: a live turn or the last writer may predate session locks.
pub fn in_use(dir: String) -> bool {
    let lock = std::path::join(dir.clone(),".turn.lock");
    let holder = number_in(lock.clone(),"pid");
    if holder > 0 && (holder == current_pid() || other_gauss(holder,number_in(lock,"at"))) { return true; }
    let raw = std::fs::read_to_string(std::path::join(dir,"meta.json"));
    if raw.is_err() { return false; }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return false; }
    let meta: Json = parsed.unwrap();
    let pid = j::int(&meta,"pid");
    pid == current_pid() || other_gauss(pid,j::int(&meta,"updatedAtMs"))
}

fn unguard(fd: i64) {
    if fd < 0 { return; }
    let _ = unsafe { flock(fd as i32,8) };
    std::net::close(fd);
}

pub fn make_lock(lpath: String) -> bool {
    let made = unsafe { mkdir(address(&lpath),448) };
    made == 0
}

// OS-managed exclusive flock on a directory (or lock file); kernel releases automatically on exit/crash.
// Returns fd >= 0 on success, or -1 on failure (never falls back to another path).
pub fn lock_dir(dir: String) -> i64 {
    let fd = open_file(dir, 0);
    if fd < 0 { return -1; }
    let mut tries: i64 = 5000;
    while tries > 0 {
        if unsafe { flock(fd as i32, 6) } == 0 { return fd; }
        std::time::sleep_ms(1);
        tries = tries - 1;
    }
    std::net::close(fd);
    -1
}

pub fn unlock_dir(fd: i64) {
    if fd < 0 { return; }
    let _ = unsafe { flock(fd as i32, 8) };
    std::net::close(fd);
}

// Gauss before 2.1.22 does not ask for the guard, so the folder can be another one at any moment. It is never moved or removed
// here: a claim goes into it first, and becomes the holder's number only if it is still there after the look at who holds it.
fn take_lock(lpath: String, guarded: bool) -> bool {
    let mine = format!("{}",current_pid());
    let pid = std::path::join(lpath.clone(),"pid");
    let at = std::path::join(lpath.clone(),"at");
    let claim = std::path::join(lpath.clone(),"claim");
    let mut tries: i64 = 0;
    while tries < 5 {
        tries = tries + 1;
        if make_lock(lpath.clone()) {
            let _ = std::fs::write_atomic(at,format!("{}",std::time::unix_ms()));
            let _ = std::fs::write_atomic(pid,mine);
            return true;
        }
        // With no guard at all, a claim beside a running holder could be taken for that of another one.
        if !guarded && lock_holder(lpath.clone()) > 0 { return false; }
        if std::fs::write_atomic(claim.clone(),mine.clone()).is_err() { continue; }
        if lock_holder(lpath.clone()) > 0 { let _ = std::fs::remove_file(claim); return false; }
        let _ = std::fs::write_atomic(at.clone(),format!("{}",std::time::unix_ms()));
        if std::fs::rename(claim.clone(),pid.clone()).is_err() { continue; }
        // An older Gauss that found the same dead lock a moment earlier removes it now.
        std::time::sleep_ms(50);
        if number_in(lpath.clone(),"pid") == current_pid() { return true; }
    }
    false
}

pub fn acquire_turn_lock(cfg: &Json) -> bool {
    let lpath = lock_path_for(j::text(cfg,"session"));
    if lpath == "" { return true; }
    let dir = std::path::parent(lpath.clone());
    if j::text(cfg,"turn_lock_path") == lpath || std::fs::create_dir_all(dir.clone()).is_err() { return false; }
    let held = lock_guard(dir);
    let got = take_lock(lpath.clone(),held >= 0);
    if got { j::put(cfg,"turn_lock_path",lpath); }
    unguard(held);
    got
}

pub fn release_turn_lock(cfg: &Json) {
    let lpath = j::text(cfg,"turn_lock_path");
    if lpath == "" { return; }
    if number_in(lpath.clone(),"pid") == current_pid() { let _ = std::fs::remove_dir_all(lpath); }
    j::put(cfg,"turn_lock_path","");
}

// One model call can hold hours of work (claude-code, agy), and the transcript is written between calls only. Until the next
// save, each finished step goes to a log beside it, one line per step. A turn that a crash or a power cut ended is read back
// from there. The first line names the transcript it continues, so a log that was already saved is never read twice.
fn steps_path(session: String) -> String {
    if session == "" { return ""; }
    if is_dedicated_session_transcript(session.clone()) { return std::path::join(std::path::parent(session),"steps.jsonl"); }
    format!("{}.steps.jsonl",session)
}

fn steps_head(root: &Json) -> Json {
    let head = j::obj();
    head.set("after",j::num(j::field(root,"messages").len() as i64));
    head.set("turn",j::num(j::int(root,"turn")));
    head
}

// The transcript was just saved, so what the log held is in it.
pub fn begin_steps(cfg: &Json, root: &Json) {
    end_steps(cfg);
    if j::text(cfg,"session") != "" { cfg.set("steps_head",steps_head(root)); }
}

pub fn end_steps(cfg: &Json) {
    let path = j::text(cfg,"steps_file");
    if path != "" { let _ = std::fs::remove_file(path); }
    j::put(cfg,"steps_file","");
    cfg.remove("steps_head");
}

/// Copies the log of the running turn to the outputs of the session, where the cleanup of old sessions finds it. Returns the file
/// and the lines of the calls that finished since the last reply; without a log "" and nothing.
pub fn keep_steps(cfg: &Json) -> (String, Json) {
    let lines = j::arr();
    let path = j::text(cfg,"steps_file");
    if path == "" { return (String::new(),lines); }
    let raw = std::fs::read_to_string(path).unwrap_or("");
    let mut out = lines;
    for one in raw.split("\n").iter() {
        let row = std::json::parse(one.clone());
        if row.is_err() { continue; }
        let step: Json = row.unwrap();
        if step.has("answer") { out = j::arr(); }
        if j::text(&step,"line") != "" { out.push(j::strval(j::text(&step,"line"))); }
    }
    let dir = std::path::join(std::path::parent(j::text(cfg,"session")),"out");
    let file = std::path::join(dir.clone(),format!("interrupted-{}.jsonl",std::time::unix_ms()));
    if raw == "" || !private_folder(dir) || !replace_private(file.clone(),raw) { return (String::new(),out); }
    (file,out)
}

pub fn discard_steps(cfg: &Json) {
    end_steps(cfg);
    let path = steps_path(j::text(cfg,"session"));
    if path != "" { let _ = std::fs::remove_file(path); }
}

pub fn log_step(cfg: &Json, row: &Json) {
    if !cfg.has("steps_head") { return; }
    let mut path = j::text(cfg,"steps_file");
    let mut line = format!("{}\n",j::dump(row));
    if path == "" {
        path = steps_path(j::text(cfg,"session"));
        let _ = std::fs::remove_file(path.clone());
        line = format!("{}\n{}",j::dump(&j::field(cfg,"steps_head")),line);
        j::put(cfg,"steps_file",path.clone());
    }
    if std::fs::append_str(path.clone(),line).is_ok() { let _ = flush_file(path); }
}

pub fn has_steps(cfg: &Json) -> bool {
    let path = steps_path(j::text(cfg,"session"));
    path != "" && std::fs::is_file(path)
}

// The steps of a turn that never came to its save. The last line may be cut off. The caller holds the turn lock and ends the log.
pub fn left_steps(cfg: &Json, root: &Json) -> Json {
    let rows = j::arr();
    let path = steps_path(j::text(cfg,"session"));
    let raw = std::fs::read_to_string(path.clone());
    if raw.is_err() { return rows; }
    j::put(cfg,"steps_file",path);
    let lines = raw.unwrap().split("\n");
    let mut i: usize = 0;
    while i < lines.len() {
        let row = std::json::parse(lines[i].clone());
        if row.is_ok() {
            let step: Json = row.unwrap();
            if i == 0 && j::dump(&step) != j::dump(&steps_head(root)) { return rows; }
            if i > 0 { rows.push(step); }
        } else if i == 0 { return rows; }
        i = i + 1;
    }
    rows
}

pub fn write_meta(cfg: &Json, root: &Json, turn_state: String) {
    write_meta_state(cfg,root,turn_state,"");
}

// The usage a loaded session starts with. Until 2.1.19 Gauss saved the tokens of a whole claude-code run as its context
// size, so a small conversation came back as 100% full; such a number gives way to the size of the conversation itself.
pub fn saved_usage(root: &Json) -> Json {
    let msgs = j::field(root,"messages");
    let last = j::field(root,"usage");
    let ui = if root.get("sessionUsage").is_object() { j::copy(&j::field(root,"sessionUsage")) } else if last.is_object() { j::copy(&last) } else { j::obj() };
    let mut by = String::new();
    let mut i = msgs.len();
    while i > 0 && by == "" { i = i - 1; by = j::text(&j::item(&msgs,i),"provider"); }
    let summed = by == "claude-code" && !j::truth(&ui,"contextIsPrompt");
    if msgs.len() > 0 && (summed || j::int(&ui,"contextTokens") <= 0) { ui.set("contextTokens",j::field(&stats(&msgs),"tokens")); }
    ui
}

pub fn estimate(chars: i64) -> i64 {
    if chars >= 0 && chars <= 1000000000000 { return core::tokens(chars); }
    250000000000
}

// Count Unicode scalar values, not bytes, for the rough token meter.
fn char_count(s: String) -> i64 {
    let bytes = s.as_bytes();
    let mut i: usize = 0;
    let mut n: i64 = 0;
    while i < bytes.len() {
        let v = bytes[i] as i64;
        if v < 128 || v >= 192 { n = n + 1; }
        i = i + 1;
    }
    n
}

pub fn stats(msgs: &Json) -> Json {
    let mut i: usize = 0;
    let mut output: i64 = 0;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        if j::text(&m,"role") == "tool" { output = output + (j::text(&m,"content").len() as i64); }
        i = i + 1;
    }
    let chars = char_count(j::dump(msgs));
    let info = j::obj();
    info.set("messages",j::num(msgs.len() as i64));
    info.set("chars",j::num(chars));
    info.set("tokens",j::num(estimate(chars)));
    info.set("tool_output_bytes",j::num(output));
    info
}

pub fn preview(s: String, limit: usize) -> String {
    if s.len() <= limit { return s; }
    let bytes = s.as_bytes();
    let mut end = limit;
    while end > 0 {
        let b = bytes[end] as i64;
        if b < 128 || b >= 192 { break; }
        end = end - 1;
    }
    s.slice(0,end)
}

pub fn tail_preview(s: String, limit: usize) -> String {
    if s.len() <= limit { return s; }
    let bytes = s.as_bytes();
    let mut start = s.len() - limit;
    while start < s.len() {
        let b = bytes[start] as i64;
        if b < 128 || b >= 192 { break; }
        start = start + 1;
    }
    s.slice(start, s.len())
}

pub fn prune(msgs: &Json) -> Json {
    let kept = j::arr();
    let mut i: usize = 0;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        i = i + 1;
        if i < msgs.len() && j::text(&m,"role") == "tool" {
            let s = j::text(&m,"content");
            if s.len() > 512 {
                let note = format!("{}\n[pruned {} bytes] {}",preview(s.clone(),128),s.len(),j::text(&m,"out_path"));
                j::put(&m,"content",note);
            }
            m.remove("images");
        }
        kept.push(m);
    }
    kept
}

fn role_at(msgs: &Json, n: usize) -> String {
    let m = j::item(msgs,n);
    j::text(&m,"role")
}

fn cut_short(msgs: &Json, n: usize) -> bool { j::truth(&j::item(msgs,n),"interrupted") }

// What an interrupted turn left behind is worthless without the request it was working on, so a cut inside such a turn moves
// back to that request and the messages sent along with it.
pub fn turn_start(msgs: &Json, from: usize, head: usize) -> usize {
    let mut cut = from;
    while cut < msgs.len() && role_at(msgs,cut) == "user" && !cut_short(msgs,cut) { cut = cut + 1; }
    if cut >= msgs.len() || !cut_short(msgs,cut) { return from; }
    while cut > head && cut_short(msgs,cut) { cut = cut - 1; }
    while cut > head && role_at(msgs,cut - 1) == "user" && !cut_short(msgs,cut - 1) { cut = cut - 1; }
    cut
}

// Older transcripts include automatic reminders in the user role. They are
// not requests to repeat after the work that prompted them has been removed.
pub fn reminder(text: String) -> bool {
    text.starts_with("[finish guard] You have open todos.") || text.starts_with("[finish guard] Your workers are not finished with:")
        || text.starts_with("[turn budget] 3 turns remaining") || text.starts_with("[turn budget] Final turn")
        || text.starts_with("[output limit] Your reply was cut off there.") || text.starts_with("[compacted: UltraCompress]\n")
        || text.starts_with("[empty reply]")
}

pub fn request_text(m: &Json) -> String {
    if j::text(m,"role") != "user" || j::truth(m,"interrupted") { return ""; }
    let text = j::plain(&j::blocks(m));
    if reminder(text.clone()) { return ""; }
    text
}

// Keep recent instructions, not the tool batches between them. Text includes
// original attachment paths; don't load old images back into the context.
// Use at most a quarter of the estimated input budget, capped at 64 KiB.
pub fn keep_requests(out: &Json, msgs: &Json, from: usize, cut: usize, limit: i64) {
    let mut room = (if limit > 65536 { 65536 } else { limit }) as usize;
    let cap = room / 4;
    let recent = j::arr();
    let mut i = cut;
    while i > from && room > 256 {
        i = i - 1;
        let text = request_text(&j::item(msgs,i));
        if text == "" { continue; }
        let max = if room < cap { room } else { cap };
        let m = j::message("user",j::single(j::block(text.clone())));
        m.set("earlier",j::flag(true));
        let mut bytes = j::dump(&m).len() + 1;
        // Quoted code and control characters can expand considerably in JSON.
        let mut half = (max - 128) / 2;
        if half > text.len() / 3 { half = text.len() / 3; }
        while bytes > max && half > 0 {
            let shorter = format!("{}\n[shortened]\n{}",preview(text.clone(),half),tail_preview(text.clone(),half));
            m.set("content",j::single(j::block(shorter)));
            bytes = j::dump(&m).len() + 1;
            half = half / 2;
        }
        if bytes > max { continue; }
        recent.push(m);
        room = room - bytes;
    }
    i = recent.len();
    while i > 0 { i = i - 1; out.push(j::item(&recent,i)); }
}

pub fn compact(msgs: &Json, limit: i64) -> Json {
    let n = msgs.len();
    let mut head: usize = 0;
    while head < n && role_at(msgs,head) == "system" { head = head + 1; }
    if n <= head + 5 { return prune(msgs); }
    head = head + 1;
    while head < n && role_at(msgs,head) == "tool" { head = head + 1; }
    let cleaned = prune(msgs);
    let mut cut = n - 3;
    while cut > head && role_at(msgs,cut) == "tool" { cut = cut - 1; }
    cut = turn_start(msgs,cut,head);
    let kept = j::arr();
    let mut i: usize = 0;
    while i < n {
        if i == cut { keep_requests(&kept,msgs,head,cut,limit); }
        if i < head || i >= cut || role_at(msgs,i) == "system" { kept.push(j::item(&cleaned,i)); }
        i = i + 1;
    }
    kept
}

pub fn fit_limit(msgs: &Json, max: i64) -> Json {
    if max > 0 && estimate(j::dump(msgs).len() as i64) > max { return compact(msgs,max); }
    j::copy(msgs)
}

pub fn fit(msgs: &Json, context: i64) -> Json {
    let size = core::window(context);
    if size >= 8192 && size <= 2000000 {
        let max = core::budget(size,4096);
        return fit_limit(msgs,max);
    }
    j::copy(msgs)
}

pub fn inspect(op: String, path: String) {
    if op != "stat" && op != "prune" && op != "compact" { j::fatal("expected ctx stat, prune or compact"); }
    if path == "" || !std::fs::is_file(path.clone()) { j::fatal("ctx needs a transcript path or GAUSS_TRANSCRIPT"); }
    let canon = config::canon_path(path.clone());
    let target = if canon != "" && std::fs::is_file(canon.clone()) { canon } else { path };
    let lock_cfg = j::obj();
    if op != "stat" {
        j::put(&lock_cfg,"session",target.clone());
        if !acquire_turn_lock(&lock_cfg) {
            j::fatal("session is already running in another Gauss process");
        }
    }
    let root = if op == "stat" { load_readonly(target.clone()) } else { load(target.clone()) };
    let msgs = j::field(&root,"messages");
    if op == "prune" { root.set("messages",prune(&msgs)); }
    else if op == "compact" { root.set("messages",compact(&msgs,65536)); }
    if op != "stat" {
        save(target,&root);
        release_turn_lock(&lock_cfg);
    }
    let result = j::field(&root,"messages");
    let info = stats(&result);
    println!("{}",j::dump(&info));
}

#[test]
fn utf8_boundaries() {
    assert_eq!(preview("a😂b",3),"a");
    assert_eq!(tail_preview("a😂b",3),"b");
    assert_eq!(tail_preview("a😂b",5),"😂b");
    assert_eq!(char_count("a😂b"),3);
}

#[test]
fn the_age_ps_shows() {
    assert_eq!(ps_seconds("00:07"),7);
    assert_eq!(ps_seconds("12:07"),727);
    assert_eq!(ps_seconds("01:02:03"),3723);
    assert_eq!(ps_seconds("2-01:02:03"),176523);
    assert_eq!(ps_seconds("gauss"),-1);
    assert_eq!(ps_seconds(""),-1);
}

#[test]
fn save_writes_version_one_and_meta() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-store-test-{}", std::time::monotonic_ns()));
    let sid = "20261220110000-abcdef01";
    let sdir = std::path::join(dir.clone(), sid);
    let tpath = std::path::join(sdir.clone(), "transcript.json");
    let root = load(tpath.clone());
    assert_eq!(j::int(&root, "version"), 1);
    save(tpath.clone(), &root);
    let loaded = load(tpath.clone());
    assert_eq!(j::int(&loaded, "version"), 1);
    let cfg = j::obj();
    j::put(&cfg, "session", tpath);
    j::put(&cfg, "cwd", "/tmp");
    j::put(&cfg, "provider", "agy");
    j::put(&cfg, "model", "gemini-4-neon");
    j::put(&cfg, "effort", "high");
    write_meta(&cfg, &loaded, "idle");
    let mpath = std::path::join(sdir.clone(), "meta.json");
    assert!(std::fs::is_file(mpath.clone()));
    let meta = j::parse_json(std::fs::read_to_string(mpath).unwrap());
    assert_eq!(j::text(&meta, "sessionId"), sid);
    assert_eq!(j::text(&meta, "turnState"), "idle");
    // Arbitrary --session meta.json must NEVER overwrite itself with metadata
    let bogus = std::path::join(dir.clone(), "meta.json");
    assert!(!is_dedicated_session_transcript(bogus));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_cut_never_parts_an_interrupted_turn_from_its_request() {
    // 0-1 an older turn, 2 the request, 3 a message sent meanwhile, 4-5 what the stopped turn left, 6 the next message
    let log = j::parse_json("[{\"role\":\"user\"},{\"role\":\"assistant\"},{\"role\":\"user\"},{\"role\":\"user\"},{\"role\":\"assistant\",\"interrupted\":true},{\"role\":\"user\",\"interrupted\":true},{\"role\":\"user\"}]");
    assert_eq!(turn_start(&log,2,0),2);
    assert_eq!(turn_start(&log,3,0),2);
    assert_eq!(turn_start(&log,4,0),2);
    assert_eq!(turn_start(&log,5,0),2);
    assert_eq!(turn_start(&log,1,0),1);
    assert_eq!(turn_start(&log,6,0),6);
    assert_eq!(turn_start(&log,4,3),3);
}

// execv leaves the same process holding the on-disk turn lock. A normal
// resume (or a different process) must never continue a saved command batch.
pub fn reattach_turn(cfg: &Json, path: String) -> bool {
    let lock = lock_path_for(path);
    if lock == "" || number_in(lock.clone(),"pid") != current_pid() { return false; }
    j::put(cfg,"turn_lock_path",lock);
    true
}

#[test]
fn a_dead_running_meta_is_reconciled() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-meta-test-{}", std::time::monotonic_ns()));
    let sdir = std::path::join(dir.clone(), "20261220110000-abcdef02");
    assert!(std::fs::create_dir_all(sdir.clone()).is_ok());
    let meta_path = std::path::join(sdir.clone(), "meta.json");
    let dead = "{\"pid\":999999,\"turnState\":\"running\",\"updatedAtMs\":5,\"usage\":{\"output\":7},\"todos\":[1]}";
    assert!(std::fs::write_atomic(meta_path.clone(), dead).is_ok());
    assert!(reconcile_dead_meta(meta_path.clone()));
    let meta = j::parse_json(std::fs::read_to_string(meta_path.clone()).unwrap());
    assert_eq!(j::text(&meta, "turnState"), "aborted");
    assert_eq!(j::text(&meta, "errorMessage"), "process exited unexpectedly");
    assert_eq!(j::int(&meta, "updatedAtMs"), 5);
    assert_eq!(j::int(&j::field(&meta, "usage"), "output"), 7);
    assert_eq!(j::field(&meta, "todos").len(), 1);
    assert!(!reconcile_dead_meta(meta_path.clone()));
    let live = format!("{{\"pid\":{},\"turnState\":\"running\"}}", current_pid());
    assert!(std::fs::write_atomic(meta_path.clone(), live.clone()).is_ok());
    assert!(!reconcile_dead_meta(meta_path.clone()));
    assert_eq!(std::fs::read_to_string(meta_path.clone()).unwrap(), live);
    let idle = "{\"pid\":999999,\"turnState\":\"idle\"}";
    assert!(std::fs::write_atomic(meta_path.clone(), idle).is_ok());
    assert!(!reconcile_dead_meta(meta_path.clone()));
    assert_eq!(std::fs::read_to_string(meta_path.clone()).unwrap(), idle);
    // Opening the session does the same.
    assert!(std::fs::write_atomic(meta_path.clone(), dead).is_ok());
    let transcript = std::path::join(sdir, "transcript.json");
    assert!(std::fs::write_atomic(transcript.clone(), "{\"messages\":[]}").is_ok());
    let loaded = load(transcript.clone());
    assert!(std::fs::read_to_string(meta_path.clone()).unwrap().contains("aborted"));
    // Merely opening a reconciled dead session must not clobber aborted state or updatedAtMs.
    let cfg = j::obj();
    j::put(&cfg, "session", transcript);
    j::put(&cfg, "cwd", "/tmp");
    write_meta(&cfg, &loaded, "idle");
    let kept = j::parse_json(std::fs::read_to_string(meta_path.clone()).unwrap());
    assert_eq!(j::text(&kept, "turnState"), "aborted");
    assert_eq!(j::int(&kept, "updatedAtMs"), 5);
    assert_eq!(j::text(&kept, "errorMessage"), "process exited unexpectedly");
    // Starting and finishing a real turn (with turn lock) updates metadata normally.
    assert!(acquire_turn_lock(&cfg));
    write_meta(&cfg, &loaded, "running");
    assert_eq!(j::text(&j::parse_json(std::fs::read_to_string(meta_path.clone()).unwrap()), "turnState"), "running");
    write_meta(&cfg, &loaded, "idle");
    release_turn_lock(&cfg);
    assert_eq!(j::text(&j::parse_json(std::fs::read_to_string(meta_path).unwrap()), "turnState"), "idle");
    let _ = std::fs::remove_dir_all(dir);
}
