pub fn fail(msg: String) {
    if tui::is_interactive() { std::io::eprint("\x1b[?25h"); std::term::raw_exit(); }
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

fn inject_steering(cfg: &Json, fitted: &Json) -> bool {
    let queued = tui_chrome::pop_steering(cfg);
    if queued.len() == 0 { return false; }
    let mut i: usize = 0;
    while i < queued.len() {
        let text = queued[i].clone();
        if j::truth(cfg,"tui") {
            tui_chrome::render_user_band(cfg,text.clone());
        }
        ui_transcript::emit_user(cfg,text.clone());
        fitted.push(j::message("user",j::single(j::block(text))));
        i = i + 1;
    }
    true
}

pub fn run_prompt(cfg: &Json, root: &Json, prompt: String) {
    let path = j::text(cfg,"session");
    let mut msgs = j::field(root,"messages");
    msgs.push(j::message("user",j::single(j::block(prompt.clone()))));
    ui_transcript::emit_user(cfg,prompt);
    tui_chrome::begin_turn_steering(cfg);
    let usage = j::obj();
    let max = core::turns(j::int(cfg,"max-turns"));
    let mut turn: i64 = 0;
    while turn < max {
        turn = turn + 1;
        tui_chrome::working(cfg,root,"thinking");
        let request_msgs = compress::fit_context(cfg,&msgs,false);
        root.set("messages",j::copy(&request_msgs));
        store::save(path.clone(),root);
        let serial = j::int(root,"turn") + 1;
        let blocks = stream::complete(cfg,root,&request_msgs,&usage,serial);
        if blocks.len() == 0 { tui_chrome::end_turn_steering(cfg); return; }
        if j::truth(cfg,"tui") { root.set("sessionUsage",j::field(cfg,"ui")); }
        let calls = j::arr();
        let mut n: usize = 0;
        while n < blocks.len() {
            let part = j::item(&blocks,n);
            if j::text(&part,"type") == "tool_use" { calls.push(part); }
            n = n + 1;
        }
        let text = j::plain(&blocks);
        let stop_reason = if calls.len() > 0 { "tool_use" } else { "end_turn" };
        ui_transcript::emit_assistant(cfg,&blocks,stop_reason);
        let msg = j::message("assistant",blocks);
        j::put(&msg,"model",j::text(cfg,"model"));
        j::put(&msg,"provider",j::text(cfg,"provider"));
        msg.set("timestamp",j::num(std::time::unix_ms()));
        let fitted = j::field(root,"messages");
        fitted.push(msg);
        root.set("turn",j::num(serial));
        root.set("usage",j::copy(&usage));
        if calls.len() > 0 {
            tui_chrome::working(cfg,root,"running");
            tools::execute(root,&calls,&fitted,cfg,serial);
            let _ = inject_steering(cfg,&fitted);
            if tui_chrome::steer_cancelled(cfg) {
                root.set("messages",fitted);
                store::save(path.clone(),root);
                tui_chrome::end_turn_steering(cfg);
                answer(cfg,text,&usage,turn,"cancelled");
                return;
            }
        } else {
            if inject_steering(cfg,&fitted) {
                root.set("messages",fitted.clone());
                store::save(path.clone(),root);
                msgs = fitted;
                continue;
            }
            let tasks = j::field(root,"todos");
            if guard(tools::open_count(&tasks),max - turn) {
                let reminder = format!("[finish guard] You have open todos. Complete them and mark them done, or clear them if no longer applicable: {}",j::dump(&tasks));
                fitted.push(j::message("user",j::single(j::block(reminder))));
            } else {
                root.set("messages",fitted);
                store::save(path.clone(),root);
                tui_chrome::end_turn_steering(cfg);
                answer(cfg,text,&usage,turn,"end_turn");
                return;
            }
        }
        msgs = fitted;
    }
    root.set("messages",msgs);
    store::save(path,root);
    cfg.set("turn_limit",j::flag(true));
    tui_chrome::end_turn_steering(cfg);
    answer(cfg,"",&usage,turn,"max_turns");
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,"Turn limit reached.","warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln("gauss: turn limit reached"); }
}

pub fn display(cfg: &Json, text: String) {
    if !j::truth(cfg,"tui") { println!("{}",text); return; }
    tui_chrome::render_assistant(cfg,text);
}
