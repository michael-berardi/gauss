// Provider-neutral model discovery, caching, filtering, and CLI listing for Gauss.
// Zero built-in models, fallbacks, or vendor preferences: every entry comes from the
// active session, user configuration, remembered route, or signed-in/installed providers.

use crate::j::Blank;

const AGY_CACHE_TTL_MS: i64 = 21600000; // 6 hours

pub fn normalize_provider(raw: String) -> String {
    let p = raw.trim_c().to_lowercase();
    if p == "antigravity" || p == "agy" { return String::from("agy"); }
    if p == "claude" || p == "claude-code" { return String::from("claude-code"); }
    if p == "codex" || p == "openai-codex" { return String::from("openai-codex"); }
    if p == "anthropic" || p == "openai" || p == "openai-chat" || p == "gemini" { return p; }
    String::new()
}

pub fn valid_effort(raw: String) -> bool {
    let e = raw.trim_c().to_lowercase();
    e != "" && "|off|minimal|low|medium|high|xhigh|max|".contains(format!("|{}|", e))
}

pub fn default_efforts() -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    v.push(String::new());
    v.push(String::from("off"));
    v.push(String::from("minimal"));
    v.push(String::from("low"));
    v.push(String::from("medium"));
    v.push(String::from("high"));
    v.push(String::from("xhigh"));
    v.push(String::from("max"));
    v
}

pub fn effort_options_for(item: &Json) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    out.push(String::new());
    let list = j::field(item, "efforts");
    if list.is_array() && list.len() > 0 {
        let mut i: usize = 0;
        while i < list.len() {
            let e = j::trimmed(j::item(&list, i).as_str()).to_lowercase();
            if valid_effort(e.clone()) {
                let mut dup = false;
                let mut k: usize = 0;
                while k < out.len() { if out[k] == e { dup = true; break; } k = k + 1; }
                if !dup { out.push(e); }
            }
            i = i + 1;
        }
        let cur = j::text(item, "effort").trim_c().to_lowercase();
        if valid_effort(cur.clone()) {
            let mut has = false;
            let mut k: usize = 0;
            while k < out.len() { if out[k] == cur { has = true; break; } k = k + 1; }
            if !has { out.push(cur); }
        }
        if out.len() > 1 { return out; }
    }
    default_efforts()
}

pub fn cycle_effort(item: &Json, current: String, delta: i64) -> String {
    let opts = effort_options_for(item);
    if opts.len() == 0 { return String::new(); }
    let low = current.trim_c().to_lowercase();
    let mut idx: i64 = 0;
    let mut found = false;
    let mut i: usize = 0;
    while i < opts.len() {
        if opts[i] == low { idx = i as i64; found = true; break; }
        i = i + 1;
    }
    let n = opts.len() as i64;
    let next = if !found {
        if delta >= 0 { if n > 1 { 1 } else { 0 } } else { n - 1 }
    } else {
        ((idx + delta) % n + n) % n
    };
    opts[next as usize].clone()
}

/// Parses `"provider/model"`, `"provider/model@effort"`, `"model@effort"`, or `"model"`.
pub fn parse_route_spec(raw: String, fallback_provider: String) -> Json {
    let out = j::obj();
    let mut name = raw.trim_c();
    let mut effort = String::new();
    let parts = name.split("@");
    if parts.len() > 1 {
        let last = parts[parts.len() - 1].trim_c().to_lowercase();
        if valid_effort(last.clone()) {
            effort = last;
            let cut = name.len() - parts[parts.len() - 1].len() - 1;
            name = name.slice(0, cut).trim_c();
        }
    }
    let named = config::named_route(fallback_provider, name);
    let prov = if named[0] == "antigravity" { String::from("agy") } else { named[0].clone() };
    j::put(&out, "provider", prov);
    j::put(&out, "model", named[1].clone());
    j::put(&out, "effort", effort);
    out
}

