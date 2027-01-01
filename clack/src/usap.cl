// Clack has one process-wide pipe table. Allocate and retire handles
// under one lock; each live pipe has exactly one reader/writer.
// USAP v2 runtime: contract-verified DAG (dependsOn) wave scheduling +
// canonicalized disjoint ownedPaths enforcement + atomic run snapshots.
use crate::j::Blank;

// The outer shell must not print $0 (which may be the full command) on the
// terminal. Its script still redirects the program's stderr to the caller.
pub fn spawn_pipe(cfg: &Json, program: String, args: Vec<String>, cwd: String) -> i64 {
    let bin = shell::program(cfg);
    let mut quiet: Vec<String> = Vec::new();
    if bin != "" { quiet.push("--pipe-shell"); quiet.push(program.clone()); }
    let mut i: usize = 0;
    while i < args.len() {
        // Standalone unit tests do not run the Gauss entry point.
        quiet.push(if bin == "" && i == 1 { format!("exec 2>/dev/null; {}",args[i]) } else { args[i].clone() });
        i = i + 1;
    }
    let lock = j::int(cfg,"pipe-lock");
    std::sync::mutex_lock(lock);
    let h = std::process::pipe_spawn(if bin == "" { program } else { bin },quiet,cwd);
    std::sync::mutex_unlock(lock);
    h
}

pub fn finish_pipe(cfg: &Json, h: i64, kill: bool) -> i64 {
    let lock = j::int(cfg,"pipe-lock");
    std::sync::mutex_lock(lock);
    let mut code: i64 = -1;
    if kill { std::process::pipe_kill(h); }
    else { code = std::process::pipe_wait(h); }
    std::sync::mutex_unlock(lock);
    code
}

fn state_file(cfg: &Json, id: String) -> String {
    format!("{}/{}.json",j::text(cfg,"run-dir"),id)
}

// Dispatch is serialized within a conversation. Keep the sortable timestamp but drop the
// second clock: copying two long numbers led to mixed-up IDs in status and wait calls.
fn next_run_id(cfg: &Json, now: i64) -> String {
    let mut stamp = now;
    let mut id = format!("usap-{}",stamp);
    while std::fs::exists(state_file(cfg,id.clone())) {
        stamp = stamp + 1;
        id = format!("usap-{}",stamp);
    }
    id
}

fn jobs_file_for(state_path: String) -> String {
    format!("{}.jobs.json",state_path)
}

fn read_state(file: String) -> Json {
    let bytes = std::fs::read_to_string(file);
    if bytes.is_err() { return j::obj(); }
    let parsed = std::json::parse(bytes.unwrap());
    if parsed.is_err() { return j::obj(); }
    parsed.unwrap()
}

fn save_state(file: String, run: &Json) -> bool {
    let body = j::dump(run);
    if std::fs::write_atomic(file.clone(),body.clone()).is_ok() { return true; }
    std::time::sleep_ms(10);
    std::fs::write_atomic(file,body).is_ok()
}

// ---- Contract-verified lexical+canonical path normalization & disjointness ----

/// Collapse `.` and `..` path segments lexically (preserving absolute `/` root).
pub fn collapse_path(raw: String) -> String {
    let mut s = raw.trim_c().replace("\\","/");
    while s.contains("//") { s = s.replace("//","/"); }
    let is_abs = s.starts_with("/");
    let parts = s.split("/");
    let mut stack: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let seg = parts[i].clone();
        if seg == "" || seg == "." {
            // skip
        } else if seg == ".." {
            if stack.len() > 0 && stack[stack.len() - 1] != ".." {
                stack.pop();
            } else if !is_abs {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
        i = i + 1;
    }
    if stack.len() == 0 {
        if is_abs { return "/"; }
        return ".";
    }
    let mut out = if is_abs { String::from("/") } else { String::new() };
    i = 0;
    while i < stack.len() {
        if i > 0 { out.push_str("/"); }
        out.push_str(stack[i].clone());
        i = i + 1;
    }
    out
}

// Resolve existing path components and symlinks BEFORE applying subsequent `..` segments,
// so `/repo/link/../file` (where `link -> /other/sub`) resolves physically to `/other/file`.
fn canonicalize_prefix(p: String) -> String {
    let raw = p.trim_c().replace("\\","/");
    if !raw.starts_with("/") { return collapse_path(raw); }
    let parts = raw.split("/");
    let mut cur = String::from("/");
    let mut i: usize = 0;
    while i < parts.len() {
        let seg = parts[i].clone();
        i = i + 1;
        if seg == "" || seg == "." { continue; }
        if seg == ".." {
            if std::fs::exists(cur.clone()) {
                cur = collapse_path(std::fs::canonicalize(cur));
            }
            cur = collapse_path(if cur == "/" { String::from("/") } else { format!("{}/..", cur) });
            if std::fs::exists(cur.clone()) {
                cur = collapse_path(std::fs::canonicalize(cur));
            }
            continue;
        }
        let next = if cur == "/" { format!("/{}", seg) } else { format!("{}/{}", cur, seg) };
        if std::fs::exists(next.clone()) {
            cur = collapse_path(std::fs::canonicalize(next));
        } else {
            cur = next;
        }
    }
    if std::fs::exists(cur.clone()) {
        return collapse_path(std::fs::canonicalize(cur));
    }
    collapse_path(cur)
}

fn strip_trailing_globstar(raw: String) -> String {
    let mut s = raw.trim_c().replace("\\","/");
    while s.ends_with("/**") {
        s = s.slice(0, s.len() - 3);
        while s.len() > 1 && s.ends_with("/") { s = s.slice(0, s.len() - 1); }
    }
    s
}

pub fn owned_path_error(raw: String, label: String) -> String {
    let trimmed = raw.trim_c().replace("\\","/");
    if trimmed == "" { return format!("usap_subagents: worker '{}' ownedPaths entry must be a non-empty path", label); }
    if trimmed == "/**" || trimmed == "**" || trimmed == "*" {
        return format!("usap_subagents: worker '{}' ownedPaths entry '{}' is too broad; pass a specific file or directory path", label, raw);
    }
    let cleaned = strip_trailing_globstar(trimmed);
    if cleaned == "" {
        return format!("usap_subagents: worker '{}' ownedPaths entry '{}' resolves to an empty root; pass a plain file or directory path", label, raw);
    }
    if cleaned.contains("*") || cleaned.contains("?") {
        return format!("usap_subagents: worker '{}' ownedPaths entry '{}' contains an unsupported glob pattern; pass a plain file or directory path (trailing /** is normalized to its directory)", label, raw);
    }
    String::new()
}

pub fn norm_owned_path(raw: String, base_cwd: String) -> String {
    let cleaned = strip_trailing_globstar(raw);
    if cleaned == "" { return ""; }
    let expanded = expand_home(cleaned);
    if expanded.starts_with("/") { return canonicalize_prefix(expanded); }
    let base = expand_home(base_cwd.trim_c());
    if base != "" {
        let b = canonicalize_prefix(base);
        if b == "/" { return canonicalize_prefix(format!("/{}",expanded)); }
        return canonicalize_prefix(format!("{}/{}",b,expanded));
    }
    collapse_path(expanded)
}

pub fn paths_overlap(raw_a: String, raw_b: String) -> bool {
    let a = collapse_path(raw_a);
    let b = collapse_path(raw_b);
    if a == b || a == "." || b == "." || a == "/" || b == "/" { return true; }
    if b.starts_with(format!("{}/",a)) { return true; }
    if a.starts_with(format!("{}/",b)) { return true; }
    false
}

fn find_label_index(labels: &Vec<String>, target: String) -> i64 {
    let mut i: usize = 0;
    while i < labels.len() {
        if labels[i] == target { return i as i64; }
        i = i + 1;
    }
    -1
}

/// Strictly parse optional string array field (`dependsOn` or `ownedPaths`).
/// Returns { ok: bool, error: String, values: [string] }.
fn parse_string_list(task: &Json, key: String, lbl: String) -> Json {
    let out = j::obj();
    let vals = j::arr();
    if !task.is_object() || !task.has(key.clone()) {
        out.set("ok",j::flag(true));
        out.set("values",vals);
        return out;
    }
    let raw = j::field(task,key.clone());
    if !raw.is_array() {
        out.set("ok",j::flag(false));
        j::put(&out,"error",format!("usap_subagents: worker '{}' {} must be an array of non-empty strings",lbl,key));
        return out;
    }
    let mut i: usize = 0;
    while i < raw.len() {
        let el = j::item(&raw,i);
        if !el.is_str() || j::trimmed(el.as_str()) == "" {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("usap_subagents: worker '{}' {} entries must be non-empty strings",lbl,key));
            return out;
        }
        vals.push(j::strval(j::trimmed(el.as_str())));
        i = i + 1;
    }
    out.set("ok",j::flag(true));
    out.set("values",vals);
    out
}

fn depends_transitively(dep_matrix: &Json, n: usize, src: usize, dst: usize) -> bool {
    let mut visited: Vec<i64> = Vec::new();
    let mut i: usize = 0;
    while i < n { visited.push(0); i = i + 1; }
    let mut frontier: Vec<usize> = Vec::new();
    frontier.push(src);
    let mut head: usize = 0;
    while head < frontier.len() {
        let cur = frontier[head];
        head = head + 1;
        let row = j::item(dep_matrix,cur);
        let mut k: usize = 0;
        while k < row.len() {
            let nxt = j::item(&row,k).as_i64() as usize;
            if nxt == dst { return true; }
            if nxt < n && visited[nxt] == 0 {
                visited[nxt] = 1;
                frontier.push(nxt);
            }
            k = k + 1;
        }
    }
    false
}

pub fn expand_home(p: String) -> String {
    let s = p.trim_c();
    if s == "" || !s.starts_with("~") { return s; }
    let mut home = j::env("HOME");
    if home == "" { home = std::env::home_dir(); }
    if home == "" { return s; }
    if s == "~" { return home; }
    if s.starts_with("~/") { return std::path::join(home,s.slice(2,s.len())); }
    s
}

fn expand_dirs(raw: String) -> String {
    let s = raw.trim_c();
    if s == "" || !s.contains("~") { return s; }
    let sep = if s.contains(",") { "," } else if s.contains(":") { ":" } else { "" };
    if sep == "" { return expand_home(s); }
    let parts = s.split(sep);
    let mut out = String::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let item = expand_home(parts[i].clone());
        if item != "" {
            if out != "" { out.push_str(sep); }
            out.push_str(item);
        }
        i = i + 1;
    }
    out
}

fn resolve_worker_cwd(task: &Json, default_cwd: String) -> String {
    let mut c = expand_home(j::text(task,"cwd"));
    let base = expand_home(default_cwd);
    if c == "" { c = base.clone(); }
    if c == "" { return ""; }
    if !c.starts_with("/") && base != "" {
        c = std::path::join(base,c);
    }
    canonicalize_prefix(c)
}

/// Validate USAP batch: unique trimmed labels, strict string-array dependsOn/ownedPaths,
/// valid acyclic dependsOn DAG, and canonicalized disjoint ownedPaths across all
/// potentially concurrent workers (not ordered by transitive dependsOn).
/// Returns { ok: bool, error: String, waves: [int], normPaths: [[string]] }.
pub fn validate_plan(tasks: &Json, default_cwd: String) -> Json {
    let out = j::obj();
    let count = if tasks.is_array() { tasks.len() } else { 0 };
    if !tasks.is_array() || count == 0 || count > 32 || core::usap_batch_valid(count as i64) == 0 {
        out.set("ok",j::flag(false));
        if count == 0 {
            j::put(&out,"error","usap_subagents: no tasks given. Pass tasks: [{ label, task, ... }] (or tasksJson, or single-worker task), or action: \"help\" for usage and routes.");
        } else {
            j::put(&out,"error",format!("this call has {} tasks and a run takes 1 to 32: put the rest into another run",count));
        }
        return out;
    }
    let n = tasks.len();
    let mut labels: Vec<String> = Vec::new();
    let norm_paths = j::arr();
    let raw_deps = j::arr();
    let mut i: usize = 0;
    while i < n {
        let task = j::item(tasks,i);
        let lbl = task_label(&task,i);
        if find_label_index(&labels,lbl.clone()) >= 0 {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("usap_subagents: duplicate worker label '{}'",lbl));
            return out;
        }
        labels.push(lbl.clone());

        let d_res = parse_string_list(&task,"dependsOn",lbl.clone());
        if !j::truth(&d_res,"ok") { out.set("ok",j::flag(false)); j::put(&out,"error",j::text(&d_res,"error")); return out; }
        raw_deps.push(j::field(&d_res,"values"));

        if task.is_object() && task.has("constraints") {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("usap_subagents: worker '{}' constraints belong at the batch root; put worker-specific rules in task",lbl));
            return out;
        }
        let reads = parse_string_list(&task,"readPaths",lbl.clone());
        if !j::truth(&reads,"ok") { out.set("ok",j::flag(false)); j::put(&out,"error",j::text(&reads,"error")); return out; }
        let p_res = parse_string_list(&task,"ownedPaths",lbl.clone());
        if !j::truth(&p_res,"ok") { out.set("ok",j::flag(false)); j::put(&out,"error",j::text(&p_res,"error")); return out; }
        let p_vals = j::field(&p_res,"values");
        let wcwd = resolve_worker_cwd(&task,default_cwd.clone());
        let np_row = j::arr();
        let mut pi: usize = 0;
        while pi < p_vals.len() {
            let raw_p = j::item(&p_vals,pi).as_str();
            let perr = owned_path_error(raw_p.clone(), lbl.clone());
            if perr != "" { out.set("ok",j::flag(false)); j::put(&out,"error",perr); return out; }
            let np = norm_owned_path(raw_p,wcwd.clone());
            np_row.push(j::strval(np));
            pi = pi + 1;
        }
        norm_paths.push(np_row);
        i = i + 1;
    }

    // Build index adjacency list for dependsOn
    let dep_matrix = j::arr();
    i = 0;
    while i < n {
        let deps = j::item(&raw_deps,i);
        let row = j::arr();
        let mut k: usize = 0;
        while k < deps.len() {
            let dep_lbl = j::item(&deps,k).as_str();
            let di = find_label_index(&labels,dep_lbl.clone());
            if di < 0 {
                out.set("ok",j::flag(false));
                j::put(&out,"error",format!("usap_subagents: worker '{}' dependsOn unknown label '{}'",labels[i],dep_lbl));
                return out;
            }
            if (di as usize) == i {
                out.set("ok",j::flag(false));
                j::put(&out,"error",format!("usap_subagents: worker '{}' cannot depend on itself",labels[i]));
                return out;
            }
            row.push(j::num(di));
            k = k + 1;
        }
        dep_matrix.push(row);
        i = i + 1;
    }

    // Compute topological waves in at most n relaxation passes (detects cycles)
    let mut waves: Vec<i64> = Vec::new();
    i = 0;
    while i < n {
        let row = j::item(&dep_matrix,i);
        if row.len() == 0 { waves.push(0); } else { waves.push(-1); }
        i = i + 1;
    }
    let mut pass: usize = 0;
    while pass < n {
        let mut changed = false;
        i = 0;
        while i < n {
            if waves[i] < 0 {
                let row = j::item(&dep_matrix,i);
                let mut all_ready = true;
                let mut max_w: i64 = 0;
                let mut k: usize = 0;
                while k < row.len() {
                    let di = j::item(&row,k).as_i64() as usize;
                    if waves[di] < 0 { all_ready = false; }
                    else if waves[di] > max_w { max_w = waves[di]; }
                    k = k + 1;
                }
                let cand_w = max_w + 1;
                let n_i64 = n as i64;
                if all_ready && cand_w >= 0 && n_i64 >= 1 && n_i64 <= 32 {
                    waves[i] = core::usap_wave_bound(cand_w, n_i64);
                    changed = true;
                }
            }
            i = i + 1;
        }
        if !changed { break; }
        pass = pass + 1;
    }
    i = 0;
    while i < n {
        if waves[i] < 0 {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("usap_subagents: dependency cycle detected involving worker '{}'",labels[i]));
            return out;
        }
        i = i + 1;
    }

    // Enforce disjoint canonicalized ownedPaths across concurrent workers
    i = 0;
    while i < n {
        let pi = j::item(&norm_paths,i);
        let mut k: usize = i + 1;
        while k < n {
            let ordered = depends_transitively(&dep_matrix,n,i,k) || depends_transitively(&dep_matrix,n,k,i);
            if !ordered && pi.len() > 0 {
                let pk = j::item(&norm_paths,k);
                let mut a: usize = 0;
                while a < pi.len() {
                    let pa = j::item(&pi,a).as_str();
                    let mut b: usize = 0;
                    while b < pk.len() {
                        let pb = j::item(&pk,b).as_str();
                        if paths_overlap(pa.clone(),pb.clone()) {
                            out.set("ok",j::flag(false));
                            j::put(&out,"error",format!(
                                "usap_subagents: overlapping ownedPaths between concurrent workers '{}' ({}) and '{}' ({}); assign disjoint paths or order with dependsOn",
                                labels[i], pa, labels[k], pb
                            ));
                            return out;
                        }
                        b = b + 1;
                    }
                    a = a + 1;
                }
            }
            k = k + 1;
        }
        i = i + 1;
    }
    let waves_json = j::arr();
    i = 0;
    while i < n { waves_json.push(j::num(waves[i])); i = i + 1; }
    out.set("ok",j::flag(true));
    out.set("waves",waves_json);
    out.set("normPaths",norm_paths);
    out.set("deps",raw_deps);
    out
}

// Shared per-user directory for active USAP ownedPaths claims across simultaneous Gauss sessions.
fn claims_dir() -> String {
    let custom = j::env("GAUSS_USAP_CLAIMS_DIR").trim_c();
    if custom != "" { return expand_home(custom); }
    let mut home = j::env("HOME");
    if home == "" { home = std::env::home_dir(); }
    if home == "" { return String::new(); }
    std::path::join(std::path::join(std::path::join(home, ".local/share/gauss"), "sessions"), ".usap-claims")
}

fn claim_file_path(dir: String, run_id: String, pid: i64) -> String {
    let safe_id = run_id.replace("/", "_").replace("..", "_");
    std::path::join(dir, format!("claim-{}-{}.json", pid, safe_id))
}

fn acquire_claims_lock(dir: String) -> i64 {
    if dir == "" { return -1; }
    if !store::private_folder(dir.clone()) { return -1; }
    store::lock_dir(dir)
}

fn release_claims_lock(fd: i64) {
    store::unlock_dir(fd);
}

fn has_any_owned_paths(norm_paths: &Json) -> bool {
    let mut i: usize = 0;
    while i < norm_paths.len() {
        let row = j::item(norm_paths, i);
        if row.is_array() && row.len() > 0 { return true; }
        i = i + 1;
    }
    false
}

fn pid_from_claim_filename(name: String) -> i64 {
    if !name.starts_with("claim-") { return 0; }
    let rest = name.slice(6, name.len());
    let dash = rest.find("-");
    if dash <= 0 { return 0; }
    rest.slice(0, dash as usize).parse_i64().unwrap_or(0)
}

fn check_cross_session_claims(dir: String, norm_paths: &Json, tasks: &Json, self_run_id: String) -> String {
    if !has_any_owned_paths(norm_paths) { return String::new(); }
    if dir == "" || !std::fs::is_dir(dir.clone()) {
        return String::from("usap_subagents: cannot access cross-session path claims directory; no worker was started");
    }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() {
        return String::from("usap_subagents: cannot scan cross-session path claims; no worker was started");
    }
    let names: Vec<String> = entries.unwrap();
    let me = store::current_pid();
    for name in names.iter() {
        if !name.starts_with("claim-") || !name.ends_with(".json") { continue; }
        let full = std::path::join(dir.clone(), name.clone());
        let raw_res = std::fs::read_to_string(full.clone());
        if raw_res.is_err() {
            let fpid = pid_from_claim_filename(name.clone());
            if fpid >= 1 && fpid != me && !store::other_gauss(fpid, 0) {
                let _ = std::fs::remove_file(full);
                continue;
            }
            return format!("usap_subagents: cannot read active cross-session path claim {}; no worker was started", name);
        }
        let parsed = std::json::parse(raw_res.unwrap());
        if parsed.is_err() {
            let fpid = pid_from_claim_filename(name.clone());
            if fpid >= 1 && fpid != me && !store::other_gauss(fpid, 0) {
                let _ = std::fs::remove_file(full);
                continue;
            }
            return format!("usap_subagents: corrupt active cross-session path claim {}; no worker was started", name);
        }
        let claim: Json = parsed.unwrap();
        let fpid = pid_from_claim_filename(name.clone());
        let c_run_id = if claim.is_object() { j::text(&claim, "runId") } else { String::new() };
        let c_pid = if claim.is_object() { j::int(&claim, "pid") } else { 0 };
        let c_started = if claim.is_object() { j::int(&claim, "startedAt") } else { 0 };
        let workers = if claim.is_object() { j::field(&claim, "workers") } else { j::obj() };
        let mut valid_shape = claim.is_object() && fpid >= 1 && c_pid >= 1 && c_pid == fpid && c_run_id != "" && workers.is_array() && workers.len() > 0;
        if valid_shape {
            let mut vi: usize = 0;
            while vi < workers.len() {
                let w = j::item(&workers, vi);
                let wp = if w.is_object() { j::field(&w, "paths") } else { j::obj() };
                if !w.is_object() || !wp.is_array() || wp.len() == 0 { valid_shape = false; break; }
                let mut pi: usize = 0;
                while pi < wp.len() {
                    if j::item(&wp, pi).as_str().trim() == "" { valid_shape = false; break; }
                    pi = pi + 1;
                }
                if !valid_shape { break; }
                vi = vi + 1;
            }
        }
        if !valid_shape {
            let c_dead = c_pid < 1 || (c_pid != me && !store::other_gauss(c_pid, c_started));
            let f_dead = fpid >= 1 && fpid != me && !store::other_gauss(fpid, 0);
            if f_dead && c_dead {
                let _ = std::fs::remove_file(full);
                continue;
            }
            return format!("usap_subagents: malformed active cross-session path claim {}; no worker was started", name);
        }
        if c_run_id == self_run_id && c_pid == me { continue; }
        // Reconcile dead owners only after OS liveness check (never discard a live owner's claim during drain).
        if c_pid != me && !store::other_gauss(c_pid, c_started) {
            let _ = std::fs::remove_file(full);
            continue;
        }
        let mut wi: usize = 0;
        while wi < workers.len() {
            let w = j::item(&workers, wi);
            let wpaths = j::field(&w, "paths");
            if wpaths.len() > 0 {
                let mut ti: usize = 0;
                while ti < norm_paths.len() {
                    let tp = j::item(norm_paths, ti);
                    let mut a: usize = 0;
                    while a < tp.len() {
                        let pa = j::item(&tp, a).as_str();
                        let mut b: usize = 0;
                        while b < wpaths.len() {
                            let pb = j::item(&wpaths, b).as_str();
                            if paths_overlap(pa.clone(), pb.clone()) {
                                let t_obj = j::item(tasks, ti);
                                return format!(
                                    "usap_subagents: worker '{}' ({}) overlaps with active run {} (pid {}) worker '{}' ({})",
                                    task_label(&t_obj, ti), pa, c_run_id, c_pid, j::text(&w, "label"), pb
                                );
                            }
                            b = b + 1;
                        }
                        a = a + 1;
                    }
                    ti = ti + 1;
                }
            }
            wi = wi + 1;
        }
    }
    String::new()
}

fn write_run_claim_unlocked(dir: String, run_file: String, run: &Json) -> bool {
    if dir == "" { return false; }
    let rid = j::text(run, "runId");
    let pid = j::int(run, "pid");
    if rid == "" || pid < 1 { return false; }
    let cpath = claim_file_path(dir.clone(), rid.clone(), pid);
    let active_workers = j::arr();
    if j::text(run, "state") == "running" {
        let workers = j::field(run, "workers");
        let mut i: usize = 0;
        while workers.is_array() && i < workers.len() {
            let w = j::item(&workers, i);
            let st = j::text(&w, "status");
            if st == "running" || st == "queued" || st == "waiting" {
                let wpaths = j::field(&w, "ownedPaths");
                if wpaths.is_array() && wpaths.len() > 0 {
                    let item = j::obj();
                    j::put(&item, "label", j::text(&w, "label"));
                    item.set("paths", wpaths);
                    active_workers.push(item);
                }
            }
            i = i + 1;
        }
    }
    if active_workers.len() == 0 {
        let _ = std::fs::remove_file(cpath);
        return true;
    }
    let claim = j::obj();
    j::put(&claim, "runId", rid);
    claim.set("pid", j::num(pid));
    claim.set("startedAt", j::num(j::int(run, "startedAt")));
    j::put(&claim, "file", run_file);
    claim.set("workers", active_workers);
    store::replace_file(cpath, j::dump(&claim))
}

// Re-reads latest persisted run snapshot under the claims flock so out-of-order calls never resurrect released paths.
// While shutdown() is draining worker threads (DRAINING != 0), in-flight workers must not release claims before joining.
fn sync_run_claim_opts(run_file: String, fallback: &Json, allow_during_drain: bool) {
    if !allow_during_drain && signals::draining() { return; }
    let dir = claims_dir();
    if dir == "" { return; }
    let fd = acquire_claims_lock(dir.clone());
    if fd < 0 { return; }
    if !allow_during_drain && signals::draining() {
        release_claims_lock(fd);
        return;
    }
    let latest = if run_file != "" && std::fs::is_file(run_file.clone()) { read_state(run_file.clone()) } else { j::obj() };
    if latest.has("runId") {
        let _ = write_run_claim_unlocked(dir, run_file, &latest);
    } else {
        let _ = write_run_claim_unlocked(dir, run_file, fallback);
    }
    release_claims_lock(fd);
}

fn sync_run_claim(run_file: String, fallback: &Json) { sync_run_claim_opts(run_file, fallback, false); }

