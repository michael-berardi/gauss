// Provider-neutral Gauss configuration loader, session discovery, and context-window helpers.
// No built-in provider or model. A bare TUI can also reuse a previous selection.

pub fn config_dir() -> String {
    let explicit = j::env("GAUSS_CONFIG_DIR");
    if explicit != "" { return explicit; }
    let xdg = j::env("XDG_CONFIG_HOME");
    if xdg != "" { return std::path::join(xdg, "gauss"); }
    std::path::join(std::path::join(std::env::home_dir(), ".config"), "gauss")
}

pub fn config_path() -> String {
    std::path::join(config_dir(), "config.json")
}

pub fn canon_path(path: String) -> String {
    if path == "" { return ""; }
    let raw = if path.starts_with("/") { path } else { std::path::join(std::env::current_dir(), path) };
    if !raw.starts_with("/") { return ""; }
    if std::fs::exists(raw.clone()) {
        let resolved = std::fs::canonicalize(raw.clone());
        if resolved != "" { return resolved; }
    }
    // Resolve existing prefixes component-by-component so symlinks are expanded before `..`.
    // Refuse `..` traversal once we leave existing directories.
    let parts = raw.split("/");
    let mut cur = String::from("/");
    let mut existing = true;
    let mut tail: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let seg = parts[i].clone();
        i = i + 1;
        if seg == "" || seg == "." { continue; }
        if existing {
            if seg == ".." {
                if !std::fs::is_dir(cur.clone()) { return ""; }
                let next = if cur == "/" { String::from("/..") } else { format!("{}/..", cur) };
                let c = std::fs::canonicalize(next);
                if c != "" { cur = c; }
                else { return ""; }
            } else {
                let next = if cur == "/" { format!("/{}", seg) } else { format!("{}/{}", cur, seg) };
                if std::fs::exists(next.clone()) {
                    let c = std::fs::canonicalize(next);
                    if c != "" { cur = c; }
                    else { existing = false; tail.push(seg); }
                } else {
                    existing = false;
                    tail.push(seg);
                }
            }
        } else {
            if seg == ".." { return ""; }
            tail.push(seg);
        }
    }
    let mut out = cur;
    let mut k: usize = 0;
    while k < tail.len() {
        if out == "/" { out = format!("/{}", tail[k]); }
        else { out = format!("{}/{}", out, tail[k]); }
        k = k + 1;
    }
    out
}

pub fn abs_path(path: String) -> String {
    canon_path(path)
}

pub fn sessions_root() -> String {
    let explicit = j::env("GAUSS_SESSIONS_DIR");
    if explicit != "" { return abs_path(explicit); }
    let xdg = j::env("XDG_DATA_HOME");
    if xdg != "" { return abs_path(std::path::join(std::path::join(xdg, "gauss"), "sessions")); }
    abs_path(std::path::join(std::path::join(std::path::join(std::env::home_dir(), ".local"), "share"), "gauss/sessions"))
}

/// Commands find the running session here, never one inherited from the program that started Gauss.
pub fn export_session(path: String, existing: bool) -> bool {
    if path != "" {
        let trash = std::path::join(sessions_root(),".gc-trash").to_lowercase();
        let lower = path.to_lowercase();
        if lower == trash || lower.starts_with(format!("{}/",trash)) { return false; }
    }
    if !store::hold_session(path.clone(),existing) { return false; }
    std::env::set_var("GAUSS_TRANSCRIPT", path.clone());
    std::env::set_var("GAUSS_SESSION", if path == "" { "" } else { std::path::parent(path) });
    true
}

pub fn load_file() -> Json { read_object(config_path()) }

fn read_object(p: String) -> Json {
    if !std::fs::is_file(p.clone()) { return j::obj(); }
    let r = std::fs::read_to_string(p);
    if r.is_err() { return j::obj(); }
    let parsed = std::json::parse(r.unwrap());
    if parsed.is_err() { return j::obj(); }
    let v: Json = parsed.unwrap();
    if !v.is_object() { return j::obj(); }
    v
}

// Keep the terminal preference separate from config.json, sessions and worker routes.
fn last_route() -> String { std::path::join(config_dir(),"last-route.json") }

pub fn remember_route(cfg: &Json) {
    if !j::truth(cfg,"tui") || j::truth(cfg,"no-persist") || cfg.has("route-error") || j::env("GAUSS_WORKER") == "1" { return; }
    let path = last_route();
    if !path.starts_with("/") { return; }
    let saved = j::obj();
    for key in "provider model effort".split(" ") { j::put(&saved,key.clone(),j::text(cfg,key)); }
    // Remember that a gateway was required, not its URL (which can contain credentials).
    if j::text(cfg,"base-url") != "" { saved.set("gateway",j::flag(true)); }
    if j::text(cfg,"api-key-env") != "" { saved.set("custom-key",j::flag(true)); }
    let _ = store::replace_private(path,j::dump(&saved));
}

// Older releases left a screen file for interactive sessions only. Inspect just
// their metadata once, without sorting, loading prompts or reconciling live turns.
fn previous_selection() -> Json {
    let root = sessions_root();
    let entries = std::fs::read_dir(root.clone());
    let mut last = j::obj();
    if entries.is_err() { return last; }
    for id in entries.unwrap() {
        let dir = std::path::join(root.clone(),id);
        if !std::fs::is_file(std::path::join(dir.clone(),"transcript.json.screen.json")) { continue; }
        let meta = read_object(std::path::join(dir,"meta.json"));
        if j::int(&meta,"updatedAtMs") > j::int(&last,"updatedAtMs") && valid_selection(&meta) { last = meta; }
    }
    last
}

fn valid_selection(saved: &Json) -> bool {
    let model = j::text(saved,"model");
    let effort = j::text(saved,"effort");
    known_provider(j::text(saved,"provider")) && saved.get("model").is_str()
        && tui::sanitize(model.clone()) == model && tui::sanitize(effort.clone()) == effort
}

pub fn recall_route(cfg: &Json) {
    let path = last_route();
    if !path.starts_with("/") { return; }
    let saved = if !std::fs::exists(path.clone()) && j::text(cfg,"provider") == "" && j::text(cfg,"model") == "" {
        previous_selection()
    } else { read_object(path) };
    if !valid_selection(&saved) { return; }
    let provider = j::text(&saved,"provider");
    let model = j::text(&saved,"model");
    // An environment override is explicit. Otherwise a later terminal choice
    // takes precedence over file defaults, without editing config.json.
    if j::env("GAUSS_PROVIDER") != "" && !one_provider(provider.clone(),j::env("GAUSS_PROVIDER")) { return; }
    if j::env("GAUSS_MODEL") != "" && j::env("GAUSS_MODEL") != model { return; }
    j::put(cfg,"provider",provider.clone());
    j::put(cfg,"model",model);
    if j::env("GAUSS_EFFORT") == "" && j::env("GAUSS_THINKING") == "" { j::put(cfg,"effort",j::text(&saved,"effort")); }
    if j::truth(&saved,"gateway") { j::put(cfg,"needs-gateway",provider.clone()); }
    if j::truth(&saved,"custom-key") { j::put(cfg,"needs-custom-key",provider); }
}

