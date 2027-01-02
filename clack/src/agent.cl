use crate::j::Blank;
pub fn fail(msg: String) {
    std::io::eprintln(format!("gauss: {}",msg));
    std::process::exit(1);
}

fn guard(open: i64, left: i64) -> bool {
    if open >= 0 && open <= 1000000000 && left >= 0 && left <= 1000 {
        return core::can_finish(open,left) == 0;
    }
    false
}

// What a run did: requests to the model, where the provider tells, and the tool calls it made.
pub fn tally(cfg: &Json, requests: i64, calls: i64) {
    cfg.set("requests",j::num(j::int(cfg,"requests") + requests));
    cfg.set("tool_calls",j::num(j::int(cfg,"tool_calls") + calls));
}

// Live heartbeat for USAP workers (--json with GAUSS_WORKER=1). Never printed for normal CLI --json runs.
pub fn report_worker_progress(cfg: &Json, last_tool: String, force: bool) {
    if j::env("GAUSS_WORKER") != "1" || !j::truth(cfg,"json") || j::truth(cfg,"rpc") { return; }
    let now = std::time::unix_ms();
    let prev_ms = j::int(cfg,"progress_ms");
    // Throttle the heartbeat, not the record of the most recent call.
    let previous = j::text(cfg,"progress_tool");
    let tool = if last_tool != "" { last_tool } else { previous.clone() };
    if tool != previous { j::put(cfg,"progress_tool",tool.clone()); }
    if !force && now - prev_ms < 1000 { return; }
    if !force && now - prev_ms < 2000 && tool == previous { return; }
    cfg.set("progress_ms",j::num(now));
    let turns = if j::int(cfg,"live_turns") > j::int(cfg,"requests") { j::int(cfg,"live_turns") } else { j::int(cfg,"requests") };
    let ev = j::parse_json("{\"workerProgress\":true}");
    if force { ev.set("force",j::flag(true)); }
    ev.set("pid",j::num(store::current_pid()));
    ev.set("turns",j::num(turns));
    let tcalls = if j::int(cfg,"live_tool_calls") > j::int(cfg,"tool_calls") { j::int(cfg,"live_tool_calls") } else { j::int(cfg,"tool_calls") };
    ev.set("toolCalls",j::num(tcalls));
    if tool != "" { j::put(&ev,"lastTool",tool); }
    // The parent keeps this for a worker that is stopped or ends without a word.
    if j::text(cfg,"progress_said") != "" { j::put(&ev,"said",store::tail_preview(j::text(cfg,"progress_said"),600)); }
    if images::delivered() > 0 { ev.set("images",j::num(images::delivered())); }
    ev.set("updatedAt",j::num(now));
    println!("{}",j::dump(&ev));
    std::io::flush();
}

fn answer(cfg: &Json, text: String, usage: &Json, turn: i64, reason: String) {
    if j::truth(cfg,"json") {
        let info = j::obj();
        report_worker_progress(cfg,"",true);
        j::put(&info,"text",text);
        j::put(&info,"stopReason",reason);
        j::put(&info,"session",j::text(cfg,"session"));
        info.set("usage",j::copy(usage));
        info.set("turns",j::num(turn));
        if j::int(cfg,"requests") > 0 { info.set("requests",j::num(j::int(cfg,"requests"))); }
        let calls = j::int(cfg,"tool_calls");
        let live = j::int(cfg,"live_tool_calls");
        info.set("toolCalls",j::num(if live > calls { live } else { calls }));
        if j::truth(cfg,"rpc") { cfg.set("answer",info); }
        else { println!("{}",j::dump(&info)); }
    }
}

fn reply_message(cfg: &Json, content: Json, notes: String, steps: String) -> Json {
    let msg = j::message("assistant",content);
    j::put(&msg,"model",j::text(cfg,"model"));
    j::put(&msg,"provider",j::text(cfg,"provider"));
    msg.set("timestamp",j::num(std::time::unix_ms()));
    if notes != "" { j::put(&msg,"notes",notes); }
    // Without its tool calls the next turn would take the reply for a claim about work that never ran.
    if steps != "" { j::put(&msg,"steps",steps); }
    msg
}

// What passed between the user and the model inside one run, in order: messages sent meanwhile, and answers it went on from.
fn keep_delivered(cfg: &Json, fitted: &Json) {
    let list = j::field(cfg,"delivered");
    let mut i: usize = 0;
    while list.is_array() && i < list.len() {
        let row = j::item(&list,i);
        let text = j::text(&row,"text");
        if j::text(&row,"role") == "assistant" {
            fitted.push(reply_message(cfg,j::single(j::block(text)),j::text(&row,"notes"),work_log(&row,step_room(cfg))));
        } else if text.trim_c() != "" { fitted.push(j::message("user",images::user_content_blocks(text))); }
        i = i + 1;
    }
    cfg.set("delivered",j::arr());
}

fn log_text(cfg: &Json, key: String, text: String) {
    let row = j::obj();
    j::put(&row,key,text);
    store::log_step(cfg,&row);
}

// The model took a message in the middle of a run.
pub fn log_message(cfg: &Json, text: String) { log_text(cfg,"user",text); }

// A tool call that starts and one that ended: what it did, and for a finished one its line of the work log.
pub fn log_call(cfg: &Json, root: &Json, id: String, name: String, did: String, line: String) {
    let row = j::obj();
    j::put(&row,if line == "" { "start" } else { "end" },id);
    if line == "" { j::put(&row,"did",format!("- {}: {}",name,did.trim_c().replace("\n","\n  "))); }
    else {
        j::put(&row,"line",line);
        if name == "todo" { row.set("todos",j::field(root,"todos")); }
    }
    store::log_step(cfg,&row);
}

