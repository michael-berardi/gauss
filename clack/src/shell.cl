// Exec the shell in place, without starting Gauss, creating a new group or adding a waiter.
extern "C" {
    #[axiom] #[link_name("open")] fn open_device(name: &Vec<u8>, flags: i32) -> i32;
    #[axiom] fn ioctl(fd: i32, request: usize) -> i32;
    #[axiom] fn dup2(from: i32, to: i32) -> i32;
    #[axiom] fn getsid(pid: i32) -> i32;
    #[axiom] fn isatty(fd: i32) -> i32;
}

// GAUSS_SELF_BIN may name a worker wrapper, not the running executable.
pub fn binary() -> String { std::env::current_exe().unwrap_or("") }

// What tells one file from the next that takes its name.
pub fn file_stamp(path: String) -> String {
    match std::fs::metadata(path) {
        Ok(m) => format!("{} {} {}.{}",m.ino(),m.len(),m.mtime(),m.mtime_nsec()),
        Err(_) => String::new(),
    }
}

// A rollback may leave the only usable shell beside an older program. Either file can change independently.
fn candidates(home: String) -> String {
    format!("{}|{}",file_stamp(home.clone()),file_stamp(format!("{}.previous",home)))
}

/// Finds the program that isolates the commands of this session. False when it cannot be found.
pub fn begin(cfg: &Json) -> bool {
    let bin = binary();
    j::put(cfg,"shell-bin",bin.clone());
    j::put(cfg,"shell-home",bin.clone());
    j::put(cfg,"shell-stamp",candidates(bin.clone()));
    bin != ""
}

pub fn hand_on(cfg: &Json, job: &Json) {
    for key in "shell-bin shell-home shell-stamp".split(" ") { job.set(key.clone(),j::field(cfg,key)); }
}

// A Gauss before 2.3.2 takes the flag for an unknown option and runs nothing.
fn isolates(bin: String) -> bool {
    if !store::can_run(bin.clone()) { return false; }
    std::process::run_timeout(bin,"--pipe-shell /bin/sh -c".split(" ").iter().map(|w| w.clone()).chain(vec!["exit 37"]).collect::<Vec<String>>(),"/",3000).code == 37
}

/// The program to run a command through, or "" for none. An update or `gauss update --rollback` can put another version in the
/// place of the one that runs here, and an open session must still be able to run commands: after such a change this takes what
/// still knows how to isolate one. Without any, commands run as they did before 2.3.2.
pub fn program(cfg: &Json) -> String {
    let bin = j::text(cfg,"shell-bin");
    let home = j::text(cfg,"shell-home");
    if home == "" { return bin; }
    let now = candidates(home.clone());
    if now == j::text(cfg,"shell-stamp") { return bin; }
    let mut found = String::new();
    // Linux still has the program that runs here, also when its file is gone. A rollback keeps the version it left.
    for next in [format!("/proc/{}/exe",store::current_pid()),home.clone(),format!("{}.previous",home)].iter() {
        if found == "" && isolates(next.clone()) { found = next.clone(); }
    }
    j::put(cfg,"shell-bin",found.clone());
    j::put(cfg,"shell-stamp",now);
    found
}

// Only in the child, before its first shell. Redirecting stdio does not stop a
// descendant opening /dev/tty, or using a descriptor inherited from the host.
// The runtime already made us the process group leader. TIOCNOTTY, unlike a
// fork + setsid, keeps the group that timeouts and cancellation will kill.
fn isolate(quiet: bool) -> bool {
    // TIOCNOTTY on a session leader would hang up the foreground group.
    if unsafe { getsid(0) as i64 == store::current_pid() } { return false; }
    if unsafe { isatty(0) == 1 || isatty(1) == 1 } { return false; }
    if quiet {
        let path = "/dev/null\x00".as_bytes().to_vec();
        let null = unsafe { open_device(&path,1) };
        if null < 0 || unsafe { dup2(null,2) } < 0 { return false; }
    }
    let mac = std::env::os() == "macos";
    let fds = std::fs::read_dir(if mac { "/dev/fd" } else { "/proc/self/fd" });
    if fds.is_err() { return false; }
    // Finish enumeration before closing anything (including the directory fd).
    let mut inherited: Vec<i64> = Vec::new();
    for entry in fds.unwrap() {
        if entry.is_err() { return false; }
        let name: String = entry.unwrap().file_name().to_string_lossy();
        let fd = name.parse_i64().unwrap_or(-1);
        if fd > 2 { inherited.push(fd); }
    }
    for fd in inherited.iter() { std::net::close(*fd); }
    let path = "/dev/tty\x00".as_bytes().to_vec();
    let tty = unsafe { open_device(&path,0) };
    // ENXIO: already detached (for instance, a tool inside a worker).
    if tty < 0 { return std::io::Error::last_os_error().raw_os_error().unwrap_or(-1) == 6; }
    let detach: usize = if mac { 0x20007471 } else { 0x5422 };
    let ok = unsafe { ioctl(tty,detach) } == 0;
    std::net::close(tty as i64);
    ok
}

pub fn launch(args: Vec<String>) {
    if args.len() < 4 || (args[2] != "/bin/sh" && args[2] != "/bin/bash") { return; }
    if !isolate(args[1] == "--pipe-shell") { return; }
    let mut rest: Vec<String> = Vec::new();
    let mut k: usize = 3;
    while k < args.len() { rest.push(args[k].clone()); k = k + 1; }
    signals::reset_sigpipe();
    let _ = reload::replace(args[2].clone(),rest);
}
