// Clack 0.4.1 has one process-wide pipe table. Allocate and retire handles
// under one lock; each live pipe has exactly one reader/writer.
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

// Serialize read/modify/write. Readers see complete snapshots via atomic rename.
fn update_worker(job: &Json, status: String, output: String) {
    let lock = j::int(job,"state-lock");
    std::sync::mutex_lock(lock);
    let path = j::text(job,"file");
    let run = read_state(path.clone());
    if j::text(&run,"state") == "running" {
        let workers = j::field(&run,"workers");
        let next = j::arr();
        let mut pending = false;
        let mut failed = false;
        let mut i: usize = 0;
        while i < workers.len() {
            let row = j::item(&workers,i);
            if (i as i64) == j::int(job,"index") {
                if status == "running" { row.set("startedAt",j::num(std::time::unix_ms())); }
                j::put(&row,"status",status.clone());
                j::put(&row,"output",store::preview(output.clone(),16384));
            }
            let s = j::text(&row,"status");
            if s == "running" || s == "queued" { pending = true; }
            if s == "failed" { failed = true; }
            next.push(row);
            i = i + 1;
        }
        run.set("workers",next);
        if !pending {
            if failed { j::put(&run,"state","failed"); }
            else { j::put(&run,"state","completed"); }
        }
        save_state(path,&run);
    }
    std::sync::mutex_unlock(lock);
}

fn active(job: &Json) -> bool {
    let run = read_state(j::text(job,"file"));
    j::text(&run,"state") == "running" && !std::fs::exists(j::text(job,"stop"))
}