// A turn that a crash, a restart or a power cut ended was never saved. Its log holds the finished steps, so the conversation
// goes on from there, as after a stopped turn. Returns the number of tool calls it knew of. Nothing is run again.
pub fn recover(cfg: &Json, root: &Json) -> i64 {
    // When another Gauss holds the lock, the next turn looks again.
    if !store::has_steps(cfg) || !store::acquire_turn_lock(cfg) { return -1; }
    let calls = if store::behind(cfg) { catch_up(cfg,root) } else { -1 };
    store::release_turn_lock(cfg);
    calls
}

// What the file holds counts, not what was read when Gauss started: another Gauss may have gone on with the conversation, or
// brought its cut-off turn back. The caller holds the turn lock and knows that this Gauss is behind.
pub fn catch_up(cfg: &Json, root: &Json) -> i64 {
    store::note_saved(cfg);
    let now = store::load(j::text(cfg,"session"));
    let mut keys = "messages todos turn usage sessionUsage codexCacheKey".split(" ");
    let mut k: usize = 0;
    while k < keys.len() {
        if now.has(keys[k].clone()) { root.set(keys[k].clone(),j::field(&now,keys[k].clone())); } else { root.remove(keys[k].clone()); }
        k = k + 1;
    }
    if !store::has_steps(cfg) { return -1; }
    let calls = recover_steps(cfg,root);
    store::end_steps(cfg);
    calls
}

fn recover_steps(cfg: &Json, root: &Json) -> i64 {
    let rows = store::left_steps(cfg,root);
    if rows.len() == 0 { return -1; }
    forget_partial(cfg);
    let done = j::arr();
    let mut running = j::arr();
    let mut said = String::new();
    let mut calls: i64 = 0;
    let mut i: usize = 0;
    while i < rows.len() {
        let row = j::item(&rows,i);
        i = i + 1;
        if row.has("said") { said = joined(said,j::text(&row,"said")); }
        if row.has("user") {
            j::put(&row,"role","user");
            j::put(&row,"text",j::text(&row,"user"));
            done.push(row);
        } else if row.has("answer") {
            done.push(j::field(&row,"answer"));
            forget_partial(cfg);
            running = j::arr();
            said = "";
        } else if row.has("start") {
            running.push(row);
            calls = calls + 1;
        } else if row.has("end") {
            let rest = j::arr();
            let mut n: usize = 0;
            while n < running.len() {
                if j::text(&j::item(&running,n),"start") != j::text(&row,"end") { rest.push(j::item(&running,n)); }
                n = n + 1;
            }
            running = rest;
            agy::keep_work(cfg,j::text(&row,"line"));
            if row.get("todos").is_array() { root.set("todos",j::field(&row,"todos")); }
        }
    }
    i = 0;
    while i < running.len() {
        agy::keep_work(cfg,format!("{}\n  => no result: it was still running. Check what it left behind.",j::text(&j::item(&running,i),"did")));
        i = i + 1;
    }
    cfg.set("delivered",done);
    let fitted = j::field(root,"messages");
    keep_delivered(cfg,&fitted);
    keep_partial(cfg,&fitted,said,"cut off, because Gauss or the computer stopped,",16000);
    root.set("messages",fitted);
    store::save(j::text(cfg,"session"),root);
    store::note_saved(cfg);
    calls
}

pub fn recovered_note(calls: i64) -> String {
    format!("The last turn was cut off. Its finished steps are kept ({} tool call{}). Nothing was run again; send a message to go on.",calls,if calls == 1 { "" } else { "s" })
}

fn inject_steering(cfg: &Json, fitted: &Json) -> bool {
    let queued = tui_chrome::pop_steering(cfg);
    if queued.len() == 0 { return false; }
    let mut i: usize = 0;
    while i < queued.len() {
        let text = queued[i].clone();
        ui_transcript::emit_user(cfg,text.clone());
        fitted.push(j::message("user",images::user_content_blocks(text)));
        i = i + 1;
    }
    true
}

// A claude-code or agy run is many model steps in one call. What the model says before another tool call is progress, not
// the answer: it stays off the screen, and the history keeps it as a note, because it is all the next turn has of the work.
// "answer" holds what it said since its last tool call, "listed" what it said before updating the list in that same step,
// "last" what it said before its last tool call, "closing" its words at the end of a finished list, "reply" its reply to a
// message sent meanwhile, which is on screen already, and "notes" everything older.
fn joined(first: String, second: String) -> String {
    if first == "" { return second; }
    if second == "" { return first; }
    format!("{}\n\n{}",first,second)
}

fn add_note(state: &Json, key: String) {
    j::put(state,"notes",joined(j::text(state,"notes"),j::text(state,key.clone())));
    j::put(state,key,"");
}

fn list_done(root: &Json) -> bool { tools::open_count(&j::field(root,"todos")) == 0 }

// Has an update finished the list since the words that stood before it? Claude Code repeats each result in its own stream, so
// that one is in order with the words. The list itself may be newer than the event being read.
fn closed(root: &Json, state: &Json) -> bool {
    if state.has("list_open") { return j::truth(state,"list_closed"); }
    list_done(root)
}

pub fn list_result(state: &Json, content: &Json) {
    let list = std::json::parse(if content.is_array() { j::plain(content) } else { content.as_str() });
    if list.is_err() { return; }
    let tasks: Json = list.unwrap();
    // A whole list, or what a change to it answers: the count of open tasks.
    if !tasks.is_array() && !tasks.has("open") { return; }
    let open = if tasks.is_array() { tools::open_count(&tasks) } else { j::int(&tasks,"open") };
    if open == 0 && j::int(state,"list_open") > 0 { state.set("list_closed",j::flag(true)); }
    state.set("list_open",j::num(open));
}