/// `*` matches any run of characters; case does not count.
pub fn glob_match(pattern: String, value: String) -> bool {
    let parts = pattern.to_lower().split("*");
    let text = value.to_lower();
    if parts.len() == 1 { return parts[0] == text; }
    if !text.starts_with(parts[0].clone()) { return false; }
    let mut rest = text.slice(parts[0].len(), text.len());
    let last = parts.len() - 1;
    let mut i: usize = 1;
    while i < last {
        let at = rest.find(parts[i].clone());
        if at < 0 { return false; }
        rest = rest.slice(at as usize + parts[i].len(), rest.len());
        i = i + 1;
    }
    rest.ends_with(parts[last].clone())
}

fn blocked_shape(path: String) -> String {
    format!("blockedModels in {} must be a list of {{\"match\": \"provider/model\", \"reason\": \"text\"}} entries in valid JSON", path)
}

// Names that reach the same provider: a ban on one holds for the other, as in the Node.js package.
fn same_provider(name: String) -> Vec<String> {
    let low = name.to_lower();
    let groups = "agy,antigravity|claude-code,claude|openai-chat,openai-compatible|openai,openai-codex".split("|");
    let mut i: usize = 0;
    while i < groups.len() {
        let names = groups[i].split(",");
        if names[0] == low || names[1] == low { return names; }
        i = i + 1;
    }
    name.split("\n")
}

/// Why `provider` and `model` must not be used under the user's `blockedModels`, or "" when they may be.
/// The file is read each time, so a ban added while Gauss runs holds for the next switch and worker.
pub fn route_refusal(provider: String, model: String) -> String {
    let path = config_path();
    if !std::fs::is_file(path.clone()) { return ""; }
    let r = std::fs::read_to_string(path.clone());
    if r.is_err() { return ""; }
    let raw: String = r.unwrap();
    let parsed = std::json::parse(raw.clone());
    let mut file = j::obj();
    if parsed.is_ok() { file = parsed.unwrap(); }
    // A broken file is otherwise ignored; one that names a ban must not lose it that way.
    if parsed.is_err() || !file.is_object() {
        if raw.contains("\"blockedModels\"") { return blocked_shape(path); }
        return "";
    }
    if !file.has("blockedModels") { return ""; }
    let list = j::field(&file, "blockedModels");
    if !list.is_array() { return blocked_shape(path); }
    let name = if provider == "antigravity" { String::from("agy") } else { provider };
    let names = same_provider(name.clone());
    let route = format!("{}/{}", name, model);
    let mut refusal = String::new();
    let mut i: usize = 0;
    while i < list.len() {
        let entry = j::item(&list, i);
        if !entry.is_object() { return blocked_shape(path); }
        let pattern = j::text(&entry, "match");
        if pattern == "" || (entry.has("reason") && !j::field(&entry, "reason").is_str()) { return blocked_shape(path); }
        let mut hit = glob_match(pattern.clone(), model.clone());
        let mut n: usize = 0;
        while !hit && n < names.len() {
            hit = glob_match(pattern.clone(), format!("{}/{}", names[n].clone(), model));
            n = n + 1;
        }
        if hit && refusal == "" && (name != "" || model != "") {
            let why = j::text(&entry, "reason");
            refusal = format!("{} is blocked{} (blockedModels in {})", route, if why == "" { String::new() } else { format!(": {}", why) }, path);
        }
        i = i + 1;
    }
    refusal
}

// Where the shell found a program that was started by its name alone. The working folder can hold a file of that name too, and
// that one must never run in our place.
pub fn on_path(name: String) -> String {
    let dirs = j::env("PATH").split(":");
    let mut i: usize = 0;
    while i < dirs.len() {
        let found = std::path::join(dirs[i].clone(),name.clone());
        if dirs[i].starts_with("/") && store::can_run(found.clone()) { return found; }
        i = i + 1;
    }
    ""
}

pub fn bin_dir() -> String {
    let explicit = j::env("GAUSS_BIN_DIR");
    if explicit == "" {
        let h = std::env::home_dir();
        if h == "" { return ""; }
        return std::path::join(h, ".local/bin");
    }
    if explicit.starts_with("/") { explicit } else { std::path::join(std::env::current_dir(), explicit) }
}

/// Finds `clack` on PATH, beside the running `gauss` binary (bundled release layout), or in `bin_dir()`.
pub fn find_clack() -> String {
    let on = on_path("clack");
    if on != "" { return on; }
    let exe = crate::shell::binary();
    if exe != "" {
        let ed = std::path::parent(exe.clone());
        if ed != "" {
            let sib = std::path::join(ed, "clack");
            if store::can_run(sib.clone()) { return sib; }
        }
        let real = canon_path(exe);
        if real != "" {
            let rd = std::path::parent(real);
            if rd != "" {
                let sib = std::path::join(rd, "clack");
                if store::can_run(sib.clone()) { return sib; }
            }
        }
    }
    let dir = bin_dir();
    if dir != "" {
        let local = std::path::join(dir, "clack");
        if store::can_run(local.clone()) { return local; }
    }
    ""
}

/// Checks for a usable C compiler without spawning a subprocess.
/// On Linux standard distro paths (/usr/bin/*), also checks for stdio.h unless CC is explicit.
pub fn find_c_compiler() -> String {
    let cc = j::env("CC").trim_c();
    if cc != "" {
        if cc.starts_with("/") {
            if store::can_run(cc.clone()) { return cc; }
        } else {
            let found = on_path(cc);
            if found != "" { return found; }
        }
        return "";
    }
    let mut found = on_path("cc");
    if found == "" { found = on_path("clang"); }
    if found == "" { found = on_path("gcc"); }
    if found != "" && std::env::os() == "linux" && found.starts_with("/usr/bin/") && !std::fs::is_file("/usr/include/stdio.h") {
        return "";
    }
    found
}

pub fn clack_disabled() -> bool {
    let f = load_file();
    f.has("clackFirst") && !j::truth(&f, "clackFirst")
}

