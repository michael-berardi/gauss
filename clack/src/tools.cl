// The todo array is ordered and its 1-based IDs are stable until clear.
fn phase(task: &Json) -> i64 {
    let status = j::text(task,"status");
    if status == "done" { return 2; }
    if status == "in_progress" { return 1; }
    0
}

pub fn open_count(tasks: &Json) -> i64 {
    let mut count: i64 = 0;
    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(tasks,i);
        if phase(&entry) < 2 { count = count + 1; }
        i = i + 1;
    }
    count
}

fn update_task(entry: &Json, op: String, id: i64, label: String) -> bool {
        if (op == "start" || op == "done") && (id == j::int(entry,"id") || (id == 0 && label == j::text(entry,"task"))) {
            let current = phase(entry);
            let target = if op == "done" { 2 } else { 1 };
            if current >= 0 && current <= 2 && target >= 0 && target <= 2 {
                let state = core::transition(current,target);
                if state == 2 { j::put(entry,"status","done"); }
                else { j::put(entry,"status","in_progress"); }
                return true;
            }
        }
    false
}

fn todo_replace(root: &Json, args: &Json, result: &Json) {
    let incoming = j::field(args,"todos");
    let replaced = j::arr();
    let mut r: usize = 0;
    let cap: usize = 200;
    while r < incoming.len() && r < cap {
        let item = j::item(&incoming,r);
        let mut t = j::text(&item,"task");
        if t == "" { t = j::text(&item,"content"); }
        if t == "" { t = j::text(&item,"title"); }
        let raw_s = j::text(&item,"status");
        let mut st = "pending";
        if raw_s == "done" || raw_s == "completed" { st = "done"; }
        else if raw_s == "in_progress" || raw_s == "active" { st = "in_progress"; }
        else if raw_s == "blocked" { st = "blocked"; }
        else if raw_s == "dropped" || raw_s == "cancelled" { st = "dropped"; }
        if t.trim() != "" {
            let entry = j::obj();
            entry.set("id",j::num((r as i64) + 1));
            j::put(&entry,"task",t);
            j::put(&entry,"status",st);
            replaced.push(entry);
        }
        r = r + 1;
    }
    j::put(result,"content",j::dump(&replaced));
    root.set("todos",replaced);
}

fn todo(root: &Json, args: &Json, result: &Json) {
    let mut op = j::text(args,"op");
    if op == "" { op = j::text(args,"action"); }
    if op == "replace" && args.get("todos").is_array() {
        todo_replace(root,args,result);
        return;
    }
    let tasks = j::field(root,"todos");
    let mut label = j::text(args,"task");
    if label == "" { label = j::text(args,"text"); }
    if label == "" { label = j::text(args,"title"); }
    let mut id = j::int(args,"id");
    if id == 0 { id = j::text(args,"id").parse_i64().unwrap_or(0); }
    let next = j::arr();
    let mut ok = op == "list" || op == "clear";
    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(&tasks,i);
        if update_task(&entry,op.clone(),id,label.clone()) { ok = true; }
        if op != "clear" { next.push(entry); }
        i = i + 1;
    }
    if op == "add" && label.trim() != "" {
        let entry = j::obj();
        entry.set("id",j::num((i as i64) + 1));
        j::put(&entry,"task",label);
        j::put(&entry,"status","pending");
        next.push(entry);
        ok = true;
    }
    if ok {
        j::put(result,"content",j::dump(&next));
        root.set("todos",next);
    } else {
        j::put(result,"content","todo: use add with task, start/done with an existing id, list or clear");
        result.set("is_error",j::flag(true));
    }
}

fn command(args: &Json) -> String {
    let mut cmd = j::text(args,"command");
    if cmd == "" { cmd = j::text(args,"cmd"); }
    if cmd.trim() == "" { return ""; }
    // run_batch invokes /bin/sh. Pass the command as ONE quoted Bash argument.
    format!("exec /bin/bash --noprofile --norc -c '{}'",cmd.replace("'","'\\''"))
}

fn bash_result(result: &Json, out: &Json, path: String, turn: i64, index: usize) {
    let raw = format!("{}{}",j::text(out,"stdout"),j::text(out,"stderr"));
    let mut body = String::new();
    if raw.len() > 16384 {
        body.push_str(store::preview(raw.clone(),16000));
        let dir = std::path::join(std::path::parent(path.clone()),"out");
        let file = std::path::join(dir.clone(),format!("t{}_c{}.txt",turn,index));
        if path != "" && std::fs::create_dir_all(dir).is_ok() && std::fs::write_atomic(file.clone(),raw).is_ok() {
            body.push_str(format!("\n[truncated; full output saved to {}]",file));
            j::put(result,"out_path",file);
        } else { body.push_str("\n[truncated; full output not saved]"); }
    } else { body.push_str(raw); }
    let code = j::int(out,"exit_code");
    body.push_str(format!("\n[exit {}]",code));
    result.set("is_error",j::flag(!j::truth(out,"ok")));
    j::put(result,"content",body);
}

// Map only valid Bash calls into the batch; consume its results in source
// order, interleaving serialized todo operations and validation errors.
fn batch_worker(inbox: i64) -> i64 {
    let events = std::sync::channel_recv(inbox).unwrap().parse_i64().unwrap_or(-1);
    let limit = std::sync::channel_recv(inbox).unwrap().parse_i64().unwrap_or(1);
    let jobs = std::sync::channel_recv(inbox).unwrap();
    std::sync::channel_send(events,std::process::run_batch(jobs,limit));
    0
}

