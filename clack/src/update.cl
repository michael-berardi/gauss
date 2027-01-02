use crate::j;

fn strip_v(tag: String) -> String {
    let t = tag.trim();
    if t.starts_with("v") || t.starts_with("V") { return t.slice(1, t.len()); }
    t
}

fn semver_part(parts: Vec<String>, idx: usize) -> i64 {
    if idx >= parts.len() { return 0; }
    let s = parts[idx].clone();
    let dash = s.split("-");
    if dash.len() == 0 { return 0; }
    dash[0].parse_i64().unwrap_or(0)
}

#[ensures(result >= -1 && result <= 1)]
pub fn compare_versions(a: String, b: String) -> i64 {
    let av = strip_v(a).split(".");
    let bv = strip_v(b).split(".");
    let mut i: usize = 0;
    while i < 3 {
        let x = semver_part(av.clone(), i);
        let y = semver_part(bv.clone(), i);
        if x < y { return -1; }
        if x > y { return 1; }
        i = i + 1;
    }
    0
}

/// `x.y.z` and nothing else: no other tag is ever offered or installed.
fn stable(version: String) -> bool {
    let parts = version.split(".");
    if parts.len() != 3 { return false; }
    let mut i: usize = 0;
    while i < 3 {
        let digits = parts[i].as_bytes();
        if digits.len() == 0 || digits.len() > 9 { return false; }
        let mut k: usize = 0;
        while k < digits.len() {
            if digits[k] < 48 || digits[k] > 57 { return false; }
            k = k + 1;
        }
        i = i + 1;
    }
    true
}

fn newer(latest: String) -> bool { stable(latest.clone()) && compare_versions(j::version(), latest) < 0 }

fn sh_run(script: String, given: Vec<String>, timeout_ms: i64) -> ProcessOutput {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(script);
    args.push("gauss-update");
    let mut i: usize = 0;
    while i < given.len() { args.push(given[i].clone()); i = i + 1; }
    std::process::run_timeout("/bin/sh", args, std::env::current_dir(), timeout_ms)
}

fn detect_platform() -> String {
    let res = sh_run(
        "os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m); case \"$os\" in darwin) os=macos ;; linux) os=linux ;; *) exit 1 ;; esac; case \"$arch\" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x86_64 ;; *) exit 1 ;; esac; printf '%s-%s' \"$os\" \"$arch\"",
        Vec::new(), 5000
    );
    if !res.ok { return ""; }
    res.stdout_str.trim()
}

// The settings and the note of the last check are kept in the two files that earlier releases used.
pub fn cache_path(name: String) -> String {
    let explicit = j::env("GAUSS_CACHE_DIR").trim();
    if explicit != "" { return std::path::join(explicit, name); }
    let xdg = j::env("XDG_CACHE_HOME");
    std::path::join(if xdg != "" { std::path::join(xdg, "gauss") } else { std::path::join(std::env::home_dir(), ".cache/gauss") }, name)
}

pub fn read_object(path: String) -> Json {
    if homeless(path.clone()) { return j::obj(); }
    let raw = std::fs::read_to_string(path);
    if raw.is_err() { return j::obj(); }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return j::obj(); }
    let v: Json = parsed.unwrap();
    if v.is_object() { v } else { j::obj() }
}

// Without a home folder and a folder named in its place, a path of Gauss would lie in the folder of the project.
fn homeless(path: String) -> bool { std::env::home_dir() == "" && !path.starts_with("/") }

pub fn write_object(path: String, v: &Json) -> bool { !homeless(path.clone()) && store::replace_private(path, format!("{}\n", std::json::stringify_pretty(v))) }

fn settings() -> Json {
    if homeless(config::config_path()) { return j::obj(); }
    let updates = j::field(&config::load_file(), "updates");
    if updates.is_object() { updates } else { j::obj() }
}

fn save_setting(key: String, value: Json) {
    let path = config::config_path();
    if homeless(path.clone()) { j::fatal("update: HOME is not set, so there is no place for a setting; GAUSS_CONFIG_DIR can name one by its full path"); }
    let file = config::load_file();
    // An unreadable file loads as an empty one, and must not be written over.
    if file.len() == 0 && std::fs::exists(path.clone()) {
        let raw = std::fs::read_to_string(path.clone());
        let parsed = std::json::parse(if raw.is_ok() { raw.unwrap() } else { String::new() });
        if parsed.is_err() || !parsed.unwrap().is_object() { j::fatal(format!("update: {} is not valid JSON, so nothing was changed in it", path)); }
    }
    let updates = settings();
    updates.set(key, value);
    file.set("updates", updates);
    if !write_object(path.clone(), &file) { j::fatal(format!("update: could not write {}", path)); }
}