pub fn apply_file_defaults(cfg: &Json) {
    let f = load_file();
    cfg.set("rates", j::field(&f, "rates"));
    if j::text(cfg, "provider") == "" {
        let p = j::text(&f, "provider");
        if p != "" { j::put(cfg, "provider", p); }
    }
    if j::text(cfg, "model") == "" {
        let m = j::text(&f, "model");
        if m != "" { j::put(cfg, "model", m); }
    }
    if j::text(cfg, "effort") == "" {
        let mut e = j::text(&f, "effort");
        if e == "" { e = j::text(&f, "thinking"); }
        if e != "" { j::put(cfg, "effort", e); }
    }
    let cw = j::int(&f, "contextWindow");
    if cw > 0 && j::env("GAUSS_CONTEXT_WINDOW") == "" {
        cfg.set("context", j::num(cw));
    }
    let mo = j::int(&f, "maxOutputTokens");
    if mo > 0 && j::int(cfg, "max-output") <= 0 { cfg.set("max-output", j::num(mo)); }
    let mt = f.get("maxTurns");
    if mt.is_int() && mt.as_i64() >= 0 { cfg.set("max-turns", mt); cfg.set("turns-given", j::flag(true)); }
    // Detect once per process, never execute a probe or change the prompt between requests.
    let clack_on = on_path("clack");
    let clack_bin = if clack_on != "" { clack_on.clone() } else { find_clack() };
    let cc_bin = find_c_compiler();
    let clack_enabled = if f.has("clackFirst") {
        j::truth(&f,"clackFirst") && clack_bin != ""
    } else {
        clack_bin != "" && cc_bin != ""
    };
    j::put(cfg, "clackPath", clack_bin.clone());
    j::put(cfg, "clackCompiler", cc_bin);
    if clack_enabled && clack_on == "" {
        let cdir = std::path::parent(clack_bin.clone());
        if cdir != "" { j::put(cfg, "clack-bin-dir", cdir); }
    }
    cfg.set("clackFirst", j::flag(clack_enabled));
    cfg.set("clackiumFirst", j::flag((!f.has("clackiumFirst") || j::truth(&f,"clackiumFirst")) && on_path("clackium") != ""));
    let inst = j::text(&f, "instructions");
    if inst != "" && j::text(cfg, "instructions") == "" {
        j::put(cfg, "instructions", inst);
    }
}

fn any_glob_match(pat: &Json, value: String) -> bool {
    if pat.is_str() {
        let s = pat.as_str().unwrap_or("");
        return s != "" && glob_match(s, value);
    }
    if pat.is_array() {
        let mut i: usize = 0;
        while i < pat.len() {
            let item = j::item(pat, i);
            if item.is_str() {
                let s = item.as_str().unwrap_or("");
                if s != "" && glob_match(s, value.clone()) { return true; }
            }
            i = i + 1;
        }
    }
    false
}

/// Non-blocking tool-result hints from `bashHints` in `config.json` matching `cmd`, or "".
/// Read each time so edits take effect immediately for running sessions and helpers.
pub fn bash_hints(cmd: String) -> String {
    if cmd == "" { return ""; }
    let file = load_file();
    if !file.has("bashHints") { return ""; }
    let list = j::field(&file, "bashHints");
    if !list.is_array() { return ""; }
    let mut seen: Vec<String> = Vec::new();
    let mut out = String::new();
    let mut i: usize = 0;
    while i < list.len() {
        let entry = j::item(&list, i);
        if entry.is_object() {
            let hint = j::text(&entry, "hint");
            let pat = j::field(&entry, "match");
            let skip = j::field(&entry, "unless");
            if hint != "" && any_glob_match(&pat, cmd.clone()) && !any_glob_match(&skip, cmd.clone()) {
                let mut dup = false;
                let mut k: usize = 0;
                while k < seen.len() {
                    if seen[k] == hint { dup = true; break; }
                    k = k + 1;
                }
                if !dup {
                    seen.push(hint.clone());
                    out.push_str(format!("\n[hint] {}", hint));
                }
            }
        }
        i = i + 1;
    }
    out
}

fn is_env_assign(tok: String) -> bool {
    let b = tok.as_bytes();
    let mut i: usize = 0;
    let mut saw_eq = false;
    while i < b.len() {
        let c = b[i];
        if c == 61 { saw_eq = i > 0; break; }
        let ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || (i > 0 && c >= 48 && c <= 57);
        if !ok { return false; }
        i = i + 1;
    }
    saw_eq
}

fn split_segments(cmd: String) -> Vec<String> {
    let mut segs: Vec<String> = Vec::new();
    let mut cur = String::new();
    let b = cmd.as_bytes();
    let mut quote: u8 = 0;
    let mut i: usize = 0;
    while i < b.len() {
        let c = b[i];
        if quote == 0 {
            if c == 39 || c == 34 { quote = c; cur.push_str(cmd.slice(i, i + 1)); }
            else if c == 59 || c == 10 || c == 124 || c == 38 || c == 40 {
                if cur.trim_c() != "" { segs.push(cur); }
                cur = String::new();
            } else {
                cur.push_str(cmd.slice(i, i + 1));
            }
        } else {
            if c == 92 && quote == 34 && i + 1 < b.len() {
                cur.push_str(cmd.slice(i, i + 2));
                i = i + 2;
                continue;
            }
            if c == quote { quote = 0; }
            cur.push_str(cmd.slice(i, i + 1));
        }
        i = i + 1;
    }
    if cur.trim_c() != "" { segs.push(cur); }
    segs
}

fn segment_words(seg: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let b = seg.as_bytes();
    let mut i: usize = 0;
    while i < b.len() {
        while i < b.len() && (b[i] == 32 || b[i] == 9 || b[i] == 13) { i = i + 1; }
        if i >= b.len() { break; }
        let start = i;
        let mut quote: u8 = 0;
        while i < b.len() {
            let c = b[i];
            if quote == 0 {
                if c == 32 || c == 9 || c == 13 { break; }
                if c == 39 || c == 34 { quote = c; }
            } else {
                if c == 92 && quote == 34 && i + 1 < b.len() { i = i + 2; continue; }
                if c == quote { quote = 0; }
            }
            i = i + 1;
        }
        out.push(seg.slice(start, i));
    }
    out
}

fn heredoc_delim(line: String) -> String {
    let b = line.as_bytes();
    let mut quote: u8 = 0;
    let mut i: usize = 0;
    while i + 1 < b.len() {
        let c = b[i];
        if quote == 0 {
            if c == 39 || c == 34 { quote = c; }
            else if c == 60 && b[i + 1] == 60 {
                if i + 2 < b.len() && b[i + 2] == 60 { i = i + 3; continue; }
                let mut j = i + 2;
                if j < b.len() && b[j] == 45 { j = j + 1; }
                while j < b.len() && (b[j] == 32 || b[j] == 9) { j = j + 1; }
                let mut delim = String::new();
                let mut dq: u8 = 0;
                while j < b.len() {
                    let ch = b[j];
                    if dq == 0 {
                        if ch == 32 || ch == 9 || ch == 59 || ch == 10 || ch == 13 || ch == 124 || ch == 38 || ch == 41 { break; }
                        if ch == 39 || ch == 34 { dq = ch; j = j + 1; continue; }
                        if ch == 92 && j + 1 < b.len() { j = j + 1; delim.push_str(line.slice(j, j + 1)); j = j + 1; continue; }
                        delim.push_str(line.slice(j, j + 1));
                    } else {
                        if ch == dq { dq = 0; j = j + 1; continue; }
                        delim.push_str(line.slice(j, j + 1));
                    }
                    j = j + 1;
                }
                if delim != "" { return delim; }
            }
        } else {
            if c == 92 && quote == 34 && i + 1 < b.len() { i = i + 2; continue; }
            if c == quote { quote = 0; }
        }
        i = i + 1;
    }
    ""
}