pub fn parse_route_entry(raw: &Json) -> Json {
    let out = j::obj();
    if raw.is_str() {
        return parse_route_spec(raw.as_str(), String::new());
    }
    if !raw.is_object() { return out; }
    let raw_prov = j::text(raw, "provider");
    let prov_hint = if raw_prov == "antigravity" { String::from("agy") } else { raw_prov };
    let parsed = parse_route_spec(j::text(raw, "model"), prov_hint);
    let eff = j::text(raw, "effort").trim_c().to_lowercase();
    if valid_effort(eff.clone()) { j::put(&parsed, "effort", eff); }
    let label = j::text(raw, "label").trim_c();
    if label != "" { j::put(&parsed, "label", label); }
    let base = j::text(raw, "baseUrl").trim_c();
    if base != "" { j::put(&parsed, "baseUrl", base); }
    let cdir = j::text(raw, "configDir").trim_c();
    if cdir != "" { j::put(&parsed, "configDir", cdir); }
    let efforts = j::field(raw, "efforts");
    if efforts.is_array() && efforts.len() > 0 { parsed.set("efforts", j::copy(&efforts)); }
    parsed
}

fn clean_text(s: String) -> String {
    tui::sanitize(s).trim_c()
}

pub fn route_key(provider: String, model: String) -> String {
    format!("{}/{}", normalize_provider(provider), model.to_lowercase())
}

fn resolve_bin(name: String) -> String {
    if name == "" { return String::new(); }
    if name.starts_with("/") {
        return if store::can_run(name.clone()) { name } else { String::new() };
    }
    config::on_path(name)
}

fn read_json_obj(path: String) -> Json {
    if path == "" || !std::fs::is_file(path.clone()) { return j::obj(); }
    let raw = std::fs::read_to_string(path);
    if raw.is_err() { return j::obj(); }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return j::obj(); }
    let v: Json = parsed.unwrap();
    if !v.is_object() { return j::obj(); }
    v
}

pub fn cache_path() -> String {
    std::path::join(config::config_dir(), "models-cache.json")
}

fn codex_cache_path() -> String {
    let explicit = j::env("GAUSS_CODEX_MODELS_CACHE");
    if explicit != "" { return explicit; }
    let mut home = j::env("CODEX_HOME");
    if home == "" {
        let h = std::env::home_dir();
        if h == "" { return String::new(); }
        home = std::path::join(h, ".codex");
    }
    std::path::join(home, "models_cache.json")
}

fn agy_cache_file() -> String {
    let explicit = j::env("GAUSS_AGY_MODELS_CACHE");
    if explicit != "" { return explicit; }
    cache_path()
}

pub fn save_agy_models(items: &Json) -> bool {
    if !items.is_array() || items.len() == 0 { return false; }
    let path = agy_cache_file();
    if !path.starts_with("/") { return false; }
    let root = read_json_obj(path.clone());
    let agy_obj = j::obj();
    agy_obj.set("updatedAtMs", j::num(std::time::unix_ms()));
    agy_obj.set("models", j::copy(items));
    root.set("agy", agy_obj);
    store::replace_private(path, format!("{}\n", std::json::stringify_pretty(&root)))
}

/// Extracts model options from an AGY ACP `configOptions` payload and caches them locally.
pub fn record_agy_config_options(options: &Json) {
    if !options.is_array() { return; }
    let items = j::arr();
    let mut i: usize = 0;
    while i < options.len() {
        let opt = j::item(options, i);
        let id = j::text(&opt, "id");
        let cat = j::text(&opt, "category");
        if id == "model" || cat == "model" {
            let list = j::field(&opt, "options");
            if list.is_array() {
                let mut k: usize = 0;
                while k < list.len() {
                    let entry = j::item(&list, k);
                    let val = clean_text(j::text(&entry, "value"));
                    if val != "" && !val.contains(" ") {
                        let row = j::obj();
                        j::put(&row, "model", val);
                        let name = clean_text(j::text(&entry, "name"));
                        if name != "" { j::put(&row, "label", name); }
                        items.push(row);
                    }
                    k = k + 1;
                }
            }
        }
        i = i + 1;
    }
    if items.len() > 0 { let _ = save_agy_models(&items); }
}