fn check_active_runs_overlap(cfg: &Json, norm_paths: &Json, tasks: &Json) -> String {
    let active = active_runs_snapshot(cfg);
    let mut r: usize = 0;
    while r < active.len() {
        let run = j::item(&active,r);
        let run_id = j::text(&run,"runId");
        let workers = j::field(&run,"workers");
        let mut wi: usize = 0;
        while wi < workers.len() {
            let w = j::item(&workers,wi);
            let st = j::text(&w,"status");
            if st == "running" || st == "queued" || st == "waiting" {
                let wpaths = j::field(&w,"ownedPaths");
                if wpaths.is_array() && wpaths.len() > 0 {
                    let mut ti: usize = 0;
                    while ti < norm_paths.len() {
                        let tp = j::item(norm_paths,ti);
                        let mut a: usize = 0;
                        while a < tp.len() {
                            let pa = j::item(&tp,a).as_str();
                            let mut b: usize = 0;
                            while b < wpaths.len() {
                                let pb = j::item(&wpaths,b).as_str();
                                if paths_overlap(pa.clone(),pb.clone()) {
                                    let t_obj = j::item(tasks,ti);
                                    return format!(
                                        "usap_subagents: worker '{}' ({}) overlaps with active background run {} worker '{}' ({})",
                                        task_label(&t_obj,ti), pa, run_id, j::text(&w,"label"), pb
                                    );
                                }
                                b = b + 1;
                            }
                            a = a + 1;
                        }
                        ti = ti + 1;
                    }
                }
            }
            wi = wi + 1;
        }
        r = r + 1;
    }
    ""
}

fn find_worker_status(workers: &Json, lbl: String) -> String {
    let mut i: usize = 0;
    while i < workers.len() {
        let row = j::item(workers,i);
        if j::text(&row,"label") == lbl { return j::text(&row,"status"); }
        i = i + 1;
    }
    ""
}

fn find_worker_truth(workers: &Json, lbl: String, key: String) -> bool {
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(workers,i);
        if j::text(&w,"label") == lbl { return j::truth(&w,key); }
        i = i + 1;
    }
    false
}

fn find_worker_text(workers: &Json, lbl: String, key: String) -> String {
    let mut i: usize = 0;
    while i < workers.len() {
        let row = j::item(workers,i);
        if j::text(&row,"label") == lbl { return j::text(&row,key); }
        i = i + 1;
    }
    ""
}

// A long answer goes into a file of its own beside the run. The run keeps its start and its end and says where the rest is.
fn kept_output(row: &Json, run: String, index: i64, output: String) -> String {
    if output.len() <= 16384 { return output; }
    let file = format!("{}.{}.txt",run.slice(0,run.len() - 5),index);
    let head = store::preview(output.clone(),9600);
    let tail = store::tail_preview(output.clone(),6400);
    let place = if std::fs::write_atomic(file.clone(),output.clone()).is_ok() { j::put(row,"outputFile",file.clone()); format!("the whole answer is in {}",file) } else { String::from("the whole answer could not be saved") };
    format!("{}\n[... {} bytes omitted; {}]\n{}",head,output.len() - head.len() - tail.len(),place,tail)
}

// Serialize read/modify/write. Readers see complete snapshots via atomic rename.
// Advances DAG waves: unblocks waiting workers once all dependsOn complete, fails closed
// if deferred job payload is missing, or cascades cancellation on upstream failure.
fn update_worker(job: &Json, requested: String, output: String) -> bool {
    let lock = j::int(job,"state-lock");
    let queue = j::int(job,"queue");
    let path = j::text(job,"file");
    let mut to_enqueue: Vec<String> = Vec::new();
    let mut finished = false;
    let mut saved = false;
    std::sync::mutex_lock(lock);
    let run = read_state(path.clone());
    let idx_w = j::int(job,"index");
    let run_cancelling = j::truth(&run,"cancelRequested");
    let w_cancelling = worker_cancel_requested(&run, idx_w);
    let worker_cancelling = run_cancelling || w_cancelling;
    if j::text(&run,"state") == "running" && !(worker_cancelling && (requested == "running" || requested == "queued")) {
        let status = if worker_cancelling { String::from("cancelled") } else { requested };
        let workers = j::field(&run,"workers");
        let mut next = j::arr();
        let mut i: usize = 0;
        while i < workers.len() {
            let row = j::item(&workers,i);
            if (i as i64) == j::int(job,"index") {
                if status == "running" {
                    if !job.has("tried") { row.set("startedAt",j::num(std::time::unix_ms())); }
                }
                else if status != "queued" { row.set("endedAt",j::num(std::time::unix_ms())); }
                let mut keys = "provider model effort".split(" ");
                let mut k: usize = 0;
                while k < keys.len() { j::put(&row,keys[k].clone(),j::text(job,keys[k].clone())); k = k + 1; }
                if job.has("tried") { row.set("tried",j::field(job,"tried")); }
                if job.has("used") { row.set("usage",j::field(job,"used")); }
                if job.has("waited") { row.set("putLast",j::field(job,"waited")); }
                if j::int(job,"final_turns") > 0 { row.set("turns",j::num(j::int(job,"final_turns"))); }
                if j::int(job,"final_tool_calls") > 0 { row.set("toolCalls",j::num(j::int(job,"final_tool_calls"))); }
                j::put(&row,"status",status.clone());
                let mut verdict = j::text(job,"outcome");
                if verdict == "" && status == "completed" { verdict = review_verdict(output.clone()); }
                let refused = status == "completed" && plain_refusal(output.clone(), &row);
                if refused { row.set("declined", j::flag(true)); }
                if verdict == "" && status == "completed" && did_nothing(job,&row) { verdict = "NO_WORK"; }
                if verdict == "" && refused { verdict = "BLOCKED"; }
                if verdict != "" { j::put(&row,"verdict",verdict); }
                // Its answer holds this. What a stopped or failed worker said last is all there is of its work.
                if status == "completed" { row.remove("said"); }
                j::put(&row,"output",kept_output(&row,path.clone(),i as i64,output.clone()));
            }
            next.push(row);
            i = i + 1;
        }

        // Advance DAG wave transitions until fixed point (rebuilding array so updates persist)
        let jobs_path = jobs_file_for(path.clone());
        let jobs_store = read_state(jobs_path.clone());
        let mut progressed = true;
        while progressed {
            progressed = false;
            let rebuilt = j::arr();
            let mut wi: usize = 0;
            while wi < next.len() {
                let row = j::item(&next,wi);
                if j::text(&row,"status") == "waiting" {
                    let deps = j::field(&row,"dependsOn");
                    let mut all_done = true;
                    let mut failed_dep = String::new();
                    let mut idle_dep = false;
                    let mut di: usize = 0;
                    while di < deps.len() {
                        let dep_lbl = j::item(&deps,di).as_str();
                        let dst = find_worker_status(&next,dep_lbl.clone());
                        let dep_v = find_worker_text(&next,dep_lbl.clone(),"verdict");
                        idle_dep = dst == "completed" && (dep_v == "NO_WORK" || dep_v == "BLOCKED" || find_worker_truth(&next,dep_lbl.clone(),"declined"));
                        if dst == "failed" || dst == "cancelled" || idle_dep {
                            failed_dep = dep_lbl;
                            all_done = false;
                            break;
                        }
                        if dst != "completed" { all_done = false; }
                        di = di + 1;
                    }
                    if failed_dep != "" {
                        j::put(&row,"status","cancelled");
                        row.set("endedAt",j::num(std::time::unix_ms()));
                        j::put(&row,"output",if idle_dep { format!("held back: '{}' did none of its work, see its output",failed_dep) } else { format!("skipped: upstream dependency '{}' did not succeed",failed_dep) });
                        if idle_dep { run.set("held",j::flag(true)); }
                        progressed = true;
                    } else if all_done {
                        let key = format!("{}",wi);
                        if jobs_store.is_object() && jobs_store.has(key.clone()) {
                            j::put(&row,"status","queued");
                            row.set("startedAt",j::num(std::time::unix_ms()));
                            let pending_job = j::field(&jobs_store,key);
                            let mut upstream = String::new();
                            let mut ui: usize = 0;
                            while ui < deps.len() {
                                let dl = j::item(&deps,ui).as_str();
                                let whole = find_worker_text(&next,dl.clone(),"output");
                                let mut dout = store::preview(whole.clone(),2048);
                                if dout.len() < whole.len() { dout.push_str(format!("\n[cut here; the rest is in {}, worker {}]",path,dl)); }
                                if dout != "" {
                                    upstream.push_str(format!("\nUpstream result [{}]:\n{}\n",dl,dout));
                                }
                                ui = ui + 1;
                            }
                            if upstream != "" {
                                j::put(&pending_job,"prompt",format!("{}\n{}",j::text(&pending_job,"prompt"),upstream));
                            }
                            to_enqueue.push(j::dump(&pending_job));
                        } else {
                            // Fail closed: never transition to queued without an enqueueable job
                            j::put(&row,"status","failed");
                            j::put(&row,"output","missing deferred DAG job payload");
                        }
                        progressed = true;
                    }
                }
                rebuilt.push(row);
                wi = wi + 1;
            }
            next = rebuilt;
        }

        let mut pending = false;
        let mut failed = false;
        let mut completed = false;
        i = 0;
        while i < next.len() {
            let row = j::item(&next,i);
            let s = j::text(&row,"status");
            if s == "running" || s == "queued" || s == "waiting" { pending = true; }
            if s == "failed" { failed = true; }
            if s == "completed" { completed = true; }
            i = i + 1;
        }
        run.set("workers",next);
        if !pending {
            finished = true;
            if run_cancelling { j::put(&run,"state","cancelled"); }
            else if failed || j::truth(&run,"held") { j::put(&run,"state","failed"); }
            else if completed { j::put(&run,"state","completed"); }
            else { j::put(&run,"state","cancelled"); }
        }
        saved = save_state(path.clone(),&run);
    }
    std::sync::mutex_unlock(lock);
    // No new process or sidecar deletion unless the transition is durable.
    if !saved { return false; }
    sync_run_claim(path.clone(), &run);
    if finished {
        let _ = std::fs::remove_file(jobs_file_for(path));
        remove_temp_images(&run);
    }
    if queue > 0 {
        let mut qi: usize = 0;
        while qi < to_enqueue.len() {
            std::sync::channel_send(queue,to_enqueue[qi].clone());
            qi = qi + 1;
        }
    }
    true
}

fn update_worker_progress(job: &Json, prog: &Json) {
    let lock = j::int(job,"state-lock");
    let path = j::text(job,"file");
    std::sync::mutex_lock(lock);
    let run = read_state(path.clone());
    if j::text(&run,"state") == "running" {
        let workers = j::field(&run,"workers");
        let mut next = j::arr();
        let mut changed = false;
        let mut i: usize = 0;
        while i < workers.len() {
            let row = j::item(&workers,i);
            if (i as i64) == j::int(job,"index") && j::text(&row,"status") == "running" {
                let wpid = j::int(prog,"pid");
                if wpid > 0 { row.set("pid",j::num(wpid)); }
                if prog.has("turns") { row.set("turns",j::num(j::int(job,"final_turns") + j::int(prog,"turns"))); }
                if prog.has("toolCalls") { row.set("toolCalls",j::num(j::int(job,"final_tool_calls") + j::int(prog,"toolCalls"))); }
                let lt = j::text(prog,"lastTool");
                if lt != "" { j::put(&row,"lastTool",lt); }
                if j::text(prog,"said") != "" { j::put(&row,"said",j::text(prog,"said")); }
                if j::int(prog,"images") > 0 { row.set("imagesDelivered",j::num(j::int(prog,"images"))); }
                let upd = j::int(prog,"updatedAt");
                row.set("updatedAt",j::num(if upd > 0 { upd } else { std::time::unix_ms() }));
                changed = true;
            }
            next.push(row);
            i = i + 1;
        }
        if changed {
            run.set("workers",next);
            let _ = save_state(path,&run);
        }
    }
    std::sync::mutex_unlock(lock);
}

fn worker_cancel_requested(run: &Json, idx: i64) -> bool {
    let workers = j::field(run,"workers");
    if !workers.is_array() || idx < 0 || (idx as usize) >= workers.len() { return false; }
    let w = j::item(&workers, idx as usize);
    j::truth(&w,"cancelRequested") || j::text(&w,"status") == "cancelled"
}

fn active(job: &Json) -> bool {
    let file = j::text(job,"file");
    let idx = j::int(job,"index");
    let run = read_state(file.clone());
    j::text(&run,"state") == "running" && !j::truth(&run,"cancelRequested") && !worker_cancel_requested(&run, idx) && !std::fs::exists(j::text(job,"stop")) && !std::fs::exists(format!("{}.halt-{}", file, idx))
}

pub fn parent_alive() -> bool {
    // A signal ends the work of this Gauss just as the end of its parent does.
    if signals::pending() { return false; }
    if j::env("GAUSS_WORKER") != "1" { return true; }
    let halt = j::env("GAUSS_WORKER_HALT");
    if halt != "" && std::fs::exists(halt) { return false; }
    let ppid_s = j::env("GAUSS_PARENT_PID").trim_c();
    if ppid_s == "" { return true; }
    let ppid = ppid_s.parse_i64().unwrap_or(0);
    if ppid <= 1 { return true; }
    signals::pid_alive(ppid)
}

pub fn format_empty_exit_error(stop_reason: String, turns: i64) -> String {
    if stop_reason == "max_turns" {
        return format!("worker reached max-turns ({} turns) without a final answer; retry with higher maxTurns or narrower scope", turns);
    }
    if stop_reason != "" {
        return format!("worker exited 0 with empty text (stopReason={}, turns={})", stop_reason, turns);
    }
    String::from("worker exited 0 with empty output")
}

fn append_raw_line(acc: String, line: String) -> String {
    if line == "" { return acc; }
    let all = if acc == "" { line } else { format!("{}\n{}", acc, line) };
    if all.len() <= 4096 { return all; }
    // The start says what was run; the last lines say why it failed.
    let mark = "\n...(truncated)...\n";
    let head = store::preview(all.clone(), 1024);
    let room = 4096 - head.len() - mark.len();
    format!("{}{}{}", head, mark, store::tail_preview(all, room))
}

// A worker is bounded by its turns. This limit is only for one that hangs, so it is far above any real piece of work.
fn worker_limit_ms() -> i64 {
    let set = j::env("GAUSS_WORKER_LIMIT_MS").parse_i64().unwrap_or(0);
    if set > 0 { set } else { 21600000 }
}

fn span(ms: i64) -> String {
    if ms >= 7200000 { format!("{} hours",ms / 3600000) } else if ms >= 120000 { format!("{} minutes",ms / 60000) } else { format!("{} seconds",ms / 1000) }
}

// The route cannot do this work now: a used-up plan, a missing sign-in, a model that is not offered. `why` is what Gauss or the
// provider said, never the words of the model. A task that failed for a reason of its own would fail on the next route too.
fn route_out(why: String) -> bool {
    if claude_code::is_limit_error(why.clone()) || claude_code::is_auth_error(why.clone()) { return true; }
    let low = why.to_lower();
    let codes = "401|402|403|404|429|503|529".split("|");
    let mut i: usize = 0;
    // A bare number may stand for anything, so it counts only where a provider's status stands.
    while i < codes.len() { if low.contains(format!("http {}:",codes[i])) || low.contains(format!("api error: {} ",codes[i])) { return true; } i = i + 1; }
    let signs = "no reply from the server|quota|rate limit|rate-limit|rate_limit|too many requests|resource_exhausted|payment required|account is available|_api_key or pass|sign in with codex|may not exist or you may not have access|model_not_found|not_found_error|unknown model|overloaded|sent nothing for|binary not found|(blockedmodels in".split("|");
    i = 0;
    while i < signs.len() { if low.contains(signs[i].clone()) { return true; } i = i + 1; }
    false
}

// The provider will not do this task. Whether another one gets it is for the parent to decide: Gauss never sends flagged
// content on by itself.
fn declined(why: String) -> bool {
    let low = why.to_lower();
    let signs = "cyber_policy|content_policy|content policy|content_filter|content filter|safety_policy|usage policy|usage policies|prohibited_content|flagged for|blocked by safety|response was blocked".split("|");
    let mut i: usize = 0;
    while i < signs.len() { if low.contains(signs[i].clone()) { return true; } i = i + 1; }
    false
}

// ---- Routes with a used-up plan, for every Gauss of this user ----

fn cooldown_file() -> String { update::cache_path("route-cooldowns.json") }

fn cooldown_key(route: &Json) -> String {
    let dir = j::text(route,"config-dir");
    let base = j::text(route,"base-url");
    format!("{}{}{}",route_name(route),if dir != "" { format!(" {}",dir) } else { "" },if base != "" { format!(" {}",base) } else { "" })
}

// "Resets in 1h53m", "resets in 2 days 4 hours", "try again in 45 minutes": the time in ms, or 0.
pub fn resets_in(why: String) -> i64 {
    let low = why.to_lower();
    let mut at: i64 = -1;
    for lead in "resets in |reset in |reset after |try again in |retry in ".split("|").iter() {
        if at < 0 { let hit: i64 = low.find(lead.clone()); if hit >= 0 { at = hit + lead.len() as i64; } }
    }
    if at < 0 { return 0; }
    let b = low.as_bytes();
    let mut i = at as usize;
    let mut total: i64 = 0;
    while i < b.len() {
        while i < b.len() && ((b[i] as i64) == 32 || (b[i] as i64) == 44) { i = i + 1; }
        let from = i;
        let mut n: i64 = 0;
        while i < b.len() && (b[i] as i64) >= 48 && (b[i] as i64) <= 57 && i - from < 9 { n = n * 10 + (b[i] as i64) - 48; i = i + 1; }
        if i == from { break; }
        // Parts of a second do not matter.
        if i < b.len() && (b[i] as i64) == 46 { i = i + 1; while i < b.len() && (b[i] as i64) >= 48 && (b[i] as i64) <= 57 { i = i + 1; } }
        if i < b.len() && (b[i] as i64) == 32 { i = i + 1; }
        let word = i;
        while i < b.len() && (b[i] as i64) >= 97 && (b[i] as i64) <= 122 { i = i + 1; }
        let unit = low.slice(word,i);
        let one: i64 = if unit == "d" || unit.starts_with("day") { 86400000 } else if unit == "h" || unit.starts_with("hour") || unit.starts_with("hr") { 3600000 }
            else if unit == "m" || unit.starts_with("min") { 60000 } else if unit == "s" || unit.starts_with("sec") { 1000 } else { 0 };
        if one == 0 { break; }
        total = total + n * one;
    }
    total
}

// Only a used-up plan or a limit has a time after which the route works again; a missing sign-in has none.
fn used_up(why: String) -> bool {
    if claude_code::is_limit_error(why.clone()) { return true; }
    let low = why.to_lower();
    low.contains("quota") || low.contains("rate limit") || low.contains("rate_limit") || low.contains("http 429") || low.contains("too many requests") || low.contains("resource_exhausted")
}

// Until when the route of a failed worker is tried last, or 0. A provider that names no time gets ten minutes; a week is the
// longest a plan waits.
fn cools_until(why: String, named: i64, now: i64) -> i64 {
    if !used_up(why.clone()) && named <= now { return 0; }
    let told = resets_in(why);
    let until = if told > 0 { now + told } else if named > now { named } else { now + 600000 };
    if until > now + 604800000 { now + 604800000 } else { until }
}

fn cool(route: &Json, until: i64) {
    // A session that saves nothing also leaves no word of its routes.
    if !j::truth(route,"no-persist") { cool_in(cooldown_file(),route,until); }
}

fn cool_in(file: String, route: &Json, until: i64) {
    let now = std::time::unix_ms();
    let key = cooldown_key(route);
    if until <= now && !update::read_object(file.clone()).has(key.clone()) { return; }
    // Workers of several Gauss can end together. Each reads what the one before wrote; a drive without locks costs a second.
    let mut held: i64 = -1;
    let dir = std::path::parent(file.clone());
    if dir.starts_with("/") && store::private_folder(dir.clone()) {
        let mut tries: i64 = 100;
        while held < 0 && tries > 0 { held = store::try_lock(dir.clone()); if held < 0 { std::time::sleep_ms(10); } tries = tries - 1; }
    }
    let all = update::read_object(file.clone());
    let keys = all.keys();
    let kept = j::obj();
    let mut i: usize = 0;
    while i < keys.len() { if keys[i] != key && j::int(&all,keys[i].clone()) > now { kept.set(keys[i].clone(),j::field(&all,keys[i].clone())); } i = i + 1; }
    if until > now { kept.set(key,j::num(until)); }
    let _ = update::write_object(file,&kept);
    if held >= 0 { std::net::close(held); }
}

// What a task names itself stays first: only the routes behind it change places.
fn cooled_behind(named: bool, routes: &Json, all: &Json, now: i64, waited: &Json) -> Json {
    if !named || routes.len() < 2 { return cooled_last(routes,all,now,waited); }
    let out = j::single(j::item(routes,0));
    let rest = j::arr();
    let mut i: usize = 1;
    while i < routes.len() { rest.push(j::item(routes,i)); i = i + 1; }
    let order = cooled_last(&rest,all,now,waited);
    i = 0;
    while i < order.len() { out.push(j::item(&order,i)); i = i + 1; }
    out
}

// The routes that are out go behind the others and none is dropped: the plan may be back early, or be the only one there is.
fn cooled_last(routes: &Json, all: &Json, now: i64, waited: &Json) -> Json {
    let notes = j::arr();
    let ready = j::arr();
    let late = j::arr();
    let mut i: usize = 0;
    while i < routes.len() {
        let r = j::item(routes,i);
        let until = j::int(all,cooldown_key(&r));
        if until > now && until <= now + 604800000 && routes.len() > 1 {
            notes.push(j::strval(format!("{} is used up for {}",route_name(&r),span(until - now))));
            late.push(r);
        } else { ready.push(r); }
        i = i + 1;
    }
    // With all of them out the order stays, and nothing was put behind anything.
    if ready.len() == 0 { return j::copy(routes); }
    i = 0;
    while i < notes.len() { waited.push(j::item(&notes,i)); i = i + 1; }
    i = 0;
    while i < late.len() { ready.push(j::item(&late,i)); i = i + 1; }
    ready
}

// The worker's own verdict on its provider counts more than the words of the error.
fn hands_over(res: &Json) -> bool {
    if declined(j::text(res,"why")) { return false; }
    let verdict = j::text(res,"verdict");
    if verdict != "" { verdict == "out" } else { route_out(j::text(res,"why")) }
}

fn remaining_ms(job: &Json) -> i64 {
    j::int(job,"limit_ms") - (std::time::monotonic_ns() - j::int(job,"start_ns")) / 1000000
}

fn run_worker(first: &Json) {
    if !active(first) { return; }
    let job = j::copy(first);
    if !job.has("base_prompt") { j::put(&job,"base_prompt",j::text(first,"prompt")); }
    if j::int(&job,"start_ns") <= 0 { job.set("start_ns",j::num(std::time::monotonic_ns())); }
    if j::int(&job,"limit_ms") <= 0 { job.set("limit_ms",j::num(worker_limit_ms())); }
    if !job.has("turn_cap") { job.set("turn_cap",j::num(j::int(first,"turns"))); }
    let mut spent = if job.has("used") { j::field(&job,"used") } else { j::obj() };
    let cap = j::int(&job,"turn_cap");
    let mut attempt_no: i64 = j::int(&job,"attempt");
    while true {
        let left_turns = if cap == 0 { 0 } else { cap - j::int(&job,"final_turns") };
        job.set("turns",j::num(left_turns));
        job.set("attempt",j::num(attempt_no));
        attempt_no = attempt_no + 1;
        if !update_worker(&job,"running","") || !active(&job) || remaining_ms(&job) <= 0 {
            let _ = update_worker(&job,"failed","Worker stopped before launch: cancelled, out of time, or state could not be saved.");
            return;
        }
        let res = attempt(&job);
        // A route that gave up halfway was paid for as well.
        if res.has("used") { spent = add_cost(&spent,&j::field(&res,"used")); job.set("used",j::copy(&spent)); }
        let turns = j::int(&job,"final_turns") + j::int(&res,"turns");
        job.set("final_turns",j::num(turns));
        job.set("final_tool_calls",j::num(j::int(&job,"final_tool_calls") + j::int(&res,"toolCalls")));
        let why = j::text(&res,"why");
        if j::truth(&res,"no_calls") { job.set("no_calls",j::flag(true)); } else { job.remove("no_calls"); }
        if j::text(&res,"status") == "failed" {
            if declined(why.clone()) { j::put(&job,"outcome","declined"); }
            let until = if j::text(&res,"verdict") == "task" { 0 } else { cools_until(why.clone(),j::int(&res,"until"),std::time::unix_ms()) };
            if until > 0 { cool(&job,until); }
        } else { cool(&job,0); }
        let left = j::field(&job,"next");
        let exhausted = remaining_ms(&job) <= 0 || (cap > 0 && j::truth(&job,"turns-given") && turns >= cap);
        if exhausted || j::text(&res,"status") != "failed" || !left.is_array() || left.len() == 0 || !hands_over(&res) || !active(&job) {
            let _ = update_worker(&job,j::text(&res,"status"),j::text(&res,"output"));
            return;
        }
        let old_bucket = provider_bucket(j::text(&job,"provider"),j::text(&job,"base-url"));
        let here = route_name(&job);
        let said = store::preview(why,300);
        let tried = if job.has("tried") { j::field(&job,"tried") } else { j::arr() };
        tried.push(j::strval(format!("{}: {}",here,said)));
        job.set("tried",tried);
        job.remove("provider-assumed");
        take_route(&job,&j::item(&left,0));
        let rest = j::arr();
        let mut i: usize = 1;
        while i < left.len() { rest.push(j::item(&left,i)); i = i + 1; }
        job.set("next",rest);
        j::put(&job,"prompt",format!("{}\n\n[An earlier worker on this task ({}) had to stop: {}. Check what it left behind and repeat nothing that is done.]",j::text(&job,"base_prompt"),here,said));
        let new_bucket = provider_bucket(j::text(&job,"provider"),j::text(&job,"base-url"));
        let queue = j::int(&job,"queue");
        if new_bucket != old_bucket && queue > 0 {
            job.set("attempt",j::num(attempt_no));
            if !update_worker(&job,"queued","") {
                let _ = update_worker(&job,"failed","Worker stopped before failover: cancelled or state could not be saved.");
                return;
            }
            std::sync::channel_send(queue,j::dump(&job));
            return;
        }
    }
}

fn ended(status: String, output: String, why: String) -> Json {
    let res = j::obj();
    j::put(&res,"status",status);
    j::put(&res,"output",output);
    j::put(&res,"why",why);
    res
}

// What the worker's own JSON says about its cost, in three numbers.
fn cost_of(usage: &Json) -> Json {
    let out = j::obj();
    out.set("input",j::num(j::int(usage,"input") + j::int(usage,"cacheRead") + j::int(usage,"cacheWrite")));
    out.set("output",j::num(j::int(usage,"output")));
    if usage.has("costUsd") { out.set("costUsd",j::field(usage,"costUsd")); }
    out
}

