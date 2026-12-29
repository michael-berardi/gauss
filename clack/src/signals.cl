// Closing a terminal (SIGHUP) or asking Gauss to end (SIGTERM) stops the turn as a person would, and leaves nothing marked as
// running. The handler only notes the signal and writes one byte: both are safe inside one. A thread waits for that byte and
// wakes what blocks; the main thread sees `pending` at its next look, saves, and ends. When it cannot, the thread cleans up.
use std::sync::atomic::{AtomicI64, Ordering};

extern "C" {
    #[axiom] #[link_name("signal")] fn on_signal(sig: i32, handler: usize) -> usize;
    #[axiom] fn siginterrupt(sig: i32, flag: i32) -> i32;
    #[axiom] fn pipe(ends: &Ends) -> i32;
    #[axiom] #[link_name("read")] fn read_byte(fd: i32, into: &Byte, most: usize) -> isize;
    #[axiom] #[link_name("write")] fn write_byte(fd: i32, from: &Byte, most: usize) -> isize;
    #[axiom] fn fcntl(fd: i32, what: i32, ...) -> i32;
    #[axiom] #[link_name("kill")] fn send_signal(pid: i32, sig: i32) -> i32;
    #[axiom] fn pthread_self() -> usize;
    #[axiom] fn pthread_kill(thread: usize, sig: i32) -> i32;
    #[axiom] fn _exit(code: i32);
}

struct Ends { both: i64 }
struct Byte { b: i64 }

static CAUGHT: AtomicI64 = AtomicI64::new(0);
static WAKE: AtomicI64 = AtomicI64::new(-1);
static MAIN: AtomicI64 = AtomicI64::new(0);
// The main thread is on its way out: nothing interrupts its last writes to the terminal.
static LEAVING: AtomicI64 = AtomicI64::new(0);
// The stream the main thread itself waits on, when no other thread can close it.
static STREAM: AtomicI64 = AtomicI64::new(0);

extern "C" fn hold_sigint(_sig: i32) {}

pub fn pause_sigint() -> usize { unsafe { on_signal(2, hold_sigint as usize) } }
pub fn restore_sigint(prev: usize) { let _ = unsafe { on_signal(2, prev) }; }

// The runtime can ignore SIGPIPE again on entering the --pipe-shell / --batch-shell helper.
// Restore the shell default here, in the child only, immediately before exec.
pub fn reset_sigpipe() { let _ = unsafe { on_signal(13,0) }; }

extern "C" fn caught(sig: i32) {
    // The first one counts; waking the main thread sends it again.
    if CAUGHT.compare_exchange(0,sig as i64,Ordering::SeqCst,Ordering::SeqCst).is_err() { return; }
    let byte = Byte { b:1 };
    let _ = unsafe { write_byte(WAKE.load(Ordering::SeqCst) as i32,&byte,1) };
}

pub fn pid_alive(pid: i64) -> bool {
    if pid < 1 || pid > 2147483647 { return false; }
    // Only ESRCH means there is no such process. In particular EPERM is not evidence of death.
    if unsafe { send_signal(pid as i32,0) } == 0 { return true; }
    std::io::Error::last_os_error().raw_os_error().unwrap_or(-1) != 3
}

/// Gauss was told to end.
pub fn pending() -> bool { CAUGHT.load(Ordering::SeqCst) != 0 }

/// The signal that ends Gauss.
pub fn name() -> String { if CAUGHT.load(Ordering::SeqCst) == 1 { "SIGHUP" } else { "SIGTERM" } }

pub fn waits_on(stream: i64) { STREAM.store(stream,Ordering::SeqCst); }

static DRAINING: AtomicI64 = AtomicI64::new(0);

pub fn set_draining(on: bool) { DRAINING.store(if on { 1 } else { 0 }, Ordering::SeqCst); }
pub fn draining() -> bool { DRAINING.load(Ordering::SeqCst) != 0 }

pub fn leaving() { LEAVING.store(1,Ordering::SeqCst); }

// `nohup` asks for a program that survives its terminal: a signal that was ignored at the start stays ignored.
fn take(sig: i32) {
    let before = unsafe { on_signal(sig,caught as *const () as usize) };
    if before == 1 { let _ = unsafe { on_signal(sig,1) }; return; }
    let _ = unsafe { siginterrupt(sig,1) };
}

// Only the first signal writes, so there is always room for its byte. Neither end survives a reload.
fn wake_pipe() -> i64 {
    let ends = Ends { both:0 };
    if unsafe { pipe(&ends) } != 0 { return -1; }
    let from = ends.both & 4294967295;
    let into = ends.both >> 32;
    if unsafe { fcntl(from as i32,2,1 as i32) } != 0 || unsafe { fcntl(into as i32,2,1 as i32) } != 0 {
        std::net::close(from);
        std::net::close(into);
        return -1;
    }
    ends.both
}

