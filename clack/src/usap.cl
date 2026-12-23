// Clack has one process-wide pipe table. Allocate and retire handles
// under one lock; each live pipe has exactly one reader/writer.
// USAP v2 runtime: contract-verified DAG (dependsOn) wave scheduling +
// canonicalized disjoint ownedPaths enforcement + atomic run snapshots.

pub fn spawn_pipe(cfg: &Json, program: String, args: Vec<String>, cwd: String) -> i64 {
    let lock = j::int(cfg,"pipe-lock");
    std::sync::mutex_lock(lock);
    let h = std::process::pipe_spawn(program,args,cwd);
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
    std::fs::write_atomic(file,j::dump(run)).is_ok()
}

// ---- Contract-verified lexical+canonical path normalization & disjointness ----

/// Collapse `.` and `..` path segments lexically (preserving absolute `/` root).
pub fn collapse_path(raw: String) -> String {
    let mut s = raw.trim().replace("\\","/");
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

fn canonicalize_prefix(p: String) -> String {
    let collapsed = collapse_path(p);
    if !collapsed.starts_with("/") { return collapsed; }
    if std::fs::exists(collapsed.clone()) {
        return collapse_path(std::fs::canonicalize(collapsed));
    }
    // Walk up to nearest existing ancestor directory and canonicalize it (handles /tmp -> /private/tmp for new files)
    let mut cur = collapsed.clone();
    let mut tail: Vec<String> = Vec::new();
    while cur != "/" && cur != "" && !std::fs::exists(cur.clone()) {
        let name = std::path::file_name(cur.clone());
        let parent = std::path::parent(cur.clone());
        if parent == cur || name == "" { break; }
        tail.push(name);
        cur = parent;
    }
    if std::fs::exists(cur.clone()) {
        let mut base = collapse_path(std::fs::canonicalize(cur));
        let mut k = tail.len();
        while k > 0 {
            k = k - 1;
            if base == "/" { base = format!("/{}",tail[k]); }
            else { base = format!("{}/{}",base,tail[k]); }
        }
        return collapse_path(base);
    }
    collapsed
}

pub fn norm_owned_path(raw: String, base_cwd: String) -> String {
    let trimmed = raw.trim().replace("\\","/");
    if trimmed == "" { return ""; }
    if trimmed.starts_with("/") { return canonicalize_prefix(trimmed); }
    if base_cwd.trim() != "" {
        let b = canonicalize_prefix(base_cwd);
        if b == "/" { return canonicalize_prefix(format!("/{}",trimmed)); }
        return canonicalize_prefix(format!("{}/{}",b,trimmed));
    }
    collapse_path(trimmed)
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
        if !el.is_str() || el.as_str().trim() == "" {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("usap_subagents: worker '{}' {} entries must be non-empty strings",lbl,key));
            return out;
        }
        vals.push(j::strval(el.as_str().trim()));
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

fn resolve_worker_cwd(task: &Json, default_cwd: String) -> String {
    let mut c = j::text(task,"cwd").trim();
    if c == "" { c = default_cwd.trim(); }
    if c == "" { return ""; }
    if !c.starts_with("/") && default_cwd.trim() != "" {
        c = std::path::join(default_cwd,c);
    }
    canonicalize_prefix(c)
}

/// Validate USAP batch: unique trimmed labels, strict string-array dependsOn/ownedPaths,
/// valid acyclic dependsOn DAG, and canonicalized disjoint ownedPaths across all
/// potentially concurrent workers (not ordered by transitive dependsOn).
/// Returns { ok: bool, error: String, waves: [int], normPaths: [[string]] }.
pub fn validate_plan(tasks: &Json, default_cwd: String) -> Json {
    let out = j::obj();
    if !tasks.is_array() || tasks.len() == 0 || tasks.len() > 32 || core::usap_batch_valid(tasks.len() as i64) == 0 {
        out.set("ok",j::flag(false));
        j::put(&out,"error",format!("this call has {} tasks and a run takes 1 to 32: put the rest into another run",if tasks.is_array() { tasks.len() } else { 0 }));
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

        let p_res = parse_string_list(&task,"ownedPaths",lbl.clone());
        if !j::truth(&p_res,"ok") { out.set("ok",j::flag(false)); j::put(&out,"error",j::text(&p_res,"error")); return out; }
        let p_vals = j::field(&p_res,"values");
        let wcwd = resolve_worker_cwd(&task,default_cwd.clone());
        let np_row = j::arr();
        let mut pi: usize = 0;
        while pi < p_vals.len() {
            let np = norm_owned_path(j::item(&p_vals,pi).as_str(),wcwd.clone());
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

fn find_worker_output(workers: &Json, lbl: String) -> String {
    let mut i: usize = 0;
    while i < workers.len() {
        let row = j::item(workers,i);
        if j::text(&row,"label") == lbl { return j::text(&row,"output"); }
        i = i + 1;
    }
    ""
}

// A long answer goes into a file of its own beside the run. The run keeps its start and its end and says where the rest is.
fn kept_output(run: String, index: i64, output: String) -> String {
    if output.len() <= 16384 { return output; }
    let file = format!("{}.{}.txt",run.slice(0,run.len() - 5),index);
    let head = store::preview(output.clone(),9600);
    let tail = store::tail_preview(output.clone(),6400);
    let place = if std::fs::write_atomic(file.clone(),output.clone()).is_ok() { format!("the whole answer is in {}",file) } else { String::from("the whole answer could not be saved") };
    format!("{}\n[... {} bytes omitted; {}]\n{}",head,output.len() - head.len() - tail.len(),place,tail)
}

// Serialize read/modify/write. Readers see complete snapshots via atomic rename.
// Advances DAG waves: unblocks waiting workers once all dependsOn complete, fails closed
// if deferred job payload is missing, or cascades cancellation on upstream failure.
fn update_worker(job: &Json, status: String, output: String) {
    let lock = j::int(job,"state-lock");
    let queue = j::int(job,"queue");
    let path = j::text(job,"file");
    let mut to_enqueue: Vec<String> = Vec::new();
    let mut finished = false;

    std::sync::mutex_lock(lock);
    let run = read_state(path.clone());
    if j::text(&run,"state") == "running" {
        let workers = j::field(&run,"workers");
        let mut next = j::arr();
        let mut i: usize = 0;
        while i < workers.len() {
            let row = j::item(&workers,i);
            if (i as i64) == j::int(job,"index") {
                if status == "running" { row.set("startedAt",j::num(std::time::unix_ms())); }
                j::put(&row,"status",status.clone());
                j::put(&row,"output",kept_output(path.clone(),i as i64,output.clone()));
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
                    let mut di: usize = 0;
                    while di < deps.len() {
                        let dep_lbl = j::item(&deps,di).as_str();
                        let dst = find_worker_status(&next,dep_lbl.clone());
                        if dst == "failed" || dst == "cancelled" {
                            failed_dep = dep_lbl;
                            all_done = false;
                            break;
                        }
                        if dst != "completed" { all_done = false; }
                        di = di + 1;
                    }
                    if failed_dep != "" {
                        j::put(&row,"status","cancelled");
                        j::put(&row,"output",format!("skipped: upstream dependency '{}' did not succeed",failed_dep));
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
                                let whole = find_worker_output(&next,dl.clone());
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
        i = 0;
        while i < next.len() {
            let row = j::item(&next,i);
            let s = j::text(&row,"status");
            if s == "running" || s == "queued" || s == "waiting" { pending = true; }
            if s == "failed" { failed = true; }
            i = i + 1;
        }
        run.set("workers",next);
        if !pending {
            finished = true;
            if failed { j::put(&run,"state","failed"); }
            else { j::put(&run,"state","completed"); }
        }
        let _ = save_state(path.clone(),&run);
    }
    std::sync::mutex_unlock(lock);

    if finished {
        let _ = std::fs::remove_file(jobs_file_for(path));
    }
    if queue > 0 {
        let mut qi: usize = 0;
        while qi < to_enqueue.len() {
            std::sync::channel_send(queue,to_enqueue[qi].clone());
            qi = qi + 1;
        }
    }
}

fn active(job: &Json) -> bool {
    let run = read_state(j::text(job,"file"));
    j::text(&run,"state") == "running" && !std::fs::exists(j::text(job,"stop"))
}

pub fn parent_alive() -> bool {
    if j::env("GAUSS_WORKER") != "1" { return true; }
    let halt = j::env("GAUSS_WORKER_HALT");
    if halt != "" && std::fs::exists(halt) { return false; }
    let ppid_s = j::env("GAUSS_PARENT_PID").trim();
    if ppid_s == "" { return true; }
    let ppid = ppid_s.parse_i64().unwrap_or(0);
    if ppid <= 1 { return true; }
    store::pid_alive(ppid)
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
    if acc == "" { return store::preview(line, 4096); }
    if acc.len() >= 4096 { return acc; }
    store::preview(format!("{}\n{}", acc, line), 4096)
}

// A worker is bounded by its turns. This limit is only for one that hangs, so it is far above any real piece of work.
fn worker_limit_ms() -> i64 {
    let set = j::env("GAUSS_WORKER_LIMIT_MS").parse_i64().unwrap_or(0);
    if set > 0 { set } else { 21600000 }
}

fn span(ms: i64) -> String {
    if ms >= 7200000 { format!("{} hours",ms / 3600000) } else if ms >= 120000 { format!("{} minutes",ms / 60000) } else { format!("{} seconds",ms / 1000) }
}

fn run_worker(job: &Json) {
    if !active(job) { return; }
    update_worker(job,"running","");
    if !active(job) { return; }
    let parent_pid = store::current_pid();
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    argv.push(format!("env -u ULTRATERM_UI_TRANSCRIPT -u ULTRATERM_TERMINAL_ID -u ULTRATERM_TMUX_SESSION -u GAUSS_TRANSCRIPT -u GAUSS_SESSION -u GAUSS_SESSION_ID GAUSS_WORKER=1 GAUSS_PARENT_PID={} GAUSS_WORKER_HALT=\"$0\" \"$@\" 2>&1; printf '\\nGAUSS_EXIT:%s\\n' \"$?\"", parent_pid));
    let halt = format!("{}.halt-{}",j::text(job,"file"),j::int(job,"index"));
    argv.push(halt.clone());
    argv.push(j::text(job,"bin"));
    argv.push("--json");
    argv.push("--no-persist");
    // Claude Code has no limit of its own, so a worker there gets one only when somebody asked for it.
    if j::truth(job,"turns-given") { argv.push("--max-turns"); argv.push(format!("{}",j::int(job,"turns"))); }
    let fields = "provider model effort cwd base-url config-dir prompt".split(" ");
    let mut i: usize = 0;
    while i < fields.len() {
        let key = fields[i].clone();
        let value = j::text(job,key.clone());
        if value != "" { argv.push(format!("--{}",key)); argv.push(value); }
        i = i + 1;
    }
    let h = spawn_pipe(job,"/bin/sh",argv,j::text(job,"cwd"));
    if h <= 0 { update_worker(job,"failed","could not start worker"); return; }
    std::process::pipe_close_stdin(h);
    let mut json_output = String::new();
    let mut stop_reason = String::new();
    let mut json_turns: i64 = 0;
    let mut raw_output = String::new();
    let start = std::time::unix_ms();
    let limit = worker_limit_ms();
    while active(job) && std::time::unix_ms() - start < limit {
        match std::process::pipe_read_line(h,100) {
            Some(line) => {
                if line.starts_with("GAUSS_EXIT:") {
                    finish_pipe(job,h,false);
                    let ok_out = if json_output != "" { json_output.clone() } else { raw_output.clone() };
                    if line == "GAUSS_EXIT:0" && stop_reason == "max_turns" && json_output != "" {
                        update_worker(job,"failed",format!("{}. The last it said: {}",format_empty_exit_error(stop_reason, json_turns),json_output));
                    } else if line == "GAUSS_EXIT:0" && ok_out != "" { update_worker(job,"completed",ok_out); }
                    else if line == "GAUSS_EXIT:0" {
                        update_worker(job,"failed",format_empty_exit_error(stop_reason, json_turns));
                    } else {
                        let err_out = if raw_output != "" { raw_output } else { json_output };
                        let hint = if j::truth(job,"provider-assumed") { format!(" (the task named model {} but no provider, so it ran on this session's provider, {})",j::text(job,"model"),j::text(job,"provider")) } else { String::new() };
                        update_worker(job,"failed",format!("{}{}{}",line,if err_out != "" { format!(" {}",err_out) } else { String::new() },hint));
                    }
                    return;
                }
                let trimmed = line.trim();
                if trimmed != "" {
                    let parsed = std::json::parse(trimmed.clone());
                    if parsed.is_ok() {
                        let response: Json = parsed.unwrap();
                        if response.is_object() && (response.has("text") || response.has("stopReason")) {
                            if response.has("text") { json_output = j::text(&response,"text"); }
                            if response.has("stopReason") { stop_reason = j::text(&response,"stopReason"); }
                            if response.has("turns") { json_turns = j::int(&response,"turns"); }
                            // One turn on a Claude login is many requests, and the limit counts those.
                            if j::int(&response,"requests") > json_turns { json_turns = j::int(&response,"requests"); }
                            let err_field = j::text(&response,"error");
                            if err_field != "" { raw_output = append_raw_line(raw_output, err_field); }
                        } else {
                            raw_output = append_raw_line(raw_output, trimmed);
                        }
                    } else {
                        raw_output = append_raw_line(raw_output, trimmed);
                    }
                }
            }
            None => { std::time::sleep_ms(10); }
        }
    }
    let late = std::time::unix_ms() - start >= limit;
    // The worker ends its own CLI and removes its files when it is told to stop. Killing it outright would leave both behind.
    // One that does not listen is killed soon enough that quitting Gauss does not seem to hang.
    let _ = std::fs::write_atomic(halt.clone(),"");
    let asked = std::time::unix_ms();
    let mut ended = false;
    while !ended && std::time::unix_ms() - asked < 2500 {
        match std::process::pipe_read_line(h,100) {
            Some(line) => { ended = line.starts_with("GAUSS_EXIT:"); }
            None => { std::time::sleep_ms(10); }
        }
    }
    finish_pipe(job,h,!ended);
    std::fs::remove_file(halt);
    update_worker(job,"failed",if late { format!("stopped at the limit of {} for one worker (GAUSS_WORKER_LIMIT_MS); what it changed on disk is still there",span(limit)) } else { String::from("stopped before it finished; what it changed on disk is still there") });
}

fn worker_loop(channel: i64) -> i64 {
    while true {
        match std::sync::channel_recv(channel) {
            Some(raw) => { let job = j::parse_json(raw); run_worker(&job); }
            None => { break; }
        }
    }
    0
}

// Where the shell found a program that was started by its name alone. The working folder can hold a file of that name too, and
// that one must never run in our place.
fn on_path(name: String) -> String {
    let dirs = j::env("PATH").split(":");
    let mut i: usize = 0;
    while i < dirs.len() {
        let found = std::path::join(dirs[i].clone(),name.clone());
        if dirs[i].starts_with("/") && store::can_run(found.clone()) { return found; }
        i = i + 1;
    }
    ""
}

// A single bounded queue across *all* background runs in this session.
pub fn init(cfg: &Json, argv0: String) {
    let mut bin = j::env("GAUSS_SELF_BIN");
    if bin == "" { bin = if argv0.contains("/") { argv0 } else { on_path(argv0) }; }
    if std::fs::is_file(bin.clone()) { bin = std::fs::canonicalize(bin); }
    else if j::env("GAUSS_SELF_BIN") == "" { bin = std::path::join(std::env::home_dir(),".local/bin/gauss"); }
    j::put(cfg,"self",bin);
    let mut dir = format!("{}.usap",j::text(cfg,"session"));
    if j::truth(cfg,"no-persist") { dir = format!("{}/gauss-{}",std::env::temp_dir(),agy::nonce()); }
    j::put(cfg,"run-dir",dir.clone());
    j::put(cfg,"stop",format!("{}/.stop-{}",dir,std::time::monotonic_ns()));
    cfg.set("pipe-lock",j::num(std::sync::mutex_new()));
    cfg.set("state-lock",j::num(std::sync::mutex_new()));
    let queue = std::sync::channel_new();
    cfg.set("queue",j::num(queue));
    let shown = std::sync::channel_new();
    cfg.set("shown-ch",j::num(shown));
    let threads = j::arr();
    if j::env("GAUSS_WORKER") != "1" {
        let limit = core::parallel(j::int(cfg,"max-workers"),32);
        let mut i: i64 = 0;
        while i < limit {
            let t = std::thread::spawn(worker_loop,queue);
            if t > 0 { threads.push(j::num(t)); }
            i = i + 1;
        }
    }
    cfg.set("threads",threads);
    cfg.set("began",j::num(std::time::unix_ms()));
    end_runs(cfg,dir,true);
}

// Another conversation takes over. Runs that still work keep writing to the files they started with.
pub fn use_session(cfg: &Json) {
    if j::truth(cfg,"no-persist") { return; }
    let dir = format!("{}.usap",j::text(cfg,"session"));
    j::put(cfg,"run-dir",dir.clone());
    end_runs(cfg,dir,true);
}

// Marks runs that nobody works on any more: its own when Gauss ends, and at the start those a crash or a power cut left as
// running. Otherwise the model waits for them and their files stay closed to new workers. Another Gauss with the same
// conversation keeps its runs.
fn end_runs(cfg: &Json, dir: String, orphans: bool) {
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
        if own && !orphans { let _ = std::fs::remove_file(jobs_file_for(full.clone())); }
        if j::text(&run,"state") != "running" || own == orphans { continue; }
        if orphans {
            if store::other_gauss(j::int(&run,"pid"),j::int(&run,"startedAt")) { continue; }
            j::put(&run,"note","Gauss or the computer stopped while this ran. Check what the workers left behind before starting them again.");
            let _ = std::fs::remove_file(jobs_file_for(full.clone()));
        }
        cancel_run_workers(&run);
        let _ = save_state(full,&run);
    }
}

pub fn shutdown(cfg: &Json) {
    let queue = j::int(cfg,"queue");
    std::sync::channel_close(queue);
    let dir = j::text(cfg,"run-dir");
    if std::fs::is_dir(std::path::parent(j::text(cfg,"stop"))) { std::fs::write_atomic(j::text(cfg,"stop"),""); }
    let threads = j::field(cfg,"threads");
    let mut i: usize = 0;
    while i < threads.len() {
        std::thread::join(threads.at(i).as_i64());
        i = i + 1;
    }
    // Finalize any still-running background runs and retire surviving .jobs.json sidecars
    end_runs(cfg,dir.clone(),false);
    std::sync::channel_drop(queue);
    std::sync::channel_drop(j::int(cfg,"shown-ch"));
    std::sync::mutex_drop(j::int(cfg,"pipe-lock"));
    std::sync::mutex_drop(j::int(cfg,"state-lock"));
    std::fs::remove_file(j::text(cfg,"stop"));
    if j::truth(cfg,"no-persist") { std::fs::remove_dir_all(dir); }
}

fn error(result: &Json, msg: String) {
    j::put(result,"content",msg);
    result.set("is_error",j::flag(true));
}

fn wait_run(cfg: &Json, path: String, seconds: i64) -> Json {
    let start = std::time::unix_ms();
    let mut run = read_state(path.clone());
    let poll_ui = j::truth(cfg,"tui") && !j::truth(cfg,"bridge_mode");
    let cancel_file = j::text(cfg,"bridge_cancel");
    let own_cancel = j::text(cfg,"call_cancel");
    while j::text(&run,"state") == "running" && std::time::unix_ms() - start < seconds * 1000 {
        if cancel_file != "" && std::fs::exists(cancel_file.clone()) { break; }
        if own_cancel != "" && std::fs::exists(own_cancel.clone()) { break; }
        if !parent_alive() { break; }
        // The workers go on, and the model answers the user now. The mark stays until the model has the message.
        if cancel_file != "" && std::fs::exists(agy::typed_mark(cancel_file.clone())) { break; }
        if poll_ui {
            tui_chrome::poll_steering(cfg);
            if tui_chrome::steer_cancelled(cfg) || tui_chrome::has_message(cfg) { break; }
        }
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

fn task_brief(task: &Json) -> String {
    if task.is_str() { return task.as_str(); }
    let mut b = j::text(task,"task");
    if b == "" { b = j::text(task,"prompt"); }
    if b == "" { b = j::text(task,"instructions"); }
    b
}

fn task_label(task: &Json, idx: usize) -> String {
    let mut lbl = j::text(task,"label").trim();
    if lbl == "" { lbl = j::text(task,"name").trim(); }
    if lbl == "" { lbl = j::text(task,"id").trim(); }
    if lbl == "" { lbl = format!("worker-{}",idx + 1); }
    lbl
}

pub fn dispatch(cfg: &Json, args: &Json, result: &Json) {
    if cfg.get("threads").len() == 0 { error(result,"no workers available (nested delegation is disabled)"); return; }
    let mut tasks = j::field(args,"tasks");
    if args.has("tasksJson") {
        let parsed = std::json::parse(j::text(args,"tasksJson"));
        if parsed.is_err() { error(result,"invalid tasksJson"); return; }
        tasks = parsed.unwrap();
    }
    let default_cwd = j::text(cfg,"cwd");
    let plan = validate_plan(&tasks,default_cwd.clone());
    if !j::truth(&plan,"ok") { error(result,j::text(&plan,"error")); return; }
    let waves = j::field(&plan,"waves");
    let norm_paths = j::field(&plan,"normPaths");
    let plan_deps = j::field(&plan,"deps");

    let active_conflict = check_active_runs_overlap(cfg,&norm_paths,&tasks);
    if active_conflict != "" { error(result,active_conflict); return; }

    let id = format!("usap-{}-{}",std::time::unix_ms(),std::time::monotonic_ns());
    let file = state_file(cfg,id.clone());
    let run = j::obj();
    j::put(&run,"runId",id);
    j::put(&run,"goal",j::text(args,"goal"));
    j::put(&run,"state","running");
    run.set("pid",j::num(store::current_pid()));
    run.set("startedAt",j::num(std::time::unix_ms()));
    let ready_jobs = j::arr();
    let deferred_jobs = j::obj();
    let mut has_deferred = false;
    let workers = j::arr();
    let mut i: usize = 0;
    while i < tasks.len() {
        let task = j::item(&tasks,i);
        if !task.is_object() && !task.is_str() {
            error(result,"each worker needs a task object (if your MCP client dropped nested objects in tasks to null, pass tasksJson as a JSON-encoded string instead)");
            return;
        }
        let brief = task_brief(&task);
        if brief.trim() == "" { error(result,"each worker needs a task"); return; }
        let mut cwd = inherit(&task,cfg,"cwd");
        if !cwd.starts_with("/") { cwd = std::path::join(default_cwd.clone(),cwd); }
        let label = task_label(&task,i);
        if !std::fs::is_dir(cwd.clone()) { error(result,format!("worker {}: there is no folder {} (its cwd). No worker was started.",label,cwd)); return; }
        let wave = j::item(&waves,i).as_i64();
        let deps_json = j::item(&plan_deps,i);
        let np_json = j::item(&norm_paths,i);

        let job = j::obj();
        let provider = inherit(&task,cfg,"provider");
        if !config::known_provider(provider.clone()) { error(result,format!("worker {}: {}; use one of {}",label,if provider == "" { String::from("no provider named") } else { format!("there is no provider {}",provider) },config::providers().replace("|",", "))); return; }
        // Nothing is queued before every task has passed. The worker reads its model the same way.
        let refusal = config::route_refusal(provider.clone(),config::named_route(provider.clone(),inherit(&task,cfg,"model"))[1].clone());
        if refusal != "" { error(result,format!("usap_subagents: worker '{}': {}. No worker was started.",label,refusal)); return; }
        let mut t_base = j::text(&task,"baseUrl");
        if t_base == "" { t_base = j::text(&task,"base-url"); }
        let mut t_cdir = j::text(&task,"configDir");
        if t_cdir == "" { t_cdir = j::text(&task,"config-dir"); }
        if provider == j::text(cfg,"provider") {
            if t_base == "" { t_base = j::text(cfg,"base-url"); }
            if t_cdir == "" { t_cdir = j::text(cfg,"config-dir"); }
        }
        if t_base != "" { j::put(&job,"base-url",t_base); }
        if t_cdir != "" { j::put(&job,"config-dir",t_cdir); }
        if j::text(&task,"provider") == "" && j::text(&task,"model") != "" && j::text(&task,"model") != j::text(cfg,"model") { job.set("provider-assumed",j::flag(true)); }
        j::put(&job,"provider",provider);
        j::put(&job,"model",inherit(&task,cfg,"model"));
        j::put(&job,"effort",inherit(&task,cfg,"effort"));
        j::put(&job,"cwd",cwd);
        let mut turns = j::int(&task,"maxTurns");
        job.set("turns-given",j::flag(turns >= 1 || j::truth(cfg,"turns-given")));
        if turns < 1 { turns = j::int(cfg,"max-turns"); }
        job.set("turns",j::num(core::turns(turns)));
        let paths = j::field(&task,"ownedPaths");
        let mut prompt = format!("You are a bounded parallel worker. Parent owns final integration.\nGoal: {}\nWorker label: {}\n",j::text(args,"goal"),label);
        if paths.is_array() && paths.len() > 0 { prompt.push_str(format!("Owned paths (only modify files within these paths): {}\n",j::dump(&paths))); }
        prompt.push_str(format!("Task: {}",brief));
        j::put(&job,"prompt",prompt);
        j::put(&job,"file",file.clone());
        j::put(&job,"stop",j::text(cfg,"stop"));
        j::put(&job,"bin",j::text(cfg,"self"));
        job.set("index",j::num(i as i64));
        job.set("pipe-lock",j::field(cfg,"pipe-lock"));
        job.set("state-lock",j::field(cfg,"state-lock"));
        job.set("queue",j::field(cfg,"queue"));
        let wmodel = j::text(&job,"model");
        let weffort = j::text(&job,"effort");

        let row = j::obj();
        j::put(&row,"label",label);
        j::put(&row,"status",if deps_json.len() == 0 { "queued" } else { "waiting" });
        j::put(&row,"model",wmodel);
        j::put(&row,"effort",weffort);
        row.set("wave",j::num(wave));
        if deps_json.len() > 0 { row.set("dependsOn",deps_json.clone()); }
        if np_json.len() > 0 { row.set("ownedPaths",np_json); }
        row.set("startedAt",j::num(std::time::unix_ms()));
        workers.push(row);

        if deps_json.len() == 0 { ready_jobs.push(job); }
        else { deferred_jobs.set(format!("{}",i),job); has_deferred = true; }
        i = i + 1;
    }
    run.set("workers",workers);
    if std::fs::create_dir_all(j::text(cfg,"run-dir")).is_err() {
        error(result,"cannot initialize worker state"); return;
    }
    // Write deferred jobs sidecar BEFORE publishing the run snapshot so failure leaves no orphan running run.
    if has_deferred {
        if !save_state(jobs_file_for(file.clone()),&deferred_jobs) {
            error(result,"cannot initialize deferred DAG worker jobs"); return;
        }
    }
    if !save_state(file.clone(),&run) {
        if has_deferred { let _ = std::fs::remove_file(jobs_file_for(file.clone())); }
        error(result,"cannot initialize worker state"); return;
    }
    i = 0;
    while i < ready_jobs.len() {
        let job = j::item(&ready_jobs,i);
        std::sync::channel_send(j::int(cfg,"queue"),j::dump(&job));
        i = i + 1;
    }
    if j::truth(args,"background") { j::put(result,"content",j::dump(&run)); }
    else {
        let done = wait_run(cfg,file,120);
        once_whole(cfg,&done,"");
        j::put(result,"content",j::dump(&done));
    }
}

fn cancel_run_workers(state: &Json) {
    j::put(state,"state","cancelled");
    let workers = j::field(state,"workers");
    let next = j::arr();
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        let st = j::text(&w,"status");
        if st == "running" || st == "queued" || st == "waiting" { j::put(&w,"status","cancelled"); }
        next.push(w);
        i = i + 1;
    }
    state.set("workers",next);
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

// Every poll would repeat what each finished worker said. An output is given whole once; after that it is cut, except for the
// worker asked for by name. The record sits in a channel, because calls of a bridge run on threads with a copy of cfg.
fn once_whole(cfg: &Json, run: &Json, asked: String) {
    let workers = j::field(run,"workers");
    if !workers.is_array() { return; }
    // A call that was stopped may never reach the model, so it shows nothing.
    let mut lost = false;
    let mut names = "call_cancel bridge_cancel".split(" ");
    let mut n: usize = 0;
    while n < names.len() {
        let file = j::text(cfg,names[n].clone());
        if file != "" && std::fs::exists(file) { lost = true; }
        n = n + 1;
    }
    let lock = j::int(cfg,"state-lock");
    let cell = j::int(cfg,"shown-ch");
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
            } else if !lost { shown.set(key,j::flag(true)); }
        }
        next.push(w);
        i = i + 1;
    }
    run.set("workers",next);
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
        j::put(&row,"label",j::text(&w,"label"));
        j::put(&row,"status",j::text(&w,"status"));
        rows.push(row);
        i = i + 1;
    }
    out.set("workers",rows);
    out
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
    let action = j::text(args,"action");
    let id = j::text(args,"runId");
    let worker_filter = j::text(args,"worker");
    let runs = j::arr();
    let mut file = String::new();
    let mut latest_name = String::new();
    let entries = std::fs::read_dir(j::text(cfg,"run-dir"));
    if entries.is_ok() {
        let names: Vec<String> = entries.unwrap();
        let mut i: usize = 0;
        while i < names.len() {
            let name = names[i].clone();
            if name.starts_with("usap-") && name.ends_with(".json") && !name.ends_with(".jobs.json") {
                let path = std::path::join(j::text(cfg,"run-dir"),name.clone());
                if action == "list" { runs.push(brief_run(&read_state(path.clone()))); }
                if id != "" {
                    if name == format!("{}.json",id) { file = path; }
                } else if latest_name == "" || name > latest_name {
                    latest_name = name;
                    file = path;
                }
            }
            i = i + 1;
        }
    }
    if action == "list" { j::put(result,"content",j::dump(&runs)); return; }
    if file == "" {
        error(result,if id == "" { "usap_hub: this conversation has no runs yet" } else { "usap_hub: unknown runId. A run belongs to the conversation that started it; action list shows the runs of this one." });
        return;
    }
    if action == "cancel" {
        let lock = j::int(cfg,"state-lock");
        std::sync::mutex_lock(lock);
        let state = read_state(file.clone());
        if j::text(&state,"state") == "running" {
            cancel_run_workers(&state);
            let _ = save_state(file.clone(),&state);
        }
        std::sync::mutex_unlock(lock);
        let _ = std::fs::remove_file(jobs_file_for(file.clone()));
    } else if action != "status" && action != "wait" { error(result,"expected list, status, wait or cancel"); return; }
    let mut timeout: i64 = 0;
    if action == "wait" {
        if args.has("timeout_s") { timeout = j::int(args,"timeout_s"); }
        else if args.has("timeoutSeconds") { timeout = j::int(args,"timeoutSeconds"); }
        else { timeout = 30; }
        let most = tools::longest_call(j::text(cfg,"provider"));
        if timeout > most { timeout = most; }
        if timeout < 0 { timeout = 0; }
    }
    let run = wait_run(cfg,file,timeout);
    if action == "status" && worker_filter != "" {
        filter_worker_result(&run,worker_filter.clone(),result);
        // Given whole just now, so it counts as shown. The others stay as they are.
        if !j::truth(result,"is_error") {
            let one = j::parse_json(j::text(result,"content"));
            let only = j::obj();
            j::put(&only,"runId",j::text(&one,"runId"));
            only.set("workers",j::single(j::field(&one,"worker")));
            once_whole(cfg,&only,worker_filter);
        }
        return;
    }
    once_whole(cfg,&run,worker_filter);
    j::put(result,"content",j::dump(&run));
}

pub fn active_runs_snapshot(cfg: &Json) -> Json {
    let active = j::arr();
    let dir = j::text(cfg,"run-dir");
    if dir == "" { return active; }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return active; }
    let names: Vec<String> = entries.unwrap();
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        if name.starts_with("usap-") && name.ends_with(".json") && !name.ends_with(".jobs.json") {
            let run = read_state(std::path::join(dir.clone(),name));
            if j::text(&run,"state") == "running" {
                active.push(run);
            }
        }
        i = i + 1;
    }
    active
}

#[test]
fn usap_dag_and_owned_paths_invariants() {
    // Path collapse handles .., ., duplicate slashes, and cross-cwd resolution
    assert_eq!(collapse_path("/repo/src/../src/a.cl"),"/repo/src/a.cl");
    assert_eq!(norm_owned_path("../a.cl","/repo/sub"),"/repo/a.cl");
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