// What the address answers, or why it does not. A file:// address names a file on this machine, which std::http does not open.
fn fetch(url: String, agent: String, seconds: i64) -> Result<String, String> {
    if url.starts_with("file://") { return std::fs::read_to_string(url.slice(7, url.len())); }
    let options = j::obj();
    options.set("timeout_ms", j::num(seconds * 1000));
    options.set("redirects", j::num(50));
    j::put(&options, "user_agent", agent);
    let res = std::http::send("GET", url, "{}", "", j::dump(&options));
    if !res.ok { return Err(res.error); }
    if res.status >= 400 { return Err(format!("the server answered HTTP {}", res.status)); }
    Ok(res.body)
}

/// The newest release as { version, notes }, or { error }.
fn fetch_release(seconds: i64) -> Json {
    let out = j::obj();
    let mut url = j::env("GAUSS_UPDATE_URL");
    if url == "" { url = "https://api.github.com/repos/michael-berardi/gauss/releases/latest"; }
    let got = fetch(url, "gauss-update-check", seconds);
    if got.is_err() {
        let why = tui::sanitize(got.unwrap_err().trim());
        j::put(&out, "error", if why != "" { why } else { String::from("GitHub did not answer") });
        return out;
    }
    let parsed = std::json::parse(got.unwrap());
    let mut answer = j::obj();
    if parsed.is_ok() { answer = parsed.unwrap(); }
    let version = if answer.is_object() { strip_v(j::text(&answer, "tag_name")) } else { String::new() };
    if !stable(version.clone()) { j::put(&out, "error", "GitHub did not answer with a release"); return out; }
    j::put(&out, "version", version);
    j::put(&out, "notes", store::preview(j::text(&answer, "body"), 2000));
    out
}

fn remember(rel: &Json) {
    let path = cache_path("update-check.json");
    let cache = read_object(path.clone());
    cache.set("checkedAt", j::num(std::time::unix_ms()));
    if rel.has("error") {
        cache.set("error", j::field(rel, "error"));
    } else {
        cache.set("latest", j::field(rel, "version"));
        cache.set("notes", j::field(rel, "notes"));
        cache.set("error", j::parse_json("null"));
    }
    let _ = write_object(path, &cache);
}

fn emit_result(as_json: bool, current: String, latest: String, up_to_date: bool, updated: bool, bin_path: String) {
    if as_json {
        let out = j::obj();
        j::put(&out, "current", current);
        j::put(&out, "latest", latest);
        out.set("up_to_date", j::flag(up_to_date));
        out.set("updated", j::flag(updated));
        if bin_path != "" { j::put(&out, "path", bin_path); }
        println!("{}", j::dump(&out));
        return;
    }
    if updated {
        println!("updated gauss {} -> {} ({})", current, latest, bin_path);
    } else if up_to_date {
        println!("gauss {} is already up to date", current);
    } else {
        println!("update available: gauss {} -> {}", current, latest);
    }
}

/// The answer to /update. `run` ends the process when it has a result, which inside a session would close the session.
pub fn check_note() -> String {
    let rel = fetch_release(10);
    remember(&rel);
    if rel.has("error") { return format!("Could not check for updates: {}.", j::text(&rel, "error")); }
    let latest = j::text(&rel, "version");
    if !newer(latest.clone()) { return format!("Gauss {} is up to date.", j::version()); }
    format!("Gauss {} is available (you have {}). Run `gauss update` in a terminal, then /reload here.", latest, j::version())
}

fn day() -> i64 { 86400000 }

// A clock that was set back makes the last time lie ahead: that counts as long ago.
pub fn within_a_day(then: i64) -> bool {
    let now = std::time::unix_ms();
    then > 0 && then <= now && now - then < day()
}

fn may_look(set: &Json) -> bool {
    std::env::var("CI").is_none() && j::env("GAUSS_NO_UPDATE_CHECK") != "1" && j::env("GAUSS_WORKER") != "1" && (!set.has("check") || j::truth(set, "check"))
}