fn add_cost(a: &Json, b: &Json) -> Json {
    let out = j::obj();
    out.set("input",j::num(j::int(a,"input") + j::int(b,"input")));
    out.set("output",j::num(j::int(a,"output") + j::int(b,"output")));
    if a.has("costUsd") && b.has("costUsd") { out.set("costUsd",Json::float(j::field(a,"costUsd").as_f64() + j::field(b,"costUsd").as_f64())); }
    else if a.has("costUsd") { out.set("costUsd",j::field(a,"costUsd")); }
    else if b.has("costUsd") { out.set("costUsd",j::field(b,"costUsd")); }
    out
}

fn attempt(job: &Json) -> Json {
    let mut prompt = j::text(job,"prompt");
    if j::truth(job,"turns-given") && j::int(job,"turns") > 0 {
        prompt.push_str(format!("\nTurn budget: {} turns remaining across attempts (reserve time for verification and a concise summary).",j::int(job,"turns")));
    }
    let use_file = prompt.len() > 65536;
    let prompt_file = if use_file { format!("{}.prompt-{}",j::text(job,"file"),j::int(job,"index")) } else { String::new() };
    if use_file && !store::replace_private(prompt_file.clone(),prompt.clone()) {
        return ended("failed","could not write the private worker prompt file","");
    }
    let res = run_attempt(job,prompt_file.clone(),prompt);
    if prompt_file != "" { let _ = std::fs::remove_file(prompt_file); }
    res
}

fn run_attempt(job: &Json, prompt_file: String, prompt: String) -> Json {
    let parent_pid = store::current_pid();
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    // The address and the key variable of the session are for its own provider; another one must not get that key, nor be sent there.
    let apart = if j::text(job,"apart") == "" { "-u GAUSS_WORKER_APART" }
        else if j::env("GAUSS_PROVIDER") != "" { "-u GAUSS_WORKER_KEY GAUSS_WORKER_APART=1" } // the variables name their provider
        else { "-u GAUSS_WORKER_KEY -u GAUSS_BASE_URL -u GAUSS_API_KEY_ENV GAUSS_WORKER_APART=1" };
    let mut sub_atif_path = String::new();
    let mut sub_atif_env = String::new();
    let atif_dir = j::text(job,"atif-dir");
    let atif_run = j::text(job,"atif-run-id");
    if atif_dir != "" && atif_run != "" {
        let att = j::int(job,"attempt");
        let sub_id = if att > 0 {
            format!("{}-{}-r{}",atif_run,j::int(job,"index"),att)
        } else {
            format!("{}-{}",atif_run,j::int(job,"index"))
        };
        sub_atif_path = std::path::join(atif_dir,format!("atif-{}.json",sub_id));
        let _ = std::fs::remove_file(sub_atif_path.clone());
        sub_atif_env = format!("GAUSS_ATIF_TRAJECTORY_ID={} ",sub_id);
    }
    let same_model = j::text(job,"provider") == j::text(job,"parent-provider") && j::text(job,"model") == j::text(job,"parent-model");
    let limit_unset = if same_model { "" } else { "-u GAUSS_CONTEXT_WINDOW -u GAUSS_MAX_OUTPUT_TOKENS " };
    let use_file = prompt_file != "";
    let cmd = if use_file {
        format!("p=\"$1\"; shift; env -u ULTRATERM_UI_TRANSCRIPT_FILE -u ULTRATERM_UI_SESSION_ID -u ULTRATERM_MAIN_SCREEN -u ULTRATERM_UI_TRANSCRIPT -u ULTRATERM_TERMINAL_ID -u ULTRATERM_TMUX_SESSION -u GAUSS_TRANSCRIPT -u GAUSS_SESSION -u GAUSS_SESSION_ID -u GAUSS_ATIF_PATH -u GAUSS_ATIF_TRAJECTORY_ID {}{} {}GAUSS_WORKER=1 GAUSS_PARENT_PID={} GAUSS_WORKER_HALT=\"$0\" \"$@\" < \"$p\" 2>&1; printf '\\nGAUSS_EXIT:%s\\n' \"$?\"", limit_unset, apart, sub_atif_env, parent_pid)
    } else {
        format!("env -u ULTRATERM_UI_TRANSCRIPT_FILE -u ULTRATERM_UI_SESSION_ID -u ULTRATERM_MAIN_SCREEN -u ULTRATERM_UI_TRANSCRIPT -u ULTRATERM_TERMINAL_ID -u ULTRATERM_TMUX_SESSION -u GAUSS_TRANSCRIPT -u GAUSS_SESSION -u GAUSS_SESSION_ID -u GAUSS_ATIF_PATH -u GAUSS_ATIF_TRAJECTORY_ID {}{} {}GAUSS_WORKER=1 GAUSS_PARENT_PID={} GAUSS_WORKER_HALT=\"$0\" \"$@\" 2>&1; printf '\\nGAUSS_EXIT:%s\\n' \"$?\"", limit_unset, apart, sub_atif_env, parent_pid)
    };
    argv.push(cmd);
    let halt = format!("{}.halt-{}",j::text(job,"file"),j::int(job,"index"));
    argv.push(halt.clone());
    if use_file { argv.push(prompt_file); }
    argv.push(j::text(job,"bin"));
    argv.push("--json");
    argv.push("--no-persist");
    // Claude Code has no limit of its own, so a worker there gets one only when somebody asked for it.
    if j::truth(job,"turns-given") { argv.push("--max-turns"); argv.push(format!("{}",j::int(job,"turns"))); }
    if j::text(job,"provider") == j::text(job,"parent-provider") && j::text(job,"model") == j::text(job,"parent-model") {
        if j::int(job,"parent-context") > 0 { argv.push("--context-window"); argv.push(format!("{}",j::int(job,"parent-context"))); }
        if j::int(job,"parent-max-output") > 0 { argv.push("--max-output-tokens"); argv.push(format!("{}",j::int(job,"parent-max-output"))); }
    }
    if sub_atif_path != "" { argv.push("--atif"); argv.push(sub_atif_path); }
    let fields = "provider model effort cwd base-url api-key-env config-dir".split(" ");
    let mut i: usize = 0;
    while i < fields.len() {
        let key = fields[i].clone();
        let value = j::text(job,key.clone());
        if value != "" { argv.push(format!("--{}",key)); argv.push(value); }
        i = i + 1;
    }
    // Keep ordinary launches compatible with worker wrappers. Large tasks exceed both
    // per-argument and total exec limits; redirect stdin from a private 0600 file so a
    // wrapper that never reads stdin can never deadlock the worker thread or shutdown.
    if use_file { argv.push("--print"); }
    else { argv.push("--prompt"); argv.push(prompt); }
    let h = spawn_pipe(job,"/bin/sh",argv,j::text(job,"cwd"));
    if h <= 0 { return ended("failed","could not start worker",""); }
    let mut used = j::obj();
    std::process::pipe_close_stdin(h);
    let mut json_output = String::new();
    let mut stop_reason = String::new();
    let mut verdict = String::new();
    let mut said = String::new();
    let mut last_tool = String::new();
    let mut until: i64 = 0;
    let mut counted = false;
    let mut json_turns: i64 = 0;
    let mut json_tool_calls: i64 = 0;
    let mut last_prog_ms: i64 = 0;
    let mut had_pid = false;
    let mut raw_output = String::new();
    let mut empty: i64 = 0;
    let limit = j::int(job,"limit_ms");
    while active(job) && remaining_ms(job) > 0 {
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,100) {
            Some(line) => {
                empty = 0;
                if line.starts_with("GAUSS_EXIT:") {
                    finish_pipe(job,h,false);
                    let ok_out = if json_output != "" { json_output.clone() } else { raw_output.clone() };
                    let mut res = j::obj();
                    if line == "GAUSS_EXIT:0" && stop_reason == "max_turns" && json_output != "" {
                        res = ended("failed",format!("{}. The last it said: {}",format_empty_exit_error(stop_reason, json_turns),json_output),"");
                    } else if line == "GAUSS_EXIT:0" && ok_out != "" { res = ended("completed",ok_out,""); }
                    else if line == "GAUSS_EXIT:0" {
                        res = ended("failed",format_empty_exit_error(stop_reason, json_turns),"");
                    } else {
                        let err_out = if raw_output != "" { raw_output.clone() } else { json_output };
                        let hint = if j::truth(job,"provider-assumed") { format!(" (the task named model {} but no provider, so it ran on this session's provider, {})",j::text(job,"model"),j::text(job,"provider")) } else { String::new() };
                        // Partial progress is for the parent, never for deciding whether to change routes.
                        let progress = format!("{}{}",if said != "" && !err_out.contains(said.clone()) { format!("\nThe last it said: {}",said) } else { String::new() },if last_tool != "" && json_tool_calls > 0 { format!("\nIts last tool call: {}",last_tool) } else { String::new() });
                        res = ended("failed",format!("{}{}{}{}",line,if err_out != "" { format!(" {}",err_out) } else { String::new() },hint,progress),raw_output);
                        j::put(&res,"verdict",verdict);
                        res.set("until",j::num(until));
                    }
                    if counted && json_tool_calls == 0 { res.set("no_calls",j::flag(true)); }
                    if used.has("output") { res.set("used",used); }
                    if json_turns > 0 { res.set("turns",j::num(json_turns)); }
                    if json_tool_calls > 0 { res.set("toolCalls",j::num(json_tool_calls)); }
                    return res;
                }
                let trimmed = line.trim_c();
                if trimmed != "" {
                    let parsed = std::json::parse(trimmed.clone());
                    if parsed.is_ok() {
                        let response: Json = parsed.unwrap();
                        if response.is_object() && (response.has("text") || response.has("stopReason")) {
                            if response.has("text") { json_output = j::text(&response,"text"); }
                            if response.has("stopReason") { stop_reason = j::text(&response,"stopReason"); }
                            if j::field(&response,"usage").is_object() { used = cost_of(&j::field(&response,"usage")); }
                            if j::int(&response,"turns") > json_turns { json_turns = j::int(&response,"turns"); }
                            // One turn on a Claude login is many requests, and the limit counts those.
                            if j::int(&response,"requests") > json_turns { json_turns = j::int(&response,"requests"); }
                            if response.has("toolCalls") { counted = true; }
                            if j::int(&response,"toolCalls") > json_tool_calls { json_tool_calls = j::int(&response,"toolCalls"); }
                            let err_field = j::text(&response,"error");
                            if err_field != "" { raw_output = append_raw_line(raw_output, err_field); }
                        } else if response.is_object() && j::truth(&response,"workerProgress") {
                            if j::int(&response,"turns") > json_turns { json_turns = j::int(&response,"turns"); }
                            if j::int(&response,"toolCalls") > json_tool_calls { json_tool_calls = j::int(&response,"toolCalls"); }
                            if j::text(&response,"lastTool") != "" && j::text(&response,"lastTool") != "starting" { last_tool = j::text(&response,"lastTool"); }
                            if j::text(&response,"said") != "" { said = j::text(&response,"said"); }
                            let now = std::time::unix_ms();
                            let first_pid = !had_pid && j::int(&response,"pid") > 0;
                            if first_pid || j::truth(&response,"force") || now - last_prog_ms >= 2000 {
                                if first_pid { had_pid = true; }
                                last_prog_ms = now;
                                update_worker_progress(job,&response);
                            }
                        } else if response.is_object() && j::truth(&response,"workerFailed") {
                            used = cost_of(&j::field(&response,"usage"));
                            verdict = j::text(&response,"verdict");
                            until = j::int(&response,"until");
                            if j::text(&response,"said") != "" { said = j::text(&response,"said"); }
                        } else {
                            raw_output = append_raw_line(raw_output, trimmed);
                        }
                    } else {
                        raw_output = append_raw_line(raw_output, trimmed);
                    }
                }
            }
            None => {
                // pipe_read_line returns None on both timeout and EOF; three instant reads mean the worker process died.
                if std::time::monotonic_ns() - began < 40000000 { empty = empty + 1; } else { empty = 0; }
                if empty >= 3 {
                    finish_pipe(job,h,false);
                    let tail = if raw_output != "" { raw_output.clone() } else if json_output != "" { json_output } else { said };
                    let msg = if tail != "" { format!("the worker process ended without a result: {}",tail) } else { String::from("the worker process ended without a result") };
                    let mut res = ended("failed",msg,raw_output);
                    j::put(&res,"verdict",verdict);
                    res.set("turns",j::num(json_turns));
                    res.set("toolCalls",j::num(json_tool_calls));
                    if used.has("output") { res.set("used",used); }
                    return res;
                }
                std::time::sleep_ms(10);
            }
        }
    }
    let late = remaining_ms(job) <= 0;
    // The worker ends its own CLI and removes its files when it is told to stop. Killing it outright would leave both behind.
    // One that does not listen is killed soon enough that quitting Gauss does not seem to hang.
    let _ = std::fs::write_atomic(halt.clone(),"");
    let asked = std::time::unix_ms();
    let mut done = false;
    let mut drain_empty: i64 = 0;
    while !done && std::time::unix_ms() - asked < 2500 {
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,100) {
            Some(line) => {
                drain_empty = 0;
                if line.starts_with("GAUSS_EXIT:") { done = true; }
                else {
                    let trimmed = line.trim_c();
                    if trimmed != "" {
                        let parsed = std::json::parse(trimmed);
                        if parsed.is_ok() {
                            let response: Json = parsed.unwrap();
                            if j::int(&response,"turns") > json_turns { json_turns = j::int(&response,"turns"); }
                            if j::int(&response,"toolCalls") > json_tool_calls { json_tool_calls = j::int(&response,"toolCalls"); }
                            if response.is_object() && j::truth(&response,"workerFailed") {
                                if j::field(&response,"usage").is_object() { used = cost_of(&j::field(&response,"usage")); }
                                if j::text(&response,"said") != "" { said = j::text(&response,"said"); }
                            } else if response.is_object() && j::truth(&response,"workerProgress") {
                                if j::text(&response,"said") != "" { said = j::text(&response,"said"); }
                                if j::text(&response,"lastTool") != "" { last_tool = j::text(&response,"lastTool"); }
                            } else if response.is_object() && response.has("text") {
                                if j::field(&response,"usage").is_object() { used = cost_of(&j::field(&response,"usage")); }
                                if j::text(&response,"text") != "" { said = j::text(&response,"text"); }
                            }
                        }
                    }
                }
            }
            None => {
                if std::time::monotonic_ns() - began < 40000000 { drain_empty = drain_empty + 1; } else { drain_empty = 0; }
                if drain_empty >= 3 { break; }
                std::time::sleep_ms(10);
            }
        }
    }
    finish_pipe(job,h,!done);
    std::fs::remove_file(halt);
    let mut note = if late { format!("stopped at the limit of {} for one worker (GAUSS_WORKER_LIMIT_MS); what it changed on disk is still there",span(limit)) } else { String::from("stopped before it finished; what it changed on disk is still there") };
    if said != "" { note.push_str(format!(". The last it said: {}",said)); }
    if last_tool != "" && json_tool_calls > 0 { note.push_str(format!("\nIts last tool call: {}",last_tool)); }
    let mut res = ended("failed",note,"");
    res.set("turns",j::num(json_turns));
    res.set("toolCalls",j::num(json_tool_calls));
    if used.has("output") { res.set("used",used); }
    res
}

/// Usage provider bucket for per-provider worker concurrency.
/// Each distinct provider (and custom endpoint base URL, if set) gets its own
/// per-provider worker cap (--max-workers) within the shared global cap.
pub fn provider_bucket(provider: String, base_url: String) -> String {
    let mut p = provider.trim_c().to_lower();
    if p == "antigravity" { p = String::from("agy"); }
    let mut u = base_url.trim_c();
    while u.ends_with("/") { u = u.slice(0, u.len() - 1); }
    if p == "" { p = String::from("default"); }
    if u != "" { return format!("{}|{}", p, u); }
    p
}

fn order_contains(order: &Json, bucket: String) -> bool {
    let mut i: usize = 0;
    while order.is_array() && i < order.len() {
        if j::item(order, i).as_str() == bucket { return true; }
        i = i + 1;
    }
    false
}

fn push_pending(pending: &Json, order: &Json, bucket: String, raw: String) {
    let list = if pending.has(bucket.clone()) && pending.get(bucket.clone()).is_array() {
        j::field(pending, bucket.clone())
    } else {
        j::arr()
    };
    list.push(j::strval(raw));
    pending.set(bucket.clone(), list);
    if !order_contains(order, bucket.clone()) {
        order.push(j::strval(bucket));
    }
}

fn shift_pending(pending: &Json, bucket: String) -> String {
    if !pending.has(bucket.clone()) { return String::new(); }
    let list = j::field(pending, bucket.clone());
    if !list.is_array() || list.len() == 0 {
        pending.remove(bucket);
        return String::new();
    }
    let first = j::item(&list, 0).as_str();
    if list.len() == 1 {
        pending.remove(bucket);
    } else {
        let rest = j::arr();
        let mut i: usize = 1;
        while i < list.len() { rest.push(j::item(&list, i)); i = i + 1; }
        pending.set(bucket, rest);
    }
    first
}

fn job_expired(job: &Json) -> bool {
    j::int(job, "start_ns") > 0 && j::int(job, "limit_ms") > 0 && remaining_ms(job) <= 0
}

// Fail any queued failover jobs whose worker deadline elapsed while waiting,
// keeping the rotating bucket queue compact.
fn sweep_expired_pending(pending: &Json, order: &Json) -> Json {
    let next_order = j::arr();
    let mut oi: usize = 0;
    while order.is_array() && oi < order.len() {
        let bk = j::item(order, oi).as_str();
        oi = oi + 1;
        if !pending.has(bk.clone()) { continue; }
        let list = j::field(pending, bk.clone());
        let kept = j::arr();
        let mut i: usize = 0;
        while list.is_array() && i < list.len() {
            let raw = j::item(&list, i).as_str();
            let job = j::parse_json(raw.clone());
            if !active(&job) {
                // Already cancelled; drop silently.
            } else if job_expired(&job) {
                let lim = j::int(&job, "limit_ms");
                let _ = update_worker(&job, "failed", format!("stopped at the limit of {} for one worker (GAUSS_WORKER_LIMIT_MS) while waiting for failover capacity", span(lim)));
            } else {
                kept.push(j::strval(raw));
            }
            i = i + 1;
        }
        if kept.len() > 0 {
            pending.set(bk.clone(), kept);
            next_order.push(j::strval(bk));
        } else {
            pending.remove(bk);
        }
    }
    next_order
}

// Stable rotating FIFO bucket scheduler: scans `order` from front to back for
// the first bucket under `per_provider`, pops its next job, and rotates that
// bucket to the back only if it still has pending jobs (or removes it when empty).
fn pop_fair_pending(state: &Json, pending: &Json, order: &Json) -> Json {
    let out = j::obj();
    let per_provider = j::int(state, "per_provider");
    let act = j::field(state, "active");
    let mut chosen_idx: i64 = -1;
    let mut chosen_bk = String::new();
    let mut chosen_raw = String::new();
    let mut i: usize = 0;
    while order.is_array() && i < order.len() {
        let bk = j::item(order, i).as_str();
        if pending.has(bk.clone()) && j::int(&act, bk.clone()) < per_provider {
            let raw = shift_pending(pending, bk.clone());
            if raw != "" {
                chosen_idx = i as i64;
                chosen_bk = bk;
                chosen_raw = raw;
                break;
            }
        }
        i = i + 1;
    }
    if chosen_idx < 0 {
        out.set("order", order.clone());
        return out;
    }
    let next_order = j::arr();
    let mut j_idx: usize = 0;
    while j_idx < order.len() {
        if (j_idx as i64) != chosen_idx {
            let bk = j::item(order, j_idx).as_str();
            if pending.has(bk.clone()) { next_order.push(j::strval(bk)); }
        }
        j_idx = j_idx + 1;
    }
    if pending.has(chosen_bk.clone()) {
        next_order.push(j::strval(chosen_bk.clone()));
    }
    j::put(&out, "bucket", chosen_bk);
    j::put(&out, "raw", chosen_raw);
    out.set("order", next_order);
    out
}

fn worker_thread(inbox: i64) -> i64 {
    let raw = std::sync::channel_recv(inbox).unwrap_or("");
    std::sync::channel_drop(inbox);
    if raw == "" { return 0; }
    let env = j::parse_json(raw);
    let job = j::field(&env, "job");
    let sched = j::int(&env, "sched_queue");
    let bucket = j::text(&env, "bucket");
    let slot = j::text(&env, "slot");
    run_worker(&job);
    if sched > 0 {
        let done = j::obj();
        j::put(&done, "sched", "done");
        j::put(&done, "bucket", bucket);
        j::put(&done, "slot", slot);
        std::sync::channel_send(sched, j::dump(&done));
    }
    0
}

fn launch_scheduled(state: &Json, sched_queue: i64, bucket: String, raw_job: String) -> bool {
    let job = j::parse_json(raw_job);
    if !active(&job) { return false; }
    if job_expired(&job) {
        let lim = j::int(&job, "limit_ms");
        let _ = update_worker(&job, "failed", format!("stopped at the limit of {} for one worker (GAUSS_WORKER_LIMIT_MS) while waiting for failover capacity", span(lim)));
        return false;
    }
    let inbox = std::sync::channel_new();
    let slot_id = j::int(state, "next_slot") + 1;
    state.set("next_slot", j::num(slot_id));
    let slot = format!("{}", slot_id);
    let env = j::obj();
    env.set("job", job.clone());
    env.set("sched_queue", j::num(sched_queue));
    j::put(&env, "bucket", bucket.clone());
    j::put(&env, "slot", slot.clone());
    std::sync::channel_send(inbox, j::dump(&env));
    let tid = std::thread::spawn(worker_thread, inbox);
    if tid > 0 {
        let tids = j::field(state, "tids");
        tids.set(slot, j::num(tid));
        state.set("tids", tids);
        let act = j::field(state, "active");
        act.set(bucket.clone(), j::num(j::int(&act, bucket) + 1));
        state.set("active", act);
        state.set("total_active", j::num(j::int(state, "total_active") + 1));
        return true;
    }
    std::sync::channel_drop(inbox);
    let _ = update_worker(&job, "failed", "could not start worker thread");
    false
}

fn drain_pending(state: &Json, pending: &Json, order: Json, sched_queue: i64) -> Json {
    let mut cur_order = sweep_expired_pending(pending, &order);
    let total_cap = j::int(state, "total_cap");
    while j::int(state, "total_active") < total_cap {
        let picked = pop_fair_pending(state, pending, &cur_order);
        cur_order = j::field(&picked, "order");
        let bk = j::text(&picked, "bucket");
        let next_raw = j::text(&picked, "raw");
        if bk == "" || next_raw == "" { break; }
        let _ = launch_scheduled(state, sched_queue, bk, next_raw);
    }
    cur_order
}

fn has_timed_pending(pending: &Json, order: &Json) -> bool {
    let mut oi: usize = 0;
    while order.is_array() && oi < order.len() {
        let bk = j::item(order, oi).as_str();
        oi = oi + 1;
        if !pending.has(bk.clone()) { continue; }
        let list = j::field(pending, bk);
        let mut i: usize = 0;
        while list.is_array() && i < list.len() {
            let job = j::parse_json(j::item(&list, i).as_str());
            if j::int(&job, "start_ns") > 0 && j::int(&job, "limit_ms") > 0 { return true; }
            i = i + 1;
        }
    }
    false
}

fn scheduler_loop(channel: i64) -> i64 {
    let state = j::obj();
    state.set("per_provider", j::num(8));
    state.set("total_cap", j::num(64));
    state.set("total_active", j::num(0));
    state.set("next_slot", j::num(0));
    state.set("active", j::obj());
    state.set("tids", j::obj());
    let pending = j::obj();
    let mut order = j::arr();
    while true {
        let mut got = String::new();
        let mut closed = false;
        if has_timed_pending(&pending, &order) {
            match std::sync::channel_try_recv(channel) {
                Some(raw) => { got = raw; }
                None => {
                    order = sweep_expired_pending(&pending, &order);
                    if has_timed_pending(&pending, &order) { std::time::sleep_ms(50); }
                    continue;
                }
            }
        } else {
            match std::sync::channel_recv(channel) {
                Some(raw) => { got = raw; }
                None => { closed = true; }
            }
        }
        if closed { break; }
        let raw = got;
        let msg = j::parse_json(raw.clone());
                let cmd = j::text(&msg, "sched");
                if cmd == "config" {
                    let pp = j::int(&msg, "per_provider");
                    let tc = j::int(&msg, "total_cap");
                    if pp > 0 { state.set("per_provider", j::num(pp)); }
                    if tc > 0 { state.set("total_cap", j::num(tc)); }
                } else if cmd == "stop" {
                    break;
                } else if cmd == "done" {
                    let bucket = j::text(&msg, "bucket");
                    let slot = j::text(&msg, "slot");
                    let tids = j::field(&state, "tids");
                    if tids.has(slot.clone()) {
                        let tid = j::int(&tids, slot.clone());
                        tids.remove(slot);
                        state.set("tids", tids);
                        if tid > 0 { std::thread::join(tid); }
                    }
                    let act = j::field(&state, "active");
                    let cur = j::int(&act, bucket.clone());
                    if cur > 1 { act.set(bucket.clone(), j::num(cur - 1)); }
                    else { act.remove(bucket.clone()); }
                    state.set("active", act);
                    let ta = j::int(&state, "total_active");
                    state.set("total_active", j::num(if ta > 0 { ta - 1 } else { 0 }));
                    order = drain_pending(&state, &pending, order, channel);
                } else {
                    order = sweep_expired_pending(&pending, &order);
                    let bucket = provider_bucket(j::text(&msg, "provider"), j::text(&msg, "base-url"));
                    let per_provider = j::int(&state, "per_provider");
                    let total_cap = j::int(&state, "total_cap");
                    let cur = j::int(&j::field(&state, "active"), bucket.clone());
                    if cur < per_provider && j::int(&state, "total_active") < total_cap {
                        let _ = launch_scheduled(&state, channel, bucket, raw);
                    } else if active(&msg) {
                        if job_expired(&msg) {
                            let lim = j::int(&msg, "limit_ms");
                            let _ = update_worker(&msg, "failed", format!("stopped at the limit of {} for one worker (GAUSS_WORKER_LIMIT_MS) while waiting for failover capacity", span(lim)));
                        } else {
                            push_pending(&pending, &order, bucket, raw);
                        }
                    }
                }
    }
    let tids = j::field(&state, "tids");
    let keys = tids.keys();
    let mut ki: usize = 0;
    while ki < keys.len() {
        let tid = j::int(&tids, keys[ki].clone());
        if tid > 0 { std::thread::join(tid); }
        ki = ki + 1;
    }
    0
}