fn run_jobs(cfg: &Json, jobs: &Json, limit: i64) -> String {
    if !j::truth(cfg,"tui") { return std::process::run_batch(j::dump(jobs),limit); }
    let inbox = std::sync::channel_new();
    let events = std::sync::channel_new();
    std::sync::channel_send(inbox,format!("{}",events));
    std::sync::channel_send(inbox,format!("{}",limit));
    std::sync::channel_send(inbox,j::dump(jobs));
    let thread = std::thread::spawn(batch_worker,inbox);
    stream::wait_worker(cfg,inbox,events,thread)
}

fn tool_summary(name: String, args: &Json) -> String {
    if name == "bash" { return tui::summarize_shell_cmd(j::text(args,"command"),80); }
    if name == "todo" { return j::text(args,"op"); }
    if name == "usap_subagents" { return j::text(args,"goal"); }
    j::text(args,"action")
}

fn announce_start(cfg: &Json, call: &Json, args: &Json) {
    if !j::truth(cfg,"tui") || j::truth(cfg,"bridge_mode") { return; }
    let cname = j::text(call,"name");
    tui_chrome::tool_start(cfg,j::text(call,"id"),cname.clone(),tool_summary(cname,args));
}

fn announce_end(cfg: &Json, root: &Json, call: &Json, args: &Json, result: &Json, start: i64) {
    if j::truth(cfg,"bridge_mode") { return; }
    let name = j::text(call,"name");
    if name == "todo" { cfg.set("live_todos",j::field(root,"todos")); }
    let is_err = j::truth(result,"is_error");
    let content = j::text(result,"content");
    if j::truth(cfg,"tui") {
        let err_line = if is_err { tui_chrome::first_error_snippet(content.clone(),120) } else { String::new() };
        tui_chrome::tool_end(cfg,j::text(call,"id"),name.clone(),tool_summary(name.clone(),args),!is_err,std::time::unix_ms() - start,err_line);
    }
    ui_transcript::emit_tool_result(cfg,j::text(call,"id"),name,content,is_err);
}

pub fn execute(root: &Json, calls: &Json, msgs: &Json, cfg: &Json, turn: i64) {
    let start = std::time::unix_ms();
    let jobs = j::arr();
    let mut i: usize = 0;
    while i < calls.len() {
        let call = j::item(calls,i);
        let args = j::field(&call,"input");
        announce_start(cfg,&call,&args);
        if j::text(&call,"name") == "bash" && command(&args) != "" {
            let job = j::obj();
            j::put(&job,"cmd",command(&args));
            j::put(&job,"cwd",j::text(cfg,"cwd"));
            let mut timeout = j::int(&args,"timeout_ms");
            let seconds = j::int(&args,"timeout_s");
            if timeout == 0 && seconds > 0 {
                if seconds > 170 { timeout = 170000; } else { timeout = seconds * 1000; }
            }
            job.set("timeout_ms",j::num(core::deadline(timeout)));
            jobs.push(job);
        }
        i = i + 1;
    }
    let count = jobs.len() as i64;
    let mut results = j::arr();
    if count >= 1 {
        let limit = core::parallel(j::int(cfg,"max-parallel"),count);
        let batch = run_jobs(cfg,&jobs,limit);
        let parsed = std::json::parse(batch);
        if parsed.is_err() { agent::fail("invalid batch response (non-UTF8 tool output?)"); }
        results = parsed.unwrap();
        if results.len() != jobs.len() { agent::fail("missing process results"); }
    }
    let mut n: usize = 0;
    i = 0;
    while i < calls.len() {
        let call = j::item(calls,i);
        let args = j::field(&call,"input");
        let name = j::text(&call,"name");
        let result = j::message("tool",j::strval(""));
        j::put(&result,"tool_use_id",j::text(&call,"id"));
        j::put(&result,"name",name.clone());
        result.set("is_error",j::flag(false));
        if name == "bash" && command(&args) != "" {
            let out = j::item(&results,n);
            bash_result(&result,&out,j::text(cfg,"session"),turn,i);
            n = n + 1;
        } else if name == "todo" { todo(root,&args,&result); }
        else if name == "usap_subagents" { usap::dispatch(cfg,&args,&result); }
        else if name == "usap_hub" { usap::hub(cfg,&args,&result); }
        else {
            j::put(&result,"content","unknown tool or missing command");
            result.set("is_error",j::flag(true));
        }
        announce_end(cfg,root,&call,&args,&result,start);
        msgs.push(result);
        i = i + 1;
    }
}

#[test]
fn lifecycle() {
    let root = j::parse_json("{\"todos\":[]}");
    let result = j::obj();
    let add = j::parse_json("{\"op\":\"add\",\"task\":\"test\"}");
    todo(&root,&add,&result);
    let start = j::parse_json("{\"action\":\"start\",\"id\":1}");
    todo(&root,&start,&result);
    let active = j::field(&root,"todos");
    assert_eq!(open_count(&active),1);
    let done = j::parse_json("{\"op\":\"done\",\"id\":1}");
    todo(&root,&done,&result);
    let closed = j::field(&root,"todos");
    assert_eq!(open_count(&closed),0);
    let clear = j::parse_json("{\"op\":\"clear\"}");
    todo(&root,&clear,&result);
    assert_eq!(j::text(&result,"content"),"[]");
}