/// What a new session says about a newer release, once a day, or "". It reads one small file. When that is a day old, a process of
/// its own asks GitHub for the next session, so no start ever waits for the network.
pub fn notice(cfg: &Json) -> String {
    let set = settings();
    if !store::at_a_terminal() || !may_look(&set) { return ""; }
    let path = cache_path("update-check.json");
    if homeless(path.clone()) { return ""; }
    let cache = read_object(path.clone());
    let latest = j::text(&cache, "latest");
    let mut said = String::new();
    if newer(latest.clone()) && j::text(&set, "skippedVersion") != latest
        && !(j::text(&cache, "lastNoticeVersion") == latest && within_a_day(j::int(&cache, "lastNoticeAt"))) {
        cache.set("lastNoticeAt", j::num(std::time::unix_ms()));
        j::put(&cache, "lastNoticeVersion", latest.clone());
        let _ = write_object(path, &cache);
        said = format!("Gauss {} is available (you have {}) · run: gauss update\n", latest, j::version());
        said.push_str(if j::truth(&set, "auto") { "skip: gauss update --skip" } else { "turn on automatic updates: gauss update --auto on · skip: gauss update --skip" });
    }
    if !within_a_day(j::int(&cache, "checkedAt")) {
        let mut args: Vec<String> = Vec::new();
        args.push(j::text(cfg, "self"));
        let _ = sh_run("set -m; (nohup nice -n 10 \"$1\" update --background </dev/null >/dev/null 2>&1 &)", args, 5000);
    }
    said
}

fn bin_dir() -> String { config::bin_dir() }

fn clack_share_dir(bdir: String) -> String {
    // Match Clack's runtime discovery in compiler/cas.c: <exe-dir>/../share/clack/runtime first, then $HOME/.local/share/clack/runtime.
    if bdir != "" {
        let clean = if bdir.len() > 1 && bdir.ends_with("/") { bdir.slice(0, bdir.len() - 1) } else { bdir };
        let parent = std::path::parent(clean);
        if parent != "" { return std::path::join(parent, "share/clack/runtime"); }
    }
    let h = std::env::home_dir();
    if h == "" { return ""; }
    std::path::join(h, ".local/share/clack/runtime")
}

fn fetch_clack_version(seconds: i64) -> String {
    let given = strip_v(j::env("GAUSS_CLACK_VERSION"));
    if given != "" { return if stable(given.clone()) { given } else { String::new() }; }
    let mut url = j::env("GAUSS_CLACK_UPDATE_URL");
    if url == "" { url = "https://api.github.com/repos/michael-berardi/clack/releases/latest"; }
    let got = fetch(url, "gauss-clack-setup", seconds);
    if got.is_err() { return ""; }
    let parsed = std::json::parse(got.unwrap());
    if parsed.is_err() { return ""; }
    let answer = parsed.unwrap();
    let version = if answer.is_object() { strip_v(j::text(&answer, "tag_name")) } else { String::new() };
    if stable(version.clone()) { version } else { String::new() }
}

/// Downloads, SHA-256 verifies, and installs the Clack compiler + runtime next to Gauss. Returns "" on success or an error.
pub fn install_clack() -> String {
    if std::env::os() != "macos" || (std::env::arch() != "aarch64" && std::env::arch() != "arm64") { return "no prebuilt Clack package for this platform"; }
    let platform = String::from("macos-arm64");
    let bdir = bin_dir();
    if homeless(bdir.clone()) || bdir == "" { return "HOME is not set; GAUSS_BIN_DIR names the folder to install to"; }
    let sdir = clack_share_dir(bdir.clone());
    if homeless(sdir.clone()) || sdir == "" { return "could not determine Clack runtime folder"; }
    let ver = fetch_clack_version(15);
    if ver == "" { return "could not resolve latest Clack release"; }
    let mut base_url = j::env("GAUSS_CLACK_RELEASE_BASE_URL");
    if base_url == "" { base_url = "https://github.com/michael-berardi/clack/releases/download"; }
    let mut args: Vec<String> = Vec::new();
    args.push(format!("{}/v{}", base_url, ver.clone()));
    args.push(format!("clack-{}-{}.tar.gz", ver.clone(), platform));
    args.push(bdir);
    args.push(sdir);
    args.push(ver);
    let script = "set -eu; URL_BASE=\"$1\"; ASSET=\"$2\"; BIN_DIR=\"$3\"; RT_DIR=\"$4\"; VER=\"$5\"; WORK=$(mktemp -d); trap 'rm -rf \"$WORK\"; rm -f \"$BIN_DIR/.clack.new.$$\"' EXIT; trap 'exit 1' HUP INT TERM; curl -fsSL -m 15 \"$URL_BASE/SHA256SUMS\" -o \"$WORK/SHA256SUMS\"; EXPECTED=$(awk -v f=\"$ASSET\" '$2 == f || $2 == (\"*\" f) { print $1; exit }' \"$WORK/SHA256SUMS\"); [ -n \"$EXPECTED\" ] || { echo \"missing checksum for $ASSET\" >&2; exit 1; }; curl -fsSL -m 60 \"$URL_BASE/$ASSET\" -o \"$WORK/$ASSET\"; if command -v shasum >/dev/null 2>&1; then ACTUAL=$(shasum -a 256 \"$WORK/$ASSET\" | awk '{print $1}'); else ACTUAL=$(sha256sum \"$WORK/$ASSET\" | awk '{print $1}'); fi; [ \"$ACTUAL\" = \"$EXPECTED\" ] || { echo \"checksum mismatch for $ASSET\" >&2; exit 1; }; mkdir -p \"$WORK/unpacked\" \"$BIN_DIR\" \"$RT_DIR\"; tar -xzf \"$WORK/$ASSET\" -C \"$WORK/unpacked\"; PKG=\"$WORK/unpacked/clack-$VER\"; SRC=\"$PKG/bin/clack\"; [ -f \"$SRC\" ] || SRC=\"$WORK/unpacked/bin/clack\"; [ -f \"$SRC\" ] || { echo \"archive missing clack binary\" >&2; exit 1; }; chmod 755 \"$SRC\"; GOT=$(\"$SRC\" --version 2>&1) || GOT=\"\"; [ \"$GOT\" = \"clack $VER\" ] || { echo \"downloaded clack failed verification: $GOT\" >&2; exit 1; }; if [ -d \"$PKG/share/clack/runtime\" ]; then cp -f \"$PKG/share/clack/runtime\"/clack_* \"$RT_DIR/\"; fi; cp \"$SRC\" \"$BIN_DIR/.clack.new.$$\"; chmod 755 \"$BIN_DIR/.clack.new.$$\"; mv -f \"$BIN_DIR/.clack.new.$$\" \"$BIN_DIR/clack\"";
    let res = sh_run(script, args, 90000);
    if res.ok { return ""; }
    let why = tui::sanitize(res.stderr_str.trim());
    if why != "" { why } else { String::from("Clack install timed out") }
}