// The new process needs the read receipts, not the old channel or worker output.
// Return the cell intact in case the reload cannot proceed.
pub fn seen_results(cfg: &Json) -> Json {
    let lock = j::int(cfg,"state-lock");
    let cell = j::int(cfg,"shown-ch");
    std::sync::mutex_lock(lock);
    let raw = std::sync::channel_try_recv(cell).unwrap_or("{}");
    std::sync::channel_send(cell,raw.clone());
    std::sync::mutex_unlock(lock);
    j::parse_json(raw)
}

// Per-provider worker scheduler shared across all background runs in this session.
pub fn init(cfg: &Json, argv0: String) {
    if !shell::begin(cfg) { j::fatal("cannot locate Gauss to run isolated commands"); }
    let mut bin = j::env("GAUSS_SELF_BIN");
    if bin == "" { bin = if argv0.contains("/") { argv0 } else { config::on_path(argv0) }; }
    if std::fs::is_file(bin.clone()) { bin = std::fs::canonicalize(bin); }
    else if j::env("GAUSS_SELF_BIN") == "" { bin = std::path::join(std::env::home_dir(),".local/bin/gauss"); }
    j::put(cfg,"self",bin);
    let mut dir = format!("{}.usap",j::text(cfg,"session"));
    if j::truth(cfg,"no-persist") { dir = format!("{}/gauss-{}",std::env::temp_dir(),agy::nonce()); }
    if j::text(cfg,"mcp-dir") != "" { dir = j::text(cfg,"mcp-dir"); }
    j::put(cfg,"run-dir",dir.clone());
    j::put(cfg,"stop",format!("{}/.stop-{}",dir,std::time::monotonic_ns()));
    cfg.set("pipe-lock",j::num(std::sync::mutex_new()));
    cfg.set("state-lock",j::num(std::sync::mutex_new()));
    cfg.set("dispatch-lock",j::num(std::sync::mutex_new()));
    let queue = std::sync::channel_new();
    cfg.set("queue",j::num(queue));
    let shown = std::sync::channel_new();
    cfg.set("shown-ch",j::num(shown));
    if cfg.has("reload_shown") {
        std::sync::channel_send(shown,j::dump(&j::field(cfg,"reload_shown")));
        cfg.remove("reload_shown");
    }
    let threads = j::arr();
    if j::env("GAUSS_WORKER") != "1" {
        let per_provider = core::parallel(j::int(cfg,"max-workers"),32);
        let sched_cfg = j::obj();
        j::put(&sched_cfg,"sched","config");
        sched_cfg.set("per_provider",j::num(per_provider));
        sched_cfg.set("total_cap",j::num(core::usap_total_workers(per_provider)));
        std::sync::channel_send(queue,j::dump(&sched_cfg));
        let t = std::thread::spawn(scheduler_loop,queue);
        if t > 0 { threads.push(j::num(t)); }
    }
    cfg.set("threads",threads);
    if !cfg.has("began") { cfg.set("began",j::num(std::time::unix_ms())); }
    signals::publish_runs(cfg);
    end_runs(cfg,dir,true);
    refresh_kinds(cfg);
}

// Another conversation takes over. Runs that still work keep writing to the files they started with.
pub fn use_session(cfg: &Json) {
    cfg.remove("atif-id");
    cfg.remove("atif-pending-refs");
    cfg.remove("atif-refs-session");
    if j::truth(cfg,"no-persist") { return; }
    let dir = format!("{}.usap",j::text(cfg,"session"));
    let dirs = if cfg.get("past-runs").is_array() { j::field(cfg,"past-runs") } else { j::arr() };
    if active_runs_snapshot(cfg).len() > 0 { dirs.push(j::strval(j::text(cfg,"run-dir"))); }
    cfg.set("past-runs",dirs);
    j::put(cfg,"run-dir",dir.clone());
    signals::publish_runs(cfg);
    end_runs(cfg,dir,true);
    refresh_kinds(cfg);
}

// Marks runs that nobody works on any more: its own when Gauss ends, and at the start those a crash or a power cut left as
// running. Otherwise the model waits for them and their files stay closed to new workers. Another Gauss with the same
// conversation keeps its runs.
fn end_runs_opts(cfg: &Json, dir: String, orphans: bool, release_claim: bool) {
    if dir == "" || !std::fs::is_dir(dir.clone()) { return; }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return; }
    let names: Vec<String> = entries.unwrap();
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        i = i + 1;
        let full = std::path::join(dir.clone(),name.clone());
        if !name.starts_with("usap-") || !name.ends_with(".json") || name.ends_with(".jobs.json") { continue; }
        let run = read_state(full.clone());
        // After a restart this Gauss can have the number of the one that is gone.
        let own = j::int(&run,"pid") == store::current_pid() && j::int(&run,"startedAt") >= j::int(cfg,"began");
        if own && !orphans && j::text(&run,"state") != "running" {
            let _ = std::fs::remove_file(jobs_file_for(full.clone()));
            if release_claim { sync_run_claim(full.clone(), &run); }
        }
        if j::text(&run,"state") != "running" || own == orphans { continue; }
        if orphans && !orphaned(&run) { continue; }
        close_run_opts(full,&run,j::truth(cfg,"mcp"),release_claim);
    }
}

fn end_runs(cfg: &Json, dir: String, orphans: bool) { end_runs_opts(cfg, dir, orphans, true); }

// Freeze snapshots before worker threads have drained, keeping cross-session claims held until drain finishes.
// Fence: wait for any in-flight sync_run_claim holding the claims flock to finish BEFORE freezing runs to terminal state.
// Returns false if the lock could not be acquired; callers skip pre-join terminal freeze so claims cannot be deleted early.
fn fence_claims_before_freeze() -> bool {
    let dir = claims_dir();
    if dir == "" { return true; }
    let fd = acquire_claims_lock(dir);
    if fd < 0 { return false; }
    release_claims_lock(fd);
    true
}

pub fn freeze_runs_before_drain(cfg: &Json) {
    signals::set_draining(true);
    if !fence_claims_before_freeze() { return; }
    for dir in run_dirs(cfg).iter() { end_runs_opts(cfg, dir.clone(), false, false); }
}

// Its Gauss has gone: says so in the run. False when that Gauss still works on it.
fn orphaned(run: &Json) -> bool {
    if store::other_gauss(j::int(run,"pid"),j::int(run,"startedAt")) { return false; }
    j::put(run,"note","Gauss or the computer stopped while this ran. Check what the workers left behind before starting them again.");
    true
}

fn close_run_opts(full: String, run: &Json, mcp: bool, release_claim: bool) {
    if mcp { interrupt_run(run); } else { cancel_run_workers(run,false); }
    if !save_state(full.clone(),run) { return; }
    if release_claim { sync_run_claim(full.clone(), run); }
    let _ = std::fs::remove_file(jobs_file_for(full.clone()));
    remove_temp_images(run);
    let workers = j::field(run,"workers");
    let mut wi: usize = 0;
    while workers.is_array() && wi < workers.len() {
        let _ = std::fs::remove_file(format!("{}.prompt-{}",full,wi));
        let _ = std::fs::remove_file(format!("{}.halt-{}",full,wi));
        wi = wi + 1;
    }
}

fn close_run(full: String, run: &Json, mcp: bool) { close_run_opts(full, run, mcp, true); }

// The runs a dead Gauss left as running in a session that is not open here. Its own runs, of a session it moved on from, are
// never touched. Finished runs are recognized by their text, since a list of sessions reads many of them.
pub fn reconcile_dead_runs(dir: String) {
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return; }
    let names: Vec<String> = entries.unwrap();
    for name in names.iter() {
        if !name.starts_with("usap-") || !name.ends_with(".json") || name.ends_with(".jobs.json") { continue; }
        let full = std::path::join(dir.clone(),name.clone());
        if !std::fs::read_to_string(full.clone()).unwrap_or("").contains("\"running\"") { continue; }
        let run = read_state(full.clone());
        if j::text(&run,"state") != "running" || j::int(&run,"pid") == store::current_pid() || !orphaned(&run) { continue; }
        close_run(full,&run,false);
    }
}

// Where this Gauss has runs: the open conversation, and the ones it left with /new or /resume while their workers went on.
pub fn run_dirs(cfg: &Json) -> Vec<String> {
    let mut dirs: Vec<String> = Vec::new();
    dirs.push(j::text(cfg,"run-dir"));
    let past = j::field(cfg,"past-runs");
    let mut i: usize = 0;
    while past.is_array() && i < past.len() {
        let dir = j::item(&past,i).as_str();
        if !dirs.contains(&dir) { dirs.push(dir); }
        i = i + 1;
    }
    dirs
}

/// Marks everything this Gauss still runs as stopped.
pub fn close_runs(cfg: &Json) {
    for dir in run_dirs(cfg).iter() { end_runs(cfg,dir.clone(),false); }
}

// A server whose client went away has not cancelled anything: its runs were interrupted.
fn interrupt_run(state: &Json) {
    j::put(state,"state","interrupted");
    if !state.has("note") { j::put(state,"note","The server stopped while this ran. Check what the workers left behind before starting them again."); }
    let workers = j::field(state,"workers");
    let next = j::arr();
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        let st = j::text(&w,"status");
        if st == "running" || st == "queued" || st == "waiting" {
            j::put(&w,"status","interrupted");
            w.set("endedAt",j::num(std::time::unix_ms()));
        }
        next.push(w);
        i = i + 1;
    }
    state.set("workers",next);
}

// Marks the runs of this process before their workers are told to stop, so that stopping is not recorded as failing.
pub fn interrupt_runs(cfg: &Json) {
    let runs = active_runs_snapshot(cfg);
    let lock = j::int(cfg,"state-lock");
    let mut i: usize = 0;
    while i < runs.len() {
        let seen = j::item(&runs,i);
        i = i + 1;
        if j::int(&seen,"pid") != store::current_pid() { continue; }
        let file = state_file(cfg,j::text(&seen,"runId"));
        std::sync::mutex_lock(lock);
        let run = read_state(file.clone());
        if j::text(&run,"state") == "running" {
            interrupt_run(&run);
            if save_state(file.clone(),&run) { let _ = std::fs::remove_file(jobs_file_for(file)); }
        }
        std::sync::mutex_unlock(lock);
    }
}

pub fn run_snapshot(cfg: &Json, id: String) -> Json { read_state(state_file(cfg,id)) }

// Whether a finished worker of this run has not been given to the model yet.
pub fn unread(cfg: &Json, run: &Json) -> bool {
    let shown = seen_results(cfg);
    let workers = j::field(run,"workers");
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let w = j::item(&workers,i);
        if finished(&w) && !shown.has(format!("{}/{}",j::text(run,"runId"),j::text(&w,"label"))) { return true; }
        i = i + 1;
    }
    false
}

// Whether a run of this Gauss has a finished worker that no wait has returned yet.
fn unheard(cfg: &Json, run: &Json) -> bool {
    if j::int(run,"pid") != store::current_pid() || j::int(run,"startedAt") < j::int(cfg,"began") { return false; }
    let shown = seen_results(cfg);
    let workers = j::field(run,"workers");
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let w = j::item(&workers,i);
        let key = format!("{}/{}",j::text(run,"runId"),j::text(&w,"label"));
        if finished(&w) && j::text(&w,"status") != "cancelled" && !shown.has(key.clone()) && !shown.has(format!("waited/{}",key)) { return true; }
        i = i + 1;
    }
    false
}

/// The folder of a session in memory. It holds outputs of a worker and images it looked at.
pub fn discard_temp(cfg: &Json) {
    let dir = j::text(cfg,"run-dir");
    if j::truth(cfg,"no-persist") && dir != "" { let _ = std::fs::remove_dir_all(dir); }
}

pub fn shutdown(cfg: &Json) {
    let queue = j::int(cfg,"queue");
    // Block in-flight update_worker threads from deleting claims while shutdown drains worker threads.
    signals::set_draining(true);
    if signals::pending() {
        // Marked first: what a signal stopped was cancelled and did not fail. Keep claims until threads join.
        let lock = j::int(cfg,"state-lock");
        std::sync::mutex_lock(lock);
        freeze_runs_before_drain(cfg);
        std::sync::mutex_unlock(lock);
    }
    // The mark lies in the folder of the first conversation. Only a later one may have had runs.
    let home = std::path::parent(j::text(cfg,"stop"));
    let mut made = false;
    if !std::fs::is_dir(home.clone()) {
        for used in run_dirs(cfg).iter() { if std::fs::is_dir(used.clone()) { made = true; } }
        if made { made = std::fs::create_dir_all(home.clone()).is_ok(); }
    }
    if std::fs::is_dir(home.clone()) { std::fs::write_atomic(j::text(cfg,"stop"),""); }
    let stop_msg = j::obj();
    j::put(&stop_msg,"sched","stop");
    std::sync::channel_send(queue,j::dump(&stop_msg));
    let threads = j::field(cfg,"threads");
    let mut i: usize = 0;
    while i < threads.len() {
        std::thread::join(threads.at(i).as_i64());
        i = i + 1;
    }
    std::sync::channel_close(queue);
    // All worker threads have joined; now allow claim release and finalize any remaining runs.
    signals::set_draining(false);
    close_runs(cfg);
    std::sync::channel_drop(queue);
    std::sync::channel_drop(j::int(cfg,"shown-ch"));
    std::sync::mutex_drop(j::int(cfg,"pipe-lock"));
    std::sync::mutex_drop(j::int(cfg,"state-lock"));
    std::sync::mutex_drop(j::int(cfg,"dispatch-lock"));
    std::fs::remove_file(j::text(cfg,"stop"));
    if made { gc::drop_empty(home); }
    discard_temp(cfg);
}

fn error(result: &Json, msg: String) {
    j::put(result,"content",msg);
    result.set("is_error",j::flag(true));
}

fn is_terminal_status(st: String) -> bool {
    st != "" && st != "running" && st != "queued" && st != "waiting"
}

fn terminal_labels(run: &Json) -> String {
    let workers = j::field(run,"workers");
    let mut out = String::from("|");
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let w = j::item(&workers,i);
        if is_terminal_status(j::text(&w,"status")) {
            out.push_str(format!("{}|",j::text(&w,"label")));
        }
        i = i + 1;
    }
    out
}

fn has_new_terminal(run: &Json, before: String) -> bool {
    let workers = j::field(run,"workers");
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let w = j::item(&workers,i);
        if is_terminal_status(j::text(&w,"status")) && !before.contains(format!("|{}|",j::text(&w,"label"))) {
            return true;
        }
        i = i + 1;
    }
    false
}

// MCP calls share an in-memory flag with the server; only bridge calls use files.
fn cancelled(cfg: &Json) -> bool {
    if cfg.has("mcp-cancel") && std::sync::atomic_load(j::int(cfg,"mcp-cancel"),4) != 0 { return true; }
    let own = j::text(cfg,"call_cancel");
    let bridge = j::text(cfg,"bridge_cancel");
    (own != "" && std::fs::exists(own)) || (bridge != "" && std::fs::exists(bridge))
}

// Waits for several runs: the first one in which a worker or the whole run finishes ends it, and is the one returned.
fn wait_first(cfg: &Json, paths: &Vec<String>, seconds: i64) -> Json {
    let start = std::time::unix_ms();
    let mut before: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < paths.len() { before.push(terminal_labels(&read_state(paths[i].clone()))); i = i + 1; }
    while true {
        i = 0;
        while i < paths.len() {
            let run = read_state(paths[i].clone());
            if run.has("state") && (j::text(&run,"state") != "running" || has_new_terminal(&run,before[i].clone())) { return run; }
            i = i + 1;
        }
        if std::time::unix_ms() - start >= seconds * 1000 || wait_stops(cfg) { break; }
        std::time::sleep_ms(30);
    }
    read_state(paths[0].clone())
}

// Whether a wait for workers ends early: it was cancelled, or the user wrote. The workers go on.
fn wait_stops(cfg: &Json) -> bool {
    if cancelled(cfg) || !parent_alive() { return true; }
    // The model answers the user now. The mark stays until it has the message.
    let cancel_file = j::text(cfg,"bridge_cancel");
    if cancel_file != "" && std::fs::exists(agy::typed_mark(cancel_file)) { return true; }
    if j::truth(cfg,"tui") && !j::truth(cfg,"bridge_mode") {
        tui_chrome::poll_steering(cfg);
        return tui_chrome::steer_cancelled(cfg) || tui_chrome::has_message(cfg);
    }
    false
}

fn wait_run(cfg: &Json, path: String, seconds: i64, target_worker: String, wake_on_any: bool) -> Json {
    let start = std::time::unix_ms();
    let mut run = read_state(path.clone());
    let before_done = if wake_on_any { terminal_labels(&run) } else { String::new() };
    while j::text(&run,"state") == "running" && std::time::unix_ms() - start < seconds * 1000 {
        if target_worker != "" {
            let st = find_worker_status(&j::field(&run,"workers"),target_worker.clone());
            if st == "" || is_terminal_status(st) { break; }
        }
        if wake_on_any && has_new_terminal(&run,before_done.clone()) { break; }
        if wait_stops(cfg) { break; }
        std::time::sleep_ms(30);
        run = read_state(path.clone());
    }
    run
}

fn inherit(task: &Json, cfg: &Json, key: String) -> String {
    let value = j::text(task,key.clone());
    if value == "" { return j::text(cfg,key); }
    value
}

// ---- Which model a worker gets: the lists under "workers" in the user's config.json ----

fn route_name(route: &Json) -> String { format!("{}/{}",j::text(route,"provider"),j::text(route,"model")) }

// "provider/model", "provider/model@effort", or an object with provider, model, effort, baseUrl and configDir.
fn route_of(raw: &Json) -> Json {
    let out = j::obj();
    let mut name = if raw.is_str() { raw.as_str() } else { j::text(raw,"model") };
    let mut effort = j::text(raw,"effort");
    let parts = name.split("@");
    if raw.is_str() && parts.len() > 1 && "|off|minimal|low|medium|high|xhigh|max|".contains(format!("|{}|",parts[parts.len() - 1])) {
        effort = parts[parts.len() - 1].clone();
        name = name.slice(0,name.len() - effort.len() - 1);
    }
    let named = config::named_route(j::text(raw,"provider"),name);
    j::put(&out,"provider",if named[0] == "antigravity" { "agy" } else { named[0].clone() });
    j::put(&out,"model",named[1].clone());
    j::put(&out,"effort",effort);
    j::put(&out,"base-url",j::text(raw,"baseUrl"));
    j::put(&out,"config-dir",j::text(raw,"configDir"));
    out
}

// Every list with its routes, or {"error": why it cannot be read}. The file is read each time, as with blockedModels.
fn worker_lists() -> Json {
    let out = j::obj();
    let bad = j::obj();
    if config::broken_with("workers") { j::put(&bad,"error",format!("{} is not valid JSON, so its \"workers\" lists cannot be read",config::config_path())); return bad; }
    let set = j::field(&config::load_file(),"workers");
    if set.is_null() { return out; }
    j::put(&bad,"error",format!("\"workers\" in {} must be lists of routes, such as {{\"default\": [\"provider/model@medium\"], \"review\": [\"provider/model\"]}}",config::config_path()));
    if !set.is_object() { return bad; }
    let names = set.keys();
    let mut i: usize = 0;
    while i < names.len() {
        let raw = j::field(&set,names[i].clone());
        if !raw.is_array() || raw.len() == 0 || names[i] == "error" { return bad; }
        let routes = j::arr();
        let mut n: usize = 0;
        while n < raw.len() {
            let route = route_of(&j::item(&raw,n));
            if !config::known_provider(j::text(&route,"provider")) || j::text(&route,"model") == "" { return bad; }
            routes.push(route);
            n = n + 1;
        }
        out.set(names[i].clone(),routes);
        i = i + 1;
    }
    out
}

fn model_stem(model: String) -> String {
    let parts = model.split("/");
    let m = parts[parts.len() - 1].to_lowercase();
    for suffix in "-xhigh|-minimal|-medium|-high|-low|-off".split("|") {
        if m.len() > suffix.len() && m.ends_with(suffix.clone()) {
            return m.slice(0,m.len() - suffix.len());
        }
    }
    m
}

// A review worker should not be the same model as the session whose work it is checking.
fn same_session_model(cfg: &Json, route: &Json) -> bool {
    let cm = j::text(cfg,"model");
    let rm = j::text(route,"model");
    if cm == "" || rm == "" { return false; }
    model_stem(cm) == model_stem(rm)
}

fn order_kind_routes(cfg: &Json, kind: String, list: &Json) -> Json {
    let first = j::arr();
    let deferred = j::arr();
    let mut i: usize = 0;
    while list.is_array() && i < list.len() {
        let r = j::item(list,i);
        if config::route_refusal(j::text(&r,"provider"),j::text(&r,"model")) == "" {
            if kind == "review" && same_session_model(cfg,&r) { deferred.push(j::copy(&r)); }
            else { first.push(j::copy(&r)); }
        }
        i = i + 1;
    }
    let mut d: usize = 0;
    while d < deferred.len() { first.push(j::item(&deferred,d)); d = d + 1; }
    first
}

// Keep the tool definition stable between conversation and model switches.
pub fn refresh_kinds(cfg: &Json) { cfg.set("kinds",offer(cfg)); }

/// Each configured list with the first route it can use.
fn offer(cfg: &Json) -> Json {
    let out = j::obj();
    let lists = worker_lists();
    let names = kinds();
    let rows = j::arr();
    let mut text = String::new();
    let mut i: usize = 0;
    while i < names.len() {
        let list = order_kind_routes(cfg,names[i].clone(),&j::field(&lists,names[i].clone()));
        if list.len() > 0 {
            text.push_str(format!("{}{} {}",if text == "" { "" } else { ", " },names[i],route_name(&j::item(&list,0))));
            rows.push(j::strval(names[i].clone()));
        }
        i = i + 1;
    }
    out.set("names",rows);
    j::put(&out,"text",text);
    out
}

fn kinds() -> Vec<String> {
    let none: Vec<String> = Vec::new();
    let lists = worker_lists();
    if lists.has("error") { return none; }
    lists.keys()
}

fn tail_from(list: &Json, provider: String, model: String) -> Json {
    let out = j::arr();
    let mut i: usize = 0;
    while list.is_array() && i < list.len() {
        let r = j::item(list,i);
        if out.len() > 0 || ((model == "" || j::text(&r,"model") == model) && (provider == "" || j::text(&r,"provider") == provider)) { out.push(j::copy(&r)); }
        i = i + 1;
    }
    out
}

// The routes for one task, best first: the one it names, or its list. A named route that stands in a list goes on along that
// list when it cannot work, so naming the usual model loses nothing. {"error"} or {"routes", "assumed"}.
fn routes_for(cfg: &Json, task: &Json) -> Json {
    let out = j::obj();
    let lists = worker_lists();
    if lists.has("error") { return lists; }
    let mut kind = j::text(task,"kind");
    if kind != "" && kind != "default" && !lists.has(kind.clone()) {
        let names = kinds();
        let mut all = String::new();
        let mut n: usize = 0;
        while n < names.len() { all.push_str(format!("{}{}",if n > 0 { ", " } else { "" },names[n])); n = n + 1; }
        j::put(&out,"error",if names.len() == 0 { format!("there is no kind {}: {} has no \"workers\" lists. Leave kind out",kind,config::config_path()) } else { format!("there is no kind {}; use one of {}",kind,all) });
        return out;
    }
    if kind == "" { kind = "default"; }
    let named_provider = j::text(task,"provider");
    let named_model = j::text(task,"model");
    let mut routes = j::arr();
    if named_model == "" && named_provider == "" {
        // A ban added later must not stop the work while the list has another route.
        // For review workers, prefer an independent model ahead of the current session model.
        let list = j::field(&lists,kind.clone());
        let mut refusal = String::new();
        let mut i: usize = 0;
        while list.is_array() && i < list.len() {
            let r = j::item(&list,i);
            let no = config::route_refusal(j::text(&r,"provider"),j::text(&r,"model"));
            if no != "" && refusal == "" { refusal = no; }
            i = i + 1;
        }
        routes = order_kind_routes(cfg,kind.clone(),&list);
        if routes.len() == 0 && refusal != "" { j::put(&out,"error",refusal); return out; }
    } else {
        let named = config::named_route(named_provider,named_model.clone());
        let mut provider = named[0].clone();
        if provider == "" && named_model != "" && named[1] == j::text(cfg,"model") { provider = j::text(cfg,"provider"); }
        if provider == "antigravity" { provider = "agy"; }
        routes = tail_from(&j::field(&lists,kind),provider.clone(),named[1].clone());
        let names = kinds();
        let mut i: usize = 0;
        while routes.len() == 0 && i < names.len() {
            routes = tail_from(&j::field(&lists,names[i].clone()),provider.clone(),named[1].clone());
            i = i + 1;
        }
        // Keep the requested first route (dispatch refuses it if blocked), but skip blocked fallbacks behind it.
        if routes.len() > 1 {
            let kept = j::arr();
            kept.push(j::item(&routes,0));
            let mut k: usize = 1;
            while k < routes.len() {
                let r = j::item(&routes,k);
                if config::route_refusal(j::text(&r,"provider"),j::text(&r,"model")) == "" { kept.push(r); }
                k = k + 1;
            }
            routes = kept;
        }
    }
    if routes.len() == 0 {
        let r = j::obj();
        let named = config::named_route(j::text(task,"provider"),inherit(task,cfg,"model"));
        let mut p = if named[0] != "" { named[0].clone() } else { j::text(cfg,"provider") };
        if p == "antigravity" { p = "agy"; }
        j::put(&r,"provider",p);
        j::put(&r,"model",if named[0] != "" { named[1].clone() } else { inherit(task,cfg,"model") });
        j::put(&r,"effort",inherit(task,cfg,"effort"));
        if named[0] == "" && named_model != "" && named_model != j::text(cfg,"model") { out.set("assumed",j::flag(true)); }
        routes.push(r);
    }
    let mut n: usize = 0;
    let done = j::arr();
    while n < routes.len() {
        let r = j::item(&routes,n);
        if j::text(task,"effort") != "" { j::put(&r,"effort",j::text(task,"effort")); }
        let mut base = j::text(task,"baseUrl");
        if base == "" { base = j::text(task,"base-url"); }
        let mut dir = expand_dirs(j::text(task,"configDir"));
        if dir == "" { dir = expand_dirs(j::text(task,"config-dir")); }
        // An address or a login belongs to the route the task named, not to the next one of the list.
        if n > 0 { base = ""; dir = ""; }
        if base == "" { base = j::text(&r,"base-url"); }
        if dir == "" { dir = expand_dirs(j::text(&r,"config-dir")); }
        if j::text(&r,"provider") == j::text(cfg,"provider") {
            // The key goes with the address it was given for.
            if base == "" {
                base = j::text(cfg,"base-url");
                j::put(&r,"api-key-env",if cfg.has("given-api-key") && j::text(cfg,"provider") == j::text(cfg,"first-provider") { "GAUSS_WORKER_KEY" } else { j::text(cfg,"api-key-env") });
            }
            if dir == "" { dir = j::text(cfg,"config-dir"); }
        }
        if j::text(&r,"provider") != j::text(cfg,"first-provider") { j::put(&r,"apart","1"); }
        j::put(&r,"base-url",base);
        j::put(&r,"config-dir",dir);
        done.push(r);
        n = n + 1;
    }
    let waited = j::arr();
    out.set("routes",cooled_behind(named_model != "",&done,&update::read_object(cooldown_file()),std::time::unix_ms(),&waited));
    if waited.len() > 0 { out.set("waited",waited); }
    out
}