// Words before a list update end the work only if that update finished the list. It has run by the time of the next step.
fn look_at_list(root: &Json, state: &Json) {
    if j::truth(state,"last_listed") && closed(root,state) {
        add_note(state,"closing");
        j::put(state,"closing",j::text(state,"last"));
        j::put(state,"last","");
    }
    state.set("last_listed",j::flag(false));
}

pub fn step_begins(cfg: &Json, root: &Json, state: &Json, tool: String) {
    look_at_list(root,state);
    let said = j::text(state,"answer").trim_c();
    if said != "" { log_text(cfg,"said",said.clone()); }
    if said != "" && j::truth(cfg,"reply_due") {
        // The first words after a message from the user are the reply to it.
        cfg.set("reply_due",j::flag(false));
        add_note(state,"last");
        add_note(state,"listed");
        add_note(state,"reply");
        j::put(state,"reply",said.clone());
        j::put(state,"answer","");
        j::put(state,"fresh","");
        ui_transcript::emit_assistant(cfg,&j::single(j::block(said.clone())));
        display(cfg,said);
        return;
    }
    let text = joined(j::text(state,"listed"),said);
    if text == "" { return; }
    j::put(state,"answer","");
    // Updating the list is not a step of the work: the answer often stands before it, with only "Done." after.
    if tool == "todo" {
        if j::text(state,"listed") == "" { state.set("list_closed",j::flag(false)); }
        j::put(state,"listed",text);
        return;
    }
    add_note(state,"last");
    state.set("last_listed",j::flag(j::text(state,"listed") != ""));
    j::put(state,"listed","");
    j::put(state,"last",text);
}

// The answer of a finished run. "unshown" is the part of it that is not on screen yet.
pub fn run_answer(cfg: &Json, root: &Json, state: &Json) -> String {
    cfg.set("reply_due",j::flag(false));
    look_at_list(root,state);
    let mut said = joined(j::text(state,"listed"),j::text(state,"answer").trim_c());
    j::put(state,"listed","");
    j::put(state,"answer","");
    let mut from = "last closing reply".split(" ");
    let mut i: usize = 0;
    while said == "" && i < from.len() {
        said = j::text(state,from[i].clone());
        j::put(state,from[i].clone(),"");
        i = i + 1;
    }
    let shown = i == 3;
    if !shown && said.len() < 160 {
        // A full report or the end of the list, one more check, then "All good.": the report is the answer.
        let last = j::text(state,"last");
        if last.len() >= 400 {
            said = joined(last,said);
            j::put(state,"last","");
        }
        said = joined(j::text(state,"closing"),said);
        j::put(state,"closing","");
    }
    add_note(state,"reply");
    add_note(state,"closing");
    add_note(state,"last");
    j::put(cfg,"unshown",if shown { String::new() } else { said.clone() });
    j::put(cfg,"notes",store::tail_preview(j::text(state,"notes"),8000));
    j::put(state,"notes","");
    said
}

// The run answered and goes on with the next message. Returns the finished answer for the history.
pub fn answer_and_go_on(cfg: &Json, root: &Json, state: &Json) -> Json {
    let row = j::obj();
    let said = run_answer(cfg,root,state);
    if said == "" { return row; }
    let fresh = j::text(cfg,"unshown");
    if fresh != "" {
        display(cfg,fresh.clone());
        ui_transcript::emit_assistant(cfg,&j::single(j::block(fresh)));
    }
    j::put(&row,"role","assistant");
    j::put(&row,"text",said);
    j::put(&row,"notes",j::text(cfg,"notes"));
    row.set("work",j::field(cfg,"work"));
    row.set("work_dropped",j::num(j::int(cfg,"work_dropped")));
    let step = j::obj();
    step.set("answer",j::copy(&row));
    store::log_step(cfg,&step);
    forget_partial(cfg);
    j::put(state,"said","");
    j::put(state,"fresh","");
    row
}

// The model takes a message. What it said until now answers the one before, unless it was only progress.
pub fn answer_before(cfg: &Json, root: &Json, state: &Json) -> Json {
    look_at_list(root,state);
    if j::text(state,"answer").trim_c() == "" {
        if j::text(state,"listed") != "" && !closed(root,state) {
            add_note(state,"last");
            j::put(state,"last",j::text(state,"listed"));
            j::put(state,"listed","");
        }
        if j::text(state,"listed") == "" {
            if j::text(state,"closing") == "" && j::text(state,"reply") == "" { return j::obj(); }
            add_note(state,"last");
        }
    }
    answer_and_go_on(cfg,root,state)
}

pub fn show_answer(cfg: &Json) {
    if !j::truth(cfg,"json") && j::text(cfg,"unshown") != "" { display(cfg,j::text(cfg,"unshown")); }
}

// The reply for the transcript UltraTerm reads, without the words that are in it already.
fn unpublished(cfg: &Json, blocks: &Json) -> Json {
    if !cfg.has("unshown") { return j::copy(blocks); }
    let out = j::arr();
    if j::text(cfg,"unshown") != "" { out.push(j::block(j::text(cfg,"unshown"))); }
    let mut i: usize = 0;
    while i < blocks.len() {
        if j::text(&j::item(blocks,i),"type") != "text" { out.push(j::item(blocks,i)); }
        i = i + 1;
    }
    out
}