/// On first interactive setup without Clack, pulls and installs Clack in the background so startup never blocks on the network.
/// When `GAUSS_AUTO_INSTALL_CLACK=1`, installs synchronously and enables `clackFirst` immediately.
/// Fails soft so Gauss always works out of the box on clean or offline machines.
pub fn ensure_clack(cfg: &Json) -> bool {
    if config::find_clack() != "" { return true; }
    if config::clack_disabled() { return false; }
    let forced = j::env("GAUSS_AUTO_INSTALL_CLACK") == "1";
    if !forced {
        if std::env::os() != "macos" || (std::env::arch() != "aarch64" && std::env::arch() != "arm64") { return false; }
        if j::truth(cfg, "no-persist") || j::truth(cfg, "rpc") || j::truth(cfg, "json") || !store::at_a_terminal() { return false; }
        let set = settings();
        if !may_look(&set) { return false; }
        let stamp_path = cache_path("clack-setup.json");
        if homeless(stamp_path.clone()) { return false; }
        let stamp = read_object(stamp_path.clone());
        if within_a_day(j::int(&stamp, "attemptedAt")) { return false; }
        let mut self_bin = j::text(cfg, "self");
        if self_bin == "" { self_bin = shell::binary(); }
        if self_bin == "" { return false; }
        stamp.set("attemptedAt", j::num(std::time::unix_ms()));
        if !write_object(stamp_path, &stamp) { return false; }
        let mut args: Vec<String> = Vec::new();
        args.push(self_bin);
        let _ = sh_run("set -m; (nohup nice -n 10 \"$1\" update --clack --background </dev/null >/dev/null 2>&1 &)", args, 5000);
        return false;
    }
    let wrong = install_clack();
    if wrong == "" {
        let found = config::find_clack();
        if found != "" {
            j::put(cfg, "clackPath", found.clone());
            let cc_bin = config::find_c_compiler();
            j::put(cfg, "clackCompiler", cc_bin.clone());
            let f = config::load_file();
            let enable = if f.has("clackFirst") { j::truth(&f, "clackFirst") } else { cc_bin != "" };
            if enable {
                if config::on_path("clack") == "" {
                    let cdir = std::path::parent(found.clone());
                    if cdir != "" { j::put(cfg, "clack-bin-dir", cdir); }
                }
                cfg.set("clackFirst", j::flag(true));
            }
            return true;
        }
    }
    false
}

