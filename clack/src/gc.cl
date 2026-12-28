// Saved conversations do not pile up without end. Once a day at most, a thread of its own looks at the sessions nobody has used
// for two weeks: it removes their long command outputs, and, while all sessions together are over the limit, the oldest of
// them. A session that was used since, is open, or belongs to a running Gauss is never touched, so the total can be over it.
// When those alone are over the limit, removing old conversations would not help, and they stay.

use std::fs::File;
use std::sync::atomic::{AtomicI64, Ordering};

extern "C" { #[axiom] fn getuid() -> u32; }

// The lock on the open session; see store::hold_session.
static HELD: AtomicI64 = AtomicI64::new(-1);

pub fn held(fd: i64) -> i64 { HELD.swap(fd,Ordering::SeqCst) }

// A rename between open and flock can leave us holding a lock on a session that is no longer here.
fn same_lock(dir: String, file: &File) -> bool {
    let at = match std::fs::symlink_metadata(std::path::join(dir,".open")) { Ok(m) => m, Err(_) => return false };
    let ours = match file.metadata() { Ok(m) => m, Err(_) => return false };
    at.is_file() && at.nlink() == 1 && at.dev() == ours.dev() && at.ino() == ours.ino()
}

fn lock_unsupported(err: String) -> bool {
    let e = err.to_lowercase();
    e.contains("not supported") || e.contains("not implemented") || e.contains("no locks") || e.contains("invalid argument")
}

fn open_nofollow_flag() -> i32 {
    if std::env::os() == "macos" { 256 }
    else if std::env::arch() == "aarch64" { 32768 }
    else { 131072 }
}

// Never truncate or replace another opener's lock. GC creates an empty mark; only a shared holder dates it.
fn session_lock(dir: String, exclusive: bool) -> Option<File> {
    let mark = std::path::join(dir.clone(),".open");
    let opened = std::fs::OpenOptions::new().read(true).write(true).create(true).mode(384).custom_flags(open_nofollow_flag()).open(mark);
    let file = match opened { Ok(f) => f, Err(_) => return None };
    let locked = if exclusive { file.try_lock() } else { file.try_lock_shared() };
    if locked.is_err() || !same_lock(dir,&file) { return None; }
    Some(file)
}

// Returns >= 0 (held lock fd), -2 (opened on a drive without flock support; GC will skip), or -1 (failed/busy).
pub fn open_session(dir: String, path: String, existing: bool) -> i64 {
    let mark = std::path::join(dir.clone(),".open");
    let opened = std::fs::OpenOptions::new().read(true).write(true).create(true).mode(384).custom_flags(open_nofollow_flag()).open(mark);
    let file = match opened { Ok(f) => f, Err(_) => return -1 };
    let mut unlocked = false;
    match file.try_lock_shared() {
        Ok(_) => {}
        Err(e) => {
            if lock_unsupported(format!("{}", e)) { unlocked = true; } else { return -1; }
        }
    }
    if !same_lock(dir,&file) { return -1; }
    if existing && !std::fs::is_file(path) { return -1; }
    // Distinguish an actual open from a new, empty lock created by GC. Do not overwrite an existing mark.
    let meta = match file.metadata() { Ok(m) => m, Err(_) => return -1 };
    if meta.len() == 0 && file.set_len(1).is_err() { return -1; }
    if file.set_modified(std::time::SystemTime::now()).is_err() { return -1; }
    if unlocked { return -2; }
    file.into_raw_fd() as i64
}

// A temporary folder says who works in it, so that a later sweep can tell one that was left behind.
pub fn claim(dir: String) {
    let mark = std::path::join(dir,".owner");
    if std::fs::symlink_metadata(mark.clone()).is_err() { let _ = std::fs::write_atomic(mark,format!("{} {}",store::current_pid(),std::time::unix_ms())); }
}

pub fn drop_empty(dir: String) { let _ = std::fs::remove_dir(dir); }

fn days(set: String) -> i64 {
    let n = set.trim_c().parse_i64().unwrap_or(-1);
    if n < 0 || n > 36500 { 14 } else { n }
}

fn megabytes(set: String) -> i64 {
    let n = set.trim_c().parse_i64().unwrap_or(-1);
    if n < 0 || n > 100000000 { 500 } else { n }
}

/// Starts the cleanup beside a session a person or a host keeps open. A run of one prompt, a worker and a session in memory do none.
pub fn start(cfg: &Json) {
    if j::truth(cfg,"no-persist") || cfg.has("prompt") || j::truth(cfg,"print-stdin") || j::env("GAUSS_WORKER") == "1" { return; }
    let root = config::sessions_root();
    let window = days(j::env("GAUSS_SESSION_TTL_DAYS"));
    if root == "" || window == 0 || !std::fs::is_dir(root.clone()) || !due(root.clone()) { return; }
    let inbox = std::sync::channel_new();
    std::sync::channel_send(inbox,root);
    std::sync::channel_send(inbox,format!("{}",window));
    if std::thread::spawn(sweeper,inbox) < 1 { std::sync::channel_drop(inbox); }
}

// The note is written first: a sweep that is cut short goes on tomorrow, and never slows down each start of today.
fn due(root: String) -> bool {
    let path = update::cache_path("session-gc.json");
    let last = update::read_object(path.clone());
    if j::text(&last,"root") == root && update::within_a_day(j::int(&last,"at")) { return false; }
    let note = j::obj();
    note.set("at",j::num(std::time::unix_ms()));
    j::put(&note,"root",root);
    // Without the note every start would sweep.
    update::write_object(path,&note)
}

fn sweeper(inbox: i64) -> i64 {
    let root = std::sync::channel_recv(inbox).unwrap_or("");
    let window = std::sync::channel_recv(inbox).unwrap_or("").parse_i64().unwrap_or(14);
    std::sync::channel_drop(inbox);
    // Another Gauss that sweeps the same folder has this lock.
    let held = store::try_lock(root.clone());
    if held < 0 { return 0; }
    let now = std::time::unix_ms() / 1000;
    sweep(root.clone(),now - window * 86400,megabytes(j::env("GAUSS_SESSION_MAX_MB")) * 1048576);
    sweep_temp(std::env::temp_dir().to_string(),now - 86400);
    retire_old_install();
    std::net::close(held);
    0
}

struct Old { name: String, used: i64, size: i64 }

fn names_in(path: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries { if let Ok(e) = entry { out.push(e.file_name().to_string_lossy().to_string()); } }
    }
    out
}

