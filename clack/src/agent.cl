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

fn answer(cfg: &Json, text: String, usage: &Json, turn: i64, reason: String) {
    if j::truth(cfg,"json") {
        let info = j::obj();
        j::put(&info,"text",text);
        j::put(&info,"stopReason",reason);
        j::put(&info,"session",j::text(cfg,"session"));
        info.set("usage",j::copy(usage));
        info.set("turns",j::num(turn));
        if j::truth(cfg,"rpc") { cfg.set("answer",info); }
        else { println!("{}",j::dump(&info)); }
    }
}

fn persist_agy_consumed_steers(cfg: &Json, fitted: &Json) {
    if !cfg.get("agy_consumed_steers").is_array() { return; }
    let list = j::field(cfg,"agy_consumed_steers");
    let mut i: usize = 0;
    while i < list.len() {
        let txt = j::item(&list,i).as_str();
        if txt.trim() != "" {
            fitted.push(j::message("user",images::user_content_blocks(txt)));
        }
        i = i + 1;
    }
    cfg.set("agy_consumed_steers",j::arr());
}

fn inject_steering(cfg: &Json, fitted: &Json) -> bool {
    let queued = tui_chrome::pop_steering(cfg);
    if queued.len() == 0 { return false; }
    let mut i: usize = 0;
    while i < queued.len() {
        let text = queued[i].clone();
        let blocks = images::user_content_blocks(text.clone());
        if j::truth(cfg,"tui") {
            tui_chrome::render_user_blocks(cfg,text.clone(),&blocks);
        }
        ui_transcript::emit_user(cfg,text);
        fitted.push(j::message("user",blocks));
        i = i + 1;
    }
    true
}

fn finalize_turn(cfg: &Json, root: &Json, path: String, msgs: Json, state: String, err_msg: String) {
    root.set("messages",msgs);
    if cfg.get("ui").is_object() { root.set("sessionUsage",j::field(cfg,"ui")); }
    store::save(path,root);
    store::write_meta_state(cfg,root,state,err_msg.clone());
    store::release_turn_lock(cfg);
    tui_chrome::end_turn_steering(cfg);
    if !j::truth(cfg,"tui") && err_msg != "" {
        fail(err_msg);
    }
}

pub fn run_prompt(cfg: &Json, root: &Json, prompt: String) {
    if !store::acquire_turn_lock(cfg) {
        let busy_msg = "session is already running in another Gauss process";
        if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,busy_msg,"error"); return; }
        fail(busy_msg);
    }
    let path = j::text(cfg,"session");
    j::put(cfg,"last_error","");
    cfg.set("agy_consumed_steers",j::arr());
    let mut msgs = j::field(root,"messages");
    let user_blocks = images::user_content_blocks(prompt.clone());
    msgs.push(j::message("user",user_blocks));
    ui_transcript::emit_user(cfg,prompt);
    tui_chrome::begin_turn_steering(cfg);
    store::write_meta(cfg,root,"running");
    let usage = j::obj();
    let max = core::turns(j::int(cfg,"max-turns"));
    let mut turn: i64 = 0;
    while turn < max {
        if !usap::parent_alive() {
            finalize_turn(cfg,root,path,msgs,"aborted","");
            return;
        }
        turn = turn + 1;
        tui_chrome::working(cfg,root,"thinking");
        let request_msgs = compress::fit_context(cfg,&msgs,false);
        root.set("messages",j::copy(&request_msgs));
        store::save(path.clone(),root);
        store::write_meta(cfg,root,"running");
        let serial = j::int(root,"turn") + 1;
        let blocks = stream::complete(cfg,root,&request_msgs,&usage,serial);
        let fitted = j::field(root,"messages");
        persist_agy_consumed_steers(cfg,&fitted);
        if blocks.len() == 0 {
            let err = j::text(cfg,"last_error");
            let cancelled = tui_chrome::steer_cancelled(cfg);
            if cancelled { ui_transcript::emit_end(cfg,"aborted",""); }
            let state = if cancelled { "aborted" } else { "error" };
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
        if tui_chrome::steer_cancelled(cfg) {
            ui_transcript::emit_end(cfg,"aborted","");
            finalize_turn(cfg,root,path,fitted,"aborted","");
            answer(cfg,text,&usage,turn,"cancelled");
            return;
        }
        let stop_reason = if calls.len() > 0 { "tool_use" } else { "end_turn" };
        ui_transcript::emit_assistant(cfg,&blocks,stop_reason);
        let msg = j::message("assistant",blocks);
        j::put(&msg,"model",j::text(cfg,"model"));
        j::put(&msg,"provider",j::text(cfg,"provider"));
        msg.set("timestamp",j::num(std::time::unix_ms()));
        fitted.push(msg);
        root.set("turn",j::num(serial));
        root.set("usage",j::copy(&usage));
        if calls.len() > 0 {
            if !usap::parent_alive() {
                finalize_turn(cfg,root,path,fitted,"aborted","");
                return;
            }
            tui_chrome::working(cfg,root,"running");
            tools::execute(root,&calls,&fitted,cfg,serial);
            let _ = inject_steering(cfg,&fitted);
            if tui_chrome::steer_cancelled(cfg) {
                ui_transcript::emit_end(cfg,"aborted","");
                finalize_turn(cfg,root,path,fitted,"aborted","");
                answer(cfg,text,&usage,turn,"cancelled");
                return;
            }
        } else {
            if inject_steering(cfg,&fitted) {
                root.set("messages",fitted.clone());
                store::save(path.clone(),root);
                store::write_meta(cfg,root,"running");
                msgs = fitted;
                continue;
            }
            let tasks = j::field(root,"todos");
            if guard(tools::open_count(&tasks),max - turn) {
                let reminder = format!("[finish guard] You have open todos. Complete them and mark them done, or clear them if no longer applicable: {}",j::dump(&tasks));
                fitted.push(j::message("user",j::single(j::block(reminder))));
            } else {
                finalize_turn(cfg,root,path,fitted,"idle","");
                answer(cfg,text,&usage,turn,"end_turn");
                return;
            }
        }
        msgs = fitted;
    }
    cfg.set("turn_limit",j::flag(true));
    ui_transcript::emit_end(cfg,"max_turns","");
    finalize_turn(cfg,root,path,msgs,"max_turns","");
    answer(cfg,"",&usage,turn,"max_turns");
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,"Turn limit reached.","warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln("gauss: turn limit reached"); }
}

pub fn display(cfg: &Json, text: String) {
    if !j::truth(cfg,"tui") { println!("{}",text); return; }
    tui_chrome::render_assistant(cfg,text);
}