// One snapshot for emergency use, replaced by the main thread on /new and /resume. No shared mutable JSON.
pub fn publish_runs(cfg: &Json) {
    if !cfg.has("watch-runs") { cfg.set("watch-runs",j::num(std::sync::channel_new())); }
    let ch = j::int(cfg,"watch-runs");
    let now = j::obj();
    for key in "session run-dir past-runs began mcp tui".split(" ") { now.set(key.clone(),j::field(cfg,key)); }
    let _ = std::sync::channel_try_recv(ch);
    std::sync::channel_send(ch,j::dump(&now));
}

/// From here on both signals end Gauss in order. Called by the main thread, when the workers can be told to stop.
pub fn watch(cfg: &Json) {
    let ends = wake_pipe();
    if ends < 0 { return; }
    let from = ends & 4294967295;
    let into = ends >> 32;
    // Non-primitive statics initialize on first use. Initialize both handler accesses before installing either handler.
    CAUGHT.store(0,Ordering::SeqCst);
    WAKE.store(into,Ordering::SeqCst);
    MAIN.store(unsafe { pthread_self() } as i64,Ordering::SeqCst);
    let inbox = std::sync::channel_new();
    std::sync::channel_send(inbox,format!("{}",from));
    std::sync::channel_send(inbox,format!("{}",j::int(cfg,"watch-runs")));
    if std::thread::spawn(watcher,inbox) < 1 {
        std::sync::channel_drop(inbox);
        std::net::close(from);
        std::net::close(into);
        return;
    }
    take(1);
    take(15);
}

// The process groups of the commands Gauss runs itself. Workers are left out: each one ends its own provider and commands when it
// is told to, or finds that Gauss has gone.
// Parse (ppid, pgrp) from Linux /proc/<pid>/stat after the last ')' of comm.
// Exact NUL-delimited entry match in Linux /proc/<pid>/environ (never matches substrings).
fn environ_has_entry(hay: &Vec<u8>, entry: String) -> bool {
    let nb = entry.as_bytes();
    if nb.len() == 0 || hay.len() < nb.len() { return false; }
    let mut i: usize = 0;
    while i < hay.len() {
        let start = i;
        while i < hay.len() && hay[i] != 0 { i = i + 1; }
        if i - start == nb.len() {
            let mut k: usize = 0;
            while k < nb.len() && hay[start + k] == nb[k] { k = k + 1; }
            if k == nb.len() { return true; }
        }
        i = i + 1;
    }
    false
}

// Matches Gauss's /bin/sh -c 'env ... GAUSS_WORKER=1 ... GAUSS_WORKER_HALT=...' worker wrapper in Linux /proc/<pid>/cmdline.
fn cmdline_is_worker(raw: &Vec<u8>) -> bool {
    let mut parts: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < raw.len() && parts.len() < 4 {
        let start = i;
        while i < raw.len() && raw[i] != 0 { i = i + 1; }
        let mut s = String::new();
        let mut k = start;
        while k < i {
            let b = raw[k];
            if b >= 32 && b < 127 { s.push(b as char); }
            k = k + 1;
        }
        parts.push(s);
        i = i + 1;
    }
    if parts.len() < 3 { return false; }
    let sh = parts[0].clone();
    if sh != "sh" && !sh.ends_with("/sh") { return false; }
    if parts[1] != "-c" { return false; }
    let body = parts[2].clone();
    body.contains("GAUSS_WORKER=1 ") && body.contains("GAUSS_WORKER_HALT=")
}

fn proc_env_is_worker(pid_str: String) -> bool {
    let raw = std::fs::read_bytes(format!("/proc/{}/environ", pid_str));
    if raw.is_ok() {
        let bytes: Vec<u8> = raw.unwrap();
        if environ_has_entry(&bytes, String::from("GAUSS_WORKER=1")) { return true; }
    }
    let cmd = std::fs::read_bytes(format!("/proc/{}/cmdline", pid_str));
    if cmd.is_ok() {
        let cbytes: Vec<u8> = cmd.unwrap();
        if cmdline_is_worker(&cbytes) { return true; }
    }
    false
}

