pub fn binary() -> String {
    let bin = j::env("GAUSS_CLAUDE_BIN");
    if bin == "" { return "claude"; }
    bin
}

// Per-child configuration avoids racing setenv with a running USAP pool.
fn launch(cfg: &Json, dir: String) -> i64 {
    let mut argv: Vec<String> = Vec::new();
    if dir != "" { argv.push(format!("CLAUDE_CONFIG_DIR={}",dir)); }
    argv.push(binary());
    argv.push("-p");
    argv.push("--output-format");
    argv.push("stream-json");
    argv.push("--verbose");
    argv.push("--tools");
    argv.push("");
    argv.push("--strict-mcp-config");
    argv.push("--no-session-persistence");
    if j::text(cfg,"model") != "" { argv.push("--model"); argv.push(j::text(cfg,"model")); }
    if j::text(cfg,"effort") != "" { argv.push("--effort"); argv.push(j::text(cfg,"effort")); }
    usap::spawn_pipe(cfg,"/usr/bin/env",argv,j::text(cfg,"cwd"))
}

fn read_events(cfg: &Json, h: i64, state: &Json) -> String {
    let mut text = String::new();
    let mut fallback = String::new();
    let mut index: i64 = 0;
    let mut started = std::time::unix_ms();
    while true {
        match stream::provider_line(cfg,h) {
            Some(line) => {
                started = std::time::unix_ms();
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let event: Json = parsed.unwrap();
                    let kind = j::text(&event,"type");
                    if kind == "assistant" {
                        tui_chrome::set_phase(cfg,"responding");
                        let msg = j::field(&event,"message");
                        stream::anthropic_usage(state,&msg);
                        let parts = j::blocks(&msg);
                        let mut i: usize = 0;
                        while i < parts.len() {
                            let b = j::item(&parts,i);
                            let name = j::text(&b,"name");
                            if name == "Bash" { j::put(&b,"name","bash"); }
                            if name.starts_with("mcp__gauss-tools__") { j::put(&b,"name",name.slice(18,name.len())); }
                            if name.starts_with("mcp__gauss__") { j::put(&b,"name",name.slice(12,name.len())); }
                            if j::text(&b,"type") == "tool_use" || j::text(&b,"type") == "text" {
                                text.push_str(stream::block_start(state,&b,index));
                                index = index + 1;
                            }
                            i = i + 1;
                        }
                    } else if kind == "result" {
                        stream::anthropic_usage(state,&event);
                        fallback = j::text(&event,"result");
                        if j::truth(&event,"is_error") || j::text(&event,"subtype").starts_with("error") { state.set("failed",j::flag(true)); }
                    } else if kind == "error" { state.set("failed",j::flag(true)); }
                }
            }
            None => { break; }
        }
    }
    let timeout = std::time::unix_ms() - started >= 179000 || tui_chrome::steer_cancelled(cfg);
    let code = usap::finish_pipe(cfg,h,timeout);
    if code != 0 { state.set("failed",j::flag(true)); }
    if index == 0 { text = fallback; }
    if text == "" && index == 0 { state.set("failed",j::flag(true)); }
    text
}

pub fn claude_complete(cfg: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let dirs = j::text(cfg,"config-dir").replace(":",",").split(",");
    let mut n: usize = 0;
    while n < dirs.len() {
        let idx = ((j::int(cfg,"account-index") as usize) + n) % dirs.len();
        let h = launch(cfg,dirs[idx].trim());
        if h <= 0 { break; }
        let state = j::parse_json("{\"order\":[]}");
        let prompt = format!("{}\nTranscript:\n{}\n",request::instructions(cfg,msgs),j::dump(msgs));
        let sent = std::process::pipe_write(h,prompt);
        std::process::pipe_close_stdin(h);
        if !sent { usap::finish_pipe(cfg,h,true); }
        else {
            let text = read_events(cfg,h,&state);
            if !j::truth(&state,"failed") {
                cfg.set("account-index",j::num(idx as i64));
                if !j::truth(cfg,"json") && text != "" { agent::display(cfg,text.clone()); }
                return stream::finish(cfg,state,text,total,turn);
            }
        }
        if tui_chrome::steer_cancelled(cfg) { return j::arr(); }
        n = n + 1;
    }
    stream::provider_error(cfg,"claude-code failed; check GAUSS_CLAUDE_BIN and Claude login/config directory")
}