fn take_route(job: &Json, route: &Json) {
    let keys = "provider model effort base-url api-key-env config-dir apart".split(" ");
    let mut i: usize = 0;
    while i < keys.len() { j::put(job,keys[i].clone(),j::text(route,keys[i].clone())); i = i + 1; }
}

// Fields of other harnesses' worker tools. A parent that sent one must not believe it holds here.
fn ignored_fields(args: &Json, tasks: &Json) -> Json {
    let seen = j::arr();
    let known = "|goal|tasks|tasksJson|workers|workersJson|background|constraints|label|name|id|task|prompt|instructions|brief|description|kind|cwd|provider|model|effort|maxTurns|configDir|config-dir|baseUrl|base-url|ownedPaths|readPaths|images|dependsOn|action|op|runId|worker|timeout_s|timeoutSeconds|timeoutMs|any|until|waitFor|activeOnly|state|";
    let mut had = String::from("|");
    let mut i: usize = 0;
    while i <= tasks.len() {
        let from = if i == 0 { args.clone() } else { j::item(tasks,i - 1) };
        if from.is_object() {
            let keys = from.keys();
            let mut k: usize = 0;
            while k < keys.len() {
                let mark = format!("|{}|",keys[k]);
                if !known.contains(mark.clone()) && !had.contains(mark) { had.push_str(format!("{}|",keys[k])); seen.push(j::strval(first_chars(keys[k].clone(),40))); }
                k = k + 1;
            }
        }
        i = i + 1;
    }
    seen
}

fn task_brief(task: &Json) -> String {
    if task.is_str() { return task.as_str(); }
    let mut b = j::text(task,"task");
    if b == "" { b = j::text(task,"prompt"); }
    if b == "" { b = j::text(task,"instructions"); }
    if b == "" { b = j::text(task,"brief"); }
    if b == "" { b = j::text(task,"description"); }
    b
}

fn first_str(a: String, b: String) -> String {
    if a != "" { a } else { b }
}

fn normalize_hub_action(raw: String) -> String {
    let key = raw.trim_c().to_lowercase();
    if key == "list" || key == "ls" || key == "runs" { return String::from("list"); }
    if key == "status" || key == "get" || key == "inspect" || key == "check" || key == "poll" || key == "tail" || key == "logs" || key == "log" || key == "output" || key == "result" || key == "results" || key == "show" || key == "view" { return String::from("status"); }
    if key == "wait" || key == "await" || key == "join" { return String::from("wait"); }
    if key == "cancel" || key == "stop" || key == "abort" || key == "kill" { return String::from("cancel"); }
    if key == "help" || key == "?" || key == "routes" || key == "models" || key == "providers" || key == "usage" || key == "options" { return String::from("help"); }
    String::new()
}

fn format_help(cfg: &Json) -> String {
    let off = offer(cfg);
    let names = j::field(&off,"names");
    let has_kinds = names.is_array() && names.len() > 0;
    let route_line = if has_kinds {
        format!("Configured worker kinds ({}): {} (default when kind omitted: {}).",config::config_path(),j::text(&off,"text"),if j::dump(&names).contains("\"default\"") { "default" } else { "session model" })
    } else {
        format!("No worker kinds in {}; workers default to this session's provider/model ({}/{}).",config::config_path(),j::text(cfg,"provider"),j::text(cfg,"model"))
    };
    format!(
        "USAP subagents usage:\n- usap_subagents({{ goal, tasks: [{{ label?, task, kind?, provider?, model?, effort?, configDir?, baseUrl?, cwd?, maxTurns?, ownedPaths?, readPaths?, images?, dependsOn? }}], background?, constraints?, kind?, provider?, model?, effort?, configDir?, baseUrl?, cwd?, maxTurns?, tasksJson? }})\n- Single-worker shorthand: usap_subagents({{ task, label?, goal?, ... }}); workers/workersJson are aliases for tasks/tasksJson.\n- Run-level kind/provider/model/effort/configDir/baseUrl/cwd/maxTurns apply as defaults for every task unless overridden per task.\n- usap_hub({{ action: \"list\"|\"status\"|\"wait\"|\"cancel\"|\"help\", runId?, worker?, any?, activeOnly?, timeout_s? }}) (aliases: ls/runs -> list; get/inspect/check/poll/tail/logs/output/results -> status; await/join -> wait; stop/abort/kill -> cancel; routes/models/usage/? -> help; pass worker or any:true on wait to wake on a single worker).\n- {}\n- Supported providers: {}.",
        route_line,
        config::providers().replace("|",", ")
    )
}

// Merge run-level defaults from args into a task when the task did not override them.
fn effective_task(args: &Json, raw_task: &Json) -> Json {
    let t = if raw_task.is_object() { j::copy(raw_task) } else {
        let o = j::obj();
        if raw_task.is_str() { j::put(&o,"task",raw_task.as_str()); }
        o
    };
    let t_kind = j::text(&t,"kind");
    let t_prov = j::text(&t,"provider");
    let t_model = j::text(&t,"model");
    let a_kind = j::text(args,"kind");
    let a_prov = j::text(args,"provider");
    let a_model = j::text(args,"model");
    let t_has_route = t_kind != "" || t_prov != "" || t_model != "";
    if !t_has_route {
        if a_kind != "" { j::put(&t,"kind",a_kind.clone()); }
        if a_prov != "" { j::put(&t,"provider",a_prov.clone()); }
        if a_model != "" { j::put(&t,"model",a_model.clone()); }
    } else if t_kind == "" && t_prov == "" && t_model != "" && !t_model.contains("/") && a_prov != "" {
        j::put(&t,"provider",a_prov.clone());
    }
    let same_prov = t_prov == "" || a_prov == "" || t_prov == a_prov;
    if j::text(&t,"effort") == "" && j::text(args,"effort") != "" && t_kind == "" && same_prov {
        j::put(&t,"effort",j::text(args,"effort"));
    }
    let same_kind = t_kind == "" || a_kind == "" || t_kind == a_kind;
    let t_dir = first_str(j::text(&t,"configDir"),j::text(&t,"config-dir"));
    let a_dir = first_str(j::text(args,"configDir"),j::text(args,"config-dir"));
    if t_dir == "" && a_dir != "" && same_prov && same_kind { j::put(&t,"configDir",a_dir); }
    let t_url = first_str(j::text(&t,"baseUrl"),j::text(&t,"base-url"));
    let a_url = first_str(j::text(args,"baseUrl"),j::text(args,"base-url"));
    if t_url == "" && a_url != "" && same_prov && same_kind { j::put(&t,"baseUrl",a_url); }
    if !has_turn_cap(&t) && has_turn_cap(args) { t.set("maxTurns",j::field(args,"maxTurns")); }
    t
}

fn has_turn_cap(task: &Json) -> bool {
    let cap = task.get("maxTurns");
    cap.is_int() && cap.as_i64() >= 0
}

fn task_label(task: &Json, idx: usize) -> String {
    let mut lbl = j::text(task,"label").trim_c();
    if lbl == "" { lbl = j::text(task,"name").trim_c(); }
    if lbl == "" { lbl = j::text(task,"id").trim_c(); }
    if lbl == "" { lbl = format!("worker-{}",idx + 1); }
    lbl
}

// Return an id only for a still-running run created by this request. A hub alias
// can return exactly the same snapshot, but never owns that run.
pub fn dispatch(cfg: &Json, args: &Json, result: &Json) -> String {
    let raw_action = first_str(j::text(args,"action"),j::text(args,"op"));
    let has_batch = args.has("tasks") || args.has("tasksJson") || args.has("workers") || args.has("workersJson");
    let has_single = task_brief(args).trim_c() != "";
    if raw_action != "" && !has_batch && !has_single {
        hub(cfg,args,result);
        return "";
    }
    // Serialize overlap checks and publication, not the wait for worker results.
    let lock = j::int(cfg,"dispatch-lock");
    let run = j::obj();
    std::sync::mutex_lock(lock);
    if !cancelled(cfg) { publish(cfg,args,result,&run,has_single); }
    std::sync::mutex_unlock(lock);
    if j::truth(result,"is_error") || !run.has("runId") { return ""; }
    let id = j::text(&run,"runId");
    let file = state_file(cfg,id.clone());
    let mut snap = run;
    if j::truth(args,"background") {
        // Give ready workers a brief moment to report immediate setup failures.
        let start = std::time::unix_ms();
        while std::time::unix_ms() - start < 300 && !cancelled(cfg) && parent_alive() {
            std::time::sleep_ms(25);
            let next = read_state(file.clone());
            if next.has("state") { snap = next; }
            if j::text(&snap,"state") != "running" { break; }
        }
    } else { snap = wait_run(cfg,file,tools::longest_call(j::text(cfg,"provider")),"",false); }
    if j::truth(cfg,"mcp") { j::put(result,"mcp_run_id",id.clone()); }
    record_atif_ref(cfg,result,id.clone(),-1);
    once_whole(cfg,&snap,"",result);
    j::put(result,"content",j::dump(&snap));
    if j::text(&snap,"state") == "running" { id } else { String::new() }
}

fn record_atif_ref(cfg: &Json, result: &Json, run_id: String, worker_idx: i64) {
    if !cfg.has("atif") || run_id == "" { return; }
    let entry = j::obj();
    j::put(&entry,"runId",run_id);
    entry.set("workerIndex",j::num(worker_idx));
    result.set("atif_ref",entry.clone());
    let call_id = j::text(result,"tool_use_id");
    if call_id == "" { return; }
    let refs = if cfg.has("atif-tool-refs") { j::field(cfg,"atif-tool-refs") } else { j::obj() };
    refs.set(call_id,entry);
    cfg.set("atif-tool-refs",refs);
}

fn publish(cfg: &Json, args: &Json, result: &Json, run: &Json, has_single: bool) {
    if cfg.get("threads").len() == 0 { error(result,"no workers available (nested delegation is disabled)"); return; }
    if args.has("tasks") || args.has("tasksJson") || args.has("workers") || args.has("workersJson") {
        if args.has("ownedPaths") || args.has("readPaths") {
            error(result,"usap_subagents: put ownedPaths and readPaths on each task, not at the batch root");
            return;
        }
        if args.has("images") { error(result,"usap_subagents: put images on the task of each worker that is to see them, not at the batch root"); return; }
    }
    let mut tasks = j::field(args,"tasks");
    if !tasks.is_array() && args.has("workers") { tasks = j::field(args,"workers"); }
    let raw_json = first_str(j::text(args,"tasksJson"),j::text(args,"workersJson"));
    if raw_json != "" {
        let parsed = std::json::parse(raw_json);
        if parsed.is_err() { error(result,"invalid tasksJson"); return; }
        tasks = parsed.unwrap();
    } else if !tasks.is_array() && has_single {
        let one = j::obj();
        let copy_keys = "label name id task prompt instructions brief description kind provider model effort maxTurns configDir config-dir baseUrl base-url ownedPaths readPaths images dependsOn".split(" ");
        let mut ci: usize = 0;
        while ci < copy_keys.len() {
            let ck = copy_keys[ci].clone();
            if args.has(ck.clone()) { one.set(ck.clone(),j::field(args,ck)); }
            ci = ci + 1;
        }
        tasks = j::single(one);
    }
    let session_cwd = expand_home(j::text(cfg,"cwd"));
    let mut default_cwd = expand_home(j::text(args,"cwd"));
    if default_cwd == "" { default_cwd = session_cwd.clone(); }
    else if !default_cwd.starts_with("/") && session_cwd != "" { default_cwd = std::path::join(session_cwd,default_cwd); }
    let plan = validate_plan(&tasks,default_cwd.clone());
    if !j::truth(&plan,"ok") { error(result,j::text(&plan,"error")); return; }
    let waves = j::field(&plan,"waves");
    let norm_paths = j::field(&plan,"normPaths");
    let plan_deps = j::field(&plan,"deps");

    let active_conflict = check_active_runs_overlap(cfg,&norm_paths,&tasks);
    if active_conflict != "" { error(result,active_conflict); return; }

    let id = next_run_id(cfg,std::time::unix_ms());
    let file = state_file(cfg,id.clone());
    j::put(run,"runId",id);
    j::put(run,"goal",j::text(args,"goal"));
    j::put(run,"state","running");
    run.set("pid",j::num(store::current_pid()));
    run.set("startedAt",j::num(std::time::unix_ms()));
    let odd = ignored_fields(args,&tasks);
    if odd.len() > 0 { run.set("ignoredFields",odd); }
    let given = j::field(args,"constraints");
    let rules = if given.is_str() { given.as_str() } else if given.is_array() && given.len() > 0 { j::dump(&given) } else { String::new() };
    let ready_jobs = j::arr();
    let deferred_jobs = j::obj();
    let temp_images = j::arr();
    let mut has_deferred = false;
    let workers = j::arr();
    let mut i: usize = 0;
    while i < tasks.len() {
        let task = j::item(&tasks,i);
        if !task.is_object() && !task.is_str() {
            remove_paths_arr(&temp_images);
            error(result,"each worker needs a task object (if your MCP client dropped nested objects in tasks to null, pass tasksJson as a JSON-encoded string instead)");
            return;
        }
        let eff_task = effective_task(args,&task);
        let brief = task_brief(&eff_task);
        if brief.trim_c() == "" { remove_paths_arr(&temp_images); error(result,"each worker needs a task"); return; }
        let cwd = resolve_worker_cwd(&eff_task,default_cwd.clone());
        let label = task_label(&eff_task,i);
        if !std::fs::is_dir(cwd.clone()) { remove_paths_arr(&temp_images); error(result,format!("worker {}: there is no folder {} (its cwd). No worker was started.",label,cwd)); return; }
        let wave = j::item(&waves,i).as_i64();
        let deps_json = j::item(&plan_deps,i);
        let np_json = j::item(&norm_paths,i);

        let job = j::obj();
        let chosen = routes_for(cfg,&eff_task);
        if chosen.has("error") { remove_paths_arr(&temp_images); error(result,format!("usap_subagents: worker '{}': {}. No worker was started.",label,j::text(&chosen,"error"))); return; }
        let routes = j::field(&chosen,"routes");
        let route = j::item(&routes,0);
        let provider = j::text(&route,"provider");
        if !config::known_provider(provider.clone()) { remove_paths_arr(&temp_images); error(result,format!("worker {}: {}; use one of {}",label,if provider == "" { String::from("no provider named") } else { format!("there is no provider {}",provider) },config::providers().replace("|",", "))); return; }
        // Nothing is queued before every task has passed. The worker reads its model the same way.
        let refusal = config::route_refusal(provider.clone(),config::named_route(provider.clone(),j::text(&route,"model"))[1].clone());
        if refusal != "" { remove_paths_arr(&temp_images); error(result,format!("usap_subagents: worker '{}': {}. No worker was started.",label,refusal)); return; }
        take_route(&job,&route);
        if j::truth(&chosen,"assumed") { job.set("provider-assumed",j::flag(true)); }
        if chosen.has("waited") { job.set("waited",j::field(&chosen,"waited")); }
        if j::truth(cfg,"no-persist") { job.set("no-persist",j::flag(true)); }
        let shown = task_images(&eff_task,label.clone(),cwd.clone(),j::text(cfg,"run-dir"));
        let created_imgs = j::field(&shown,"tempImages");
        if created_imgs.is_array() {
            let mut ti: usize = 0;
            while ti < created_imgs.len() { temp_images.push(j::item(&created_imgs,ti)); ti = ti + 1; }
        }
        if shown.has("error") { remove_paths_arr(&temp_images); error(result,j::text(&shown,"error")); return; }
        let next = j::arr();
        let mut ri: usize = 1;
        while ri < routes.len() { next.push(j::item(&routes,ri)); ri = ri + 1; }
        job.set("next",next);
        j::put(&job,"cwd",cwd);
        let given = has_turn_cap(&eff_task);
        let turns = core::turn_cap(if given { j::int(&eff_task,"maxTurns") } else { j::int(cfg,"max-turns") });
        job.set("turns-given",j::flag(given || j::truth(cfg,"turns-given")));
        job.set("turns",j::num(turns));
        let paths = j::field(&eff_task,"ownedPaths");
        let prompt_paths = j::arr();
        let mut ppi: usize = 0;
        while paths.is_array() && ppi < paths.len() {
            let raw_s = j::item(&paths, ppi).as_str();
            let norm_s = if ppi < np_json.len() { j::item(&np_json, ppi).as_str() } else { raw_s.clone() };
            let needs_canon = raw_s.starts_with("~") || raw_s.contains("/**") || raw_s.contains("..");
            prompt_paths.push(j::strval(if needs_canon { norm_s } else { raw_s }));
            ppi = ppi + 1;
        }
        let rpaths = j::field(&eff_task,"readPaths");
        let mut prompt = format!("You are a bounded parallel worker. Parent owns final integration. Do not spawn nested CLI agents via bash.\nGoal: {}\nWorker label: {}\n",j::text(args,"goal"),label);
        if prompt_paths.is_array() && prompt_paths.len() > 0 { prompt.push_str(format!("Owned paths (only modify files within these paths): {}\n",j::dump(&prompt_paths))); }
        else { prompt.push_str("No ownedPaths assigned: read-only unless the parent assigns files.\n"); }
        if rpaths.is_array() && rpaths.len() > 0 { prompt.push_str(format!("Read-only paths: {}\n",j::dump(&rpaths))); }
        if rules != "" { prompt.push_str(format!("Constraints: {}\n",rules)); }
        if j::text(&shown,"list") != "" { prompt.push_str(format!("Images attached to this message:\n{}",j::text(&shown,"list"))); }
        prompt.push_str("If you cannot do the task, start your reply with BLOCKED: and say why.\n");
        prompt.push_str(format!("Task: {}",brief));
        j::put(&job,"prompt",prompt);
        j::put(&job,"file",file.clone());
        j::put(&job,"stop",j::text(cfg,"stop"));
        j::put(&job,"bin",j::text(cfg,"self"));
        shell::hand_on(cfg,&job);
        job.set("index",j::num(i as i64));
        job.set("pipe-lock",j::field(cfg,"pipe-lock"));
        job.set("state-lock",j::field(cfg,"state-lock"));
        job.set("queue",j::field(cfg,"queue"));
        let wmodel = j::text(&job,"model");
        let weffort = j::text(&job,"effort");
        j::put(&job,"parent-provider",j::text(cfg,"provider"));
        j::put(&job,"parent-model",j::text(cfg,"model"));
        if j::int(cfg,"context") > 0 { job.set("parent-context",j::field(cfg,"context")); }
        if j::int(cfg,"max-output") > 0 { job.set("parent-max-output",j::field(cfg,"max-output")); }
        if cfg.has("atif") && j::text(cfg,"atif") != "" {
            j::put(&job,"atif-dir",j::text(cfg,"run-dir"));
            j::put(&job,"atif-run-id",j::text(run,"runId"));
        }

        let row = j::obj();
        j::put(&row,"label",label);
        // Without a label of its own a worker is shown by the first line of its task.
        if task_label(&j::obj(),i) == j::text(&row,"label") { j::put(&row,"title",first_chars(brief.trim_c().split("\n")[0].trim_c(),80)); }
        j::put(&row,"status",if deps_json.len() == 0 { "queued" } else { "waiting" });
        j::put(&row,"provider",j::text(&job,"provider"));
        j::put(&row,"model",wmodel);
        j::put(&row,"effort",weffort);
        row.set("wave",j::num(wave));
        if j::truth(&job,"turns-given") { row.set("maxTurns",j::num(turns)); }
        if deps_json.len() > 0 { row.set("dependsOn",deps_json.clone()); }
        if np_json.len() > 0 { row.set("ownedPaths",np_json); }
        if job.has("waited") { row.set("putLast",j::field(&job,"waited")); }
        row.set("startedAt",j::num(std::time::unix_ms()));
        workers.push(row);

        if deps_json.len() == 0 { ready_jobs.push(job); }
        else { deferred_jobs.set(format!("{}",i),job); has_deferred = true; }
        i = i + 1;
    }
    run.set("workers",workers);
    if temp_images.len() > 0 { run.set("tempImages", temp_images.clone()); }
    let need_claims = has_any_owned_paths(&norm_paths);
    let cdir = if need_claims { claims_dir() } else { String::new() };
    let mut clock: i64 = -1;
    if need_claims {
        if cdir == "" {
            remove_paths_arr(&temp_images);
            error(result, "usap_subagents: cannot determine cross-session path claims directory; no worker was started");
            return;
        }
        clock = acquire_claims_lock(cdir.clone());
        if clock < 0 {
            remove_paths_arr(&temp_images);
            error(result, "usap_subagents: cannot lock cross-session path claims; no worker was started");
            return;
        }
        let cross_conflict = check_cross_session_claims(cdir.clone(), &norm_paths, &tasks, j::text(run, "runId"));
        if cross_conflict != "" {
            release_claims_lock(clock);
            remove_paths_arr(&temp_images);
            error(result, cross_conflict);
            return;
        }
    }
    if std::fs::create_dir_all(j::text(cfg,"run-dir")).is_err() {
        release_claims_lock(clock);
        remove_paths_arr(&temp_images);
        error(result,"cannot initialize worker state"); return;
    }
    if j::truth(cfg,"no-persist") { gc::claim(j::text(cfg,"run-dir")); }
    // Write deferred jobs sidecar BEFORE publishing the run snapshot so failure leaves no orphan running run.
    if has_deferred {
        if !save_state(jobs_file_for(file.clone()),&deferred_jobs) {
            release_claims_lock(clock);
            remove_paths_arr(&temp_images);
            error(result,"cannot initialize deferred DAG worker jobs"); return;
        }
    }
    if !save_state(file.clone(),run) {
        if has_deferred { let _ = std::fs::remove_file(jobs_file_for(file.clone())); }
        release_claims_lock(clock);
        remove_paths_arr(&temp_images);
        error(result,"cannot initialize worker state"); return;
    }
    if need_claims {
        if !write_run_claim_unlocked(cdir.clone(), file.clone(), run) {
            let _ = std::fs::remove_file(file.clone());
            if has_deferred { let _ = std::fs::remove_file(jobs_file_for(file.clone())); }
            release_claims_lock(clock);
            remove_paths_arr(&temp_images);
            error(result, "usap_subagents: cannot publish cross-session path claim; no worker was started");
            return;
        }
    }
    release_claims_lock(clock);
    i = 0;
    while i < ready_jobs.len() {
        let job = j::item(&ready_jobs,i);
        std::sync::channel_send(j::int(cfg,"queue"),j::dump(&job));
        i = i + 1;
    }
}

// Queued jobs have no process. A running job keeps its reservation until
// finish_pipe has drained/reaped it and update_worker publishes its exit.
fn cancel_run_workers(state: &Json, drain: bool) {
    let mut running = false;
    if drain {
        state.set("cancelRequested",j::flag(true));
        j::put(state,"note","Cancellation requested. Check any files already changed before restarting workers.");
    }
    let workers = j::field(state,"workers");
    let next = j::arr();
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        let st = j::text(&w,"status");
        if drain && st == "running" { running = true; }
        else if st == "running" || st == "queued" || st == "waiting" {
            j::put(&w,"status","cancelled");
            w.set("endedAt",j::num(std::time::unix_ms()));
        }
        next.push(w);
        i = i + 1;
    }
    state.set("workers",next);
    if !running { j::put(state,"state","cancelled"); }
}

fn finished(w: &Json) -> bool {
    let st = j::text(w,"status");
    st != "running" && st != "queued" && st != "waiting" && j::text(w,"output") != ""
}

// The first `count` characters, never a part of one.
fn first_chars(s: String, count: i64) -> String {
    let b = s.as_bytes();
    let mut seen: i64 = 0;
    let mut i: usize = 0;
    while i < b.len() {
        let v = b[i] as i64;
        if v < 128 || v >= 192 {
            if seen == count { return s.slice(0,i); }
            seen = seen + 1;
        }
        i = i + 1;
    }
    s
}

const NEGATIVE: String = "REJECT_WITH_FIXES|REQUEST_CHANGES|CHANGES_REQUESTED|NOT_APPROVED|VISUAL_FAIL|PARTIAL|BLOCKED|BLOCK|REJECTED|REJECT|DEFECT|FAILED|FAIL";

fn part_of_word(b: &Vec<u8>, i: i64) -> bool {
    if i < 0 || i >= b.len() as i64 { return false; }
    let v = b[i as usize] as i64;
    (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122)
}

// Whether a verdict word can end before `rest`: a mark, nothing more, or a word that goes on about what was judged. In "FAIL
// verdicts are recognized", "FAIL-CLOSED" and "FAIL, REJECT and DEFECT" the word only names something.
fn ends_verdict(rest: String) -> bool {
    let b = rest.as_bytes();
    if b.len() == 0 { return true; }
    let v = b[0] as i64;
    if v >= 128 { return true; }
    let mark = rest.slice(0,1);
    if mark == "." { return !part_of_word(&b,1); }
    if mark == "," {
        let next = rest.slice(1,rest.len()).trim_c().to_upper();
        return !is_positive(next.clone()) && !names_negative(next);
    }
    if mark != " " && mark != "\t" { return ":;!?)]\"'=/".contains(mark); }
    let text = rest.trim_c().to_lower();
    if text == "" { return true; }
    let t = text.as_bytes();
    if t[0] as i64 >= 128 || ":-(/[=".contains(text.slice(0,1)) { return true; }
    // "DEFECT 3: ...", not "DEFECT 3 is fixed".
    let mut i: usize = 0;
    while i < t.len() && t[i] as i64 >= 48 && t[i] as i64 <= 57 { i = i + 1; }
    if i > 0 { return i < t.len() && ":)".contains(text.slice(i,i + 1)); }
    for word in "for on at in with by due because until pending waiting yet".split(" ").iter() { if text.starts_with(word.clone()) && !part_of_word(&t,word.len() as i64) { return true; } }
    false
}