/// Parses `agy models` stdout (`<model-id>\t<display-name>` lines).
pub fn parse_agy_models_output(raw: String) -> Json {
    let out = j::arr();
    let seen = j::obj();
    let clean = raw.replace("\r\n", "\n").replace("\r", "\n");
    let lines = clean.split("\n");
    let mut i: usize = 0;
    while i < lines.len() {
        let line = lines[i].clone();
        i = i + 1;
        let trimmed = clean_text(line.clone());
        if trimmed == "" { continue; }
        let low = trimmed.to_lowercase();
        if low.starts_with("fetching ") || low.starts_with("error:") || low.starts_with("usage:") || low.starts_with("warning:") {
            continue;
        }
        let tab = line.find("\t");
        let mut id = String::new();
        let mut label = String::new();
        if tab > 0 {
            id = clean_text(line.slice(0, tab as usize));
            label = clean_text(line.slice((tab + 1) as usize, line.len()));
        } else if !trimmed.contains(" ") {
            id = trimmed;
        }
        if id == "" || id.contains(" ") || id.contains("\t") { continue; }
        let key = id.to_lowercase();
        if seen.has(key.clone()) { continue; }
        seen.set(key, j::flag(true));
        let row = j::obj();
        j::put(&row, "model", id);
        if label != "" { j::put(&row, "label", label); }
        out.push(row);
    }
    out
}

pub fn should_probe_agy(force: bool) -> bool {
    if j::env("GAUSS_NO_MODEL_PROBE") == "1" { return false; }
    if resolve_bin(agy::agy_bin()) == "" { return false; }
    if force { return true; }
    let root = read_json_obj(agy_cache_file());
    let agy_obj = j::field(&root, "agy");
    if !agy_obj.is_object() { return true; }
    let list = j::field(&agy_obj, "models");
    if !list.is_array() || list.len() == 0 { return true; }
    let updated = j::int(&agy_obj, "updatedAtMs");
    updated <= 0 || (std::time::unix_ms() - updated) > AGY_CACHE_TTL_MS
}

pub fn probe_agy_sync(cfg: &Json, timeout_ms: i64) -> Json {
    let out = j::obj();
    out.set("ok", j::flag(false));
    out.set("count", j::num(0));
    if j::env("GAUSS_NO_MODEL_PROBE") == "1" {
        j::put(&out, "error", "model probe disabled");
        return out;
    }
    let bin = resolve_bin(agy::agy_bin());
    if bin == "" {
        j::put(&out, "error", "agy binary not found");
        return out;
    }
    let limit = if timeout_ms > 0 { timeout_ms } else { 15000 };
    let mut cwd = j::text(cfg, "cwd");
    if cwd == "" || !std::fs::is_dir(cwd.clone()) { cwd = String::from("/"); }
    let mut args: Vec<String> = Vec::new();
    args.push(String::from("-c"));
    args.push(String::from("exec \"$1\" models </dev/null"));
    args.push(String::from("gauss-agy-models"));
    args.push(bin);
    let res = std::process::run_timeout("/bin/sh", args, cwd, limit);
    let parsed = parse_agy_models_output(res.stdout_str.clone());
    if parsed.len() > 0 {
        let _ = save_agy_models(&parsed);
        out.set("ok", j::flag(true));
        out.set("count", j::num(parsed.len() as i64));
        return out;
    }
    let err = clean_text(if j::trimmed(res.stderr_str.clone()) != "" { res.stderr_str } else { res.stdout_str });
    j::put(&out, "error", if err != "" { err } else { String::from("agy models returned no models") });
    out
}

fn agy_probe_worker(inbox: i64) -> i64 {
    let raw = std::sync::channel_recv(inbox).unwrap_or("");
    std::sync::channel_drop(inbox);
    if raw == "" { return 0; }
    let job = j::parse_json(raw);
    let reply = j::int(&job, "reply");
    let cfg = j::field(&job, "cfg");
    let timeout_ms = j::int(&job, "timeout_ms");
    let res = probe_agy_sync(&cfg, timeout_ms);
    if reply > 0 { std::sync::channel_send(reply, j::dump(&res)); }
    0
}