pub fn replacement(cfg: &Json) -> String {
    let bin = std::path::join(bin_dir(),"gauss");
    if j::text(cfg,"self") != bin || homeless(bin.clone()) { return ""; }
    let cur_size = std::fs::file_size(bin.clone());
    if !cfg.has("self_bin_size") { cfg.set("self_bin_size", j::num(cur_size)); }
    let path = cache_path("installed-version");
    if !homeless(path.clone()) && std::fs::is_file(path.clone()) && std::fs::file_size(path.clone()) <= 48 {
        let ver = std::fs::read_to_string(path.clone()).unwrap_or("").trim();
        if ver != "" && ver != j::text(cfg,"reload_seen") && newer(ver.clone()) {
            j::put(cfg,"reload_seen",ver.clone());
            if installed_version() == ver { return ver; }
        }
    }
    if cur_size > 0 && cur_size != j::int(cfg,"self_bin_size") {
        cfg.set("self_bin_size", j::num(cur_size));
        let ver = installed_version();
        if ver != "" && ver != j::text(cfg,"reload_seen") && newer(ver.clone()) {
            j::put(cfg,"reload_seen",ver.clone());
            if !homeless(path.clone()) { let _ = store::replace_file(path, format!("{}\n", ver)); }
            return ver;
        }
    }
    ""
}

fn installed_version() -> String {
    if homeless(bin_dir()) { return ""; }
    let mut args: Vec<String> = Vec::new();
    args.push(std::path::join(bin_dir(), "gauss"));
    let res = sh_run("[ -x \"$1\" ] && \"$1\" --version", args, 10000);
    let shown = res.stdout_str.trim();
    if res.ok && shown.starts_with("gauss ") { shown.slice(6, shown.len()) } else { "" }
}

/// Puts `latest` in place and keeps the version it replaces as gauss.previous. The answer is what went wrong, or "".
fn install(latest: String) -> String {
    let platform = detect_platform();
    if platform == "" { return "unsupported platform"; }
    if homeless(bin_dir()) { return "HOME is not set; GAUSS_BIN_DIR names the folder to install to"; }
    let mut base_url = j::env("GAUSS_RELEASE_BASE_URL");
    if base_url == "" { base_url = "https://github.com/michael-berardi/gauss/releases/download"; }
    let mut args: Vec<String> = Vec::new();
    args.push(format!("{}/v{}", base_url, latest.clone()));
    args.push(format!("gauss-{}-{}.tar.gz", latest.clone(), platform));
    args.push(bin_dir());
    args.push(latest.clone());
    // What it replaces is copied first, and that copy is looked at: another update at the same time then changes nothing in what is
    // kept. It is kept only when it runs, since a broken one is no way back, and a newer one is not replaced.
    let res = sh_run("set -eu; URL_BASE=\"$1\"; ASSET=\"$2\"; BIN_DIR=\"$3\"; WANT=\"gauss $4\"; WORK=$(mktemp -d); trap 'rm -rf \"$WORK\"; rm -f \"$BIN_DIR/.gauss.new.$$\" \"$BIN_DIR/.gauss.old.$$\" \"$BIN_DIR/.clack.new.$$\"' EXIT; trap 'exit 1' HUP INT TERM; curl -fsSL \"$URL_BASE/SHA256SUMS\" -o \"$WORK/SHA256SUMS\"; EXPECTED=$(awk -v f=\"$ASSET\" '$2 == f || $2 == (\"*\" f) { print $1; exit }' \"$WORK/SHA256SUMS\"); [ -n \"$EXPECTED\" ] || { echo \"missing checksum for $ASSET\" >&2; exit 1; }; curl -fsSL \"$URL_BASE/$ASSET\" -o \"$WORK/$ASSET\"; if command -v shasum >/dev/null 2>&1; then ACTUAL=$(shasum -a 256 \"$WORK/$ASSET\" | awk '{print $1}'); else ACTUAL=$(sha256sum \"$WORK/$ASSET\" | awk '{print $1}'); fi; [ \"$ACTUAL\" = \"$EXPECTED\" ] || { echo \"checksum mismatch for $ASSET\" >&2; exit 1; }; mkdir -p \"$WORK/unpacked\" \"$BIN_DIR\"; for F in \"$BIN_DIR\"/.gauss.new.* \"$BIN_DIR\"/.gauss.old.* \"$BIN_DIR\"/.clack.new.*; do [ ! -e \"$F\" ] && [ ! -L \"$F\" ] || kill -0 \"${F##*.}\" 2>/dev/null || rm -f \"$F\" || true; done; tar -xzf \"$WORK/$ASSET\" -C \"$WORK/unpacked\"; SRC=\"$WORK/unpacked/gauss\"; [ -f \"$SRC\" ] || SRC=\"$WORK/unpacked/bin/gauss\"; [ -f \"$SRC\" ] || { echo \"archive missing gauss binary\" >&2; exit 1; }; chmod 755 \"$SRC\"; GOT=$(\"$SRC\" --version 2>&1) || GOT=\"${GOT:-nothing}\"; [ \"$GOT\" = \"$WANT\" ] || { echo \"the downloaded program does not start here as $WANT, so the installed one stays: $GOT\" >&2; exit 1; }; cp \"$SRC\" \"$BIN_DIR/.gauss.new.$$\"; chmod 755 \"$BIN_DIR/.gauss.new.$$\"; OLD=\"$BIN_DIR/gauss\"; COPY=\"$BIN_DIR/.gauss.old.$$\"; HAD=\"\"; N=0; while [ -f \"$OLD\" ]; do rm -f \"$COPY\"; cp -pP \"$OLD\" \"$COPY\"; HAD=$(\"$COPY\" --version 2>/dev/null) || HAD=\"\"; if cmp -s \"$OLD\" \"$COPY\"; then break; fi; N=$((N + 1)); [ $N -lt 9 ] || { echo \"$OLD keeps changing\" >&2; exit 1; }; done; case \"$HAD\" in \"$WANT\"|\"\") ;; *) case \"${HAD#gauss }\" in *[!0-9.]*) ;; *) if [ \"$(printf '%s\\n' \"$HAD\" \"$WANT\" | sort -V | tail -n 1)\" = \"$HAD\" ]; then echo \"$HAD is installed already, and it is newer\" >&2; exit 1; fi ;; esac; mv -f \"$COPY\" \"$BIN_DIR/gauss.previous\" ;; esac; mv -f \"$BIN_DIR/.gauss.new.$$\" \"$OLD\"; ln -sfn \"$OLD\" \"$BIN_DIR/gauss-agy\"; ln -sfn \"$OLD\" \"$BIN_DIR/gauss-claude\"; SRC_C=\"$WORK/unpacked/clack\"; [ -f \"$SRC_C\" ] || SRC_C=\"$WORK/unpacked/bin/clack\"; if [ -f \"$SRC_C\" ]; then chmod 755 \"$SRC_C\"; CGOT=$(\"$SRC_C\" --version 2>/dev/null) || CGOT=\"\"; case \"$CGOT\" in \"clack \"*) CVER=\"${CGOT#clack }\"; KEEP_C=0; if [ -x \"$BIN_DIR/clack\" ]; then CHAD=$(\"$BIN_DIR/clack\" --version 2>/dev/null) || CHAD=\"\"; case \"$CHAD\" in \"clack \"*) CHVER=\"${CHAD#clack }\"; if awk -v a=\"$CHVER\" -v b=\"$CVER\" 'BEGIN{na=split(a,A,\".\"); nb=split(b,B,\".\"); n=(na>nb?na:nb); for(i=1;i<=n;i++){va=A[i]+0; vb=B[i]+0; if(va>vb) exit 0; if(va<vb) exit 1} exit 1}'; then KEEP_C=1; fi ;; esac; fi; if [ \"$KEEP_C\" = 0 ]; then cp \"$SRC_C\" \"$BIN_DIR/.clack.new.$$\"; chmod 755 \"$BIN_DIR/.clack.new.$$\"; mv -f \"$BIN_DIR/.clack.new.$$\" \"$BIN_DIR/clack\"; fi ;; esac; fi", args, 120000);
    if res.ok {
        let marker = cache_path("installed-version");
        if !homeless(marker.clone()) { let _ = store::replace_private(marker,latest); }
        return "";
    }
    let why = tui::sanitize(res.stderr_str.trim());
    if why != "" { why } else { String::from("it took longer than two minutes") }
}