// Byte-safe parser for Linux /proc/<pid>/stat after the last ')' of comm (handles spaces, ')' and non-UTF-8 in comm).
fn proc_stat_ppid_pgrp_bytes(bytes: &Vec<u8>) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    let mut close: i64 = -1;
    let mut i: usize = 0;
    while i < bytes.len() {
        if bytes[i] as i64 == 41 { close = i as i64; }
        i = i + 1;
    }
    if close < 0 || (close as usize) + 2 >= bytes.len() { return out; }
    let mut pos: usize = (close as usize) + 1;
    let mut field_idx: i64 = 0;
    let mut ppid: i64 = 0;
    let mut pgrp: i64 = 0;
    while pos < bytes.len() && field_idx < 3 {
        while pos < bytes.len() && (bytes[pos] as i64 == 32 || bytes[pos] as i64 == 9) { pos = pos + 1; }
        if pos >= bytes.len() { break; }
        let fstart = pos;
        let mut neg = false;
        let mut val: i64 = 0;
        let mut digits: i64 = 0;
        if bytes[pos] as i64 == 45 { neg = true; pos = pos + 1; }
        while pos < bytes.len() && bytes[pos] as i64 != 32 && bytes[pos] as i64 != 9 && bytes[pos] as i64 != 10 {
            let b = bytes[pos] as i64;
            if b >= 48 && b <= 57 { val = val * 10 + (b - 48); digits = digits + 1; }
            pos = pos + 1;
        }
        if pos == fstart { break; }
        if field_idx == 1 {
            if digits == 0 { return out; }
            ppid = if neg { 0 - val } else { val };
        } else if field_idx == 2 {
            if digits == 0 { return out; }
            pgrp = if neg { 0 - val } else { val };
        }
        field_idx = field_idx + 1;
    }
    if field_idx < 3 { return out; }
    out.push(ppid);
    out.push(pgrp);
    out
}

fn proc_stat_ppid_pgrp(stat_text: String) -> Vec<i64> {
    let bytes = stat_text.as_bytes();
    proc_stat_ppid_pgrp_bytes(&bytes)
}

// The process groups of the commands Gauss runs itself. On Linux (including Alpine BusyBox where ps lacks -A),
// read /proc directly; if /proc cannot be read or on BSD/macOS, fall back to ps -A.
fn command_groups(workers: bool) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    let me = store::current_pid();
    if std::fs::is_dir("/proc/self") {
        let entries = std::fs::read_dir_names("/proc");
        if entries.is_ok() {
            let names: Vec<String> = entries.unwrap();
            for name in names.iter() {
                let pid = name.parse_i64().unwrap_or(0);
                if pid <= 1 { continue; }
                let stat_res = std::fs::read_bytes(format!("/proc/{}/stat", name));
                if stat_res.is_err() { continue; }
                let sb: Vec<u8> = stat_res.unwrap();
                let pair = proc_stat_ppid_pgrp_bytes(&sb);
                if pair.len() < 2 || pair[0] != me || pair[1] != pid { continue; }
                if !workers && proc_env_is_worker(name.clone()) { continue; }
                out.push(pid);
            }
            return out;
        }
    }
    let shown = std::process::run_timeout(if std::fs::is_file("/bin/ps") { "/bin/ps" } else { "/usr/bin/ps" },"-A -o pid= -o ppid= -o pgid= -o args=".split(" "),"/",500);
    if shown.code != 0 { return out; }
    for line in shown.stdout_str.split("\n") {
        let mut words: Vec<String> = Vec::new();
        for word in line.split(" ") { if word != "" && words.len() < 4 { words.push(word); } }
        if words.len() < 4 { continue; }
        let pid = words[0].parse_i64().unwrap_or(0);
        if words[1].parse_i64().unwrap_or(0) != me || pid <= 1 || words[2].parse_i64().unwrap_or(0) != pid { continue; }
        if workers || !line.contains("GAUSS_WORKER=1") { out.push(pid); }
    }
    out
}

fn stop_commands(sig: i32, workers: bool) {
    for group in command_groups(workers).iter() { let _ = unsafe { send_signal(0 - (*group as i32),sig) }; }
}

// sse_close joins the network thread. Never let a stalled network prevent command or session cleanup.
fn close_stream(stream: i64) -> i64 { std::http::sse_close(stream); 0 }

// Neither ps, a blocked filesystem nor a full output pipe may extend the six-second deadline.
fn deadline(since: i64) -> i64 {
    let left = 6000 - (std::time::monotonic_ns() - since) / 1000000;
    if left > 0 { std::time::sleep_ms(left); }
    end(CAUGHT.load(Ordering::SeqCst) as i32);
    0
}