// Nothing followed that answer after all, so it is the answer of the run.
pub fn take_back(cfg: &Json, row: &Json) -> String {
    j::put(cfg,"notes",j::text(row,"notes"));
    cfg.set("work",j::field(row,"work"));
    cfg.set("work_dropped",j::num(j::int(row,"work_dropped")));
    j::put(cfg,"unshown","");
    j::text(row,"text")
}

// The messages as the model reads them: progress notes come before the answer they led to, the tool calls of that run before
// the user's next words. A message of its own would read as if the user had sent it.
pub fn with_notes(msgs: &Json) -> Json {
    let out = j::arr();
    let mut log = String::new();
    let mut i: usize = 0;
    while i < msgs.len() {
        let m = j::copy(&j::item(msgs,i));
        i = i + 1;
        let notes = j::text(&m,"notes");
        let steps = j::text(&m,"steps");
        // Mark the group only in model input. The transcript keeps the user's
        // actual words, and repeated compaction cannot stack the preamble.
        let prior = j::truth(&m,"earlier") && (i == 1 || !j::truth(&j::item(msgs,i - 2),"earlier"));
        let before = if prior { String::from("[Earlier requests; intervening work omitted. Check progress before repeating anything.]\n") }
            else if notes != "" { format!("{}\n\n",notes) } else if j::text(&m,"role") == "user" { log.clone() } else { String::new() };
        if before != "" {
            let content = j::single(j::block(before));
            let blocks = j::blocks(&m);
            let mut n: usize = 0;
            while n < blocks.len() { content.push(j::item(&blocks,n)); n = n + 1; }
            m.set("content",content);
        }
        if j::text(&m,"role") == "user" { log = ""; }
        m.remove("notes");
        m.remove("steps");
        out.push(m);
        if steps != "" { log = format!("[finished run] Gauss ran these tool calls for the reply above, in the order they finished:{}\n\nNext message:\n",steps); }
    }
    out
}

fn step_room(cfg: &Json) -> usize {
    let part = core::window(j::int(cfg,"context")) / 8;
    (if part < 6000 { part } else { 6000 }) as usize
}

// The newest finished tool calls of a claude-code or agy run that fit the room, oldest first.
fn work_log(cfg: &Json, room: usize) -> String { work_log_with(cfg,room,false) }

// How many of the newest lines fit the room.
fn fitting(work: &Json, room: usize) -> usize {
    let mut size: usize = 0;
    let mut i = work.len();
    while i > 0 {
        let line = j::item(work,i - 1).as_str();
        if size + line.len() > room { break; }
        size = size + line.len() + 1;
        i = i - 1;
    }
    work.len() - i
}

// With `keep`, calls that are left out go into a file, and those that may have changed something are named here.
fn work_log_with(cfg: &Json, room: usize, keep: bool) -> String {
    let work = j::field(cfg,"work");
    if work.len() == 0 { return ""; }
    let mut log = String::new();
    let mut i = work.len() - fitting(&work,room);
    let left_out = (i as i64) + j::int(cfg,"work_dropped");
    let mut lead = if left_out > 0 { format!(" {} earlier calls are left out.",left_out) } else { String::new() };
    if keep && left_out > 0 {
        let (file,lines) = store::keep_steps(cfg);
        if file != "" { lead.push_str(format!(" Every call is in {}, one JSON object a line.",file)); }
        // The file has all of them; without one the newest 64 calls are known.
        let whole = lines.len() as i64 >= left_out;
        let from = if whole { lines } else { work.clone() };
        lead.push_str(changed_index(&from,if whole { left_out as usize } else { i }));
    }
    while i < work.len() { log = if log == "" { j::item(&work,i).as_str() } else { format!("{}\n{}",log,j::item(&work,i).as_str()) }; i = i + 1; }
    format!("{}\n{}",lead,log)
}

// Whether a shell command may have changed something. It only picks what a list names, so a doubtful one counts.
fn may_change(cmd: String) -> bool {
    let c = format!(" {} ",cmd.replace("\n"," ; ").replace("(","( ").replace("2>&1","").replace("2>/dev/null","").replace(">/dev/null",""));
    let signs = " > | >> |>>| >\"| rm | mv | cp | mkdir | touch | ln | tee | chmod | chown | kill | pkill | patch | truncate | rsync | sed -i| perl -i| perl -pi|git add|git commit|git push|git merge|git rebase|git reset|git checkout|git switch|git restore|git stash|git apply|git am |git tag|git cherry-pick|git revert|git clean|git worktree|git rm|git mv| install| uninstall|deploy|publish|release|migrate| upload| -X POST| -X PUT| -X DELETE| -X PATCH|write_text|writeFile|fs::write|write_atomic|unlink|INSERT |UPDATE |DELETE ".split("|");
    let mut i: usize = 0;
    while i < signs.len() { if c.contains(signs[i].clone()) { return true; } i = i + 1; }
    false
}

// One short line for each of the first `count` calls that may have changed something; of many, the newest.
fn changed_index(lines: &Json, count: usize) -> String {
    let mut list = String::new();
    let mut more: i64 = 0;
    let mut i = if count < lines.len() { count } else { lines.len() };
    while i > 0 {
        i = i - 1;
        let line = j::item(lines,i).as_str();
        if !line.starts_with("- bash: ") { continue; }
        let cmd = line.slice(8,line.len()).split("\n  => ")[0].clone();
        if !may_change(cmd.clone()) { continue; }
        if list.len() > 4000 { more = more + 1; continue; }
        let flat = cmd.replace("\n  "," ; ");
        let short = store::preview(flat.clone(),140);
        list = format!("\n- {}{}{}",short,if short.len() < flat.len() { "..." } else { "" },list);
    }
    if list == "" { return ""; }
    format!(" Those of them that may have changed something{}:{}\nThe newest calls:",if more > 0 { format!(", without {} older ones",more) } else { String::new() },list)
}