fn roll_back(as_json: bool) {
    if homeless(bin_dir()) { j::fatal("update: HOME is not set; GAUSS_BIN_DIR names the folder Gauss is installed in"); }
    let from = installed_version();
    let mut args: Vec<String> = Vec::new();
    args.push(bin_dir());
    args.push(from.clone());
    // Both programs are copied, and the copies tried, before two renames swap them: at no time is one of the two missing. When
    // another command changed one of them meanwhile, nothing is swapped, so two of these at once go back one time, not two.
    let res = sh_run("set -eu; B=\"$1\"; G=\"$B/gauss\"; P=\"$B/gauss.previous\"; MINE=\"$B/.gauss.new.$$\"; COPY=\"$B/.gauss.old.$$\"; none() { echo \"there is no earlier version in $B\" >&2; exit 1; }; changed() { echo \"another command just changed the Gauss in $B, so this one did nothing\" >&2; exit 1; }; trap 'rm -f \"$MINE\" \"$COPY\"' EXIT; trap 'exit 1' HUP INT TERM; [ -f \"$P\" ] || none; cp -pP \"$P\" \"$MINE\"; \"$MINE\" --version >/dev/null 2>&1 || { echo \"$P does not start\" >&2; exit 1; }; KEEP=0; HAD=\"\"; if [ -f \"$G\" ]; then cp -pP \"$G\" \"$COPY\"; if HAD=$(\"$COPY\" --version 2>/dev/null); then KEEP=1; else HAD=\"\"; fi; fi; case \"$HAD\" in \"gauss \"*) HAD=\"${HAD#gauss }\" ;; *) HAD=\"\" ;; esac; [ \"$HAD\" = \"$2\" ] || changed; if [ -f \"$COPY\" ]; then ! cmp -s \"$MINE\" \"$COPY\" || none; cmp -s \"$G\" \"$COPY\" || changed; fi; cmp -s \"$P\" \"$MINE\" || changed; mv -f \"$MINE\" \"$G\"; if [ $KEEP = 1 ]; then mv -f \"$COPY\" \"$P\"; else rm -f \"$P\"; fi", args, 30000);
    if !res.ok { j::fatal(format!("update: {}", tui::sanitize(res.stderr_str.trim()))); }
    let now = installed_version();
    let marker = cache_path("installed-version");
    if !homeless(marker.clone()) { let _ = std::fs::remove_file(marker); }
    // Neither a notice nor an automatic update brings back what was just left.
    if stable(from.clone()) && !homeless(config::config_path()) { save_setting("skippedVersion", j::strval(from.clone())); }
    if as_json {
        let out = j::obj();
        out.set("rolled_back", j::flag(true));
        j::put(&out, "from", from);
        j::put(&out, "current", now);
        println!("{}", j::dump(&out));
    } else {
        let left = if from == "" { from } else { format!(" from {}", from) };
        println!("back to gauss {}{}; the next session uses it. `gauss update` installs the newest release again.", now, left);
    }
}