pub fn start_agy_probe_async(cfg: &Json) -> i64 {
    if j::env("GAUSS_NO_MODEL_PROBE") == "1" { return 0; }
    if resolve_bin(agy::agy_bin()) == "" { return 0; }
    let inbox = std::sync::channel_new();
    let reply = std::sync::channel_new();
    let job = j::obj();
    let mini = j::obj();
    j::put(&mini, "cwd", j::text(cfg, "cwd"));
    shell::hand_on(cfg, &mini);
    job.set("cfg", mini);
    job.set("reply", j::num(reply));
    job.set("timeout_ms", j::num(15000));
    std::sync::channel_send(inbox, j::dump(&job));
    let th = std::thread::spawn(agy_probe_worker, inbox);
    if th < 1 {
        std::sync::channel_drop(inbox);
        std::sync::channel_drop(reply);
        return 0;
    }
    reply
}

fn add_candidate(order: &Json, by_key: &Json, cand: &Json, current_key: String) {
    let prov = normalize_provider(j::text(cand, "provider"));
    let model = clean_text(j::text(cand, "model"));
    if prov == "" || model == "" { return; }
    if config::route_refusal(prov.clone(), model.clone()) != "" { return; }
    let key = route_key(prov.clone(), model.clone());
    let eff = j::text(cand, "effort").trim_c().to_lowercase();
    let clean_eff = if valid_effort(eff.clone()) { eff } else { String::new() };
    let label = clean_text(j::text(cand, "label"));
    let source = clean_text(j::text(cand, "source"));
    let base = clean_text(j::text(cand, "baseUrl"));
    let cdir = clean_text(j::text(cand, "configDir"));
    let efforts = j::field(cand, "efforts");

    if by_key.has(key.clone()) {
        let existing = j::field(by_key, key.clone());
        if j::text(&existing, "label") == "" && label != "" { j::put(&existing, "label", label); }
        if j::text(&existing, "effort") == "" && clean_eff != "" && !j::truth(&existing, "current") {
            j::put(&existing, "effort", clean_eff);
        }
        if j::text(&existing, "baseUrl") == "" && base != "" { j::put(&existing, "baseUrl", base); }
        if j::text(&existing, "configDir") == "" && cdir != "" { j::put(&existing, "configDir", cdir); }
        let cur_effs = j::field(&existing, "efforts");
        if (!cur_effs.is_array() || cur_effs.len() == 0) && efforts.is_array() && efforts.len() > 0 {
            existing.set("efforts", j::copy(&efforts));
        }
        by_key.set(key, existing);
        return;
    }

    let entry = j::obj();
    j::put(&entry, "provider", prov);
    j::put(&entry, "model", model);
    j::put(&entry, "effort", clean_eff);
    j::put(&entry, "label", label);
    j::put(&entry, "source", source);
    entry.set("current", j::flag(current_key != "" && key == current_key));
    if efforts.is_array() && efforts.len() > 0 { entry.set("efforts", j::copy(&efforts)); }
    else { entry.set("efforts", j::arr()); }
    if base != "" { j::put(&entry, "baseUrl", base); }
    if cdir != "" { j::put(&entry, "configDir", cdir); }
    by_key.set(key.clone(), entry);
    order.push(j::strval(key));
}