fn forget_partial(cfg: &Json) {
    j::put(cfg,"partial","");
    j::put(cfg,"notes","");
    cfg.remove("unshown");
    cfg.set("work",j::arr());
    cfg.set("work_dropped",j::num(0));
}

// A claude-code or agy run is one long model call with its tools inside. When it is stopped or fails, the conversation keeps
// what it said and its newest tool calls; otherwise the next message meets a model that knows nothing of the work.
fn keep_partial(cfg: &Json, fitted: &Json, text: String, why: String, most: i64) {
    let said = text.trim_c();
    // A small context window must still hold both parts and the next message.
    let half = core::window(j::int(cfg,"context")) / 2;
    let room = (if half < most { half } else { most }) as usize;
    if said != "" {
        let msg = j::message("assistant",j::single(j::block(store::tail_preview(said,room))));
        msg.set("interrupted",j::flag(true));
        j::put(&msg,"model",j::text(cfg,"model"));
        j::put(&msg,"provider",j::text(cfg,"provider"));
        msg.set("timestamp",j::num(std::time::unix_ms()));
        fitted.push(msg);
    }
    let log = work_log_with(cfg,room,true);
    if log != "" {
        // The error itself stays out: a provider message can quote a credential, and this goes back to the model.
        let note = format!("[interrupted turn] The run above was {} before it finished. Its tool calls did run, in the order they finished:{}",why,log);
        let msg = j::message("user",j::single(j::block(note)));
        msg.set("interrupted",j::flag(true));
        fitted.push(msg);
    }
    forget_partial(cfg);
}

fn finalize_turn(cfg: &Json, root: &Json, path: String, msgs: Json, state: String, err_msg: String) {
    // What a signal cut off is no failure of its own.
    if signals::pending() && state == "error" { finalize_turn(cfg,root,path,msgs,"aborted",""); return; }
    root.set("messages",msgs);
    if cfg.get("ui").is_object() { root.set("sessionUsage",j::field(cfg,"ui")); }
    store::save(path,root);
    store::note_saved(cfg);
    store::end_steps(cfg);
    j::put(cfg,"abort_reason",if state == "aborted" { why_stopped(cfg) } else { String::new() });
    store::write_meta_state(cfg,root,state,err_msg.clone());
    store::release_turn_lock(cfg);
    tui_chrome::end_turn_steering(cfg);
    if !j::truth(cfg,"tui") && err_msg != "" {
        // It ends here, not in usap::shutdown.
        usap::discard_temp(cfg);
        fail(err_msg);
    }
}

fn why_stopped(cfg: &Json) -> String {
    if signals::pending() { return format!("stopped by {}",signals::name()); }
    if tui_chrome::steer_cancelled(cfg) { return "stopped by the user"; }
    if j::env("GAUSS_WORKER") == "1" { "stopped by the parent, or the parent ended" } else { "stopped by the user" }
}

// Workers go on when a turn is stopped, and may finish between two turns.
fn worker_news(cfg: &Json, msgs: &Json) {
    let open = usap::open_runs(cfg,"news");
    if open == "" { return; }
    let news = j::message("user",j::single(j::block(format!("[workers] {}. usap_hub has their results.",open))));
    news.set("interrupted",j::flag(true));
    msgs.push(news);
}

// The workers to remind the model of before the turn ends. A run on its own takes them along when it ends; at the terminal their
// results would wait unread. Each reminder is a request: where the conversation goes on, every run gets one while it works and
// one when it has finished; a run on its own up to three while its workers work.
fn workers_open(cfg: &Json, told: i64) -> String {
    if j::truth(cfg,"tui") || j::truth(cfg,"rpc") { return usap::open_runs(cfg,"guard"); }
    let open = usap::open_runs(cfg,"");
    if told == 0 || (told < 3 && open.contains("still runs")) { open } else { "" }
}

#[test]
fn calls_left_out_of_an_interrupted_turn_are_kept_and_named() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-kept-steps-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let cfg = j::obj();
    j::put(&cfg,"session",std::path::join(dir.clone(),"transcript.json"));
    let root = j::parse_json("{\"messages\":[],\"turn\":0}");
    store::begin_steps(&cfg,&root);
    forget_partial(&cfg);
    let mut n: i64 = 0;
    while n < 80 {
        let cmd = if n == 3 { String::from("git commit -am 'first part'") } else { format!("cat file-{}",n) };
        let line = agy::work_line("bash",cmd,"x".repeat(200),false);
        log_call(&cfg,&root,format!("c{}",n),"bash","",line.clone());
        agy::keep_work(&cfg,line);
        n = n + 1;
    }
    let msgs = j::arr();
    keep_partial(&cfg,&msgs,"half done","stopped",4000);
    let note = j::plain(&j::blocks(&j::item(&msgs,1)));
    assert!(note.contains("earlier calls are left out"));
    // The commit was the fourth call: the list in memory had lost it, the file has not.
    assert!(note.contains("\n- git commit -am 'first part'\n"));
    assert!(!note.contains("\n- cat file-1\n"));
    assert!(note.contains("cat file-79"));
    store::end_steps(&cfg);
    let file = note.split("Every call is in ")[1].split(",")[0].clone();
    assert!(std::fs::read_to_string(file).unwrap().contains("cat file-0"));
    for cmd in "echo a > b|sed -i s/a/b/ f|rm -rf x|git push|cd a && mkdir b".split("|").iter() { assert!(may_change(cmd.clone())); }
    for cmd in "ls -la 2>/dev/null|grep -n rm_all f|git status|make test 2>&1".split("|").iter() { assert!(!may_change(cmd.clone())); }
    let _ = std::fs::remove_dir_all(dir);
}

