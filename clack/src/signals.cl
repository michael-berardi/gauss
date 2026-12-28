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
    if pid <= 1 || pid > 2147483647 { return false; }
    // Only ESRCH means there is no such process. In particular EPERM is not evidence of death.
    if unsafe { send_signal(pid as i32,0) } == 0 { return true; }
    std::io::Error::last_os_error().raw_os_error().unwrap_or(-1) != 3
}

/// Gauss was told to end.
pub fn pending() -> bool { CAUGHT.load(Ordering::SeqCst) != 0 }

/// The signal that ends Gauss.
pub fn name() -> String { if CAUGHT.load(Ordering::SeqCst) == 1 { "SIGHUP" } else { "SIGTERM" } }

pub fn waits_on(stream: i64) { STREAM.store(stream,Ordering::SeqCst); }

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
fn command_groups(workers: bool) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    let me = store::current_pid();
    let shown = std::process::run_timeout(if std::fs::is_file("/bin/ps") { "/bin/ps" } else { "/usr/bin/ps" },"-A -o pid= -o ppid= -o pgid= -o args=".split(" "),"/",500);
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
    usap::close_runs(&cfg);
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
fn signal_pipe_is_close_on_exec() {
    let ends = wake_pipe();
    assert!(ends >= 0);
    for fd in [ends & 4294967295, ends >> 32].iter() {
        let flags = unsafe { fcntl(*fd as i32,1) };
        assert!(flags >= 0 && (flags & 1) == 1);
        std::net::close(*fd);
    }
}