fn load_config_models(list: &Json, seen: &Json, current_key: String) {
    let f = config::load_file();
    if !f.is_object() { return; }

    // 1. Explicit `models` list in config.json
    let explicit = j::field(&f, "models");
    if explicit.is_array() {
        let mut i: usize = 0;
        while i < explicit.len() {
            let parsed = parse_route_entry(&j::item(&explicit, i));
            j::put(&parsed, "source", "config");
            add_candidate(list, seen, &parsed, current_key.clone());
            i = i + 1;
        }
    }

    // 2. Top-level default provider/model in config.json
    let fp = j::text(&f, "provider");
    let fm = j::text(&f, "model");
    if fp != "" && fm != "" {
        let top = j::obj();
        j::put(&top, "provider", fp);
        j::put(&top, "model", fm);
        let mut fe = j::text(&f, "effort");
        if fe == "" { fe = j::text(&f, "thinking"); }
        j::put(&top, "effort", fe);
        let fb = j::text(&f, "baseUrl");
        if fb != "" { j::put(&top, "baseUrl", fb); }
        j::put(&top, "source", "config");
        add_candidate(list, seen, &top, current_key.clone());
    }

    // 3. Configured `workers` route lists in config.json (stable priority order)
    let workers = j::field(&f, "workers");
    if workers.is_object() {
        let mut order: Vec<String> = Vec::new();
        for std_k in "default hard review scout".split(" ") {
            if workers.has(std_k.clone()) { order.push(std_k); }
        }
        let all_keys = workers.keys();
        let mut ki: usize = 0;
        while ki < all_keys.len() {
            let k = all_keys[ki].clone();
            let mut present = false;
            let mut oi: usize = 0;
            while oi < order.len() { if order[oi] == k { present = true; break; } oi = oi + 1; }
            if !present { order.push(k); }
            ki = ki + 1;
        }
        let mut wi: usize = 0;
        while wi < order.len() {
            let arr = j::field(&workers, order[wi].clone());
            if arr.is_array() {
                let mut ri: usize = 0;
                while ri < arr.len() {
                    let parsed = parse_route_entry(&j::item(&arr, ri));
                    j::put(&parsed, "source", "config");
                    add_candidate(list, seen, &parsed, current_key.clone());
                    ri = ri + 1;
                }
            }
            wi = wi + 1;
        }
    }
}

fn load_recent_route(list: &Json, seen: &Json, current_key: String) {
    let path = std::path::join(config::config_dir(), "last-route.json");
    let saved = read_json_obj(path);
    let p = j::text(&saved, "provider");
    let m = j::text(&saved, "model");
    if p == "" || m == "" { return; }
    let cand = j::obj();
    j::put(&cand, "provider", p);
    j::put(&cand, "model", m);
    j::put(&cand, "effort", j::text(&saved, "effort"));
    j::put(&cand, "source", "recent");
    add_candidate(list, seen, &cand, current_key);
}

fn load_codex_models(list: &Json, seen: &Json, current_key: String) {
    let explicit = j::env("GAUSS_CODEX_MODELS_CACHE");
    if explicit == "" {
        let auth = codex_auth::read_auth();
        if j::text(&auth, "api-key") == "" { return; }
    }
    let cache = read_json_obj(codex_cache_path());
    let arr = j::field(&cache, "models");
    if !arr.is_array() { return; }
    let mut i: usize = 0;
    while i < arr.len() {
        let m = j::item(&arr, i);
        i = i + 1;
        let vis = j::text(&m, "visibility");
        if vis != "" && vis != "list" { continue; }
        let slug = clean_text(j::text(&m, "slug"));
        if slug == "" { continue; }
        let cand = j::obj();
        j::put(&cand, "provider", "openai-codex");
        j::put(&cand, "model", slug.clone());
        let dname = clean_text(j::text(&m, "display_name"));
        if dname != "" && dname.to_lowercase() != slug.to_lowercase() {
            j::put(&cand, "label", dname);
        }
        let def_lvl = j::text(&m, "default_reasoning_level").trim_c().to_lowercase();
        if valid_effort(def_lvl.clone()) { j::put(&cand, "effort", def_lvl); }
        let levels = j::field(&m, "supported_reasoning_levels");
        if levels.is_array() {
            let effs = j::arr();
            let mut li: usize = 0;
            while li < levels.len() {
                let row = j::item(&levels, li);
                let e = if row.is_str() { row.as_str() } else { j::text(&row, "effort") };
                let low = e.trim_c().to_lowercase();
                if valid_effort(low.clone()) { effs.push(j::strval(low)); }
                li = li + 1;
            }
            if effs.len() > 0 { cand.set("efforts", effs); }
        }
        j::put(&cand, "source", "codex");
        add_candidate(list, seen, &cand, current_key.clone());
    }
}