// For the parent of a worker that failed or was halted: what it cost, its last words, and whether the provider is out.
fn tell_parent(cfg: &Json, usage: &Json, said: String) {
    if j::env("GAUSS_WORKER") != "1" || !j::truth(cfg,"json") || j::truth(cfg,"rpc") { return; }
    let info = j::parse_json("{\"workerFailed\":true}");
    report_worker_progress(cfg,"",true);
    j::put(&info,"verdict",j::text(cfg,"verdict"));
    if j::int(cfg,"out_until") > 0 { info.set("until",j::num(j::int(cfg,"out_until"))); }
    info.set("usage",j::copy(usage));
    let trimmed = said.trim_c();
    if trimmed != "" { j::put(&info,"said",store::tail_preview(trimmed,2000)); }
    println!("{}",j::dump(&info));
}

pub fn run_prompt(cfg: &Json, root: &Json, prompt: String) {
    let checkpoint = j::field(cfg,"checkpoint");
    let resume = checkpoint.is_object();
    cfg.remove("checkpoint");
    if !resume && !store::acquire_turn_lock(cfg) {
        let busy_msg = "session is already running in another Gauss process";
        if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,busy_msg,"error"); return; }
        fail(busy_msg);
    }
    let path = j::text(cfg,"session");
    j::put(cfg,"last_error","");
    j::put(cfg,"verdict","");
    let behind = store::behind(cfg);
    let was = if behind { j::dump(root) } else { String::new() };
    let kept = if behind { catch_up(cfg,root) } else { -1 };
    let mut msgs = j::field(root,"messages");
    if was != "" && was != j::dump(root) {
        cfg.set("ui",store::saved_usage(root));
        cfg.set("live_todos",j::field(root,"todos"));
        ui_transcript::refresh(cfg,&msgs);
        if j::truth(cfg,"tui") {
            tui_chrome::render_note(cfg,if kept >= 0 { recovered_note(kept) } else { format!("Another Gauss went on with this conversation. It has {} messages now.",msgs.len()) },"warning");
        }
    }
    cfg.set("delivered",j::arr());
    if j::text(cfg,"provider") == "openai-codex" { codex_auth::cache_key(cfg,root); }
    cfg.set("moves",j::num(0));
    cfg.remove("bridge_reconnected");
    cfg.set("auth_retried",j::flag(false));
    cfg.set("requests",j::num(0));
    cfg.set("live_turns",j::num(0));
    cfg.set("tool_calls",j::num(0));
    cfg.set("live_tool_calls",j::num(0));
    cfg.remove("turns_used");
    cfg.remove("last_bash_sig");
    cfg.set("last_bash_rep",j::num(0));
    cfg.set("empty_retries",j::num(0));
    cfg.remove("reasoning_content");
    report_worker_progress(cfg,"starting",true);
    if !resume {
        let user_blocks = images::user_content_blocks(prompt.clone());
        worker_news(cfg,&msgs);
        let asked = j::message("user",user_blocks);
        images::begin_turn(images::count(&asked) as i64);
        msgs.push(asked);
        ui_transcript::emit_user(cfg,prompt);
    } else {
        cfg.set("tool_calls",j::field(&checkpoint,"tool_calls"));
        cfg.set("requests",j::field(&checkpoint,"requests"));
    }
    tui_chrome::begin_turn_steering(cfg);
    store::write_meta(cfg,root,"running");
    let usage = if resume { j::field(root,"usage") } else { j::obj() };
    if resume { cfg.set("started",j::field(&checkpoint,"started")); }
    run_steps(cfg,root,msgs,usage,path,checkpoint);
}

fn remind_todos(cfg: &Json, root: &Json, fitted: &Json, more: bool) -> bool {
    // Reminders of unfinished tasks persist across turns in a session so an unchanged held list does not re-nag every turn.
    let open_tasks = tools::unfinished_tasks(&j::field(root,"todos"));
    if open_tasks.len() == 0 {
        j::put(cfg,"fg_reminded","");
        cfg.set("fg_pushes",j::num(0));
    } else {
        let listed = j::dump(&open_tasks);
        let key = tools::guard_key(&open_tasks);
        if key != j::text(cfg,"fg_reminded") {
            j::put(cfg,"fg_reminded",key);
            cfg.set("fg_pushes",j::num(0));
        }
        let pushes = j::int(cfg,"fg_pushes");
        if pushes < 3 && guard(open_tasks.len() as i64,if more { 1 } else { 0 }) {
            cfg.set("fg_pushes",j::num(pushes + 1));
            let reminder = format!("[finish guard] You have open todos. Complete them and mark them done, or clear them if no longer applicable: {}",listed);
            fitted.push(j::message("user",j::single(j::block(reminder))));
            return true;
        }
    }
    false
}

fn handle_go_on(cfg: &Json, fitted: &Json) -> bool {
    if !j::truth(cfg,"go_on") || tui_chrome::steer_cancelled(cfg) {
        cfg.remove("go_on");
        return false;
    }
    cfg.remove("go_on");
    let from = if j::text(cfg,"go_from") != "" { j::text(cfg,"go_from") } else { "another login" };
    cfg.remove("go_from");
    let hint = j::text(cfg,"go_hint");
    cfg.remove("go_hint");
    keep_partial(cfg,fitted,j::text(cfg,"partial"),"stopped by the provider",48000);
    let go_text = if hint != "" { format!("[same turn, {}] {}",from,hint) } else { format!("[same turn, {}] Go on with the work from where that run stopped. Check what its last call left behind and repeat nothing that is done.",from) };
    let go = j::message("user",j::single(j::block(go_text)));
    go.set("interrupted",j::flag(true));
    fitted.push(go);
    let _ = inject_steering(cfg,fitted);
    true
}