fn strip_heredoc_bodies(cmd: String) -> String {
    let lines = cmd.split("\n");
    let mut out = String::new();
    let mut end_tag = String::new();
    let mut i: usize = 0;
    while i < lines.len() {
        let ln = lines[i].clone();
        if end_tag != "" {
            if ln.trim_c() == end_tag { end_tag = String::new(); }
            i = i + 1;
            continue;
        }
        if out != "" { out.push_str("\n"); }
        out.push_str(ln.clone());
        let d = heredoc_delim(ln);
        if d != "" { end_tag = d; }
        i = i + 1;
    }
    out
}

fn command_head_idx(words: &Vec<String>) -> usize {
    let mut k: usize = 0;
    while k < words.len() {
        let w = words[k].clone();
        let base = std::path::file_name(w.clone());
        if is_env_assign(w.clone()) || base == "env" || w == "command" || w == "exec" || w == "time" || w == "nohup" || w == "nice" || base == "sudo" || w == "if" || w == "then" || w == "else" || w == "elif" || w == "do" || w == "while" || w == "until" || w == "!" || w == "(" || w == "{" {
            k = k + 1;
            if base == "env" {
                while k < words.len() && (words[k].starts_with("-") || is_env_assign(words[k].clone())) {
                    if words[k] == "-u" && k + 1 < words.len() { k = k + 2; continue; }
                    k = k + 1;
                }
            } else if base == "sudo" {
                while k < words.len() && (words[k].starts_with("-") || is_env_assign(words[k].clone())) {
                    let sw = words[k].clone();
                    if (sw == "-u" || sw == "-g" || sw == "-h" || sw == "-p" || sw == "-C" || sw == "-D") && k + 1 < words.len() { k = k + 2; continue; }
                    k = k + 1;
                }
            }
            continue;
        }
        if w == "timeout" && k + 2 < words.len() { k = k + 2; continue; }
        if base == "uv" && k + 2 < words.len() && words[k + 1] == "run" {
            k = k + 2;
            while k < words.len() && words[k].starts_with("-") { k = k + 1; }
            continue;
        }
        if (base == "npx" || base == "pnpx") && k + 1 < words.len() {
            k = k + 1;
            while k < words.len() && words[k].starts_with("-") { k = k + 1; }
            continue;
        }
        break;
    }
    k
}

fn is_python_bin(name: String) -> bool {
    if name == "python" || name == "python3" { return true; }
    if name.starts_with("python3.") && name.len() > 8 {
        let rest = name.slice(8, name.len());
        let b = rest.as_bytes();
        let mut i: usize = 0;
        while i < b.len() { if b[i] < 48 || b[i] > 57 { return false; } i = i + 1; }
        return true;
    }
    false
}

fn flag_has_char(flag: String, target: u8) -> bool {
    if !flag.starts_with("-") || flag.starts_with("--") || flag.len() < 2 { return false; }
    let b = flag.as_bytes();
    let mut i: usize = 1;
    while i < b.len() { if b[i] == target { return true; } i = i + 1; }
    false
}

fn extract_cmd_substs(s: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let b = s.as_bytes();
    let n = b.len();
    let mut i: usize = 0;
    let mut in_sq = false;
    let mut in_dq = false;
    while i + 1 < n {
        if in_dq && b[i] == 92 { i = i + 2; continue; }
        if !in_dq && b[i] == 39 { in_sq = !in_sq; i = i + 1; continue; }
        if !in_sq && b[i] == 34 { in_dq = !in_dq; i = i + 1; continue; }
        if !in_sq && b[i] == 36 && b[i + 1] == 40 {
            let start = i + 2;
            let mut j = start;
            let mut depth: i64 = 1;
            let mut q: u8 = 0;
            while j < n && depth > 0 {
                let c = b[j];
                if q == 0 {
                    if c == 39 || c == 34 { q = c; }
                    else if c == 40 { depth = depth + 1; }
                    else if c == 41 { depth = depth - 1; if depth == 0 { break; } }
                } else {
                    if c == 92 && q == 34 && j + 1 < n { j = j + 2; continue; }
                    if c == q { q = 0; }
                }
                j = j + 1;
            }
            if j > start { out.push(s.slice(start, j)); }
            i = j + 1;
            continue;
        }
        i = i + 1;
    }
    out
}

fn uses_inline_depth(cmd: String, depth: i64) -> bool {
    if cmd == "" || depth > 3 { return false; }
    let stripped = strip_heredoc_bodies(cmd);
    let substs = extract_cmd_substs(stripped.clone());
    let mut si: usize = 0;
    while si < substs.len() {
        if uses_inline_depth(substs[si].clone(), depth + 1) { return true; }
        si = si + 1;
    }
    let segs = split_segments(stripped);
    let mut s: usize = 0;
    while s < segs.len() {
        let words = segment_words(segs[s].clone());
        let k = command_head_idx(&words);
        if k + 1 < words.len() {
            let head = std::path::file_name(words[k].clone());
            if head == "sh" || head == "bash" || head == "zsh" {
                let mut p: usize = k + 1;
                while p + 1 < words.len() {
                    if flag_has_char(words[p].clone(), 99) {
                        let mut inner = words[p + 1].clone();
                        if inner.len() >= 2 && ((inner.starts_with("\"") && inner.ends_with("\"")) || (inner.starts_with("'") && inner.ends_with("'"))) {
                            inner = inner.slice(1, inner.len() - 1);
                        }
                        if uses_inline_depth(inner, depth + 1) { return true; }
                        break;
                    }
                    if (words[p] == "-o" || words[p] == "+o") && p + 2 < words.len() { p = p + 2; continue; }
                    if !words[p].starts_with("-") { break; }
                    p = p + 1;
                }
            } else if is_python_bin(head.clone()) {
                let mut p: usize = k + 1;
                while p < words.len() {
                    let w = words[p].clone();
                    if w == "--" { break; }
                    if w == "-m" || w == "-W" || w == "-X" { p = p + 2; continue; }
                    if w.starts_with("-m") || w.starts_with("-W") || w.starts_with("-X") { p = p + 1; continue; }
                    if w == "-" || w.starts_with("<<") || flag_has_char(w.clone(), 99) { return true; }
                    if !w.starts_with("-") { break; }
                    p = p + 1;
                }
            } else if head == "node" || head == "bun" || head == "deno" || head == "tsx" {
                let mut p: usize = k + 1;
                while p < words.len() {
                    let w = words[p].clone();
                    if w == "--" { break; }
                    if w == "-e" || w == "-p" || w == "-pe" || w == "--eval" || w == "--print" || w == "eval" || w.starts_with("--input-type") || w.starts_with("<<") || w == "-" || flag_has_char(w.clone(), 101) {
                        return true;
                    }
                    if !w.starts_with("-") { break; }
                    p = p + 1;
                }
            } else if head == "perl" {
                let mut p: usize = k + 1;
                while p < words.len() {
                    let w = words[p].clone();
                    if w == "--" { break; }
                    if w.starts_with("<<") { return true; }
                    if !w.starts_with("-") { break; }
                    if w == "-M" || w == "-m" || w == "-I" { p = p + 2; continue; }
                    if w.starts_with("-M") || w.starts_with("-m") || w.starts_with("-I") || w.starts_with("-i") { p = p + 1; continue; }
                    if flag_has_char(w.clone(), 101) || flag_has_char(w.clone(), 69) { return true; }
                    p = p + 1;
                }
            } else if head == "ruby" {
                let mut p: usize = k + 1;
                while p < words.len() {
                    let w = words[p].clone();
                    if w == "--" { break; }
                    if w.starts_with("<<") { return true; }
                    if !w.starts_with("-") { break; }
                    if w.starts_with("-r") || w.starts_with("-I") {
                        if w == "-r" || w == "-I" { p = p + 2; continue; }
                        p = p + 1; continue;
                    }
                    if flag_has_char(w.clone(), 101) { return true; }
                    p = p + 1;
                }
            }
        }
        s = s + 1;
    }
    false
}

