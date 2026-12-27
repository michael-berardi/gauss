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
    let _ = reload::replace(args[2].clone(),rest);
}