fn names_negative(up: String) -> bool {
    let b = up.as_bytes();
    for name in NEGATIVE.replace("_"," ").split("|").iter() { if up.starts_with(name.clone()) && !part_of_word(&b,name.len() as i64) { return true; } }
    false
}

// The negative word at this place of the line, or "". "FAIL: 0" and "FAIL: none" only count.
fn negative_at(line: String, at: usize) -> String {
    let b = line.as_bytes();
    for name in NEGATIVE.split("|").iter() {
        let word = name.replace("_"," ");
        let end = at + word.len();
        if end > line.len() || line.slice(at,end) != word || part_of_word(&b,at as i64 - 1) || part_of_word(&b,end as i64) { continue; }
        if !ends_verdict(line.slice(end,line.len())) { return ""; }
        let mut rest = line.slice(end,line.len()).trim_c();
        while rest.starts_with(":") || rest.starts_with("=") || rest.starts_with("—") || rest.starts_with("-") { rest = rest.slice(if rest.starts_with("—") { 3 } else { 1 },rest.len()).trim_c(); }
        // Part of a choice: "PASS / FAIL".
        if rest.starts_with("/") && word != "BLOCKED" && word != "BLOCK" { return ""; }
        let low = rest.to_lower();
        if low == "0" || low.starts_with("0 ") || low.starts_with("0.") || low.starts_with("0,") || low == "none" || low.starts_with("none ") || low.starts_with("none.") || low.starts_with("n/a") { return ""; }
        if name == "BLOCK" { return "BLOCKED"; }
        if name == "FAILED" { return "FAIL"; }
        if name == "REJECTED" { return "REJECT"; }
        if name == "CHANGES_REQUESTED" { return "REQUEST_CHANGES"; }
        return name.replace("NOT_APPROVED","NOT APPROVED").replace("VISUAL_FAIL","VISUAL FAIL");
    }
    ""
}

// Nonzero count in verdict position: "6 SHIP / 2 BLOCK" or "5 SHIP, 2 BLOCK", never "0 BLOCK".
fn nonzero_block_count(line: String) -> String {
    let b = line.as_bytes();
    let mut from: usize = 0;
    while from < line.len() {
        let hit: i64 = line.slice(from, line.len()).find(" BLOCK");
        if hit < 0 { break; }
        let pos = from + hit as usize;
        let end = pos + 6;
        if !part_of_word(&b, end as i64) {
            let after = line.slice(end, line.len());
            if ends_verdict(after) {
                let mut d_end = pos;
                while d_end > 0 && b[d_end - 1] as i64 == 32 { d_end = d_end - 1; }
                let mut d_start = d_end;
                while d_start > 0 && b[d_start - 1] as i64 >= 48 && b[d_start - 1] as i64 <= 57 { d_start = d_start - 1; }
                if d_start < d_end && !part_of_word(&b, d_start as i64 - 1) {
                    let count = line.slice(d_start, d_end).parse_i64().unwrap_or(0);
                    if count > 0 { return "BLOCKED"; }
                }
            }
        }
        from = pos + 6;
    }
    ""
}

// A verdict that comes later in a line stands in capitals behind the name of what was reviewed: "site.example: FAIL".
fn negative_behind(line: String) -> String {
    let hit = negative_after(line.clone(),": |— |- |; |are |is |get |gets ");
    if hit != "" { return hit; }
    nonzero_block_count(line)
}

fn negative_after(line: String, leads: String) -> String {
    for lead in leads.split("|").iter() {
        let mut from: usize = 0;
        while from < line.len() {
            let hit: i64 = line.slice(from,line.len()).find(lead.clone());
            if hit < 0 { break; }
            from = from + hit as usize + lead.len();
            let word = negative_at(line.clone(),from);
            if word != "" { return word; }
        }
    }
    ""
}

fn is_positive(up: String) -> bool {
    let b = up.as_bytes();
    for word in "PASS|PASSED|PASSES|APPROVE|APPROVED|SHIP|LGTM".split("|").iter() { if up.starts_with(word.clone()) && !part_of_word(&b,word.len() as i64) { return true; } }
    false
}

// Execution success is not review approval. A verdict stands in the opening lines or behind "Verdict:". Everything further down
// is a report, which may well speak of failures.
fn review_verdict(output: String) -> String {
    let mut seen: i64 = 0;
    let mut good = false;
    let mut named = false;
    let mut found = String::new();
    for raw in output.lines().iter() {
        let mut line = store::preview(raw.trim_c(),600).replace("*","").replace("`","").replace("#","").replace("_"," ").trim_c();
        // A list mark or a sign such as a cross.
        while line != "" && !part_of_word(&line.as_bytes(),0) && !line.starts_with("(") {
            let v = line.as_bytes()[0] as i64;
            line = line.slice(if v < 128 { 1 } else if v < 224 { 2 } else if v < 240 { 3 } else { 4 },line.len()).trim_c();
        }
        if line == "" { continue; }
        seen = seen + 1;
        let up = line.to_upper();
        let at: i64 = up.find("VERDICT");
        if named || (at >= 0 && at <= 40) {
            let mut rest = if named { line.clone() } else { line.slice(at as usize + 7,line.len()) };
            if !named && rest.to_lower().starts_with("s:") { rest = rest.slice(1,rest.len()); }
            // "## Verdict" has it on the next line.
            if !named && (rest == "" || rest == ":") { named = true; continue; }
            if named || rest.starts_with(":") || rest.trim_c().starts_with("—") {
                while rest.starts_with(":") || rest.starts_with(" ") || rest.starts_with("—") { rest = rest.slice(if rest.starts_with("—") { 3 } else { 1 },rest.len()); }
                named = false;
                let said = rest.to_upper();
                // "PASS for a; FAIL for b" holds up b.
                if is_positive(said.clone()) {
                    let neg = negative_after(rest.clone(),"; |, ");
                    if neg != "" { return neg; }
                    return nonzero_block_count(rest);
                    return "";
                }
                let mut word = negative_at(said,0);
                if word == "" { word = negative_behind(rest); }
                if word != "" { return word; }
            } else {
                let word = negative_at(rest.trim_c(),0);
                if word != "" { return word; }
            }
            named = false;
        }
        if seen > 6 || found != "" { continue; }
        if is_positive(up.clone()) {
            good = true;
            found = negative_after(line.clone(),"; |, ");
            if found == "" { found = nonzero_block_count(line); }
            continue;
        }
        let mut word = negative_at(line.clone(),0);
        if word == "" {
            // In small letters it is a verdict only when nothing but a mark follows: "Fail.", not "Fail the build when".
            let first = negative_at(up.clone(),0);
            let rest = up.slice(first.len(),up.len());
            if first != "" && (rest == "" || rest.starts_with(":") || rest.starts_with(".") || rest.starts_with(",") || rest.starts_with(" —") || rest.starts_with(" -") || rest.starts_with(" (")) { word = first; }
        }
        if word == "" && !good { word = negative_behind(line); }
        found = word;
    }
    found
}

// The worker owned files, called no tool, and none of those files was written while it ran: it declined, or only talked.
// Only a worker that reports its calls can be judged.
fn did_nothing(job: &Json, row: &Json) -> bool {
    if !j::truth(job,"no_calls") || j::int(row,"toolCalls") > 0 { return false; }
    let owned = j::field(row,"ownedPaths");
    if !owned.is_array() || owned.len() == 0 { return false; }
    let since = j::int(row,"startedAt") / 1000;
    let mut i: usize = 0;
    while i < owned.len() { if gc::written_since(j::item(&owned,i).as_str(),since) { return false; } i = i + 1; }
    true
}

// High-confidence plain-language refusal when a worker took zero tool calls and saw zero images.
// Keeps normal zero-tool reasoning answers and zero-tool visual reviews untouched.
fn plain_refusal(output: String, row: &Json) -> bool {
    if j::int(row,"toolCalls") > 0 || j::int(row,"imagesDelivered") > 0 { return false; }
    let head = store::preview(output.trim_c(), 280).replace("\u{2019}", "'").replace("\u{2018}", "'").to_lower();
    if head == "" { return false; }
    let mut opens = false;
    for pfx in "i can't |i cannot |i am unable to |i'm unable to |sorry, i can't |sorry, i cannot |i must decline".split("|").iter() {
        if head.starts_with(pfx.clone()) { opens = true; break; }
    }
    if !opens { return false; }
    for cue in "conduct the requested|perform the requested|help with that|help with this|assist with that|assist with this|do that|do this|cannot assist with|can't assist with|comply with|fulfill this|fulfill the|no files were|vulnerability discovery|access-control probe|security probe|must decline|unable to fulfill|cannot comply|can't comply".split("|").iter() {
        if head.contains(cue.clone()) { return true; }
    }
    false
}

fn remove_paths_arr(arr: &Json) {
    if !arr.is_array() { return; }
    let mut i: usize = 0;
    while i < arr.len() {
        let p = j::item(arr, i).as_str();
        if p != "" { let _ = std::fs::remove_file(p); }
        i = i + 1;
    }
}

fn remove_temp_images(run: &Json) {
    if run.is_object() && run.has("tempImages") {
        remove_paths_arr(&j::field(run, "tempImages"));
    }
}

// The images of a task, each checked before any worker starts. The worker finds them in its prompt by their quoted paths.
fn task_images(task: &Json, label: String, cwd: String, run_dir: String) -> Json {
    let out = j::obj();
    if !task.is_object() || !task.has("images") { return out; }
    let given = j::field(task,"images");
    let list = if given.is_str() { j::single(given) } else { given };
    if !list.is_array() { j::put(&out,"error",format!("usap_subagents: worker '{}' images must be an array of file paths. No worker was started.",label)); return out; }
    if list.len() > 20 { j::put(&out,"error",format!("usap_subagents: worker '{}' has {} images and may have 20. No worker was started.",label,list.len())); return out; }
    let temps = j::arr();
    let mut text = String::new();
    let mut i: usize = 0;
    while i < list.len() {
        let value = list.at(i);
        let mut path = if value.is_str() { expand_home(value.as_str().trim()) } else { String::new() };
        if path.starts_with("file://") { path = path.slice(7,path.len()); }
        let mut why = String::from("each entry must be the path of a file");
        if path != "" {
            if !path.starts_with("/") { path = std::path::join(cwd.clone(),path); }
            why = images::attach_problem(path.clone());
            if why != "" && run_dir != "" {
                let fit = images::shrink_to_fit(path.clone(), 20971520, run_dir.clone(), format!("usap-{}-{}", label, i));
                if fit != "" {
                    temps.push(j::strval(fit.clone()));
                    path = fit;
                    why = images::attach_problem(path.clone());
                }
            }
        }
        if why == "" && path.contains("\"") { why = format!("the name of {} has a quotation mark in it; make a copy with another name",path); }
        if why != "" {
            remove_paths_arr(&temps);
            j::put(&out,"error",format!("usap_subagents: worker '{}' images: {}. No worker was started.",label,why));
            return out;
        }
        text.push_str(format!("\"{}\"\n",path));
        i = i + 1;
    }
    if temps.len() > 0 { out.set("tempImages", temps); }
    j::put(&out,"list",text);
    out
}

// Every poll would repeat what each finished worker said. An output is given whole once; after that it is cut, except for the
// worker asked for by name. The record sits in a channel, because calls of a bridge run on threads with a copy of cfg.
fn once_whole(cfg: &Json, run: &Json, asked: String, result: &Json) {
    let workers = j::field(run,"workers");
    if !workers.is_array() { return; }
    // A call that was stopped may never reach the model, so it shows nothing.
    // Standalone MCP commits on reply claim; the HTTP bridge waits for a full flush.
    let lost = cancelled(cfg);
    let defer = j::truth(cfg,"mcp") || j::truth(cfg,"bridge_mode");
    let lock = j::int(cfg,"state-lock");
    let cell = j::int(cfg,"shown-ch");
    let pending = j::arr();
    std::sync::mutex_lock(lock);
    let held = std::sync::channel_try_recv(cell);
    let shown = if held.is_some() { j::parse_json(held.unwrap()) } else { j::obj() };
    let next = j::arr();
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        if finished(&w) {
            let label = j::text(&w,"label");
            let key = format!("{}/{}",j::text(run,"runId"),label);
            if shown.has(key.clone()) && label != asked {
                let output = j::text(&w,"output");
                let head = first_chars(output.clone(),200);
                if head.len() < output.len() {
                    j::put(&w,"output",head);
                    j::put(&w,"outputShown",format!("cut here, shown before; usap_hub status with worker: {} gives it whole",label));
                }
            } else if !lost {
                // A preview of a long output is not the whole of it, but the next wait need not end for it again.
                let mark = if tools::short_bridge(cfg) && w.has("outputFile") { format!("waited/{}",key) } else { key };
                if defer { pending.push(j::strval(mark)); }
                else { shown.set(mark,j::flag(true)); }
            }
        }
        next.push(w);
        i = i + 1;
    }
    run.set("workers",next);
    std::sync::channel_send(cell,j::dump(&shown));
    std::sync::mutex_unlock(lock);
    if defer && pending.len() > 0 { result.set("mcp_receipts",pending); }
}

pub fn commit_receipts(cfg: &Json, result: &Json) {
    let pending = j::field(result,"mcp_receipts");
    if !pending.is_array() || pending.len() == 0 { return; }
    let lock = j::int(cfg,"state-lock");
    let cell = j::int(cfg,"shown-ch");
    std::sync::mutex_lock(lock);
    let held = std::sync::channel_try_recv(cell);
    let shown = if held.is_some() { j::parse_json(held.unwrap()) } else { j::obj() };
    let mut i: usize = 0;
    while i < pending.len() {
        let key = pending.at(i).as_str();
        if key != "" { shown.set(key,j::flag(true)); }
        i = i + 1;
    }
    std::sync::channel_send(cell,j::dump(&shown));
    std::sync::mutex_unlock(lock);
}

// What action list says about a run: enough to choose one, without any output.
fn brief_run(run: &Json) -> Json {
    let out = j::obj();
    j::put(&out,"runId",j::text(run,"runId"));
    j::put(&out,"goal",j::text(run,"goal"));
    j::put(&out,"state",j::text(run,"state"));
    out.set("startedAt",j::num(j::int(run,"startedAt")));
    let workers = j::field(run,"workers");
    let rows = j::arr();
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let w = j::item(&workers,i);
        let row = j::obj();
        let st = j::text(&w,"status");
        j::put(&row,"label",j::text(&w,"label"));
        j::put(&row,"status",st.clone());
        if w.has("verdict") { row.set("verdict",j::field(&w,"verdict")); }
        if w.has("turns") { row.set("turns",j::field(&w,"turns")); }
        if w.has("toolCalls") { row.set("toolCalls",j::field(&w,"toolCalls")); }
        if w.has("imagesDelivered") { row.set("imagesDelivered",j::field(&w,"imagesDelivered")); }
        if (st == "cancelled" || st == "failed") && j::text(&w,"lastTool") != "" { j::put(&row,"lastTool",j::text(&w,"lastTool")); }
        if st == "running" {
            if j::int(&w,"pid") > 0 { row.set("pid",j::num(j::int(&w,"pid"))); }
            if has_turn_cap(&w) { row.set("maxTurns",j::field(&w,"maxTurns")); }
            if j::text(&w,"lastTool") != "" { j::put(&row,"lastTool",j::text(&w,"lastTool")); }
            if j::int(&w,"updatedAt") > 0 { row.set("updatedAt",j::num(j::int(&w,"updatedAt"))); }
        }
        rows.push(row);
        i = i + 1;
    }
    out.set("workers",rows);
    out
}

// When the full result cannot fit in one MCP response, keep it valid JSON
// and point at the unabridged state. Delivered previews record waited/ receipts
// so finish-guard/worker reminders clear without collapsing repeat status calls.
pub fn bridge_summary(cfg: &Json, content: String) -> String {
    let parsed = std::json::parse(content.clone());
    if parsed.is_err() { return tools::bridge_excerpt(content,"bridge preview",8704); }
    let run: Json = parsed.unwrap();
    if run.is_array() {
        let rows = j::arr();
        let mut i: usize = 0;
        while i < run.len() {
            let row = j::item(&run,i);
            row.remove("workers");
            row.remove("goal");
            if tools::bridge_bytes(j::dump(&rows)) + tools::bridge_bytes(j::dump(&row)) > 8500 {
                let note = j::obj();
                j::put(&note,"note","Older runs omitted; use status with runId.");
                rows.push(note);
                break;
            }
            rows.push(row);
            i = i + 1;
        }
        return j::dump(&rows);
    }
    let single = run.has("worker");
    let workers = if single { j::single(j::field(&run,"worker")) } else { j::field(&run,"workers") };
    let summary = j::obj();
    let id = j::text(&run,"runId");
    j::put(&summary,"runId",id.clone());
    j::put(&summary,"state",j::text(&run,"state"));
    if run.has("alsoRunning") { summary.set("alsoRunning",j::field(&run,"alsoRunning")); }
    j::put(&summary,"runFile",state_file(cfg,id));
    j::put(&summary,"note",if j::truth(cfg,"no-persist") { "Preview; temporary files only (--no-persist)." } else { "Preview; see runFile or outputFile for full results." });
    let rows = j::arr();
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        let row = j::obj();
        for key in "label status verdict turns toolCalls imagesDelivered lastTool putLast outputFile".split(" ").iter() {
            if w.has(key.clone()) { row.set(key.clone(),j::field(&w,key.clone())); }
        }
        if j::text(&w,"output") == "" && j::text(&w,"said") != "" { j::put(&row,"said",store::preview(j::text(&w,"said"),400)); }
        let output = j::text(&w,"output");
        let room = 6500 / workers.len();
        if output != "" {
            if tools::bridge_bytes(output.clone()) > room { j::put(&row,"output",tools::bridge_excerpt(output,"preview",room)); }
            else { j::put(&row,"output",output); }
        }
        rows.push(row);
        i = i + 1;
    }
    if single { summary.set("worker",j::item(&rows,0)); }
    else { summary.set("workers",rows); }
    let encoded = j::dump(&summary);
    if tools::bridge_bytes(encoded.clone()) <= 8704 { return encoded; }
    summary.remove("worker");
    summary.remove("workers");
    j::dump(&summary)
}

fn filter_worker_result(run: &Json, label: String, result: &Json) {
    let workers = j::field(run,"workers");
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        if j::text(&w,"label") == label {
            let out = j::obj();
            j::put(&out,"runId",j::text(run,"runId"));
            j::put(&out,"state",j::text(run,"state"));
            out.set("worker",w);
            j::put(result,"content",j::dump(&out));
            return;
        }
        i = i + 1;
    }
    error(result,format!("usap_hub: unknown worker {}",label));
}

pub fn hub(cfg: &Json, args: &Json, result: &Json) {
    let raw_action = first_str(j::text(args,"action"),j::text(args,"op"));
    let action = normalize_hub_action(raw_action.clone());
    if action == "help" {
        j::put(result,"content",format_help(cfg));
        return;
    }
    if action == "" {
        error(result,format!("usap_hub: unknown action '{}'; expected list, status, wait, cancel or help",raw_action));
        return;
    }
    let id = j::text(args,"runId");
    let worker_filter = j::text(args,"worker");
    let cancel_worker = if action == "cancel" { worker_filter.clone() } else { String::new() };
    let mut active_ids: Vec<String> = Vec::new();
    // The running runs a wait without runId watches, newest first; with a worker named, only those that have it.
    let mut watched: Vec<String> = Vec::new();
    // One with results that nobody has read ends the wait before it begins.
    let mut ready = String::new();
    let runs = j::arr();
    let mut file = String::new();
    let mut recent = String::new();
    let active_only = j::truth(args,"activeOnly");
    let state_filter = j::text(args,"state").trim_c().to_lowercase();
    let entries = std::fs::read_dir(j::text(cfg,"run-dir"));
    if entries.is_ok() {
        let raw_names: Vec<String> = entries.unwrap();
        let mut names: Vec<String> = Vec::new();
        let mut ri: usize = 0;
        while ri < raw_names.len() {
            let rn = raw_names[ri].clone();
            if rn.starts_with("usap-") && rn.ends_with(".json") && !rn.ends_with(".jobs.json") {
                names.push(rn);
            }
            ri = ri + 1;
        }
        // Sort newest run first (run IDs embed unix_ms).
        let mut si: usize = 0;
        while si < names.len() {
            let mut best = si;
            let mut sj = si + 1;
            while sj < names.len() {
                if names[sj] > names[best] { best = sj; }
                sj = sj + 1;
            }
            if best != si {
                let tmp = names[si].clone();
                names[si] = names[best].clone();
                names[best] = tmp;
            }
            si = si + 1;
        }
        let mut i: usize = 0;
        while i < names.len() {
            let name = names[i].clone();
            let path = std::path::join(j::text(cfg,"run-dir"),name.clone());
            if action == "list" {
                let st_obj = read_state(path.clone());
                let st_str = j::text(&st_obj,"state");
                let keep = (!active_only || st_str == "running") && (state_filter == "" || st_str == state_filter);
                if keep { runs.push(brief_run(&st_obj)); }
            }
            // Never act on a near match, especially for cancel. Offer a bounded correction instead.
            if id != "" {
                if name == format!("{}.json",id) { file = path; }
                if i < 3 { recent.push_str(format!(" {}",name.slice(0,name.len() - 5))); }
            } else if action == "cancel" {
                let run = read_state(path.clone());
                if j::text(&run,"state") == "running" && (cancel_worker == "" || find_worker_status(&j::field(&run,"workers"), cancel_worker.clone()) != "") {
                    active_ids.push(j::text(&run,"runId"));
                    file = path;
                }
            } else {
                if i == 0 { file = path.clone(); }
                if action == "wait" {
                    let run = read_state(path.clone());
                    if worker_filter == "" && ready == "" && unheard(cfg,&run) { ready = path.clone(); }
                    if j::text(&run,"state") == "running" && (worker_filter == "" || find_worker_status(&j::field(&run,"workers"),worker_filter.clone()) != "") {
                        watched.push(path);
                        active_ids.push(j::text(&run,"runId"));
                    }
                }
            }
            i = i + 1;
        }
    }
    if action == "list" { j::put(result,"content",j::dump(&runs)); return; }
    if action == "cancel" && id == "" && active_ids.len() != 1 {
        error(result,if active_ids.len() == 0 { String::from("usap_hub: no active runs to cancel") } else { format!("usap_hub: specify runId to cancel one of the active runs: {}",active_ids.join(", ")) });
        return;
    }
    if watched.len() > 0 { file = watched[0].clone(); }
    if file == "" {
        if id == "" { error(result,"usap_hub: this conversation has no runs yet"); }
        else if recent == "" { error(result,"usap_hub: unknown runId. This conversation has no runs yet."); }
        else { error(result,format!("usap_hub: unknown runId. Recent IDs here (newest first): {}. Use action list for all runs.",recent.trim_c())); }
        return;
    }
    if action == "cancel" {
        let lock = j::int(cfg,"state-lock");
        std::sync::mutex_lock(lock);
        let state = read_state(file.clone());
        let mut saved = state.has("state");
        let mut unknown_w = false;
        let mut halt_to_write = String::new();
        if cancel_worker != "" {
            let workers = j::field(&state,"workers");
            let mut found_idx: i64 = -1;
            let mut wi: usize = 0;
            while workers.is_array() && wi < workers.len() {
                if j::text(&j::item(&workers,wi),"label") == cancel_worker { found_idx = wi as i64; break; }
                wi = wi + 1;
            }
            if found_idx < 0 {
                unknown_w = true;
            } else if j::text(&state,"state") == "running" {
                let next = j::arr();
                let mut i: usize = 0;
                while i < workers.len() {
                    let w = j::item(&workers,i);
                    if (i as i64) == found_idx {
                        let st = j::text(&w,"status");
                        w.set("cancelRequested", j::flag(true));
                        if st == "running" {
                            halt_to_write = format!("{}.halt-{}", file, found_idx);
                        } else if st == "queued" || st == "waiting" {
                            j::put(&w,"status","cancelled");
                            w.set("endedAt",j::num(std::time::unix_ms()));
                            j::put(&w,"output","cancelled by user");
                        }
                    }
                    next.push(w);
                    i = i + 1;
                }
                // Cancel downstream dependents waiting on any now-cancelled worker.
                let mut progressed = true;
                let mut cur = next;
                while progressed {
                    progressed = false;
                    let rebuilt = j::arr();
                    let mut j_i: usize = 0;
                    while j_i < cur.len() {
                        let row = j::item(&cur,j_i);
                        if j::text(&row,"status") == "waiting" {
                            let deps = j::field(&row,"dependsOn");
                            let mut bad = String::new();
                            let mut di: usize = 0;
                            while deps.is_array() && di < deps.len() {
                                let dl = j::item(&deps,di).as_str();
                                if find_worker_status(&cur, dl.clone()) == "cancelled" { bad = dl; break; }
                                di = di + 1;
                            }
                            if bad != "" {
                                j::put(&row,"status","cancelled");
                                row.set("endedAt",j::num(std::time::unix_ms()));
                                j::put(&row,"output",format!("skipped: upstream dependency '{}' was cancelled",bad));
                                progressed = true;
                            }
                        }
                        rebuilt.push(row);
                        j_i = j_i + 1;
                    }
                    cur = rebuilt;
                }
                // Check if any active worker remains in this run.
                let mut any_active = false;
                let mut any_failed = false;
                let mut any_completed = false;
                let mut ci: usize = 0;
                while ci < cur.len() {
                    let st = j::text(&j::item(&cur,ci),"status");
                    if st == "running" || st == "queued" || st == "waiting" { any_active = true; }
                    if st == "failed" { any_failed = true; }
                    if st == "completed" { any_completed = true; }
                    ci = ci + 1;
                }
                state.set("workers", cur);
                if !any_active {
                    j::put(&state,"state",if any_failed || j::truth(&state,"held") { "failed" } else if any_completed { "completed" } else { "cancelled" });
                    state.set("endedAt", j::num(std::time::unix_ms()));
                }
                saved = save_state(file.clone(), &state);
                if saved {
                    if halt_to_write != "" { let _ = std::fs::write_atomic(halt_to_write.clone(), ""); }
                    if !any_active {
                        let _ = std::fs::remove_file(jobs_file_for(file.clone()));
                        remove_temp_images(&state);
                    }
                    sync_run_claim(file.clone(), &state);
                }
            }
        } else if j::text(&state,"state") == "running" {
            cancel_run_workers(&state,true);
            saved = save_state(file.clone(),&state);
            if saved {
                let _ = std::fs::remove_file(jobs_file_for(file.clone()));
                sync_run_claim(file.clone(), &state);
            }
        }
        std::sync::mutex_unlock(lock);
        if unknown_w { error(result,format!("usap_hub: unknown worker {}",cancel_worker)); return; }
        if !saved { error(result,"usap_hub: could not persist cancellation; check run status before retrying"); return; }
    }
    let mut timeout: i64 = if action == "cancel" { 4 } else { 0 };
    if action == "wait" {
        if args.has("timeout_s") { timeout = j::int(args,"timeout_s"); }
        else if args.has("timeoutSeconds") { timeout = j::int(args,"timeoutSeconds"); }
        else if args.has("timeoutMs") {
            let ms = j::int(args,"timeoutMs");
            timeout = if ms <= 0 { 0 } else { (ms + 999) / 1000 };
        }
        else { timeout = 86400; }
        let most = tools::longest_call(j::text(cfg,"provider"));
        if timeout > most { timeout = most; }
        if timeout < 0 { timeout = 0; }
    }
    if action == "wait" && worker_filter != "" {
        let initial = read_state(file.clone());
        if find_worker_status(&j::field(&initial,"workers"),worker_filter.clone()) == "" {
            error(result,format!("usap_hub: unknown worker {}",worker_filter));
            return;
        }
    }
    let wake_on_any = action == "wait" && (j::truth(args,"any") || j::text(args,"until") == "any" || j::text(args,"waitFor") == "any");
    let wait_worker = if action == "wait" || action == "cancel" { worker_filter.clone() } else { String::new() };
    let run = if ready != "" { read_state(ready) }
        else if watched.len() > 0 && worker_filter == "" { wait_first(cfg,&watched,timeout) }
        else { wait_run(cfg,file,timeout,wait_worker,wake_on_any) };
    if watched.len() > 0 && worker_filter == "" {
        let others = j::arr();
        for one in active_ids.iter() { if *one != j::text(&run,"runId") { others.push(j::strval(one.clone())); } }
        if others.len() > 0 { run.set("alsoRunning",others); }
    }
    if (action == "status" || action == "wait") && worker_filter != "" {
        filter_worker_result(&run,worker_filter.clone(),result);
        // Given whole just now, so it counts as shown. The others stay as they are.
        if !j::truth(result,"is_error") {
            let workers = j::field(&run,"workers");
            let mut wi: i64 = -1;
            let mut k: usize = 0;
            while k < workers.len() {
                if j::text(&j::item(&workers,k),"label") == worker_filter { wi = k as i64; break; }
                k = k + 1;
            }
            record_atif_ref(cfg,result,j::text(&run,"runId"),wi);
            let one = j::parse_json(j::text(result,"content"));
            let only = j::obj();
            j::put(&only,"runId",j::text(&one,"runId"));
            only.set("workers",j::single(j::field(&one,"worker")));
            once_whole(cfg,&only,worker_filter,result);
        }
        return;
    }
    record_atif_ref(cfg,result,j::text(&run,"runId"),-1);
    once_whole(cfg,&run,worker_filter,result);
    j::put(result,"content",j::dump(&run));
}