/// True when a shell command directly invokes inline python/node/perl/ruby rather than a script file.
pub fn uses_inline_other_lang(cmd: String) -> bool {
    uses_inline_depth(cmd, 0)
}

// Match a launch, not a help/auth check or a command quoted in a script.
fn launches_agent(cmd: String) -> bool {
    for segment in split_segments(strip_heredoc_bodies(cmd)).iter() {
        let words = segment_words(segment.clone());
        let k = command_head_idx(&words);
        if k + 1 >= words.len() { continue; }
        let bin = std::path::file_name(words[k].clone());
        if !"|gauss|agy|claude|codex|gemini|".contains(format!("|{}|",bin)) { continue; }
        let first = words[k + 1].clone();
        if first == "exec" || first == "acp" || first == "-p" || first == "--print" || first == "--prompt" || first == "--model" || first == "-m" || first == "--provider" || first.starts_with("--dangerously-") { return true; }
    }
    false
}

/// Non-blocking tool-result hints: user `bashHints` plus a built-in Clack nudge when `clackFirst` is active.
pub fn bash_hints_for(cfg: &Json, cmd: String) -> String {
    let mut out = bash_hints(cmd.clone());
    if launches_agent(cmd.clone()) {
        out.push_str(if j::env("GAUSS_WORKER") == "1" { "\n[hint] Workers must not spawn nested CLI agents via bash. Report any need for delegation to the parent." } else { "\n[hint] Prefer usap_subagents and usap_hub over launching CLI agents via bash." });
    }
    if j::truth(cfg, "clackFirst") && uses_inline_other_lang(cmd.clone()) {
        let nudge = "Clack is installed: prefer `clack -e` (use `clack -e - << 'EOF'` or `clack run file.cl` for multiline or any quotes) over inline python/node/perl/ruby for JSON, file edits, and scripts (`serde_json`, `std::fs`, and `std::fs::replace_once` are built in).";
        if !out.contains("clack -e") {
            out.push_str(format!("\n[hint] {}", nudge));
        }
    }
    out
}

// One provider under both of its names. `openai` and `openai-codex` are not: they sign in differently.
fn one_provider(a: String, b: String) -> bool {
    let left = a.to_lower();
    if left == b.to_lower() { return true; }
    if left == "openai" || left == "openai-codex" { return false; }
    let names = same_provider(b);
    let mut i: usize = 0;
    while i < names.len() { if names[i] == left { return true; } i = i + 1; }
    false
}

/// The address and the key variable for the provider in use, at the start and after each change of it. Both belong to one
/// provider: another one would send its own key to that address. Flags belong to the provider Gauss started with, variables to
/// GAUSS_PROVIDER or else to that one too, and the settings of config.json to the provider the file names.
pub fn find_address(cfg: &Json) {
    let provider = j::text(cfg, "provider");
    let first = one_provider(provider.clone(), j::text(cfg, "first-provider"));
    // An empty address on the command line means the provider's own.
    let set = first && cfg.has("given-base-url");
    let mut base = String::new();
    let mut var = String::new();
    cfg.remove("api-key");
    if first {
        base = j::text(cfg, "given-base-url");
        var = j::text(cfg, "given-api-key-env");
        if cfg.has("given-api-key") { j::put(cfg, "api-key", j::text(cfg, "given-api-key")); }
    }
    let owner = j::env("GAUSS_PROVIDER");
    if if owner != "" { one_provider(owner, provider.clone()) } else { first } {
        if base == "" && !set { base = j::env("GAUSS_BASE_URL"); }
        if var == "" { var = j::env("GAUSS_API_KEY_ENV"); }
    }
    let f = load_file();
    let named = j::text(&f, "provider");
    if if named != "" { one_provider(named, provider) } else { first && j::env("GAUSS_WORKER_APART") == "" } {
        if base == "" && !set { base = j::text(&f, "baseUrl"); }
        if var == "" { var = j::text(&f, "apiKeyEnv"); }
    }
    j::put(cfg, "base-url", base);
    j::put(cfg, "api-key-env", var);
}

/// Reads the key or sign-in of the provider in use; the reason when there is none.
pub fn sign_in(cfg: &Json) -> String {
    let provider = j::text(cfg, "provider");
    if provider == j::text(cfg,"needs-gateway") && provider != "" && j::text(cfg,"base-url") == "" {
        return "The previous gateway needs a baseUrl in config.json.";
    }
    if provider == j::text(cfg,"needs-custom-key") && provider != "" && j::text(cfg,"api-key-env") == "" {
        return "The previous route needs apiKeyEnv in config.json.";
    }
    if provider == "agy" || provider == "antigravity" || provider == "claude-code" { return ""; }
    if provider == "openai-codex" {
        let auth = codex_auth::read_auth();
        let token = j::text(&auth, "api-key");
        if token == "" { return "openai-codex: sign in with codex or set GAUSS_CODEX_AUTH_PATH"; }
        j::put(cfg, "api-key", token);
        j::put(cfg, "account", j::text(&auth, "account"));
        return if j::text(cfg, "model") == "" { "specify --model <id>" } else { "" };
    }
    let mut var = j::text(cfg, "api-key-env");
    if provider == "anthropic" { if var == "" { var = "ANTHROPIC_API_KEY"; } }
    else if provider == "gemini" { if var == "" { var = "GEMINI_API_KEY"; } }
    else if provider == "openai" || provider == "openai-chat" { if var == "" { var = "OPENAI_API_KEY"; } }
    else { return format!("specify --provider {}",providers()); }
    if j::text(cfg, "model") == "" { return "specify --model <id>"; }
    if !cfg.has("api-key") { j::put(cfg, "api-key", j::env(var.clone())); }
    let key = j::text(cfg, "api-key");
    if key.contains("\n") || key.contains("\r") { return "invalid API key"; }
    if key == "" && j::text(cfg, "base-url") == "" { return format!("set {} or pass --api-key", var); }
    ""
}

/// The file cannot be read as JSON and names `key`: the caller must say so instead of going on without the setting.
pub fn broken_with(key: String) -> bool {
    let p = config_path();
    if !std::fs::is_file(p.clone()) { return false; }
    let r = std::fs::read_to_string(p);
    if r.is_err() { return false; }
    let raw: String = r.unwrap();
    let parsed = std::json::parse(raw.clone());
    if parsed.is_ok() { return false; }
    raw.contains(format!("\"{}\"", key))
}