fn step_base(cfg: &Json, fallback: usize) -> usize {
    if cfg.has("overflow_base") {
        let b = j::int(cfg,"overflow_base") as usize;
        cfg.remove("overflow_base");
        return b;
    }
    fallback
}

fn recover_thinking_only(cfg: &Json, fitted: &Json, own_loop: bool, more: bool, trace: &mut Option<atif::Trace>, base: usize, usage: &Json) -> bool {
    if !j::truth(cfg,"thinking_only") || tui_chrome::steer_cancelled(cfg) {
        cfg.remove("thinking_only");
        cfg.remove("reasoning_content");
        return false;
    }
    cfg.remove("thinking_only");
    let retries = j::int(cfg,"empty_retries");
    if !more || retries >= 2 {
        cfg.remove("reasoning_content");
        let _ = stream::provider_error(cfg,"provider returned reasoning without a visible answer or tool call");
        return false;
    }
    if own_loop { tally(cfg,1,0); }
    cfg.set("empty_retries",j::num(retries + 1));
    let reply = reply_message(cfg,j::single(j::block("[thinking only]")),String::new(),String::new());
    if cfg.has("reasoning_content") {
        reply.set("reasoning_content",j::field(cfg,"reasoning_content"));
        cfg.remove("reasoning_content");
    }
    fitted.push(reply);
    fitted.push(j::message("user",j::single(j::block("[empty reply] You produced reasoning without a tool call or visible answer. Continue and finish the task."))));
    if let Some(t) = trace { atif::completed(t,cfg,fitted,base,usage); }
    true
}