// The bytes in a folder. Links are not followed.
fn size_of(path: String, depth: i64) -> i64 {
    let mut sum: i64 = 0;
    let names = names_in(path.clone());
    for name in names.iter() {
        let at = std::path::join(path.clone(),name.clone());
        match std::fs::symlink_metadata(at.clone()) {
            Ok(m) => { sum = sum + if m.is_dir() && depth < 16 { size_of(at,depth + 1) } else { m.len() as i64 }; }
            Err(_) => {}
        }
    }
    sum
}

// The last time anything in the session was written, in seconds. The folder itself does not count: removing outputs changes it.
fn last_used(dir: String) -> i64 {
    let mut last: i64 = 0;
    let names = names_in(dir.clone());
    // What cannot be read is not old.
    if names.len() == 0 { return std::time::unix_ms() / 1000; }
    for name in names.iter() {
        match std::fs::symlink_metadata(std::path::join(dir.clone(),name.clone())) {
            // An empty .open was created by the sweeper, not by a reader.
            Ok(m) => { if (name != ".open" || m.len() > 0) && m.mtime() > last { last = m.mtime(); } }
            Err(_) => { return std::time::unix_ms() / 1000; }
        }
    }
    last
}

// Whether the file, or anything below the folder, was written at or after `since`, in seconds. A pattern stands for the folder it
// starts in. A very large folder counts as written: nobody waits for it.
pub fn written_since(path: String, since: i64) -> bool {
    let mut at = path.clone();
    while at.contains("*") && at != "/" { at = std::path::parent(at.clone()); }
    let mut left: i64 = 20000;
    newer_below(at,since,&mut left,0)
}

fn newer_below(path: String, since: i64, left: &mut i64, depth: i64) -> bool {
    *left = *left - 1;
    if *left <= 0 || depth > 32 { return true; }
    match std::fs::symlink_metadata(path.clone()) {
        Ok(m) => {
            if m.mtime() >= since { return true; }
            if !m.is_dir() { return false; }
        }
        Err(_) => { return false; }
    }
    for name in names_in(path.clone()).iter() { if newer_below(std::path::join(path.clone(),name.clone()),since,left,depth + 1) { return true; } }
    false
}

fn is_session(root: String, name: String) -> bool {
    let dir = std::path::join(root,name.clone());
    if name.starts_with(".") || !config::is_valid_session_id(name) { return false; }
    let real = match std::fs::symlink_metadata(dir.clone()) { Ok(m) => m.is_dir(), Err(_) => false };
    real && std::fs::is_file(std::path::join(dir,"transcript.json"))
}