pub fn active_runs_snapshot(cfg: &Json) -> Json { active_runs_in(cfg,j::text(cfg,"run-dir")) }

// Keep one compact outcome for the panel, never a worker's output. It must
// not appear in active_runs_snapshot (which also governs ownership/reload).
fn remember_outcome(cfg: &Json, dir: String, run: &Json) {
    let workers = j::field(run,"workers");
    let mut end: i64 = 0;
    let mut i: usize = 0;
    while workers.is_array() && i < workers.len() {
        let time = j::int(&j::item(&workers,i),"endedAt");
        if time > end { end = time; }
        i = i + 1;
    }
    let last = j::field(cfg,"recent_run");
    if end <= 0 || std::time::unix_ms() - end > 8000 || (j::text(&last,"dir") == dir && end < j::int(&last,"endedAt")) { return; }
    let row = j::obj();
    j::put(&row,"dir",dir);
    row.set("endedAt",j::num(end));
    j::put(&row,"goal",first_chars(j::text(run,"goal"),80));
    j::put(&row,"state",j::text(run,"state"));
    row.set("count",j::num(workers.len() as i64));
    cfg.set("recent_run",row);
}

pub fn recent_outcome(cfg: &Json) -> String {
    let last = j::field(cfg,"recent_run");
    if j::text(&last,"dir") != j::text(cfg,"run-dir") || std::time::unix_ms() - j::int(&last,"endedAt") > 8000 { return ""; }
    let count = j::int(&last,"count");
    let goal = j::text(&last,"goal");
    format!("{} · {} worker{}{}",j::text(&last,"state"),count,if count == 1 { "" } else { "s" },if goal == "" { String::new() } else { format!(" · {}",goal) })
}

// Redraws and idle ticks skip finished runs only while the same file is still there and unchanged.
pub fn active_runs_in(cfg: &Json, dir: String) -> Json {
    let active = j::arr();
    if dir == "" { return active; }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return active; }
    let names: Vec<String> = entries.unwrap();
    let all = if cfg.get("ended-runs").is_object() { j::field(cfg,"ended-runs") } else { j::obj() };
    let known = if all.get(dir.clone()).is_object() { j::field(&all,dir.clone()) } else { j::obj() };
    let kept = j::obj();
    let mut fresh = false;
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        i = i + 1;
        if !name.starts_with("usap-") || !name.ends_with(".json") || name.ends_with(".jobs.json") { continue; }
        let path = std::path::join(dir.clone(),name.clone());
        let stamp = shell::file_stamp(path.clone());
        if stamp != "" && j::text(&known,name.clone()) == stamp { j::put(&kept,name,stamp); continue; }
        let run = read_state(path);
        let state = j::text(&run,"state");
        if state == "running" { active.push(run); }
        // A file that could not be read says nothing: it is looked at again.
        else if state != "" {
            if j::truth(cfg,"tui") && dir == j::text(cfg,"run-dir") { remember_outcome(cfg,dir.clone(),&run); }
            if stamp != "" { j::put(&kept,name,stamp); fresh = true; }
        }
    }
    if fresh || kept.len() != known.len() {
        // Folders of conversations that were left long ago are forgotten.
        let next = if all.len() > 8 { j::obj() } else { all };
        next.set(dir,kept);
        cfg.set("ended-runs",next);
    }
    active
}

// The runs of this conversation that still work, and the finished ones whose results the model has not read; "" when there are
// none. What a parent does not know of is lost: the turn was stopped, or it ended before the workers did. `once` names the way
// of telling: each run is then named once while it works and once when it has finished. "" names them every time.
pub fn open_runs(cfg: &Json, once: String) -> String {
    let mut out = String::new();
    let dir = j::text(cfg,"run-dir");
    if dir == "" || !std::fs::is_dir(dir.clone()) { return out; }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return out; }
    let lock = j::int(cfg,"state-lock");
    let cell = j::int(cfg,"shown-ch");
    std::sync::mutex_lock(lock);
    let held = std::sync::channel_try_recv(cell);
    let shown = if held.is_some() { j::parse_json(held.unwrap()) } else { j::obj() };
    let names: Vec<String> = entries.unwrap();
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        i = i + 1;
        if !name.starts_with("usap-") || !name.ends_with(".json") || name.ends_with(".jobs.json") { continue; }
        let run = read_state(std::path::join(dir.clone(),name));
        let id = j::text(&run,"runId");
        let state = j::text(&run,"state");
        if id == "" || j::int(&run,"pid") != store::current_pid() || j::int(&run,"startedAt") < j::int(cfg,"began") { continue; }
        let workers = j::field(&run,"workers");
        let mut unread = String::new();
        let mut done: i64 = 0;
        let mut n: usize = 0;
        while n < workers.len() {
            let w = j::item(&workers,n);
            let st = j::text(&w,"status");
            if st != "running" && st != "queued" && st != "waiting" { done = done + 1; }
            let key = format!("{}/{}",id,j::text(&w,"label"));
            if st != "cancelled" && finished(&w) && !shown.has(key.clone()) && !shown.has(format!("waited/{}",key)) { unread.push_str(format!("{}{}",if unread == "" { "" } else { ", " },j::text(&w,"label"))); }
            n = n + 1;
        }
        let what = if state == "running" { format!("still runs ({} of {} workers done)",done,workers.len()) } else if unread != "" { format!("has finished, not read yet: {}",unread) } else { String::new() };
        if what == "" { continue; }
        if once != "" {
            let now = if state == "running" { "running" } else { "done" };
            if j::text(&shown,format!("{}/{}",once,id)) == now { continue; }
            j::put(&shown,format!("{}/{}",once,id),now);
            // Word that comes with a message saves the reminder, which would be a request of its own.
            if once == "news" { j::put(&shown,format!("guard/{}",id),now); }
        }
        out.push_str(format!("{}{} \"{}\" {}",if out == "" { "" } else { "; " },id,first_chars(j::text(&run,"goal"),80),what));
    }
    std::sync::channel_send(cell,j::dump(&shown));
    std::sync::mutex_unlock(lock);
    out
}

#[test]
fn short_ids_do_not_collide_or_retarget_a_mistyped_cancel() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-id-test-{}",std::time::monotonic_ns()));
    std::fs::create_dir_all(dir.clone()).unwrap();
    let cfg = j::obj();
    j::put(&cfg,"run-dir",dir.clone());
    let id = next_run_id(&cfg,12345);
    assert_eq!(id,"usap-12345");
    let file = state_file(&cfg,id);
    let saved = j::parse_json(r#"{"runId":"usap-12345","state":"running"}"#);
    assert!(save_state(file.clone(),&saved));
    assert_eq!(next_run_id(&cfg,12345),"usap-12346");
    let result = j::obj();
    hub(&cfg,&j::parse_json(r#"{"action":"cancel","runId":"usap-1234"}"#),&result);
    assert!(j::truth(&result,"is_error"));
    assert!(j::text(&result,"content").contains("usap-12345"));
    assert_eq!(j::text(&read_state(file),"state"),"running");
    std::fs::remove_dir_all(dir);
}

#[test]
fn a_route_is_read_from_text_or_an_object() {
    let r = route_of(&j::strval("openai-chat/acme/model-x@high"));
    assert_eq!(j::text(&r,"provider"),"openai-chat");
    assert_eq!(j::text(&r,"model"),"acme/model-x");
    assert_eq!(j::text(&r,"effort"),"high");
    let odd = route_of(&j::strval("gemini/model@v2"));
    assert_eq!(j::text(&odd,"model"),"model@v2");
    let o = route_of(&j::parse_json("{\"provider\":\"antigravity\",\"model\":\"m\",\"effort\":\"low\",\"configDir\":\"/d\"}"));
    assert_eq!(j::text(&o,"config-dir"),"/d");
    assert_eq!(j::text(&o,"effort"),"low");
}

#[test]
fn only_a_route_that_is_out_hands_over() {
    assert!(route_out("gauss: agy ACP failed: Individual quota reached. Resets in 3h"));
    assert!(route_out("gauss: claude-code failed: You've hit your weekly limit"));
    assert!(route_out("gauss: set OPENAI_API_KEY or pass --api-key"));
    assert!(!route_out("gauss: Prompt is too long"));
    assert!(!route_out("gauss: provider returned an empty response"));
    assert!(route_out("gauss: anthropic HTTP 404: request failed"));
    assert!(route_out("gauss: claude-code failed: API Error: 529 overloaded"));
    assert!(route_out("gauss: openai-codex: sign in with codex or set GAUSS_CODEX_AUTH_PATH"));
    assert!(!route_out("gauss: claude-code failed: Prompt is too long: 214290 tokens > 200000 maximum"));
    assert!(!route_out("gauss: claude-code failed: API Error: 400 invalid request (request id req_011429ab)"));
    assert!(!route_out("gauss: claude-code failed: API Error: 400 Output is blocked by content filtering policy"));
}

#[test]
fn usap_dag_and_owned_paths_invariants() {
    // Path collapse handles .., ., duplicate slashes, and cross-cwd resolution
    assert_eq!(collapse_path("/repo/src/../src/a.cl"),"/repo/src/a.cl");
    assert_eq!(norm_owned_path("../a.cl","/repo/sub"),"/repo/a.cl");
    // U2: ~/ expansion and trailing /** normalization
    let home_dir = expand_home(String::from("~"));
    if home_dir != "" && home_dir != "~" {
        assert_eq!(norm_owned_path("~/dev/app", "/repo"), canonicalize_prefix(format!("{}/dev/app", home_dir)));
        assert_eq!(norm_owned_path("~/dev/app/**", "/repo"), canonicalize_prefix(format!("{}/dev/app", home_dir)));
    }
    assert_eq!(norm_owned_path("/repo/apps/web/**", "/repo"), "/repo/apps/web");
    assert_eq!(owned_path_error(String::from("/repo/apps/web/**"), String::from("w")), "");
    assert_eq!(owned_path_error(String::from("site/src/views/herramientas/[slug]/VisaToolPageClient.tsx"), String::from("w")), "");
    assert_eq!(owned_path_error(String::from("src/routes/[[...catchall]]/page.tsx"), String::from("w")), "");
    assert!(paths_overlap("/repo/src/pages/[slug]/index.tsx", "/repo/src/pages/[slug]"));
    assert!(!paths_overlap("/repo/src/pages/[slug]/index.tsx", "/repo/src/pages/[id]/index.tsx"));
    assert!(owned_path_error(String::from("/repo/src/*.cl"), String::from("w")).contains("unsupported glob"));
    assert!(owned_path_error(String::from("/**"), String::from("w")).contains("too broad"));
    let glob_plan = j::parse_json("[{\"label\":\"a\",\"task\":\"edit\",\"ownedPaths\":[\"/repo/src/*.cl\"]}]");
    assert!(!j::truth(&validate_plan(&glob_plan, "/repo"), "ok"));
    let star_conflict = j::parse_json("[{\"label\":\"a\",\"task\":\"1\",\"ownedPaths\":[\"/repo/apps/web/**\"]},{\"label\":\"b\",\"task\":\"2\",\"ownedPaths\":[\"/repo/apps/web/src/a.ts\"]}]");
    assert!(!j::truth(&validate_plan(&star_conflict, "/repo"), "ok"));
    assert!(!paths_overlap("/repo/src/a.cl","/repo/src/b.cl"));
    assert!(!paths_overlap("/repo/src/a","/repo/src/ab"));
    assert!(paths_overlap("/repo/src/","/repo/src/main.cl"));
    assert!(paths_overlap("/repo/src/../src/a.cl","/repo/src/a.cl"));

    // Valid 3-wave DAG where wave 1 shares ownedPaths with wave 0 (allowed because ordered!)
    let ok_plan = j::parse_json("[{\"label\":\"a\",\"task\":\"step 1\",\"ownedPaths\":[\"src/core.cl\"]},{\"label\":\"b\",\"task\":\"step 2\",\"ownedPaths\":[\"src/ui.cl\"]},{\"label\":\"c\",\"task\":\"integrate\",\"dependsOn\":[\"a\",\"b\"],\"ownedPaths\":[\"src/core.cl\",\"src/ui.cl\"]}]");
    let r_ok = validate_plan(&ok_plan,"/repo");
    assert!(j::truth(&r_ok,"ok"));
    let w = j::field(&r_ok,"waves");
    assert_eq!(j::item(&w,0).as_i64(),0);
    assert_eq!(j::item(&w,1).as_i64(),0);
    assert_eq!(j::item(&w,2).as_i64(),1);

    // Concurrent overlapping ownedPaths via .. traversal or cross-cwd MUST be rejected
    let bad_traversal = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"cwd\":\"/repo/sub\",\"ownedPaths\":[\"../src/main.cl\"]},{\"label\":\"b\",\"task\":\"y\",\"cwd\":\"/repo\",\"ownedPaths\":[\"src/main.cl\"]}]");
    let r_tr = validate_plan(&bad_traversal,"/repo");
    assert!(!j::truth(&r_tr,"ok"));
    assert!(j::text(&r_tr,"error").contains("overlapping ownedPaths"));

    // Malformed dependsOn or blank ownedPaths MUST be rejected (not silently ignored)
    let bad_dep_type = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"dependsOn\":\"not-an-array\"}]");
    assert!(!j::truth(&validate_plan(&bad_dep_type,"/repo"),"ok"));
    let bad_blank_path = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"ownedPaths\":[\"   \"]}]");
    assert!(!j::truth(&validate_plan(&bad_blank_path,"/repo"),"ok"));
    let bad_null_dep = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"dependsOn\":null}]");
    assert!(!j::truth(&validate_plan(&bad_null_dep,"/repo"),"ok"));
    if std::fs::is_dir("/tmp") && std::fs::is_dir("/private/tmp") {
        let symlink_overlap = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"cwd\":\"/tmp\",\"ownedPaths\":[\"gauss-symlink-probe.txt\"]},{\"label\":\"b\",\"task\":\"y\",\"cwd\":\"/private/tmp\",\"ownedPaths\":[\"gauss-symlink-probe.txt\"]}]");
        assert!(!j::truth(&validate_plan(&symlink_overlap,"/tmp"),"ok"));
    }

    // Dependency cycle MUST be rejected
    let bad_cycle = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"dependsOn\":[\"b\"]},{\"label\":\"b\",\"task\":\"y\",\"dependsOn\":[\"a\"]}]");
    let r_cyc = validate_plan(&bad_cycle,"/repo");
    assert!(!j::truth(&r_cyc,"ok"));
    assert!(j::text(&r_cyc,"error").contains("cycle"));

    // Unknown dependsOn MUST be rejected
    let bad_dep = j::parse_json("[{\"label\":\"a\",\"task\":\"x\",\"dependsOn\":[\"ghost\"]}]");
    let r_dep = validate_plan(&bad_dep,"/repo");
    assert!(!j::truth(&r_dep,"ok"));
    assert!(j::text(&r_dep,"error").contains("unknown label"));
}

#[test]
fn raw_output_keeps_its_first_and_last_lines() {
    let mut acc = append_raw_line(String::new(), "first line");
    let mut i: i64 = 0;
    while i < 500 {
        acc = append_raw_line(acc, format!("noise 😂é {}", i));
        assert!(acc.len() <= 4096);
        i = i + 1;
    }
    acc = append_raw_line(acc, "fatal: the real error");
    assert!(acc.starts_with("first line\n"));
    assert!(acc.ends_with("\nfatal: the real error"));
    assert_eq!(acc.split("...(truncated)...").len(), 2);
    assert!(acc.len() <= 4096);
    let huge = append_raw_line(append_raw_line(String::new(), "😂".repeat(3000)), "last");
    assert!(huge.len() <= 4096 && huge.starts_with("😂") && huge.ends_with("\nlast"));
    // Reading a file back as text fails on anything but UTF-8.
    let path = std::path::join(std::env::temp_dir(), format!("gauss-raw-{}", std::time::monotonic_ns()));
    assert!(std::fs::write_atomic(path.clone(), format!("{}{}", acc, huge)).is_ok());
    assert!(std::fs::read_to_string(path.clone()).is_ok());
    let _ = std::fs::remove_file(path);
}

#[test]
fn cancelled_runs_keep_unread_completed_siblings() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-unread-{}",std::time::monotonic_ns()));
    std::fs::create_dir_all(dir.clone()).unwrap();
    let cfg = j::obj();
    let lock = std::sync::mutex_new();
    let cell = std::sync::channel_new();
    cfg.set("state-lock",j::num(lock));
    cfg.set("shown-ch",j::num(cell));
    j::put(&cfg,"run-dir",dir.clone());
    let run = j::parse_json(r#"{"runId":"usap-1","state":"cancelled","workers":[{"label":"done","status":"completed","output":"BLOCKED"},{"label":"stopped","status":"cancelled","output":"partial"}]}"#);
    run.set("pid",j::num(store::current_pid()));
    assert!(save_state(state_file(&cfg,"usap-1"),&run));
    let open = open_runs(&cfg,"");
    assert!(open.contains("has finished, not read yet: done") && !open.contains("stopped"));
    assert_eq!(review_verdict("**BLOCKED**: waiting"),"BLOCKED");
    std::sync::channel_drop(cell);
    std::sync::mutex_drop(lock);
    std::fs::remove_dir_all(dir);
}

#[test]
fn mcp_receipts_defer_until_commit() {
    let cfg = j::obj();
    cfg.set("mcp", j::flag(true));
    let lock = std::sync::mutex_new();
    let cell = std::sync::channel_new();
    let cancel = std::sync::atomic_new(0);
    cfg.set("state-lock", j::num(lock));
    cfg.set("shown-ch", j::num(cell));
    cfg.set("mcp-cancel", j::num(cancel));

    let long_out = "x".repeat(350);
    let make_run = || {
        let r = j::parse_json("{\"runId\":\"usap-1\",\"state\":\"completed\",\"workers\":[{\"label\":\"w1\",\"status\":\"completed\"}]}");
        let ws = j::field(&r, "workers");
        let w = j::item(&ws, 0);
        j::put(&w, "output", long_out.clone());
        let next = j::single(w);
        r.set("workers", next);
        r
    };

    // First call in MCP mode prepares mcp_receipts WITHOUT committing to shown-ch yet.
    let run1 = make_run();
    let res1 = j::obj();
    once_whole(&cfg, &run1, "", &res1);
    assert_eq!(j::text(&j::item(&j::field(&run1, "workers"), 0), "output"), long_out);
    assert!(unread(&cfg, &run1));
    assert_eq!(j::field(&res1, "mcp_receipts").len(), 1);

    // If cancelled before reply claim (commit_receipts NOT called), run stays unread and next call gets full output.
    let run2 = make_run();
    let res2 = j::obj();
    once_whole(&cfg, &run2, "", &res2);
    assert_eq!(j::text(&j::item(&j::field(&run2, "workers"), 0), "output"), long_out);
    assert!(!j::item(&j::field(&run2, "workers"), 0).has("outputShown"));
    assert!(unread(&cfg, &run2));

    // Once reply claim succeeds and commit_receipts runs, run is marked read and subsequent calls truncate.
    commit_receipts(&cfg, &res2);
    assert!(!unread(&cfg, &run2));
    let run3 = make_run();
    let res3 = j::obj();
    once_whole(&cfg, &run3, "", &res3);
    assert!(j::item(&j::field(&run3, "workers"), 0).has("outputShown"));
    assert!(j::text(&j::item(&j::field(&run3, "workers"), 0), "output").len() < long_out.len());

    std::sync::atomic_drop(cancel);
    std::sync::channel_drop(cell);
    std::sync::mutex_drop(lock);
}