pub fn providers() -> String { String::from("anthropic|openai|openai-chat|gemini|openai-codex|claude-code|agy") }

pub fn known_provider(name: String) -> bool {
    if name == "antigravity" { return true; } // the other name of agy
    let mut all = providers().split("|");
    let mut i: usize = 0;
    while i < all.len() { if all[i] == name { return true; } i = i + 1; }
    false
}

#[total]
pub fn default_context_window(model: String) -> i64
    ensures { result >= 128000 && result <= 2000000 }
{
    let low = model.to_lower();
    if low.contains("gemini") || low.contains("neon") { return 1048576; }
    if low.contains("opus-4") || low.contains("sonnet-4") || low.contains("sonnet-5") || low.contains("opus-5") { return 1000000; }
    if low.contains("claude") { return 200000; }
    if low.contains("gpt-5") || low.contains("gpt-6") || low.contains("codex") { return 400000; }
    200000
}

pub fn is_valid_session_id(id: String) -> bool {
    let n = id.len() as i64;
    if n < 1 || n > 128 { return false; }
    if id.to_lowercase() == ".gc-trash" || id == "." || id == ".." || id.contains("..") || id.contains("/") || id.contains("\\") { return false; }
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._-";
    let mut i: i64 = 0;
    while i < n {
        if !allowed.contains(id.slice(i as usize, (i + 1) as usize)) { return false; }
        i = i + 1;
    }
    true
}

pub fn resolve_session_path(id: String) -> String {
    if id == "" { return ""; }
    if id.starts_with("/") && std::fs::is_file(id.clone()) {
        let resolved = std::fs::canonicalize(id);
        return if resolved != "" && std::fs::is_file(resolved.clone()) { resolved } else { String::new() };
    }
    if !is_valid_session_id(id.clone()) { return ""; }
    let root = sessions_root();
    if root == "" { return ""; }
    let candidate = std::path::join(std::path::join(root, id), "transcript.json");
    if std::fs::is_file(candidate.clone()) {
        let resolved = std::fs::canonicalize(candidate.clone());
        return if resolved != "" && std::fs::is_file(resolved.clone()) { resolved } else { candidate };
    }
    ""
}

fn ymd_to_ms(y0: i64, mo: i64, d: i64, hh: i64, mm: i64, ss: i64) -> i64 {
    if y0 < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59 { return 0; }
    let y = if mo <= 2 { y0 - 1 } else { y0 };
    let era = y / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    (days * 86400 + hh * 3600 + mm * 60 + ss) * 1000
}

fn iso_to_ms(s: String) -> i64 {
    if s.len() < 19 { return 0; }
    let y = s.slice(0, 4).parse_i64().unwrap_or(0);
    let mo = s.slice(5, 7).parse_i64().unwrap_or(0);
    let d = s.slice(8, 10).parse_i64().unwrap_or(0);
    let hh = s.slice(11, 13).parse_i64().unwrap_or(-1);
    let mm = s.slice(14, 16).parse_i64().unwrap_or(-1);
    let ss = s.slice(17, 19).parse_i64().unwrap_or(-1);
    ymd_to_ms(y, mo, d, hh, mm, ss)
}

fn id_time_ms(name: String) -> i64 {
    if name.len() >= 14 && name.slice(13, 14) == "-" {
        let ms = name.slice(0, 13).parse_i64().unwrap_or(0);
        if ms >= 1000000000000 { return ms; }
    }
    if name.len() >= 14 {
        let y = name.slice(0, 4).parse_i64().unwrap_or(0);
        if y >= 2020 && y <= 2100 {
            let mo = name.slice(4, 6).parse_i64().unwrap_or(0);
            let d = name.slice(6, 8).parse_i64().unwrap_or(0);
            let hh = name.slice(8, 10).parse_i64().unwrap_or(-1);
            let mm = name.slice(10, 12).parse_i64().unwrap_or(-1);
            let ss = name.slice(12, 14).parse_i64().unwrap_or(-1);
            return ymd_to_ms(y, mo, d, hh, mm, ss);
        }
    }
    0
}

fn session_updated_ms(dir: String, name: String, reconcile: bool) -> i64 {
    let mp = std::path::join(dir, "meta.json");
    if std::fs::is_file(mp.clone()) {
        if reconcile { let _ = store::reconcile_dead_meta(mp.clone()); }
        let raw = std::fs::read_to_string(mp);
        if raw.is_ok() {
            let parsed = std::json::parse(raw.unwrap());
            if parsed.is_ok() {
                let meta: Json = parsed.unwrap();
                let ms = j::int(&meta, "updatedAtMs");
                if ms > 0 { return ms; }
                let iso = iso_to_ms(j::text(&meta, "updatedAt"));
                if iso > 0 { return iso; }
            }
        }
    }
    id_time_ms(name)
}

fn session_has_messages(tr_path: String) -> bool {
    let raw = std::fs::read_to_string(tr_path);
    if raw.is_err() { return false; }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return false; }
    let doc: Json = parsed.unwrap();
    let msgs = if doc.is_array() { doc } else { j::field(&doc, "messages") };
    msgs.is_array() && msgs.len() > 0
}

fn list_session_ids_inner(limit: i64, reconcile: bool) -> Vec<String> {
    let root = sessions_root();
    let mut ids: Vec<String> = Vec::new();
    let mut times: Vec<i64> = Vec::new();
    let rd = std::fs::read_dir(root.clone());
    if rd.is_err() { return ids; }
    let entries = rd.unwrap();
    let mut i: usize = 0;
    while i < entries.len() {
        let name = entries[i].clone();
        if !name.starts_with(".") {
            let sdir = std::path::join(root.clone(), name.clone());
            let tr = std::path::join(sdir.clone(), "transcript.json");
            if std::fs::is_file(tr) {
                ids.push(name.clone());
                times.push(session_updated_ms(sdir, name, reconcile));
            }
        }
        i = i + 1;
    }
    // Sort by last-updated timestamp descending, breaking ties by folder name descending.
    let n = ids.len();
    let mut a: usize = 0;
    while a < n {
        let mut best = a;
        let mut b = a + 1;
        while b < n {
            if times[b] > times[best] || (times[b] == times[best] && ids[b] > ids[best]) { best = b; }
            b = b + 1;
        }
        if best != a {
            let tmp = ids[a].clone();
            ids[a] = ids[best].clone();
            ids[best] = tmp;
            let tt = times[a];
            times[a] = times[best];
            times[best] = tt;
        }
        a = a + 1;
    }
    let cap = if limit < 1 { 20 } else if limit > 200 { 200 } else { limit };
    let mut out: Vec<String> = Vec::new();
    let mut k: usize = 0;
    while k < ids.len() && (k as i64) < cap {
        // Only what is shown: reading the runs of every old session would make a list slow.
        if reconcile { store::reconcile_dead_session(std::path::join(std::path::join(root.clone(), ids[k].clone()), "transcript.json")); }
        out.push(ids[k].clone());
        k = k + 1;
    }
    out
}