fn run_worker(job: &Json) {
    if !active(job) { return; }
    update_worker(job,"running","");
    // pipe_read_line conflates timeout and EOF. A fixed wrapper emits an exit
    // record even if the child failed before producing any JSON. All values
    // pass as distinct argv entries, never as shell syntax.
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    argv.push("env -u ULTRATERM_UI_TRANSCRIPT -u ULTRATERM_TERMINAL_ID -u ULTRATERM_TMUX_SESSION -u GAUSS_TRANSCRIPT -u GAUSS_SESSION_ID GAUSS_WORKER=1 \"$@\"; printf '\\nGAUSS_EXIT:%s\\n' \"$?\"");
    argv.push("gauss-worker");
    argv.push(j::text(job,"bin"));
    argv.push("--json");
    argv.push("--no-persist");
    argv.push("--max-turns");
    argv.push(format!("{}",j::int(job,"turns")));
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
    let mut output = String::new();
    let start = std::time::unix_ms();
    while active(job) && std::time::unix_ms() - start < 3600000 {
        match std::process::pipe_read_line(h,100) {
            Some(line) => {
                if line.starts_with("GAUSS_EXIT:") {
                    finish_pipe(job,h,false);
                    if line == "GAUSS_EXIT:0" && output != "" { update_worker(job,"completed",output); }
                    else { update_worker(job,"failed",format!("{} {}",line,output)); }
                    return;
                }
                if line != "" {
                    let parsed = std::json::parse(line.clone());
                    output = line;
                    if parsed.is_ok() {
                        let response: Json = parsed.unwrap();
                        if response.has("text") { output = j::text(&response,"text"); }
                    }
                }
            }
            None => { std::time::sleep_ms(10); }
        }
    }
    finish_pipe(job,h,true);
    update_worker(job,"failed","worker interrupted or timed out");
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

// A single bounded queue across *all* background runs in this session.
pub fn init(cfg: &Json, argv0: String) {
    let mut bin = j::env("GAUSS_SELF_BIN");
    if bin == "" { bin = argv0; }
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
    let threads = j::arr();
    if j::env("GAUSS_WORKER") != "1" {
        let limit = core::parallel(j::int(cfg,"max-parallel"),32);
        let mut i: i64 = 0;
        while i < limit {
            let t = std::thread::spawn(worker_loop,queue);
            if t > 0 { threads.push(j::num(t)); }
            i = i + 1;
        }
    }
    cfg.set("threads",threads);
}

pub fn shutdown(cfg: &Json) {
    let queue = j::int(cfg,"queue");
    std::sync::channel_close(queue);
    let dir = j::text(cfg,"run-dir");
    if std::fs::is_dir(dir.clone()) { std::fs::write_atomic(j::text(cfg,"stop"),""); }
    let threads = j::field(cfg,"threads");
    let mut i: usize = 0;
    while i < threads.len() {
        std::thread::join(threads.at(i).as_i64());
        i = i + 1;
    }
    std::sync::channel_drop(queue);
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
    while j::text(&run,"state") == "running" && std::time::unix_ms() - start < seconds * 1000 {
        if poll_ui {
            tui_chrome::poll_steering(cfg);
            if tui_chrome::steer_cancelled(cfg) { break; }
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
    let mut lbl = j::text(task,"label");
    if lbl == "" { lbl = j::text(task,"name"); }
    if lbl == "" { lbl = j::text(task,"id"); }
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
    if !tasks.is_array() || tasks.len() == 0 || tasks.len() > 32 { error(result,"expected 1..32 tasks"); return; }
    let id = format!("usap-{}-{}",std::time::unix_ms(),std::time::monotonic_ns());
    let file = state_file(cfg,id.clone());
    let run = j::obj();
    j::put(&run,"runId",id);
    j::put(&run,"goal",j::text(args,"goal"));
    j::put(&run,"state","running");
    let jobs = j::arr();
    let workers = j::arr();
    let mut i: usize = 0;
    while i < tasks.len() {
        let task = j::item(&tasks,i);
        let brief = task_brief(&task);
        if brief.trim() == "" { error(result,"each worker needs a task"); return; }
        let mut cwd = inherit(&task,cfg,"cwd");
        if !cwd.starts_with("/") { cwd = std::path::join(j::text(cfg,"cwd"),cwd); }
        if !std::fs::is_dir(cwd.clone()) { error(result,"invalid worker cwd"); return; }
        let label = task_label(&task,i);
        let job = j::obj();
        let provider = inherit(&task,cfg,"provider");
        if provider == j::text(cfg,"provider") {
            j::put(&job,"base-url",j::text(cfg,"base-url"));
            j::put(&job,"config-dir",j::text(cfg,"config-dir"));
        }
        j::put(&job,"provider",provider);
        j::put(&job,"model",inherit(&task,cfg,"model"));
        j::put(&job,"effort",inherit(&task,cfg,"effort"));
        j::put(&job,"cwd",cwd);
        let mut turns = j::int(&task,"maxTurns");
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
        let wmodel = j::text(&job,"model");
        let weffort = j::text(&job,"effort");
        jobs.push(job);
        let row = j::obj();
        j::put(&row,"label",label);
        j::put(&row,"status","queued");
        j::put(&row,"model",wmodel);
        j::put(&row,"effort",weffort);
        row.set("startedAt",j::num(std::time::unix_ms()));
        workers.push(row);
        i = i + 1;
    }
    run.set("workers",workers);
    if std::fs::create_dir_all(j::text(cfg,"run-dir")).is_err() || !save_state(file.clone(),&run) {
        error(result,"cannot initialize worker state"); return;
    }
    i = 0;
    while i < jobs.len() {
        let job = j::item(&jobs,i);
        std::sync::channel_send(j::int(cfg,"queue"),j::dump(&job));
        i = i + 1;
    }
    if j::truth(args,"background") { j::put(result,"content",j::dump(&run)); }
    else {
        let done = wait_run(cfg,file,120);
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
        if st == "running" || st == "queued" { j::put(&w,"status","cancelled"); }
        next.push(w);
        i = i + 1;
    }
    state.set("workers",next);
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
            if name.starts_with("usap-") && name.ends_with(".json") {
                let path = std::path::join(j::text(cfg,"run-dir"),name.clone());
                if action == "list" { runs.push(read_state(path.clone())); }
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
    if file == "" { error(result,"usap_hub: unknown runId"); return; }
    if action == "cancel" {
        let lock = j::int(cfg,"state-lock");
        std::sync::mutex_lock(lock);
        let state = read_state(file.clone());
        if j::text(&state,"state") == "running" {
            cancel_run_workers(&state);
            save_state(file.clone(),&state);
        }
        std::sync::mutex_unlock(lock);
    } else if action != "status" && action != "wait" { error(result,"expected list, status, wait or cancel"); return; }
    let mut timeout: i64 = 0;
    if action == "wait" {
        if args.has("timeout_s") { timeout = j::int(args,"timeout_s"); }
        else if args.has("timeoutSeconds") { timeout = j::int(args,"timeoutSeconds"); }
        else { timeout = 30; }
        if timeout > 120 { timeout = 120; }
        if timeout < 0 { timeout = 0; }
    }
    let run = wait_run(cfg,file,timeout);
    if action == "status" && worker_filter != "" {
        filter_worker_result(&run,worker_filter,result);
        return;
    }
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
        if name.starts_with("usap-") && name.ends_with(".json") {
            let run = read_state(std::path::join(dir.clone(),name));
            if j::text(&run,"state") == "running" {
                active.push(run);
            }
        }
        i = i + 1;
    }
    active
}