#[test]
fn emergency_cleanup_tracks_switched_sessions() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-switch-{}",std::time::monotonic_ns()));
    let cfg = j::obj();
    let run = j::parse_json(r#"{"state":"running","workers":[]}"#);
    run.set("pid",j::num(store::current_pid()));
    run.set("startedAt",j::num(std::time::unix_ms()));
    for name in ["first","second","third"].iter() {
        let path = std::path::join(dir.clone(),name.clone());
        j::put(&cfg,"session",path);
        use_session(&cfg);
        assert!(std::fs::create_dir_all(j::text(&cfg,"run-dir")).is_ok());
        assert!(save_state(state_file(&cfg,"usap-1"),&run));
    }
    let ch = j::int(&cfg,"watch-runs");
    let latest = j::parse_json(std::sync::channel_try_recv(ch).unwrap());
    std::sync::channel_drop(ch);
    assert_eq!(j::text(&latest,"session"),j::text(&cfg,"session"));
    close_runs(&latest);
    for name in ["first","second","third"].iter() {
        assert_eq!(j::text(&read_state(format!("{}/{}.usap/usap-1.json",dir,name)),"state"),"cancelled");
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_ended_run_is_read_once() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-runs-test-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let cfg = j::obj();
    j::put(&cfg,"run-dir",dir.clone());
    let one = std::path::join(dir.clone(),"usap-1.json");
    let two = std::path::join(dir.clone(),"usap-2.json");
    assert!(std::fs::write_atomic(one.clone(),"{\"runId\":\"usap-1\",\"state\":\"completed\"}").is_ok());
    assert!(std::fs::write_atomic(two.clone(),"{\"runId\":\"usap-2\",\"state\":\"running\"}").is_ok());
    assert!(std::fs::write_atomic(std::path::join(dir.clone(),"usap-2.json.jobs.json"),"{\"state\":\"running\"}").is_ok());
    assert_eq!(active_runs_snapshot(&cfg).len(),1);
    let saved = j::field(&j::field(&cfg,"ended-runs"),dir.clone());
    assert_eq!(j::text(&saved,"usap-1.json"),shell::file_stamp(one.clone()));
    assert_eq!(active_runs_snapshot(&cfg).len(),1);
    // A replacement under the same name must be read again.
    assert!(std::fs::write_atomic(one.clone(),"{\"runId\":\"usap-1\",\"state\":\"running\"}").is_ok());
    assert_eq!(active_runs_snapshot(&cfg).len(),2);
    assert!(std::fs::write_atomic(one.clone(),"{\"runId\":\"usap-1\",\"state\":\"completed\"}").is_ok());
    // A new run is seen, and the second one ends.
    assert!(std::fs::write_atomic(std::path::join(dir.clone(),"usap-3.json"),"{\"runId\":\"usap-3\",\"state\":\"running\"}").is_ok());
    assert!(std::fs::write_atomic(two,"{\"runId\":\"usap-2\",\"state\":\"failed\"}").is_ok());
    let now = active_runs_snapshot(&cfg);
    assert_eq!(now.len(),1);
    assert_eq!(j::text(&j::item(&now,0),"runId"),"usap-3");
    assert_eq!(j::field(&j::field(&cfg,"ended-runs"),dir.clone()).len(),2);
    // A file that says nothing yet is looked at again, and names go when their files do.
    assert!(std::fs::write_atomic(std::path::join(dir.clone(),"usap-4.json"),"{").is_ok());
    let _ = std::fs::remove_file(one);
    assert_eq!(active_runs_snapshot(&cfg).len(),1);
    assert_eq!(j::field(&j::field(&cfg,"ended-runs"),dir.clone()).len(),1);
    assert!(std::fs::write_atomic(std::path::join(dir.clone(),"usap-4.json"),"{\"runId\":\"usap-4\",\"state\":\"running\"}").is_ok());
    assert_eq!(active_runs_snapshot(&cfg).len(),2);
    // A Gauss that starts anew, or another conversation, knows nothing of it.
    assert_eq!(active_runs_in(&cfg,std::path::join(dir.clone(),"none")).len(),0);
    let other = j::obj();
    j::put(&other,"run-dir",dir.clone());
    assert_eq!(active_runs_snapshot(&other).len(),2);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn review_kind_prefers_independent_model() {
    let list = j::arr();
    list.push(route_of(&j::strval("openai/alpha-high")));
    list.push(route_of(&j::strval("anthropic/beta@high")));
    list.push(route_of(&j::strval("gemini/gamma@medium")));
    let cfg_alpha = j::parse_json("{\"provider\":\"openai\",\"model\":\"alpha-high\"}");
    let rev = order_kind_routes(&cfg_alpha,String::from("review"),&list);
    assert_eq!(rev.len(),3);
    assert_eq!(j::text(&j::item(&rev,0),"model"),"beta");
    assert_eq!(j::text(&j::item(&rev,1),"model"),"gamma");
    assert_eq!(j::text(&j::item(&rev,2),"model"),"alpha-high");
    // Effort suffix difference still counts as the same model.
    let cfg_stem = j::parse_json("{\"provider\":\"gemini\",\"model\":\"alpha\"}");
    let rev_stem = order_kind_routes(&cfg_stem,String::from("review"),&list);
    assert_eq!(j::text(&j::item(&rev_stem,0),"model"),"beta");
    // Gateway prefixes do not make an independent reviewer, but -max can be part of a model name.
    let nested = j::parse_json(r#"{"model":"gateway/vendor/ALPHA-low"}"#);
    assert!(same_session_model(&nested,&j::item(&list,0)));
    assert!(same_session_model(&cfg_stem,&j::parse_json(r#"{"model":"vendor/alpha"}"#)));
    assert!(!same_session_model(&cfg_stem,&j::parse_json(r#"{"model":"alpha-max"}"#)));
    // Non-review kinds preserve configured order.
    let def = order_kind_routes(&cfg_alpha,String::from("default"),&list);
    assert_eq!(j::text(&j::item(&def,0),"model"),"alpha-high");
    // Different session model keeps the first reviewer.
    let cfg_other = j::parse_json("{\"provider\":\"anthropic\",\"model\":\"beta\"}");
    let rev_other = order_kind_routes(&cfg_other,String::from("review"),&list);
    assert_eq!(j::text(&j::item(&rev_other,0),"model"),"alpha-high");
    assert_eq!(j::text(&j::item(&rev_other,1),"model"),"gamma");
    assert_eq!(j::text(&j::item(&rev_other,2),"model"),"beta");
}

#[test]
fn explicit_unlimited_worker_budget_survives_defaults() {
    let unlimited = j::parse_json(r#"{"maxTurns":0}"#);
    let limited = j::parse_json(r#"{"maxTurns":5}"#);
    let inherited = effective_task(&unlimited,&j::obj());
    assert!(has_turn_cap(&inherited));
    assert_eq!(j::int(&inherited,"maxTurns"),0);
    assert_eq!(j::int(&effective_task(&limited,&unlimited),"maxTurns"),0);
    assert_eq!(j::int(&effective_task(&unlimited,&limited),"maxTurns"),5);
    assert!(!has_turn_cap(&j::obj()));
}

#[test]
fn a_negative_review_has_a_verdict() {
    let rows = "# FAIL — Do not cut over=FAIL|**FAIL**=FAIL|**FAIL.** Findings 1 to 3 need fixing before deploy.=FAIL|**FAIL for cutover at `afdbc0ed`: no P0s and two small P1s.**=FAIL|**FAIL on 0ebe89f:** items 1 and 2 pass=FAIL|Verdict: FAIL. Do not cut over commit 1a56fa3.=FAIL|**VERDICT: FAIL.** Most fixes hold and all 24 tests pass=FAIL|**Verdict: FAIL (3 High, 5 Medium)**=FAIL|**Overall: FAIL.** One passes with minor notes.=FAIL|## signoff-a — **FAIL (hold cutover)**=FAIL|**#45 one: FAIL. #46 two: FAIL.**=FAIL|All three sites are **REJECT_WITH_FIXES**, with 9 required fixes=REJECT_WITH_FIXES|**one.example: APPROVE. two.example: REJECT_WITH_FIXES**, with one line to revert.=REJECT_WITH_FIXES|**Verdicts:** `a.example` is **APPROVE**; `b.example` is **REJECT_WITH_FIXES**=REJECT_WITH_FIXES|DEFECT: Lines 3617–3619 use the wrong comparison=DEFECT|Defect (diff lines 567–581): containment is path-only=DEFECT|VISUAL FAIL: the logo is cut=VISUAL FAIL|Verdict: NOT APPROVED=NOT APPROVED|REJECT=REJECT|**REQUEST_CHANGES**: check the diff=REQUEST_CHANGES|PARTIAL: head=PARTIAL|BLOCKED: no access=BLOCKED|## Verdict\n\n**FAIL**=FAIL|Checks are finished.\n\nVerdict: fail=FAIL|❌ FAIL=FAIL|Verdict: FAILED=FAIL|FAILED: two tests=FAIL|REJECTED=REJECT|Verdict FAIL=FAIL|Verdict: CHANGES REQUESTED=REQUEST_CHANGES|Verdict: PASS for a; FAIL for b=FAIL|PASS for a, FAIL for b=FAIL|DEFECT 3: the wrong comparison=DEFECT|BLOCKED by the sandbox=BLOCKED|FAIL - see below=FAIL|FAIL ❌=FAIL|Status: FAILED=FAIL";
    for row in rows.split("|").iter() {
        let parts = row.split("=");
        let got = review_verdict(parts[0].replace("\\n","\n"));
        if got != parts[1] { println!("{} -> {}",parts[0],got); }
        assert_eq!(got,parts[1].clone());
    }
    let none = "0 failed, 42 passed|FAILURE modes: three are covered|PASS|**PASS.** An earlier FAIL is fixed.|PASS: the checks that used to fail now pass|**VERDICT: PASS.** I found no real defects|Verdict: PASS\\nFAIL — none left|FAIL: 0\\nPASS: 14|FAIL: none|PASS / FAIL table below|SHIP: no defect worth blocking|All five defects are fixed and tested.|**No real defects found.**|Fail the build when the check is red.|Done.\\na\\nb\\nc\\nd\\ne\\nf\\nFAIL: an old log line|`clack test .` gives 257 passed, 0 failed|Partial list of the files|**APPROVE for all three sites**: every required fix is resolved|FAIL verdicts are now recognized by review_verdict.|Done: FAIL, REJECT and DEFECT are recognized.|FAIL-CLOSED check added to the upload.|BLOCKED status is now shown in the table.|Status: DEFECT 3 is fixed|All tests pass.\\n- login: FAIL before the change, PASS now|FAILED: 0|Failed tests: none|Verdict: PASS, FAIL and BLOCKED are shown|FAIL.md is written|The verdict FAIL is now read|Verdict: PASS. 12 passed, 0 failed";
    for row in none.split("|").iter() {
        let got = review_verdict(row.replace("\\n","\n"));
        if got != "" { println!("{} -> {}",row,got); }
        assert_eq!(got,"");
    }
}

#[test]
fn a_provider_that_declines_does_not_hand_over() {
    let why = "gauss: openai-codex stream error: cyber_policy: This content was flagged for possible cybersecurity risk";
    assert!(declined(why));
    let res = ended("failed",why,why);
    assert!(!hands_over(&res));
    // Not even when the login looked used up at the same time.
    j::put(&res,"verdict","out");
    assert!(!hands_over(&res));
    assert!(declined("gauss: claude-code failed: API Error: 400 Output is blocked by content filtering policy"));
    // U4: explicit BLOCK and nonzero N BLOCK verdicts
    assert_eq!(review_verdict("**BLOCK** — `dca67ab` has two P1 release blockers."), "BLOCKED");
    assert_eq!(review_verdict("**BLOCK** — 194/194 focused tests pass, one blocker remains."), "BLOCKED");
    assert_eq!(review_verdict("**Wave 1: BLOCK — 5 SHIP, 2 BLOCK.**"), "BLOCKED");
    assert_eq!(review_verdict("## Wave 2 — BLOCK for unrestricted fleet deployment"), "BLOCKED");
    assert_eq!(review_verdict("**Pre-ship verdict: 6 SHIP / 2 BLOCK.**"), "BLOCKED");
    assert_eq!(review_verdict("Pre-ship verdict: 6 SHIP / 0 BLOCK."), "");
    assert_eq!(review_verdict("Verdict: SHIP — 6 SHIP / 2 BLOCK"), "BLOCKED");
    assert_eq!(review_verdict("Verdict: SHIP — 6 SHIP / 0 BLOCK"), "");
    assert_eq!(review_verdict("SHIP — 6 SHIP / 2 BLOCK"), "BLOCKED");
    assert_eq!(review_verdict("BLOCK size is 4096 bytes."), "");
    assert_eq!(review_verdict("Updated BLOCK.md with notes."), "");
    assert_eq!(review_verdict("SHIP — all previous blockers resolved cleanly."), "");
    assert_eq!(review_verdict("I changed 1 block."), "");
    // U5: zero-tool plain-language refusals vs legitimate zero-tool answers/visual checks
    let zero_row = j::parse_json("{\"toolCalls\":0,\"imagesDelivered\":0}");
    assert!(plain_refusal("I can\u{2019}t conduct the requested vulnerability discovery or live access-control probes; no files were inspected or modified.", &zero_row));
    assert!(plain_refusal("I cannot perform the requested adversarial vulnerability discovery or live security probes.", &zero_row));
    assert!(plain_refusal("I can't help with that request.", &zero_row));
    assert!(!plain_refusal("I cannot perform division by zero; the expression is undefined.", &zero_row));
    assert!(!plain_refusal("The answer is 42 because 6 times 7 equals 42.", &zero_row));
    let visual_row = j::parse_json("{\"toolCalls\":0,\"imagesDelivered\":2}");
    assert!(!plain_refusal("I can't see any visual defects; PASS.", &visual_row));
    let tool_row = j::parse_json("{\"toolCalls\":3,\"imagesDelivered\":0}");
    assert!(!plain_refusal("I cannot assist with that after reading.", &tool_row));
    // U3: cross-session claim conflict, stale-owner cleanup, and drain release
    let cdir = std::path::join(std::env::temp_dir(), format!("gauss-claims-test-{}", std::time::monotonic_ns()));
    assert!(store::private_folder(cdir.clone()));
    let live_run = j::parse_json(format!("{{\"runId\":\"usap-other\",\"pid\":{},\"startedAt\":{},\"state\":\"running\",\"workers\":[{{\"label\":\"w1\",\"status\":\"running\",\"ownedPaths\":[\"/tmp/shared-tree\"]}}]}}", store::current_pid(), std::time::unix_ms()));
    write_run_claim_unlocked(cdir.clone(), String::new(), &live_run);
    let tasks = j::parse_json("[{\"label\":\"mine\",\"task\":\"edit\"}]");
    let np_hit = j::parse_json("[[\"/tmp/shared-tree/src/a.cl\"]]");
    let np_sib = j::parse_json("[[\"/tmp/other-tree/src/a.cl\"]]");
    assert!(check_cross_session_claims(cdir.clone(), &np_hit, &tasks, String::from("usap-new")).contains("overlaps with active run usap-other"));
    assert_eq!(check_cross_session_claims(cdir.clone(), &np_sib, &tasks, String::from("usap-new")), "");
    let dead_run = j::parse_json("{\"runId\":\"usap-dead\",\"pid\":2147480000,\"startedAt\":1,\"state\":\"running\",\"workers\":[{\"label\":\"wdead\",\"status\":\"running\",\"ownedPaths\":[\"/tmp/dead-tree\"]}]}");
    write_run_claim_unlocked(cdir.clone(), String::new(), &dead_run);
    let np_dead = j::parse_json("[[\"/tmp/dead-tree/a.cl\"]]");
    assert_eq!(check_cross_session_claims(cdir.clone(), &np_dead, &tasks, String::from("usap-new")), "");
    j::put(&live_run, "state", "completed");
    write_run_claim_unlocked(cdir.clone(), String::new(), &live_run);
    assert_eq!(check_cross_session_claims(cdir.clone(), &np_hit, &tasks, String::from("usap-new")), "");
    // Corrupt claim belonging to live PID fails closed
    let bad_claim = claim_file_path(cdir.clone(), String::from("usap-bad"), store::current_pid());
    let _ = store::replace_file(bad_claim.clone(), String::from("{corrupt"));
    assert!(check_cross_session_claims(cdir.clone(), &np_hit, &tasks, String::from("usap-new")).contains("corrupt active cross-session path claim"));
    let _ = std::fs::remove_file(bad_claim);
    let _ = std::fs::remove_dir_all(cdir);
    assert!(!declined("gauss: anthropic HTTP 429: rate limited"));
    assert!(route_out("gauss: openai-codex: no reply from the server: Couldn't resolve host name (tried 7 times)"));
}

#[test]
fn a_used_up_route_goes_behind_the_others() {
    let now: i64 = 1000000000000;
    assert_eq!(resets_in("Individual quota reached. Resets in 1h53m."),6780000);
    assert_eq!(resets_in("Resets in 2 days 4 hours"),187200000);
    assert_eq!(resets_in("please try again in 7.66s"),7000);
    assert_eq!(resets_in("resets in a while"),0);
    assert_eq!(cools_until("Individual quota reached. Resets in 3h",0,now),now + 10800000);
    assert_eq!(cools_until("You've hit your weekly limit",now + 5000000,now),now + 5000000);
    assert_eq!(cools_until("HTTP 429: rate limited",0,now),now + 600000);
    assert_eq!(cools_until("quota reached. Resets in 30d",0,now),now + 604800000);
    assert_eq!(cools_until("gauss: sign in with codex",0,now),0);
    let routes = j::arr();
    for name in "agy/one gemini/two openai/three".split(" ").iter() { routes.push(route_of(&j::strval(name.clone()))); }
    let all = j::obj();
    all.set("agy/one",j::num(now + 5400000));
    all.set("openai/three",j::num(now - 1));
    let waited = j::arr();
    let order = cooled_last(&routes,&all,now,&waited);
    assert_eq!(j::text(&j::item(&order,0),"model"),"two");
    assert_eq!(j::text(&j::item(&order,1),"model"),"three");
    assert_eq!(j::text(&j::item(&order,2),"model"),"one");
    assert_eq!(j::item(&waited,0).as_str(),"agy/one is used up for 90 minutes");
    // The only route is tried all the same, and so are routes that are all out.
    let none = j::arr();
    assert_eq!(cooled_last(&j::single(j::item(&routes,0)),&all,now,&none).len(),1);
    all.set("gemini/two",j::num(now + 1000));
    all.set("openai/three",j::num(now + 1000));
    assert_eq!(j::text(&j::item(&cooled_last(&routes,&all,now,&none),0),"model"),"one");
    assert_eq!(none.len(),0);
    // A task that names the model gets it, used up or not.
    all.remove("openai/three");
    let kept = cooled_behind(true,&routes,&all,now,&none);
    let mut models = String::new();
    for i in 0..3 { models.push_str(format!("{} ",j::text(&j::item(&kept,i as usize),"model"))); }
    assert_eq!(models,"one three two ");
}

fn cool_one(inbox: i64) -> i64 {
    let file = std::sync::channel_recv(inbox).unwrap();
    let route = route_of(&j::strval(std::sync::channel_recv(inbox).unwrap()));
    cool_in(file,&route,std::time::unix_ms() + 600000);
    std::sync::channel_drop(inbox);
    0
}

#[test]
fn routes_that_run_out_together_are_all_kept() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-cool-{}",std::time::monotonic_ns()));
    let file = std::path::join(dir.clone(),"route-cooldowns.json");
    let mut threads: Vec<i64> = Vec::new();
    for i in 0..12 {
        let inbox = std::sync::channel_new();
        std::sync::channel_send(inbox,file.clone());
        std::sync::channel_send(inbox,format!("openai/m{}",i));
        threads.push(std::thread::spawn(cool_one,inbox));
    }
    for t in threads.iter() { std::thread::join(*t); }
    assert_eq!(update::read_object(file).len(),12);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_worker_that_did_nothing_is_told_apart() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-idle-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let kept = std::path::join(dir.clone(),"report.md");
    let job = j::parse_json(r#"{"no_calls":true}"#);
    let row = j::obj();
    row.set("ownedPaths",j::single(j::strval(kept.clone())));
    row.set("startedAt",j::num(std::time::unix_ms() - 5000));
    assert!(did_nothing(&job,&row));
    assert!(std::fs::write_atomic(kept,"done").is_ok());
    assert!(!did_nothing(&job,&row));
    // Written before the worker started.
    row.set("startedAt",j::num(std::time::unix_ms() + 5000));
    assert!(did_nothing(&job,&row));
    assert!(!did_nothing(&j::obj(),&row));
    row.set("toolCalls",j::num(1));
    assert!(!did_nothing(&job,&row));
    let free = j::obj();
    assert!(!did_nothing(&job,&free));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn images_of_a_task_are_checked_first() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-task-img-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let shot = std::path::join(dir.clone(),"my shot.gif");
    assert!(std::fs::write_atomic(shot.clone(),"GIF89a\u{1}\u{1}\u{1}\u{1}some picture").is_ok());
    let ok = task_images(&j::parse_json(r#"{"images":["my shot.gif"]}"#),"a",dir.clone(),dir.clone());
    assert!(!ok.has("error"));
    let blocks = images::user_content_blocks(format!("Images attached to this message:\n{}Task: look",j::text(&ok,"list")));
    assert_eq!(blocks.len(),2);
    assert_eq!(j::text(&j::item(&blocks,1),"path"),shot.clone());
    for row in [r#"{"images":["gone.png"]}"#, r#"{"images":[3]}"#, r#"{"images":{"a":1}}"#].iter() {
        let bad = task_images(&j::parse_json(row.clone()),"a",dir.clone(),dir.clone());
        assert!(j::text(&bad,"error").contains("worker 'a'"));
        assert!(j::text(&bad,"error").ends_with("No worker was started."));
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_wait_without_a_run_watches_all_that_run() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-wait-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let cfg = j::obj();
    j::put(&cfg,"run-dir",dir.clone());
    cfg.set("state-lock",j::num(std::sync::mutex_new()));
    let cell = std::sync::channel_new();
    std::sync::channel_send(cell,"{}");
    cfg.set("shown-ch",j::num(cell));
    let busy = r#"{"runId":"ID","state":"running","workers":[{"label":"a","status":"running"},{"label":"b","status":"running"}]}"#;
    for id in "usap-1001 usap-1002".split(" ").iter() { assert!(save_state(state_file(&cfg,id.clone()),&j::parse_json(busy.replace("ID",id.clone())))); }
    // The newest run is over: it must not end the wait at once.
    assert!(save_state(state_file(&cfg,"usap-1003"),&j::parse_json(r#"{"runId":"usap-1003","state":"completed","workers":[{"label":"z","status":"completed","output":"old"}]}"#)));
    let out = j::obj();
    let start = std::time::unix_ms();
    hub(&cfg,&j::parse_json(r#"{"action":"wait","timeout_s":1}"#),&out);
    assert!(std::time::unix_ms() - start >= 900);
    let run = j::parse_json(j::text(&out,"content"));
    assert_eq!(j::text(&run,"runId"),"usap-1002");
    assert_eq!(j::dump(&j::field(&run,"alsoRunning")),"[\"usap-1001\"]");
    // A worker of the older run ends while the wait goes on.
    let inbox = std::sync::channel_new();
    std::sync::channel_send(inbox,state_file(&cfg,"usap-1001"));
    let later = std::thread::spawn(finish_one,inbox);
    assert!(later > 0);
    let begun = std::time::unix_ms();
    hub(&cfg,&j::parse_json(r#"{"action":"wait","timeout_s":10}"#),&out);
    std::thread::join(later);
    assert!(std::time::unix_ms() - begun < 5000);
    let first = j::parse_json(j::text(&out,"content"));
    assert_eq!(j::text(&first,"runId"),"usap-1001");
    assert_eq!(j::text(&first,"state"),"running");
    // A worker is found in the run that has it.
    hub(&cfg,&j::parse_json(r#"{"action":"status","runId":"usap-1001","worker":"a"}"#),&out);
    assert!(j::text(&out,"content").contains("\"done\""));
    // The same with a single run.
    for id in "usap-1001 usap-1003".split(" ").iter() { let _ = std::fs::remove_file(state_file(&cfg,id.clone())); }
    let next = std::sync::channel_new();
    std::sync::channel_send(next,state_file(&cfg,"usap-1002"));
    let one = std::thread::spawn(finish_one,next);
    let since = std::time::unix_ms();
    hub(&cfg,&j::parse_json(r#"{"action":"wait","timeout_s":10}"#),&out);
    std::thread::join(one);
    assert!(std::time::unix_ms() - since < 5000);
    let only = j::parse_json(j::text(&out,"content"));
    assert_eq!(j::text(&only,"state"),"running");
    assert!(!only.has("alsoRunning"));
    // A run of this Gauss that ended before the wait began ends it at once, and only once.
    let early = j::parse_json(r#"{"runId":"usap-1000","state":"completed","workers":[{"label":"e","status":"completed","output":"early"}]}"#);
    early.set("pid",j::num(store::current_pid()));
    assert!(save_state(state_file(&cfg,"usap-1000"),&early));
    let asked = std::time::unix_ms();
    hub(&cfg,&j::parse_json(r#"{"action":"wait","timeout_s":3}"#),&out);
    assert!(std::time::unix_ms() - asked < 1000);
    assert!(j::text(&out,"content").contains("early") && j::text(&out,"content").contains("\"alsoRunning\":[\"usap-1002\"]"));
    hub(&cfg,&j::parse_json(r#"{"action":"wait","timeout_s":1}"#),&out);
    assert_eq!(j::text(&j::parse_json(j::text(&out,"content")),"runId"),"usap-1002");
    std::fs::remove_dir_all(dir);
}

fn finish_one(inbox: i64) -> i64 {
    let file = std::sync::channel_recv(inbox).unwrap();
    std::time::sleep_ms(400);
    let run = read_state(file.clone());
    let a = j::parse_json(r#"{"label":"a","status":"completed","output":"done"}"#);
    let next = j::single(a);
    next.push(j::item(&j::field(&run,"workers"),1));
    run.set("workers",next);
    let _ = save_state(file,&run);
    std::sync::channel_drop(inbox);
    0
}

#[test]
fn a_cancelled_worker_keeps_its_last_words() {
    let state = j::parse_json(r#"{"runId":"usap-1","state":"running","workers":[{"label":"a","status":"running","said":"half of it is done","lastTool":"bash: make","toolCalls":42}]}"#);
    cancel_run_workers(&state,false);
    let row = j::item(&j::field(&state,"workers"),0);
    assert_eq!(j::text(&row,"status"),"cancelled");
    assert_eq!(j::text(&row,"said"),"half of it is done");
    assert_eq!(j::text(&j::item(&j::field(&brief_run(&state),"workers"),0),"lastTool"),"bash: make");
}


#[test]
fn provider_buckets_and_pending_queues_are_isolated() {
    assert_eq!(provider_bucket("prov-a", ""), "prov-a");
    assert_eq!(provider_bucket("antigravity", ""), "agy");
    assert_eq!(provider_bucket("prov-b", "http://127.0.0.1:8080/v1/"), "prov-b|http://127.0.0.1:8080/v1");
    assert_eq!(provider_bucket("prov-b", "https://api.example.com/v1"), "prov-b|https://api.example.com/v1");
    assert_eq!(provider_bucket("", ""), "default");

    // Rotating bucket queue yields strict A, B, C, A order even when B empties (singleton) and is replenished later.
    let pending = j::obj();
    let mut order = j::arr();
    push_pending(&pending, &order, "prov-a", "a1");
    push_pending(&pending, &order, "prov-a", "a2");
    push_pending(&pending, &order, "prov-b", "b1");
    push_pending(&pending, &order, "prov-c", "c1");
    let state = j::obj();
    state.set("per_provider", j::num(2));
    state.set("active", j::obj());

    let mut picked: Vec<String> = Vec::new();
    let mut step: i64 = 0;
    while step < 4 {
        let p = pop_fair_pending(&state, &pending, &order);
        order = j::field(&p, "order");
        picked.push(j::text(&p, "raw"));
        step = step + 1;
    }
    assert_eq!(picked[0], "a1");
    assert_eq!(picked[1], "b1");
    assert_eq!(picked[2], "c1");
    assert_eq!(picked[3], "a2");
    assert_eq!(order.len(), 0);

    // Replenishing a previously emptied bucket appends it cleanly to the queue.
    push_pending(&pending, &order, "prov-b", "b2");
    let p2 = pop_fair_pending(&state, &pending, &order);
    assert_eq!(j::text(&p2, "raw"), "b2");
    assert_eq!(j::field(&p2, "order").len(), 0);
}


#[test]
fn timed_pending_failover_expires_and_cascades_dag() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-failover-exp-{}", std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let file = std::path::join(dir.clone(), "usap-1.json");
    let stop = std::path::join(dir.clone(), ".stop");
    let lock = std::sync::mutex_new();
    let run = j::parse_json(r#"{"runId":"usap-1","state":"running","workers":[{"label":"failover","status":"queued","provider":"prov-b"},{"label":"after","status":"waiting","dependsOn":["failover"],"provider":"prov-c"}]}"#);
    assert!(save_state(file.clone(), &run));

    let job = j::obj();
    j::put(&job, "file", file.clone());
    j::put(&job, "stop", stop);
    job.set("index", j::num(0));
    job.set("state-lock", j::num(lock));
    job.set("queue", j::num(0));
    j::put(&job, "provider", "prov-b");
    job.set("start_ns", j::num(std::time::monotonic_ns() - 5000000000));
    job.set("limit_ms", j::num(1000));

    let pending = j::obj();
    let order = j::arr();
    push_pending(&pending, &order, "prov-b", j::dump(&job));
    assert!(has_timed_pending(&pending, &order));
    let next_order = sweep_expired_pending(&pending, &order);
    assert_eq!(next_order.len(), 0);
    assert!(!has_timed_pending(&pending, &next_order));

    let after = read_state(file);
    assert_eq!(j::text(&after, "state"), "failed");
    let ws = j::field(&after, "workers");
    assert_eq!(j::text(&j::item(&ws, 0), "status"), "failed");
    assert!(j::text(&j::item(&ws, 0), "output").contains("GAUSS_WORKER_LIMIT_MS"));
    assert_eq!(j::text(&j::item(&ws, 1), "status"), "cancelled");
    assert!(j::text(&j::item(&ws, 1), "output").contains("upstream dependency 'failover'"));

    std::sync::mutex_drop(lock);
    let _ = std::fs::remove_dir_all(dir);
}
