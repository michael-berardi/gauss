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

fn sh_run(script: String, a1: String, a2: String, a3: String, a4: String, timeout_ms: i64) -> ProcessOutput {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(script);
    args.push("gauss-update");
    args.push(a1);
    args.push(a2);
    args.push(a3);
    args.push(a4);
    std::process::run_timeout("/bin/sh", args, std::env::current_dir(), timeout_ms)
}

fn detect_platform() -> String {
    let res = sh_run(
        "os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m); case \"$os\" in darwin) os=macos ;; linux) os=linux ;; *) exit 1 ;; esac; case \"$arch\" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x86_64 ;; *) exit 1 ;; esac; printf '%s-%s' \"$os\" \"$arch\"",
        "", "", "", "", 5000
    );
    if !res.ok { return ""; }
    res.stdout_str.trim()
}

fn fetch_latest_tag(url: String) -> String {
    let res = sh_run(
        "curl -fsSL -H 'User-Agent: gauss-updater' \"$1\"",
        url, "", "", "", 30000
    );
    if !res.ok { return ""; }
    let parsed = std::json::parse(res.stdout_str);
    if parsed.is_err() { return ""; }
    let obj: Json = parsed.unwrap();
    j::text(&obj, "tag_name")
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

fn latest_tag() -> String {
    let url = j::env("GAUSS_UPDATE_URL");
    fetch_latest_tag(if url != "" { url } else { "https://api.github.com/repos/michael-berardi/gauss/releases/latest" })
}

/// The answer to /update. `run` ends the process when it has a result, which inside a session would close the session.
pub fn check_note() -> String {
    let latest = strip_v(latest_tag());
    if latest == "" { return "Could not check for updates: GitHub did not answer with a release."; }
    if compare_versions(j::version(), latest.clone()) >= 0 { return format!("Gauss {} is up to date.", j::version()); }
    format!("Gauss {} is available (you have {}). Run `gauss update` in a terminal; this session keeps its version.", latest, j::version())
}

pub fn run(cfg: &Json, check_only: bool) {
    let as_json = j::truth(cfg, "json");
    let current = j::version();
    let raw_tag = latest_tag();
    if raw_tag == "" {
        j::fatal("update: could not resolve latest release");
    }
    let latest = strip_v(raw_tag.clone());
    if latest == "" {
        j::fatal("update: invalid release tag");
    }
    let cmp = compare_versions(current.clone(), latest.clone());
    if cmp >= 0 {
        emit_result(as_json, current.clone(), latest.clone(), true, false, "");
        return;
    }
    if check_only {
        emit_result(as_json, current.clone(), latest.clone(), false, false, "");
        std::process::exit(10);
    }
    let platform = detect_platform();
    if platform == "" {
        j::fatal("update: unsupported platform");
    }
    let mut base_url = j::env("GAUSS_RELEASE_BASE_URL");
    if base_url == "" { base_url = "https://github.com/michael-berardi/gauss/releases/download"; }
    let mut bin_dir = j::env("GAUSS_BIN_DIR");
    if bin_dir == "" { bin_dir = std::path::join(std::env::home_dir(), ".local/bin"); }
    let tag = if raw_tag.starts_with("v") { raw_tag } else { format!("v{}", latest.clone()) };
    let asset = format!("gauss-{}-{}.tar.gz", latest.clone(), platform);
    let url_base = format!("{}/{}", base_url, tag);
    let install_script = "set -eu; URL_BASE=\"$1\"; ASSET=\"$2\"; BIN_DIR=\"$3\"; WORK=$(mktemp -d); trap 'rm -rf \"$WORK\"' EXIT; curl -fsSL \"$URL_BASE/SHA256SUMS\" -o \"$WORK/SHA256SUMS\"; EXPECTED=$(awk -v f=\"$ASSET\" '$2 == f || $2 == (\"*\" f) { print $1; exit }' \"$WORK/SHA256SUMS\"); [ -n \"$EXPECTED\" ] || { echo \"missing checksum for $ASSET\" >&2; exit 1; }; curl -fsSL \"$URL_BASE/$ASSET\" -o \"$WORK/$ASSET\"; if command -v shasum >/dev/null 2>&1; then ACTUAL=$(shasum -a 256 \"$WORK/$ASSET\" | awk '{print $1}'); else ACTUAL=$(sha256sum \"$WORK/$ASSET\" | awk '{print $1}'); fi; [ \"$ACTUAL\" = \"$EXPECTED\" ] || { echo \"checksum mismatch for $ASSET\" >&2; exit 1; }; mkdir -p \"$WORK/unpacked\" \"$BIN_DIR\"; tar -xzf \"$WORK/$ASSET\" -C \"$WORK/unpacked\"; SRC=\"\"; if [ -f \"$WORK/unpacked/gauss\" ]; then SRC=\"$WORK/unpacked/gauss\"; elif [ -f \"$WORK/unpacked/bin/gauss\" ]; then SRC=\"$WORK/unpacked/bin/gauss\"; fi; [ -n \"$SRC\" ] || { echo \"archive missing gauss binary\" >&2; exit 1; }; TMP_BIN=\"$BIN_DIR/.gauss.new.$$\"; cp \"$SRC\" \"$TMP_BIN\"; chmod 755 \"$TMP_BIN\"; mv -f \"$TMP_BIN\" \"$BIN_DIR/gauss\"; ln -sfn \"$BIN_DIR/gauss\" \"$BIN_DIR/gauss-agy\"; ln -sfn \"$BIN_DIR/gauss\" \"$BIN_DIR/gauss-claude\"";
    let res = sh_run(install_script, url_base, asset, bin_dir.clone(), "", 120000);
    if !res.ok {
        j::fatal(format!("update failed: {}", res.stderr_str.trim()));
    }
    emit_result(as_json, current, latest, false, true, std::path::join(bin_dir, "gauss"));
}

#[test]
fn test_compare_versions() {
    assert_eq!(compare_versions("2.0.1", "2.0.1"), 0);
    assert_eq!(compare_versions("2.0.0", "2.0.1"), -1);
    assert_eq!(compare_versions("2.0.1", "2.0.0"), 1);
    assert_eq!(compare_versions("v2.0.1", "v2.1.0"), -1);
    assert_eq!(compare_versions("2.10.0", "2.2.0"), 1);
}