fn sweep(root: String, before: i64, most: i64) {
    let trash = std::path::join(root.clone(),".gc-trash");
    if std::fs::is_dir(trash.clone()) { resume_cleanup(trash.clone()); }
    let names = names_in(root.clone());
    let mut old: Vec<Old> = Vec::new();
    let mut total: i64 = 0;
    let mut fixed: i64 = 0;
    for name in names.iter() {
        let dir = std::path::join(root.clone(),name.clone());
        if !is_session(root.clone(),name.clone()) { continue; }
        // A list repairs only the sessions it shows. The age comes first and stays: the repair writes, and nobody used the session.
        let age = last_used(dir.clone());
        repair(dir.clone());
        if age < before {
            if let Some(held) = session_lock(dir.clone(),true) {
                let used = last_used(dir.clone());
                if used < before && !store::in_use(dir.clone()) {
                    let _ = std::fs::remove_dir_all(std::path::join(dir.clone(),"out"));
                    old.push(Old { name: name.clone(), used: used, size: size_of(dir,0) });
                    total = total + old[old.len() - 1].size;
                    drop(held);
                    continue;
                }
            }
        }
        fixed = fixed + size_of(dir,0);
    }
    if fixed > most { return; }
    total = total + fixed;
    while total > most && old.len() > 0 {
        let mut first: usize = 0;
        let mut i: usize = 1;
        while i < old.len() { if old[i].used < old[first].used { first = i; } i = i + 1; }
        let next = old.remove(first);
        if forget(root.clone(),next.name.clone(),trash.clone(),before) { total = total - next.size; }
    }
}

fn mtime(path: String) -> i64 { match std::fs::symlink_metadata(path) { Ok(m) => m.mtime(), Err(_) => 0 } }

fn repair(dir: String) {
    let mut parts: Vec<String> = Vec::new();
    parts.push(std::path::join(dir.clone(),"meta.json"));
    parts.push(std::path::join(dir.clone(),"transcript.json.usap"));
    let mut times: Vec<i64> = Vec::new();
    for part in parts.iter() { times.push(mtime(part.clone())); }
    store::reconcile_dead_session(std::path::join(dir,"transcript.json"));
    let mut i: usize = 0;
    while i < parts.len() {
        if times[i] > 0 && mtime(parts[i].clone()) != times[i] {
            if let Ok(file) = File::open(parts[i].clone()) { let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(times[i] as u64)); }
        }
        i = i + 1;
    }
}

// The arguments of every process, or "" when they cannot be read. The ps of BusyBox (Alpine) knows neither -A nor -ww, so Linux
// is asked through /proc.
fn processes() -> String {
    if std::fs::is_dir("/proc/self") {
        let mut all = String::new();
        for name in names_in("/proc").iter() {
            if name.parse_i64().is_err() { continue; }
            if let Ok(args) = std::fs::read(format!("/proc/{}/cmdline",name)) { all.push_str(String::from_utf8_lossy(&args).replace("\0"," ")); all.push_str("\n"); }
        }
        return if all.trim() == "" { String::new() } else { all };
    }
    let shown = std::process::run_timeout(if std::fs::is_file("/bin/ps") { "/bin/ps" } else { "/usr/bin/ps" },"-A -ww -o args=".split(" "),"/",3000);
    if shown.code == 0 { shown.stdout_str } else { String::new() }
}

// gauss-bash-, gauss-agy- and gauss-claude- with the random name of one run, or the folder of a session in memory, which has only
// that name. A test or a person can have others that start like this.
fn is_run_folder(name: String) -> bool {
    let rest = name.slice(kind_of(name.clone()).len(),name.len());
    if rest == name || !rest.ends_with("-") { return false; }
    let parts = rest.slice(0,rest.len() - 1).split("-");
    if parts.len() != 5 { return false; }
    for part in parts.iter() { if part == "" || part.parse_i64().is_err() { return false; } }
    true
}

fn kind_of(name: String) -> String {
    for lead in "gauss-bash-|gauss-agy-|gauss-claude-|gauss-".split("|").iter() { if name.starts_with(lead.clone()) { return lead.clone(); } }
    String::new()
}