fn load_agy_cached_models(list: &Json, seen: &Json, current_key: String) {
    let explicit = j::env("GAUSS_AGY_MODELS_CACHE");
    if explicit == "" && resolve_bin(agy::agy_bin()) == "" { return; }
    let cache = read_json_obj(agy_cache_file());
    let agy_obj = j::field(&cache, "agy");
    let arr = if agy_obj.is_object() { j::field(&agy_obj, "models") } else { j::field(&cache, "models") };
    if !arr.is_array() { return; }
    let mut i: usize = 0;
    while i < arr.len() {
        let m = j::item(&arr, i);
        i = i + 1;
        let model = if m.is_str() { clean_text(m.as_str()) } else { clean_text(j::text(&m, "model")) };
        if model == "" { continue; }
        let cand = j::obj();
        j::put(&cand, "provider", "agy");
        j::put(&cand, "model", model);
        if m.is_object() { j::put(&cand, "label", clean_text(j::text(&m, "label"))); }
        j::put(&cand, "source", "agy");
        add_candidate(list, seen, &cand, current_key.clone());
    }
}

/// Discovers and unifies all configured, remembered, and provider-loaded models,
/// deduplicated and filtered through `blockedModels`.
pub fn discover(cfg: &Json) -> Json {
    let order = j::arr();
    let by_key = j::obj();
    let cur_p = normalize_provider(j::text(cfg, "provider"));
    let cur_m = clean_text(j::text(cfg, "model"));
    let cur_key = if cur_p != "" && cur_m != "" { route_key(cur_p.clone(), cur_m.clone()) } else { String::new() };

    if cur_p != "" && cur_m != "" {
        let cur = j::obj();
        j::put(&cur, "provider", cur_p);
        j::put(&cur, "model", cur_m);
        j::put(&cur, "effort", j::text(cfg, "effort"));
        j::put(&cur, "source", "current");
        add_candidate(&order, &by_key, &cur, cur_key.clone());
    }

    load_config_models(&order, &by_key, cur_key.clone());
    load_recent_route(&order, &by_key, cur_key.clone());
    load_codex_models(&order, &by_key, cur_key.clone());
    load_agy_cached_models(&order, &by_key, cur_key);

    let list = j::arr();
    let mut i: usize = 0;
    while i < order.len() {
        let k = j::item(&order, i).as_str();
        list.push(j::field(&by_key, k));
        i = i + 1;
    }
    list
}

/// Case-insensitive multi-token filter across provider, model, label, effort, and source.
pub fn filter_models(list: &Json, query: String) -> Json {
    let q = query.trim_c().to_lowercase();
    if q == "" { return j::copy(list); }
    let raw_tokens = q.split(" ");
    let mut tokens: Vec<String> = Vec::new();
    let mut ti: usize = 0;
    while ti < raw_tokens.len() {
        let t = raw_tokens[ti].trim_c();
        if t != "" { tokens.push(t); }
        ti = ti + 1;
    }
    if tokens.len() == 0 { return j::copy(list); }
    let out = j::arr();
    let mut i: usize = 0;
    while list.is_array() && i < list.len() {
        let item = j::item(list, i);
        let hay = format!(
            "{} {} {}/{} {} {} {}",
            j::text(&item, "provider"),
            j::text(&item, "model"),
            j::text(&item, "provider"),
            j::text(&item, "model"),
            j::text(&item, "label"),
            j::text(&item, "effort"),
            j::text(&item, "source")
        ).to_lowercase();
        let mut ok = true;
        let mut k: usize = 0;
        while k < tokens.len() {
            if !hay.contains(tokens[k].clone()) { ok = false; break; }
            k = k + 1;
        }
        if ok { out.push(j::copy(&item)); }
        i = i + 1;
    }
    out
}

/// Finds an exact model-id match in `list`, preferring `active_provider` when multiple providers share a model id.
pub fn find_exact_model(list: &Json, model_id: String, active_provider: String) -> Json {
    let want = model_id.trim_c().to_lowercase();
    if want == "" || !list.is_array() { return j::obj(); }
    let norm_p = normalize_provider(active_provider);
    let mut first = j::obj();
    let mut i: usize = 0;
    while i < list.len() {
        let item = j::item(list, i);
        if j::text(&item, "model").to_lowercase() == want {
            if norm_p != "" && j::text(&item, "provider") == norm_p { return item; }
            if !first.has("model") { first = item; }
        }
        i = i + 1;
    }
    first
}