fn watcher(inbox: i64) -> i64 {
    let from = std::sync::channel_recv(inbox).unwrap_or("-1").parse_i64().unwrap_or(-1);
    let runs = std::sync::channel_recv(inbox).unwrap_or("-1").parse_i64().unwrap_or(-1);
    std::sync::channel_drop(inbox);
    let byte = Byte { b:0 };
    while !pending() {
        if unsafe { read_byte(from as i32,&byte,1) } == 0 { return 0; }
    }
    let sig = CAUGHT.load(Ordering::SeqCst) as i32;
    let since = std::time::monotonic_ns();
    if std::thread::spawn(deadline,since) < 1 { end(sig); return 0; }
    let mut scan: i64 = 300;
    while true {
        let ms = (std::time::monotonic_ns() - since) / 1000000;
        // Workers have 2.5 seconds to end their own provider. Leave time for emergency writes before the deadline.
        if ms >= 4500 { break; }
        if LEAVING.load(Ordering::SeqCst) == 0 {
            let stream = STREAM.swap(0,Ordering::SeqCst);
            if stream > 0 { let _ = std::thread::spawn(close_stream,stream); }
            let _ = unsafe { pthread_kill(MAIN.load(Ordering::SeqCst) as usize,sig) };
        }
        // A command may have been starting at the previous scan. Keep looking even after an empty scan.
        if ms >= scan {
            stop_commands(if ms >= 1500 { 9 } else { 15 },ms >= 3000);
            scan = ms + 250;
        }
        std::time::sleep_ms(50);
    }
    let cfg = j::parse_json(std::sync::channel_recv(runs).unwrap_or("{}"));
    store::abandon(j::text(&cfg,"session"),format!("stopped by {}",name()));
    // Mark runs cancelled without deleting claims before end(sig) terminates the process.
    usap::freeze_runs_before_drain(&cfg);
    if j::truth(&cfg,"tui") || std::io::is_tty() { std::term::raw_exit(); }
    end(sig);
    0
}

// Whoever started Gauss sees that the signal ended it. The forced path must never flush or wait.
fn end(sig: i32) {
    let _ = unsafe { on_signal(sig,0) };
    let _ = unsafe { pthread_kill(pthread_self(),sig) };
    unsafe { _exit(128 + sig); }
}

/// The last thing Gauss does: ends as the signal would have, when there was one.
pub fn finish() {
    if pending() {
        std::io::flush();
        end(CAUGHT.load(Ordering::SeqCst) as i32);
    }
}

#[test]
fn proc_stat_parser_handles_parens_and_spaces_in_comm() {
    let p = proc_stat_ppid_pgrp(String::from("4210 (sh (sub) 1) S 4200 4210 4200 0 -1"));
    assert_eq!(p.len(), 2);
    assert_eq!(p[0], 4200);
    assert_eq!(p[1], 4210);
    // Non-UTF-8 byte (0xff) in comm still parses ppid/pgrp cleanly.
    let mut raw: Vec<u8> = "4210 (x".as_bytes();
    raw.push(255 as u8);
    for b in ") S 4200 4210 4200\n".as_bytes().iter() { raw.push(*b); }
    let p2 = proc_stat_ppid_pgrp_bytes(&raw);
    assert_eq!(p2.len(), 2);
    assert_eq!(p2[0], 4200);
    assert_eq!(p2[1], 4210);
    let bad = proc_stat_ppid_pgrp(String::from("malformed"));
    assert_eq!(bad.len(), 0);
    // Exact NUL-delimited environ match rejects substrings.
    let mut env_exact: Vec<u8> = "A=1".as_bytes();
    env_exact.push(0 as u8);
    for b in "GAUSS_WORKER=1".as_bytes().iter() { env_exact.push(*b); }
    env_exact.push(0 as u8);
    assert!(environ_has_entry(&env_exact, String::from("GAUSS_WORKER=1")));
    let env_sub: Vec<u8> = "NOTE=GAUSS_WORKER=1_EXTRA".as_bytes();
    assert!(!environ_has_entry(&env_sub, String::from("GAUSS_WORKER=1")));
    let mut cmd_ok: Vec<u8> = Vec::new();
    for b in "/bin/sh".as_bytes().iter() { cmd_ok.push(*b); }
    cmd_ok.push(0);
    for b in "-c".as_bytes().iter() { cmd_ok.push(*b); }
    cmd_ok.push(0);
    for b in "env GAUSS_WORKER=1 GAUSS_PARENT_PID=9 GAUSS_WORKER_HALT=\"$0\" \"$@\"".as_bytes().iter() { cmd_ok.push(*b); }
    cmd_ok.push(0);
    assert!(cmdline_is_worker(&cmd_ok));
    let mut cmd_no: Vec<u8> = Vec::new();
    for b in "/bin/sh".as_bytes().iter() { cmd_no.push(*b); }
    cmd_no.push(0);
    for b in "-c".as_bytes().iter() { cmd_no.push(*b); }
    cmd_no.push(0);
    for b in "echo GAUSS_WORKER=1".as_bytes().iter() { cmd_no.push(*b); }
    cmd_no.push(0);
    assert!(!cmdline_is_worker(&cmd_no));
}

#[test]
fn signal_pipe_is_close_on_exec() {
    let ends = wake_pipe();
    assert!(ends >= 0);
    for fd in [ends & 4294967295, ends >> 32].iter() {
        let flags = unsafe { fcntl(*fd as i32,1) };
        assert!(flags >= 0 && (flags & 1) == 1);
        std::net::close(*fd);
    }
}