// Folders of a Gauss that was killed: not written for a day, ours, and nobody at work in them. Older releases left no owner in
// them; then no running process may name the folder.
fn sweep_temp(root: String, before: i64) {
    let mut running = String::new();
    let mut asked = false;
    for name in names_in(root.clone()).iter() {
        if !is_run_folder(name.clone()) { continue; }
        let dir = std::path::join(root.clone(),name.clone());
        let ours = match std::fs::symlink_metadata(dir.clone()) { Ok(m) => m.is_dir() && m.uid() == own_uid(), Err(_) => false };
        if !ours || written_since(dir.clone(),before) { continue; }
        let owner = std::fs::read_to_string(std::path::join(dir.clone(),".owner")).unwrap_or("").trim().split(" ");
        let pid = owner[0].parse_i64().unwrap_or(0);
        if pid > 0 {
            let since = if owner.len() > 1 { owner[1].parse_i64().unwrap_or(0) } else { 0 };
            if pid == store::current_pid() || store::other_gauss(pid,since) { continue; }
        } else {
            // Nothing shows whether a session in memory of an older release still uses its folder.
            if kind_of(name.clone()) == "gauss-" { continue; }
            if !asked { running = processes(); asked = true; }
            if running == "" || running.contains(name.clone()) { continue; }
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}

fn own_uid() -> u32 { unsafe { getuid() } }

fn data_home() -> String {
    let xdg = j::env("XDG_DATA_HOME");
    if xdg != "" { return std::path::join(xdg,"gauss"); }
    let home = j::env("HOME");
    if home == "" { String::new() } else { std::path::join(home,".local/share/gauss") }
}

// Only 0.x, 1.x and 2.0.x were installed by the Node.js releases.
fn is_old_version(name: String) -> bool { name.starts_with("0.") || name.starts_with("1.") || name.starts_with("2.0.") }

// A launcher that somebody wrote names the old folder in its text, with ~, with $HOME or in full.
fn starts_old_install(path: String) -> bool {
    if path == "" || !std::fs::is_file(path.clone()) || std::fs::file_size(path.clone()) > 65536 { return false; }
    let text = std::fs::read_to_string(path).unwrap_or("").to_string();
    text.contains("gauss/app") || text.contains("gauss/versions") || text.contains("gauss/install.json")
}

// What the Node.js releases up to 2.0.1 installed, and a list of context windows they wrote. Nothing reads either any more. The
// file install.json proves that the folders are theirs, and goes last, so that a cleanup that was cut short goes on. The
// sessions and the rollback beside them stay, and all of it does while a program still starts or runs from there.
fn retire_old_install() {
    let windows = update::cache_path("context-windows.json");
    if windows.starts_with("/") && is_plain_file(windows.clone()) { let _ = std::fs::remove_file(windows); }
    let home = data_home();
    if !home.starts_with("/") { return; }
    let note = std::path::join(home.clone(),"install.json");
    if !is_plain_file(note.clone()) { return; }
    let current = j::text(&update::read_object(note.clone()),"current");
    if !is_old_version(current) { return; }
    let versions = std::path::join(home.clone(),"versions");
    let app = std::path::join(home.clone(),"app");
    let real = std::fs::canonicalize(home.clone()).unwrap_or(home.clone()).to_string();
    for bin in [shell::binary(), config::on_path("gauss"), std::path::join(j::env("HOME"),".local/bin/gauss"), std::path::join(config::bin_dir(),"gauss")].iter() {
        let at = std::fs::canonicalize(bin.clone()).unwrap_or("").to_string();
        if at.starts_with(format!("{}/",real)) && !at.starts_with(format!("{}/rollback/",real)) { return; }
        if starts_old_install(at) { return; }
    }
    let running = processes();
    if running == "" { return; }
    for used in [versions.clone(), app.clone()].iter() { if running.contains(format!("{}/",used)) { return; } }
    if match std::fs::symlink_metadata(versions.clone()) { Ok(m) => m.is_dir(), Err(_) => false } {
        for name in names_in(versions.clone()).iter() {
            if is_old_version(name.clone()) { let _ = std::fs::remove_dir_all(std::path::join(versions.clone(),name.clone())); }
        }
        drop_empty(versions);
    }
    if match std::fs::read_link(app.clone()) { Ok(to) => to.to_string().contains("versions/"), Err(_) => false } { let _ = std::fs::remove_file(app); }
    let _ = std::fs::remove_file(note);
}

fn is_plain_file(path: String) -> bool { match std::fs::symlink_metadata(path) { Ok(m) => m.is_file(), Err(_) => false } }

// A single slot under the sweep lock. Only a completed decision to delete leaves a marker; never adopt an
// existing folder, follow a link, or remove anything else that happens to be in the sessions directory.
fn resume_cleanup(trash: String) {
    let marker = std::path::join(trash.clone(),".gauss-gc-trash");
    if !match std::fs::symlink_metadata(trash.clone()) { Ok(m) => m.is_dir(), Err(_) => false } { return; }
    if !match std::fs::symlink_metadata(marker.clone()) { Ok(m) => m.is_file(), Err(_) => false } { return; }
    let name = std::fs::read_to_string(marker.clone()).unwrap_or("");
    if name.starts_with(".") || !config::is_valid_session_id(name.clone()) { return; }
    let aside = std::path::join(trash.clone(),name);
    match std::fs::symlink_metadata(aside.clone()) {
        Ok(m) => {
            if !m.is_dir() { return; }
            let held = match session_lock(aside.clone(),true) { Some(f) => f, None => return };
            if store::in_use(aside.clone()) { return; }
            let _ = discard(aside,trash,held);
        }
        Err(e) => {
            // The sweep may have stopped after removal but before retiring its marker.
            if e.raw_os_error().unwrap_or(-1) == 2 { let _ = std::fs::remove_file(marker); drop_empty(trash); }
        }
    }
}

fn discard(aside: String, trash: String, held: File) -> bool {
    if std::fs::remove_dir_all(aside).is_err() { return false; }
    drop(held);
    let _ = std::fs::remove_file(std::path::join(trash.clone(),".gauss-gc-trash"));
    drop_empty(trash);
    true
}

// Check again under the exclusive lock and keep it through removal. If restoration fails the unmarked folder
// stays for recovery: neither this sweep nor a later one will delete it or put another session there.
fn forget(root: String, name: String, trash: String, before: i64) -> bool {
    let dir = std::path::join(root.clone(),name.clone());
    if !is_session(root,name.clone()) { return false; }
    let held = match session_lock(dir.clone(),true) { Some(f) => f, None => return false };
    if last_used(dir.clone()) >= before || store::in_use(dir.clone()) { return false; }
    if std::fs::DirBuilder::new().mode(448).create(trash.clone()).is_err() { return false; }
    let aside = std::path::join(trash.clone(),name.clone());
    if std::fs::rename(dir.clone(),aside.clone()).is_err() { drop_empty(trash); return false; }
    let marker = std::path::join(trash.clone(),".gauss-gc-trash");
    if !same_lock(aside.clone(),&held) || last_used(aside.clone()) >= before || store::in_use(aside.clone())
        || std::fs::write_atomic(marker,name).is_err() {
        if std::fs::symlink_metadata(dir.clone()).is_err() { let _ = std::fs::rename(aside,dir); }
        drop_empty(trash);
        return false;
    }
    discard(aside,trash,held)
}

#[test]
fn limits_from_the_environment() {
    assert_eq!(days(""),14);
    assert_eq!(days("0"),0);
    assert_eq!(days("3"),3);
    assert_eq!(days("-1"),14);
    assert_eq!(megabytes(""),500);
    assert_eq!(megabytes("x"),500);
    assert_eq!(megabytes("20"),20);
}

fn aged(path: String, secs: i64) {
    if let Ok(file) = File::open(path) { let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs as u64)); }
}