fn log(line: String) {
    let path = cache_path("update.log");
    if homeless(path.clone()) { return; }
    let old = std::fs::read_to_string(path.clone());
    let kept = store::tail_preview(if old.is_ok() { old.unwrap() } else { String::new() }, 200000);
    let when = sh_run("date -u +%Y-%m-%dT%H:%M:%SZ", Vec::new(), 5000).stdout_str.trim();
    let _ = store::replace_private(path, format!("{}{} {}\n", kept, when, line));
}

// Started by `notice`, once a day: looks for a release and, only if the user turned that on, installs it.
fn background() {
    let set = settings();
    if !may_look(&set) || within_a_day(j::int(&read_object(cache_path("update-check.json")), "checkedAt")) { return; }
    let rel = fetch_release(4);
    remember(&rel);
    let latest = j::text(&rel, "version");
    if !j::truth(&set, "auto") || !newer(latest.clone()) || j::text(&set, "skippedVersion") == latest { return; }
    // The Gauss that started this one can be older than the installed one.
    let there = installed_version();
    if there != "" && compare_versions(there, latest.clone()) >= 0 { return; }
    let wrong = install(latest.clone());
    log(if wrong == "" { format!("installed {}", latest) } else { format!("{} was not installed: {}", latest, wrong) });
}

fn set_auto(value: String, as_json: bool) {
    if value == "on" || value == "off" {
        save_setting("auto", j::flag(value == "on"));
        if value == "off" && !homeless(cache_path("update.log")) { let _ = std::fs::remove_file(cache_path("update.log")); }
    } else if value != "status" {
        j::fatal("update: --auto takes on, off or status");
    }
    let on = j::truth(&settings(), "auto");
    if as_json {
        let out = j::obj();
        out.set("auto", j::flag(on));
        println!("{}", j::dump(&out));
    } else {
        println!("automatic updates are {}", if on { "on" } else { "off" });
    }
}

fn yes(question: String, otherwise: bool) -> bool {
    print!("{}", question);
    std::io::flush();
    match std::io::read_line() {
        Some(line) => {
            let said = line.trim().to_lower();
            if said == "" { otherwise } else { said.starts_with("y") }
        }
        None => { false }
    }
}

