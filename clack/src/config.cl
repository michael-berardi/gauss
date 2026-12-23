// Provider-neutral Gauss configuration loader, session discovery, and context-window helpers.
// Zero built-in default models or providers: routes come only from CLI flags, env, or user config.json.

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

pub fn sessions_root() -> String {
    let explicit = j::env("GAUSS_SESSIONS_DIR");
    if explicit != "" { return explicit; }
    let xdg = j::env("XDG_DATA_HOME");
    if xdg != "" { return std::path::join(std::path::join(xdg, "gauss"), "sessions"); }
    std::path::join(std::path::join(std::path::join(std::env::home_dir(), ".local"), "share"), "gauss/sessions")
}

/// Commands find the running session here, never one inherited from the program that started Gauss.
pub fn export_session(path: String) {
    std::env::set_var("GAUSS_TRANSCRIPT", path.clone());
    std::env::set_var("GAUSS_SESSION", if path == "" { "" } else { std::path::parent(path) });
}

pub fn load_file() -> Json {
    let p = config_path();
    if !std::fs::is_file(p.clone()) { return j::obj(); }
    let r = std::fs::read_to_string(p);
    if r.is_err() { return j::obj(); }
    let parsed = std::json::parse(r.unwrap());
    if parsed.is_err() { return j::obj(); }
    let v: Json = parsed.unwrap();
    if !v.is_object() { return j::obj(); }
    v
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
    if j::text(cfg, "base-url") == "" {
        let b = j::text(&f, "baseUrl");
        if b != "" { j::put(cfg, "base-url", b); }
    }
    if j::text(cfg, "api-key-env") == "" {
        let k = j::text(&f, "apiKeyEnv");
        if k != "" { j::put(cfg, "api-key-env", k); }
    }
    let cw = j::int(&f, "contextWindow");
    if cw > 0 && j::env("GAUSS_CONTEXT_WINDOW") == "" {
        cfg.set("context", j::num(cw));
    }
    let mo = j::int(&f, "maxOutputTokens");
    if mo > 0 && j::int(cfg, "max-output") <= 0 { cfg.set("max-output", j::num(mo)); }
    let mt = j::int(&f, "maxTurns");
    if mt > 0 { cfg.set("max-turns", j::num(mt)); cfg.set("turns-given", j::flag(true)); }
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
    if id.contains("..") || id.contains("/") || id.contains("\\") { return false; }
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
    if id.starts_with("/") && std::fs::is_file(id.clone()) { return id; }
    if !is_valid_session_id(id.clone()) { return ""; }
    let candidate = std::path::join(std::path::join(sessions_root(), id), "transcript.json");
    if std::fs::is_file(candidate.clone()) { return candidate; }
    ""
}

pub fn list_session_ids(limit: i64) -> Vec<String> {
    let root = sessions_root();
    let mut ids: Vec<String> = Vec::new();
    let rd = std::fs::read_dir(root.clone());
    if rd.is_err() { return ids; }
    let entries = rd.unwrap();
    let mut i: usize = 0;
    while i < entries.len() {
        let name = entries[i].clone();
        if !name.starts_with(".") {
            let tr = std::path::join(std::path::join(root.clone(), name.clone()), "transcript.json");
            if std::fs::is_file(tr) {
                ids.push(name);
            }
        }
        i = i + 1;
    }
    // Sort lexicographically descending (session dirs are timestamp-prefixed YYYYMMDDHHMMSS-*)
    let n = ids.len();
    let mut a: usize = 0;
    while a < n {
        let mut best = a;
        let mut b = a + 1;
        while b < n {
            if ids[b] > ids[best] { best = b; }
            b = b + 1;
        }
        if best != a {
            let tmp = ids[a].clone();
            ids[a] = ids[best].clone();
            ids[best] = tmp;
        }
        a = a + 1;
    }
    let cap = if limit < 1 { 20 } else if limit > 200 { 200 } else { limit };
    let mut out: Vec<String> = Vec::new();
    let mut k: usize = 0;
    while k < ids.len() && (k as i64) < cap {
        out.push(ids[k].clone());
        k = k + 1;
    }
    out
}

pub fn latest_session_path() -> String {
    let ids = list_session_ids(1);
    if ids.len() == 0 { return ""; }
    std::path::join(std::path::join(sessions_root(), ids[0].clone()), "transcript.json")
}

pub fn print_sessions() {
    let ids = list_session_ids(20);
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
    let sp = split_provider_model("agy/gemini-4-neon");
    assert_eq!(sp[0], "agy");
    assert_eq!(sp[1], "gemini-4-neon");
    let sp2 = split_provider_model("claude-sonnet-5-5");
    assert_eq!(sp2[0], "");
    assert_eq!(sp2[1], "claude-sonnet-5-5");
}