pub fn format_plain_list(cfg: &Json, list: &Json) -> String {
    let mut out = String::new();
    let p = j::text(cfg, "provider");
    let m = j::text(cfg, "model");
    let e = j::text(cfg, "effort");
    if p != "" && m != "" {
        if e != "" { out.push_str(format!("Current route: {} / {} (effort: {})", p, m, e)); }
        else { out.push_str(format!("Current route: {} / {}", p, m)); }
    } else {
        out.push_str("Current route: none");
    }
    if !list.is_array() || list.len() == 0 {
        out.push_str("\nNo configured or cached models found. Switch with: /model <provider>/<model> [effort]");
        return out;
    }
    out.push_str(format!("\nAvailable models ({}):", list.len()));
    let mut i: usize = 0;
    while i < list.len() {
        let item = j::item(list, i);
        let mark = if j::truth(&item, "current") { "*" } else { " " };
        let eff = j::text(&item, "effort");
        let lbl = j::text(&item, "label");
        let src = j::text(&item, "source");
        let mut line = format!("\n  {} {} / {}", mark, j::text(&item, "provider"), j::text(&item, "model"));
        if eff != "" { line.push_str(format!("  @{}", eff)); }
        if lbl != "" { line.push_str(format!("  ({})", lbl)); }
        if src != "" { line.push_str(format!("  [{}]", src)); }
        out.push_str(line);
        i = i + 1;
    }
    out
}

pub fn print_cli(cfg: &Json, refresh: bool) {
    if should_probe_agy(refresh) {
        let _ = probe_agy_sync(cfg, 12000);
    }
    let list = discover(cfg);
    if j::truth(cfg, "json") {
        let payload = j::obj();
        let cur = j::obj();
        j::put(&cur, "provider", j::text(cfg, "provider"));
        j::put(&cur, "model", j::text(cfg, "model"));
        j::put(&cur, "effort", j::text(cfg, "effort"));
        payload.set("current", cur);
        payload.set("models", list);
        println!("{}", j::dump(&payload));
        return;
    }
    println!("{}", format_plain_list(cfg, &list));
}

#[test]
fn test_parse_agy_models_output_and_filtering() {
    let raw = "Fetching available models...\nalpha-fast\tAlpha Fast\nbeta-pro\tBeta Pro (High)\nError: ignored line\nalpha-fast\tDuplicate\ngamma-solo\n";
    let parsed = parse_agy_models_output(String::from(raw));
    assert_eq!(parsed.len(), 3);
    assert_eq!(j::text(&j::item(&parsed, 0), "model"), "alpha-fast");
    assert_eq!(j::text(&j::item(&parsed, 0), "label"), "Alpha Fast");
    assert_eq!(j::text(&j::item(&parsed, 2), "model"), "gamma-solo");
}