pub fn list_session_ids(limit: i64) -> Vec<String> {
    list_session_ids_inner(limit, true)
}

pub fn list_session_ids_readonly(limit: i64) -> Vec<String> {
    list_session_ids_inner(limit, false)
}

pub fn latest_session_path() -> String {
    let root = sessions_root();
    let ids = list_session_ids(200);
    if ids.len() == 0 { return ""; }
    let mut i: usize = 0;
    while i < ids.len() {
        let tr = std::path::join(std::path::join(root.clone(), ids[i].clone()), "transcript.json");
        if session_has_messages(tr.clone()) { return tr; }
        i = i + 1;
    }
    std::path::join(std::path::join(root, ids[0].clone()), "transcript.json")
}

pub fn print_sessions(reconcile: bool) {
    let ids = if reconcile { list_session_ids(20) } else { list_session_ids_readonly(20) };
    if ids.len() == 0 {
        println!("No saved sessions in {}", sessions_root());
        return;
    }
    let mut i: usize = 0;
    while i < ids.len() {
        println!("  {}", ids[i]);
        i = i + 1;
    }
}

pub fn split_provider_model(raw: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let slash = raw.find("/");
    if slash > 0 {
        let p = raw.slice(0, slash as usize);
        if p == "anthropic" || p == "openai" || p == "openai-chat" || p == "gemini" || p == "openai-codex" || p == "claude-code" || p == "agy" || p == "antigravity" {
            out.push(if p == "antigravity" { "agy" } else { p });
            out.push(raw.slice((slash + 1) as usize, raw.len()));
            return out;
        }
    }
    out.push("");
    out.push(raw);
    out
}

/// The provider and model that a `--model` value means. `provider/model` names both. Beside a provider that is named already, the
/// prefix is dropped; behind a gateway it stays, because there `vendor/model` is the whole name of the model.
pub fn named_route(provider: String, raw: String) -> Vec<String> {
    let pm = split_provider_model(raw.clone());
    if provider == "" { return pm; }
    let mut out: Vec<String> = Vec::new();
    out.push(provider.clone());
    out.push(if provider == "openai-chat" && pm[0] != "openai-chat" { raw } else { pm[1].clone() });
    out
}

#[test]
fn test_named_route() {
    assert!(named_route("", "gemini/model-x")[0] == "gemini");
    assert!(named_route("", "gemini/model-x")[1] == "model-x");
    assert!(named_route("", "model-x")[0] == "");
    assert!(named_route("gemini", "gemini/model-x")[1] == "model-x");
    assert!(named_route("openai-chat", "anthropic/model-x")[1] == "anthropic/model-x");
    assert!(named_route("openai-chat", "openai-chat/acme/model-x")[1] == "acme/model-x");
}

#[test]
fn test_glob_match() {
    assert!(glob_match("acme/*", "acme/model-x"));
    assert!(glob_match("ACME/*-Mini", "acme/model-mini"));
    assert!(glob_match("*", ""));
    assert!(glob_match("a*b*c", "a-b-b-c"));
    assert!(!glob_match("acme/*-mini", "acme/model-minimal"));
    assert!(!glob_match("model-x", "model-x2"));
    assert!(!glob_match("ab*ba", "aba"));
}

#[test]
fn test_config_helpers() {
    assert!(is_valid_session_id("20261220-abc123"));
    assert!(!is_valid_session_id("../etc/passwd"));
    assert!(!is_valid_session_id("a/b"));
    assert!(!is_valid_session_id("."));
    assert!(!is_valid_session_id(".."));
    assert!(!is_valid_session_id(".gc-trash"));
    assert!(!is_valid_session_id(".GC-TRASH"));
    assert!(is_valid_session_id(".gone-not-trash"));
    let prev_sessions = j::env("GAUSS_SESSIONS_DIR");
    std::env::set_var("GAUSS_SESSIONS_DIR", "relative-sessions-dir");
    let root_abs = sessions_root();
    std::env::set_var("GAUSS_SESSIONS_DIR", prev_sessions);
    assert!(root_abs.starts_with("/"));
    assert!(root_abs.ends_with("/relative-sessions-dir"));
    let sp = split_provider_model("agy/gemini-4-neon");
    assert_eq!(sp[0], "agy");
    assert_eq!(sp[1], "gemini-4-neon");
    let sp2 = split_provider_model("claude-sonnet-5-5");
    assert_eq!(sp2[0], "");
    assert_eq!(sp2[1], "claude-sonnet-5-5");
}