pub fn run(cfg: &Json) {
    let as_json = j::truth(cfg, "json");
    if j::truth(cfg, "update-clack") {
        if j::truth(cfg, "check") || j::truth(cfg, "update-rollback") || j::truth(cfg, "update-skip") || cfg.has("update-auto") {
            j::fatal("update: --clack cannot be combined with --check, --rollback, --skip or --auto");
        }
        let wrong = install_clack();
        if j::truth(cfg, "update-background") {
            log(if wrong == "" { String::from("installed clack") } else { format!("clack was not installed: {}", wrong) });
            return;
        }
        if wrong != "" { j::fatal(format!("update --clack failed: {}", wrong)); }
        let installed = std::path::join(bin_dir(), "clack");
        if as_json {
            let out = j::obj();
            out.set("clack_installed", j::flag(true));
            j::put(&out, "path", installed);
            println!("{}", j::dump(&out));
        } else {
            println!("Installed Clack to {}", installed);
        }
        return;
    }
    if j::truth(cfg, "update-background") { background(); return; }
    if cfg.has("update-auto") { set_auto(j::text(cfg, "update-auto"), as_json); return; }
    if j::truth(cfg, "update-rollback") { roll_back(as_json); return; }
    let current = j::version();
    let rel = fetch_release(30);
    remember(&rel);
    if rel.has("error") { j::fatal(format!("update: could not check for a release: {}", j::text(&rel, "error"))); }
    let latest = j::text(&rel, "version");
    if !newer(latest.clone()) { emit_result(as_json, current, latest, true, false, ""); return; }
    if j::truth(cfg, "check") {
        emit_result(as_json, current.clone(), latest.clone(), false, false, "");
        std::process::exit(10);
    }
    if j::truth(cfg, "update-skip") {
        save_setting("skippedVersion", j::strval(latest.clone()));
        if as_json { emit_result(true, current, latest, false, false, ""); } else { println!("gauss {} is not mentioned again; a newer release is", latest); }
        return;
    }
    // A person is asked; a script that runs this command has decided.
    let person = !as_json && store::at_a_terminal();
    if person {
        emit_result(false, current.clone(), latest.clone(), false, false, "");
        let lines = j::text(&rel, "notes").split("\n");
        let mut i: usize = 0;
        let mut shown = 0;
        while i < lines.len() && shown < 8 {
            if lines[i].trim() != "" { println!("  {}", store::preview(tui::sanitize(lines[i].clone()), 160)); shown = shown + 1; }
            i = i + 1;
        }
        if !yes(format!("Install {} now? [Y/n] ", latest), true) { println!("not installed"); return; }
    }
    let wrong = install(latest.clone());
    if wrong != "" { j::fatal(format!("update failed: {}", wrong)); }
    emit_result(as_json, current, latest, false, true, std::path::join(bin_dir(), "gauss"));
    if person && !settings().has("auto") {
        save_setting("auto", j::flag(yes("Install future updates automatically? [y/N] ", false)));
    }
}

#[test]
fn test_stable_versions() {
    assert_eq!(stable("2.1.24"), true);
    assert_eq!(stable("2.1"), false);
    assert_eq!(stable("2.1.24-beta"), false);
    assert_eq!(stable("2.1.$(id)"), false);
    assert_eq!(stable("2..24"), false);
}

#[test]
fn test_compare_versions() {
    assert_eq!(compare_versions("2.0.1", "2.0.1"), 0);
    assert_eq!(compare_versions("2.0.0", "2.0.1"), -1);
    assert_eq!(compare_versions("2.0.1", "2.0.0"), 1);
    assert_eq!(compare_versions("v2.0.1", "v2.1.0"), -1);
    assert_eq!(compare_versions("2.10.0", "2.2.0"), 1);
}

#[test]
fn replacement_detects_binary_change_without_marker() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-upd-repl-{}", std::time::monotonic_ns()));
    let bin_d = std::path::join(dir.clone(), "bin");
    let cache_d = std::path::join(dir.clone(), "cache");
    assert!(std::fs::create_dir_all(bin_d.clone()).is_ok());
    assert!(std::fs::create_dir_all(cache_d.clone()).is_ok());
    let fake_bin = std::path::join(bin_d.clone(), "gauss");
    assert!(std::fs::write_atomic(fake_bin.clone(), "#!/bin/sh\necho 'gauss 2.3.17'\n").is_ok());
    let _ = std::process::run("/bin/chmod", vec!["755", fake_bin.clone()], "");
    let prev_bin = j::env("GAUSS_BIN_DIR");
    let prev_cache = j::env("GAUSS_CACHE_DIR");
    std::env::set_var("GAUSS_BIN_DIR", bin_d.clone());
    std::env::set_var("GAUSS_CACHE_DIR", cache_d.clone());
    let cfg = j::obj();
    j::put(&cfg, "self", fake_bin.clone());
    assert_eq!(replacement(&cfg), "");
    assert!(std::fs::write_atomic(fake_bin.clone(), "#!/bin/sh\n# replaced manually\necho 'gauss 9.9.9'\n").is_ok());
    let _ = std::process::run("/bin/chmod", vec!["755", fake_bin.clone()], "");
    assert_eq!(replacement(&cfg), "9.9.9");
    assert_eq!(std::fs::read_to_string(std::path::join(cache_d.clone(), "installed-version")).unwrap_or("").trim(), "9.9.9");
    std::env::set_var("GAUSS_BIN_DIR", prev_bin);
    std::env::set_var("GAUSS_CACHE_DIR", prev_cache);
    let _ = std::fs::remove_dir_all(dir);
}