fn run_steps(cfg: &Json, root: &Json, initial: Json, usage: Json, path: String, checkpoint: Json) {
    let mut msgs = initial;
    let mut trajectory = if cfg.has("atif") { Some(atif::begin(cfg,&msgs,&usage)) } else { None };
    let max = core::turn_cap(j::int(cfg,"max-turns"));
    let mut turn = j::int(&checkpoint,"turn");
    // What a reply said before the output limit cut it off, and how often it went on since.
    let mut earlier = String::new();
    let mut pieces: i64 = 0;
    let mut latest = String::new();
    let mut calls_home = j::int(&checkpoint,"calls_home");
    let own_loop = j::text(cfg,"provider") != "claude-code" && j::text(cfg,"provider") != "agy";
    while max == 0 || turn < max {
        if !usap::parent_alive() {
            tell_parent(cfg,&usage,latest);
            if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,msgs,"aborted","");
            return;
        }
        turn = turn + 1;
        let more = max == 0 || turn < max;
        tui_chrome::working(cfg,root,"thinking");
        if tui_chrome::steer_cancelled(cfg) {
            ui_transcript::emit_end(cfg,"aborted","");
            if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,msgs,"aborted","");
            return;
        }
        if let Some(trace) = &mut trajectory { atif::pending(trace,&msgs); }
        let request_msgs = compress::fit_context(cfg,&msgs,false);
        root.set("messages",j::copy(&request_msgs));
        store::save(path.clone(),root);
        store::begin_steps(cfg,root);
        store::write_meta(cfg,root,"running");
        let serial = j::int(root,"turn") + 1;
        forget_partial(cfg);
        // External providers can run tools inside this step, before complete returns.
        cfg.set("live_turns",j::num(turn));
        let blocks = stream::complete(cfg,root,&with_notes(&request_msgs),&usage,serial);
        let fitted = j::field(root,"messages");
        keep_delivered(cfg,&fitted);
        if blocks.len() == 0 && handle_go_on(cfg,&fitted) { msgs = fitted; turn = turn - 1; continue; }
        let atif_base = step_base(cfg,request_msgs.len());
        if blocks.len() == 0 && recover_thinking_only(cfg,&fitted,own_loop,more,&mut trajectory,atif_base,&usage) { msgs = fitted; continue; }
        if own_loop { tally(cfg,1,0); }
        if blocks.len() == 0 && j::truth(cfg,"turns_used") {
            keep_partial(cfg,&fitted,j::text(cfg,"partial"),"stopped at the turn limit",16000);
            msgs = fitted;
            break;
        }
        if blocks.len() == 0 {
            let err = j::text(cfg,"last_error");
            let cancelled = tui_chrome::steer_cancelled(cfg);
            let partial = j::text(cfg,"partial");
            let report = if partial.trim_c() != "" { partial.clone() } else { latest.clone() };
            if cancelled { ui_transcript::emit_end(cfg,"aborted",""); }
            let state = if cancelled { "aborted" } else { "error" };
            keep_partial(cfg,&fitted,partial,if cancelled { "stopped" } else { "ended by an error" },16000);
            if !cancelled { tell_parent(cfg,&usage,report); }
            if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,fitted,state,if cancelled { "" } else { err });
            return;
        }
        if cfg.get("ui").is_object() { root.set("sessionUsage",j::field(cfg,"ui")); }
        let calls = j::arr();
        let mut n: usize = 0;
        while n < blocks.len() {
            let part = j::item(&blocks,n);
            if j::text(&part,"type") == "tool_use" { calls.push(part); }
            n = n + 1;
        }
        let text = j::plain(&blocks);
        if text.trim_c() != "" { latest = text.clone(); j::put(cfg,"progress_said",store::tail_preview(text.trim_c(),600)); }
        if tui_chrome::steer_cancelled(cfg) {
            ui_transcript::emit_end(cfg,"aborted","");
            if cfg.has("reasoning_content") { cfg.remove("reasoning_content"); }
            keep_partial(cfg,&fitted,text.clone(),"stopped",16000);
            if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,fitted,"aborted","");
            answer(cfg,text,&usage,turn,"cancelled");
            return;
        }
        ui_transcript::emit_assistant(cfg,&unpublished(cfg,&blocks));
        let reply = reply_message(cfg,blocks,j::text(cfg,"notes"),if calls.len() == 0 { work_log(cfg,step_room(cfg)) } else { String::new() });
        if cfg.has("reasoning_content") {
            reply.set("reasoning_content",j::field(cfg,"reasoning_content"));
            cfg.remove("reasoning_content");
        }
        fitted.push(reply);
        root.set("turn",j::num(serial));
        root.set("usage",j::copy(&usage));
        let limit = j::truth(cfg,"at_limit");
        cfg.remove("at_limit");
        let exhausted = j::truth(cfg,"turns_used");
        if !exhausted && calls.len() > 0 {
            tally(cfg,0,calls.len() as i64);
            earlier = "";
            pieces = 0;
            if !usap::parent_alive() {
                tell_parent(cfg,&usage,latest);
                if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,fitted,"aborted","");
                return;
            }
            tui_chrome::working(cfg,root,"running");
            if text.trim_c() != "" { log_text(cfg,"said",text.clone()); }
            tools::execute(root,&calls,&fitted,cfg,serial);
            cfg.remove("bad_calls");
        }
        cfg.set("empty_retries",j::num(0));
        if let Some(trace) = &mut trajectory { atif::completed(trace,cfg,&fitted,atif_base,&usage); }
        if exhausted { msgs = fitted; break; }
        if calls.len() > 0 {
            if own_loop && j::env("GAUSS_WORKER") == "1" && j::truth(cfg,"turns-given") && max >= 4 {
                let rem = max - turn;
                if rem == 3 {
                    fitted.push(j::message("user",j::single(j::block(format!("[turn budget] 3 turns remaining ({}/{} used). Wrap up final checks and reserve your last turn for a concise final summary.",turn,max)))));
                } else if rem == 1 {
                    fitted.push(j::message("user",j::single(j::block(format!("[turn budget] Final turn ({}/{} used). Stop calling tools and return your concise final summary now.",turn,max)))));
                }
            }
            if tui_chrome::steer_cancelled(cfg) {
                ui_transcript::emit_end(cfg,"aborted","");
                if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,fitted,"aborted","");
                answer(cfg,text,&usage,turn,"cancelled");
                return;
            }
            // Without a step left to answer it, a new message stays in line and starts the next turn.
            if more { let _ = inject_steering(cfg,&fitted); }
            // The whole tool batch is durable before exec. There is no live provider stream
            // or command here, and continuation consumes neither a user message nor a turn.
            if own_loop && more && reload::requested(cfg) && !reload::busy(cfg) && !tui_chrome::steer_cancelled(cfg) {
                reload::between_steps(cfg,root,&fitted,&usage,turn,calls_home);
            }
        } else {
            if more && inject_steering(cfg,&fitted) {
                earlier = "";
                pieces = 0;
                root.set("messages",fitted.clone());
                store::save(path.clone(),root);
                store::write_meta(cfg,root,"running");
                msgs = fitted;
                continue;
            }
            let said = format!("{}{}",earlier,text);
            if limit && more && pieces < 3 {
                earlier = said;
                pieces = pieces + 1;
                fitted.push(j::message("user",j::single(j::block("[output limit] Your reply was cut off there. Go on with the next character; repeat nothing."))));
                msgs = fitted;
                continue;
            }
            earlier = "";
            pieces = 0;
            if remind_todos(cfg,root,&fitted,more) { msgs = fitted; continue; }
            let open = if more { workers_open(cfg,calls_home) } else { String::new() };
            if open != "" {
                calls_home = calls_home + 1;
                let heading = if open.contains("not read yet") { "Worker results" } else { "Your workers are not finished with" };
                fitted.push(j::message("user",j::single(j::block(format!("[finish guard] {}: {}. Use usap_hub status for unread results and wait for running workers (or cancel unneeded runs). Use their reports before answering.",heading,open)))));
            } else {
                ui_transcript::emit_end(cfg,"stop","");
                if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,fitted,"idle","");
                answer(cfg,said,&usage,turn,if limit { "max_tokens" } else { "end_turn" });
                if limit { note_cut(cfg); }
                return;
            }
        }
        msgs = fitted;
    }
    cfg.set("turn_limit",j::flag(true));
    ui_transcript::emit_end(cfg,"error","Turn limit reached.");
    if let Some(trace) = &mut trajectory { atif::finish(trace,cfg); }
            finalize_turn(cfg,root,path,msgs,"max_turns","");
    answer(cfg,latest,&usage,turn,"max_turns");
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,"Turn limit reached.","warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln("gauss: turn limit reached"); }
}

fn note_cut(cfg: &Json) {
    let note = "The reply was cut off at the output limit of the model.";
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,note,"warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln(format!("gauss: {}",note)); }
}

pub fn display(cfg: &Json, text: String) {
    if !j::truth(cfg,"tui") { println!("{}",text); return; }
    tui_chrome::render_assistant(cfg,text);
}