#[test]
fn test_bash_hints_and_instructions_defaults() {
    let prev = j::env("GAUSS_CONFIG_DIR");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-hints-test-{}", std::time::unix_ms()));
    std::fs::create_dir_all(dir.clone()).unwrap();
    let p = std::path::join(dir.clone(), "config.json");
    let body = "{\"instructions\":\"Prefer tool-x for scripts.\",\"bashHints\":[{\"match\":[\"*legacy-run -c*\",\"*legacy-run <<*\"],\"unless\":\"*--keep-legacy*\",\"hint\":\"Use modern-run instead.\"},{\"match\":\"*legacy-run -c*\",\"unless\":\"*--keep-legacy*\",\"hint\":\"Use modern-run instead.\"}]}";
    std::fs::write_atomic(p, body.to_string()).unwrap();
    std::env::set_var("GAUSS_CONFIG_DIR", dir.clone());
    let cfg = j::obj();
    apply_file_defaults(&cfg);
    assert_eq!(j::text(&cfg, "instructions"), "Prefer tool-x for scripts.");
    assert_eq!(bash_hints("legacy-run -c 'x'".to_string()), "\n[hint] Use modern-run instead.");
    assert_eq!(bash_hints("legacy-run -c 'x' --keep-legacy".to_string()), "");
    assert_eq!(bash_hints("echo hello".to_string()), "");
    assert!(uses_inline_other_lang("python3 -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("cd foo && python3 - <<'PY'\nprint(1)\nPY".to_string()));
    assert!(uses_inline_other_lang("cat a.json | python3 -c 'import json'".to_string()));
    assert!(uses_inline_other_lang("node -e 'console.log(1)'".to_string()));
    assert!(uses_inline_other_lang("perl -pe 's/a/b/' file".to_string()));
    assert!(uses_inline_other_lang("ruby -e 'puts 1'".to_string()));
    assert!(!uses_inline_other_lang("python3 scripts/check.py".to_string()));
    assert!(!uses_inline_other_lang("node scripts/build.mjs".to_string()));
    assert!(!uses_inline_other_lang("grep 'python3 -c' README.md".to_string()));
    assert!(!uses_inline_other_lang("clack -e 'println!(1)'".to_string()));
    assert!(!uses_inline_other_lang("perl -i script.pl".to_string()));
    assert!(!uses_inline_other_lang("perl -0777 script.pl".to_string()));
    assert!(!uses_inline_other_lang("cat <<'EOF'\npython3 -c 'print(1)'\nEOF".to_string()));
    assert!(uses_inline_other_lang("python3\t-c 'print(1)'".to_string()));
    let cfg_on = j::obj(); cfg_on.set("clackFirst", j::flag(true));
    let cfg_off = j::obj(); cfg_off.set("clackFirst", j::flag(false));
    assert!(launches_agent("env X=y gauss -p check"));
    assert!(!launches_agent("gauss --help; gauss login; echo gauss -p"));
    assert!(bash_hints_for(&cfg_on, "python3 -c 'print(1)'".to_string()).contains("clack -e"));
    assert_eq!(bash_hints_for(&cfg_off, "python3 -c 'print(1)'".to_string()), "");
    assert_eq!(bash_hints_for(&cfg_on, "python3 scripts/check.py".to_string()), "");
    assert!(bash_hints_for(&cfg_on, "python3 -c 'print(\"clack -e\")'".to_string()).contains("clack -e"));
    // F1 expanded inline detection
    assert!(uses_inline_other_lang("python3 -Ic 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("python3 -u -B -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("python3 - \"$A\" <<'E'\nprint(1)\nE".to_string()));
    assert!(uses_inline_other_lang("cat f | python3 -".to_string()));
    assert!(uses_inline_other_lang("python3.12 -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("/usr/bin/env python3 -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("uv run python -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("echo \"$(python3 -c 'print(1)')\"".to_string()));
    assert!(uses_inline_other_lang("bash -c \"python3 -c 'print(1)'\"".to_string()));
    assert!(uses_inline_other_lang("node -pe '1+1'".to_string()));
    assert!(uses_inline_other_lang("node --no-warnings -e 'console.log(1)'".to_string()));
    assert!(uses_inline_other_lang("npx tsx -e 'console.log(1)'".to_string()));
    assert!(uses_inline_other_lang("bun -e 'console.log(1)'".to_string()));
    assert!(uses_inline_other_lang("perl -0pe 's/a/b/' f".to_string()));
    assert!(uses_inline_other_lang("perl -lane 'print $F[0]' f".to_string()));
    assert!(uses_inline_other_lang("ruby -rjson -e 'puts 1'".to_string()));
    // F2 mixed clack -e + inline python still triggers hint
    assert!(bash_hints_for(&cfg_on, "clack -e 'println!(1)' && python3 -c 'print(2)'".to_string()).contains("clack -e"));
    assert!(uses_inline_other_lang("bash -ec \"python3 -c 'print(1)'\"".to_string()));
    assert!(uses_inline_other_lang("sudo -u root python3 -c 'print(1)'".to_string()));
    assert!(uses_inline_other_lang("echo \"don't $(python3 -c 'print(1)')\"".to_string()));
    assert!(!uses_inline_other_lang("python3 -Xtracemalloc s.py".to_string()));
    assert!(!uses_inline_other_lang("python3 -Wdefault::DeprecationWarning s.py".to_string()));
    assert!(!uses_inline_other_lang("python3 -mpy_compile s.py".to_string()));
    assert!(!uses_inline_other_lang("perl -MData::Dumper s.pl".to_string()));
    assert!(!uses_inline_other_lang("perl -i.release s.pl".to_string()));
    assert!(!uses_inline_other_lang("ruby -Ilib/test file.rb".to_string()));
    assert!(uses_inline_other_lang("bash -o pipefail -c \"python3 -c 'print(1)'\"".to_string()));
    std::env::set_var("GAUSS_CONFIG_DIR", prev);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn test_canon_and_resolve_symlink_dotdot() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-canon-test-{}", std::time::monotonic_ns()));
    let dir_a = std::path::join(dir.clone(), "a");
    let dir_b = std::path::join(dir.clone(), "b");
    let dir_b_sub = std::path::join(dir_b.clone(), "sub");
    assert!(std::fs::create_dir_all(dir_a.clone()).is_ok());
    assert!(std::fs::create_dir_all(dir_b_sub.clone()).is_ok());
    let tr_a = std::path::join(dir_a.clone(), "transcript.json");
    let tr_b = std::path::join(dir_b.clone(), "transcript.json");
    assert!(std::fs::write_atomic(tr_a.clone(), "{\"messages\":[{\"role\":\"user\",\"content\":\"A\"}]}").is_ok());
    assert!(std::fs::write_atomic(tr_b.clone(), "{\"messages\":[{\"role\":\"user\",\"content\":\"B\"}]}").is_ok());
    let link = std::path::join(dir_a.clone(), "link");
    let mut ln_args: Vec<String> = Vec::new();
    ln_args.push("-s");
    ln_args.push(dir_b_sub.clone());
    ln_args.push(link.clone());
    let r = std::process::run_timeout("/bin/ln", ln_args, "/", 5000);
    assert_eq!(r.code, 0);

    let via_link_existing = format!("{}/../transcript.json", link);
    let expected_b = std::fs::canonicalize(tr_b.clone());
    let expected_a = std::fs::canonicalize(tr_a.clone());
    assert_ne!(expected_a, expected_b);
    // Symlink MUST be expanded before `..` in resolve_session_path, canon_path, and abs_path.
    assert_eq!(resolve_session_path(via_link_existing.clone()), expected_b);
    assert_eq!(canon_path(via_link_existing.clone()), expected_b);
    assert_eq!(abs_path(via_link_existing), expected_b);

    // Not-yet-existing path under symlink + `..` resolves through symlink target, not lexical parent.
    let via_link_new = format!("{}/../new_dir/transcript.json", link);
    let expected_new = format!("{}/new_dir/transcript.json", std::fs::canonicalize(dir_b.clone()));
    assert_eq!(canon_path(via_link_new.clone()), expected_new);
    assert_eq!(abs_path(via_link_new), expected_new);

    // Refuse `..` traversal after a non-existent directory or a regular file.
    assert_eq!(canon_path(format!("{}/missing/../transcript.json", dir_a)), "");
    assert_eq!(canon_path(format!("{}/../other.json", tr_a)), "");

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn test_list_session_ids_readonly_does_not_mutate_meta() {
    let prev = j::env("GAUSS_SESSIONS_DIR");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-ro-list-{}", std::time::monotonic_ns()));
    let sdir = std::path::join(dir.clone(), "20261227000001-deadbeef");
    assert!(std::fs::create_dir_all(sdir.clone()).is_ok());
    assert!(std::fs::write_atomic(std::path::join(sdir.clone(), "transcript.json"), "{\"messages\":[]}").is_ok());
    let mp = std::path::join(sdir.clone(), "meta.json");
    let dead_meta = "{\"sessionId\":\"20261227000001-deadbeef\",\"pid\":99999999,\"turnState\":\"running\",\"updatedAtMs\":777}";
    assert!(std::fs::write_atomic(mp.clone(), dead_meta).is_ok());
    std::env::set_var("GAUSS_SESSIONS_DIR", dir.clone());
    let ids = list_session_ids_readonly(10);
    std::env::set_var("GAUSS_SESSIONS_DIR", prev);
    assert_eq!(ids.len(), 1);
    assert_eq!(ids[0], "20261227000001-deadbeef");
    // meta.json MUST NOT be mutated on disk in readonly mode.
    assert_eq!(std::fs::read_to_string(mp).unwrap(), dead_meta);
    let _ = std::fs::remove_dir_all(dir);
}