#[test]
fn test_discover_unifies_enriches_and_filters_blocked() {
    let prev_cfg = j::env("GAUSS_CONFIG_DIR");
    let prev_codex = j::env("GAUSS_CODEX_MODELS_CACHE");
    let prev_agy = j::env("GAUSS_AGY_MODELS_CACHE");
    let prev_probe = j::env("GAUSS_NO_MODEL_PROBE");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-models-test-{}", std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    std::env::set_var("GAUSS_CONFIG_DIR", dir.clone());
    std::env::set_var("GAUSS_NO_MODEL_PROBE", "1");

    let cfg_json = r#"{
        "models": ["anthropic/model-one@medium", {"provider": "openai-chat", "model": "vendor/local-x", "label": "Local X", "baseUrl": "http://127.0.0.1:9/v1"}],
        "workers": {"default": ["openai-codex/codex-a@xhigh", "agy/agy-a", "agy/blocked-old"]},
        "blockedModels": [{"match": "*/blocked-*", "reason": "retired"}]
    }"#;
    assert!(std::fs::write_atomic(config::config_path(), cfg_json).is_ok());

    let codex_file = std::path::join(dir.clone(), "codex-cache.json");
    let codex_json = r#"{"models":[
        {"slug":"codex-a","display_name":"Codex A","visibility":"list","default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"},{"effort":"xhigh"}]},
        {"slug":"blocked-codex","display_name":"Blocked Codex","visibility":"list"},
        {"slug":"hidden-codex","display_name":"Hidden","visibility":"hide"}
    ]}"#;
    assert!(std::fs::write_atomic(codex_file.clone(), codex_json).is_ok());
    std::env::set_var("GAUSS_CODEX_MODELS_CACHE", codex_file);

    let agy_file = std::path::join(dir.clone(), "agy-cache.json");
    let agy_json = r#"{"agy":{"updatedAtMs":1,"models":[
        {"model":"agy-a","label":"AGY Model A"},
        {"model":"agy-b","label":"AGY Model B"},
        {"model":"blocked-agy","label":"Blocked AGY"}
    ]}}"#;
    assert!(std::fs::write_atomic(agy_file.clone(), agy_json).is_ok());
    std::env::set_var("GAUSS_AGY_MODELS_CACHE", agy_file);

    let cfg = j::parse_json(r#"{"provider":"agy","model":"agy-a","effort":"high"}"#);
    let list = discover(&cfg);
    // Expected: agy/agy-a (current, enriched with label), anthropic/model-one, openai-chat/vendor/local-x, openai-codex/codex-a (enriched), agy/agy-b
    assert_eq!(list.len(), 5);
    assert!(j::truth(&j::item(&list, 0), "current"));
    assert_eq!(j::text(&j::item(&list, 0), "model"), "agy-a");
    assert_eq!(j::text(&j::item(&list, 0), "label"), "AGY Model A");
    assert_eq!(j::text(&j::item(&list, 0), "effort"), "high");

    // Verify codex-a kept xhigh from workers and gained label + efforts from codex cache
    let filtered = filter_models(&list, String::from("codex xhigh"));
    assert_eq!(filtered.len(), 1);
    let ca = j::item(&filtered, 0);
    assert_eq!(j::text(&ca, "model"), "codex-a");
    assert_eq!(j::text(&ca, "label"), "Codex A");
    assert_eq!(j::text(&ca, "effort"), "xhigh");
    assert_eq!(j::field(&ca, "efforts").len(), 3);
    assert_eq!(cycle_effort(&ca, String::from("high"), 1), "xhigh");
    assert_eq!(cycle_effort(&ca, String::from("xhigh"), 1), "");

    // Blocked and hidden models must never appear
    assert_eq!(filter_models(&list, String::from("blocked")).len(), 0);
    assert_eq!(filter_models(&list, String::from("hidden")).len(), 0);

    std::env::set_var("GAUSS_CONFIG_DIR", prev_cfg);
    std::env::set_var("GAUSS_CODEX_MODELS_CACHE", prev_codex);
    std::env::set_var("GAUSS_AGY_MODELS_CACHE", prev_agy);
    std::env::set_var("GAUSS_NO_MODEL_PROBE", prev_probe);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn test_record_agy_config_options() {
    let prev_agy = j::env("GAUSS_AGY_MODELS_CACHE");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-agy-opts-{}", std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let agy_file = std::path::join(dir.clone(), "models-cache.json");
    std::env::set_var("GAUSS_AGY_MODELS_CACHE", agy_file.clone());
    let opts = j::parse_json(r#"[{"id":"model","currentValue":"m1","options":[{"value":"m1","name":"Model One"},{"value":"m2","name":"Model Two"}]}]"#);
    record_agy_config_options(&opts);
    let saved = read_json_obj(agy_file);
    let arr = j::field(&j::field(&saved, "agy"), "models");
    assert_eq!(arr.len(), 2);
    assert_eq!(j::text(&j::item(&arr, 1), "label"), "Model Two");
    std::env::set_var("GAUSS_AGY_MODELS_CACHE", prev_agy);
    let _ = std::fs::remove_dir_all(dir);
}