fn is_there(path: String) -> bool { std::fs::symlink_metadata(path).is_ok() }

#[test]
fn folders_of_a_killed_gauss_go() {
    let root = std::path::join(j::env("TMPDIR"),format!("gauss-sweep-{}",std::time::monotonic_ns()));
    let old = std::time::unix_ms() / 1000 - 200000;
    let names = "gauss-bash-1-2-3-4-5-|gauss-agy-1-2-3-4-6-|gauss-1-2-3-4-7-|gauss-claude-1-2-3-4-8-|gauss-1-2-3-4-9-|gauss-bash-mine|gauss-agy-1-2-3-4-10-".split("|");
    for name in names.iter() { assert!(std::fs::create_dir_all(std::path::join(root.clone(),name.clone())).is_ok()); }
    // The third had an owner that is gone; the fourth belongs to a process that lives; the last is new.
    let gone = std::path::join(root.clone(),names[2].clone());
    let _ = std::fs::write(std::path::join(gone.clone(),".owner"),"2147480000 5");
    claim(std::path::join(root.clone(),names[3].clone()));
    aged(std::path::join(gone,".owner"),old);
    aged(std::path::join(std::path::join(root.clone(),names[3].clone()),".owner"),old);
    let mut i: usize = 0;
    while i < 6 { aged(std::path::join(root.clone(),names[i].clone()),old); i = i + 1; }
    assert!(processes().contains(std::env::args()[0].clone()), "the running programs are read");
    sweep_temp(root.clone(),old + 100000);
    let mut left = String::new();
    for name in names.iter() { left.push_str(if is_there(std::path::join(root.clone(),name.clone())) { "1" } else { "0" }); }
    let _ = std::fs::remove_dir_all(root);
    assert_eq!(left,"0001111");
}
