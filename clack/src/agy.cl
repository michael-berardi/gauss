// std::net lacks getsockname and timed accept in Clack 0.4.1. Only request
// the first four bytes of sockaddr_in; bytes 2 and 3 are the big-endian port.
#[repr(C)]
struct AddressPrefix { family: u16, high: u8, low: u8 }
#[repr(C)]
struct PollFd { fd: i32, events: i16, revents: i16 }
extern "C" {
    #[axiom] fn getsockname(fd: i32, buf: &AddressPrefix, len: &u32) -> i32;
    #[axiom] fn poll(fd: &PollFd, n: usize, ms: i32) -> i32;
    #[axiom] fn arc4random() -> u32;
}

pub fn nonce() -> String {
    let mut s = String::new();
    let mut n: i64 = 0;
    while n < 5 {
        let r = unsafe { arc4random() };
        s.push_str(format!("{}-",r));
        n = n + 1;
    }
    s
}

fn listener_port(fd: i64) -> i64 {
    let addr = AddressPrefix { family:0, high:0, low:0 };
    let len: u32 = 4;
    let rc = unsafe { getsockname(fd as i32,&addr,&len) };
    if rc != 0 { return 0; }
    (addr.high as i64) * 256 + (addr.low as i64)
}

fn readable(fd: i64, ms: i32) -> bool {
    let item = PollFd { fd:fd as i32, events:1, revents:0 };
    let rc = unsafe { poll(&item,1,ms) };
    rc > 0
}

pub fn agy_bin() -> String {
    let bin = j::env("GAUSS_AGY_BIN");
    if bin == "" { return "agy"; }
    bin
}

pub fn rpc_reply(msg: &Json) -> Json {
    let reply = j::parse_json("{\"jsonrpc\":\"2.0\"}");
    reply.set("id",j::field(msg,"id"));
    reply
}

pub fn rpc_error(reply: &Json, code: i64, message: String) {
    let err = j::obj();
    err.set("code",j::num(code));
    j::put(&err,"message",message);
    reply.set("error",err);
}

fn declared(name: String) -> bool {
    name == "bash" || name == "todo" || name == "usap_subagents" || name == "usap_hub"
}

fn bridge_allowed(name: String) -> bool {
    declared(name.clone()) || name == "load_tools"
}

fn summarize_call(name: String, args: &Json) -> String {
    if name == "bash" {
        let mut cmd = j::text(args,"command");
        if cmd == "" { cmd = j::text(args,"cmd"); }
        return tui::summarize_shell_cmd(cmd,80);
    }
    if name == "todo" {
        let mut op = j::text(args,"op");
        if op == "" { op = j::text(args,"action"); }
        return op;
    }
    if name == "usap_subagents" { return j::text(args,"goal"); }
    j::text(args,"action")
}

fn mcp(cfg: &Json, root: &Json, msg: &Json, events_ch: i64, steer_ch: i64) -> String {
    let method = j::text(msg,"method");
    let params = j::field(msg,"params");
    let reply = rpc_reply(msg);
    let mut result = j::obj();
    if method == "initialize" {
        result = j::parse_json("{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"gauss-tools\"}}");
        let sinfo = j::field(&result,"serverInfo");
        j::put(&sinfo,"version",j::version());
        result.set("serverInfo",sinfo);
        if params.has("protocolVersion") { result.set("protocolVersion",j::field(&params,"protocolVersion")); }
    } else if method == "tools/list" { result.set("tools",request::declarations("mcp")); }
    else if method == "tools/call" {
        let name = j::text(&params,"name");
        if name == "load_tools" {
            result.set("content",j::single(j::block("All gauss-tools tools (bash, todo, usap_subagents, usap_hub) are already loaded and ready to call directly; load_tools is retired.")));
            result.set("isError",j::flag(false));
            reply.set("result",result);
            return j::dump(&reply);
        }
        if !declared(name.clone()) || !params.get("arguments").is_object() {
            rpc_error(&reply,-32602,"undeclared tool or invalid arguments");
            return j::dump(&reply);
        }
        let call_id = format!("mcp-{}",std::time::monotonic_ns());
        let args = j::field(&params,"arguments");
        let summary = summarize_call(name.clone(),&args);
        let started = std::time::unix_ms();
        if events_ch >= 0 {
            let ev = j::obj();
            j::put(&ev,"event","tool_start");
            j::put(&ev,"id",call_id.clone());
            j::put(&ev,"name",name.clone());
            j::put(&ev,"summary",summary.clone());
            ev.set("input",j::copy(&args));
            std::sync::channel_send(events_ch,j::dump(&ev));
        }
        let call = j::obj();
        j::put(&call,"name",name.clone());
        j::put(&call,"id",call_id.clone());
        call.set("input",j::copy(&args));
        let calls = j::single(call);
        let outputs = j::arr();
        tools::execute(root,&calls,&outputs,cfg,std::time::monotonic_ns());
        let out = j::item(&outputs,0);
        let mut content = j::text(&out,"content");
        let is_err = j::truth(&out,"is_error");
        let elapsed_ms = std::time::unix_ms() - started;

        // Deliver any queued mid-turn steering messages inside the MCP tool result
        let mut steers = String::new();
        let delivered = j::arr();
        if steer_ch >= 0 {
            while true {
                match std::sync::channel_try_recv(steer_ch) {
                    Some(s) => {
                        if s.trim() != "" {
                            if steers != "" { steers.push_str("\n"); }
                            steers.push_str(s.clone());
                            delivered.push(j::strval(s));
                        }
                    }
                    None => { break; }
                }
            }
        }
        let raw_content = content.clone();
        if steers != "" {
            content.push_str(format!("\n\n[New message from the user while you were working]\n{}",steers));
        }
        if events_ch >= 0 {
            let ev = j::obj();
            j::put(&ev,"event","tool_end");
            j::put(&ev,"id",call_id);
            j::put(&ev,"name",name);
            j::put(&ev,"summary",summary);
            j::put(&ev,"content",raw_content);
            ev.set("is_error",j::flag(is_err));
            ev.set("elapsed_ms",j::num(elapsed_ms));
            ev.set("todos",j::field(root,"todos"));
            if delivered.len() > 0 { ev.set("delivered_steers",delivered); }
            std::sync::channel_send(events_ch,j::dump(&ev));
        }
        result.set("content",j::single(j::block(content)));
        result.set("isError",j::flag(is_err));
    } else if method != "ping" {
        rpc_error(&reply,-32601,"method not found");
        return j::dump(&reply);
    }
    reply.set("result",result);
    j::dump(&reply)
}

fn http_reply(fd: i64, status: String, body: String) {
    std::net::write(fd,format!("HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",status,body.len(),body));
}

fn serve(fd: i64, cfg: &Json, root: &Json, token: String, events_ch: i64, steer_ch: i64) {
    let mut wire = String::new();
    let start = std::time::unix_ms();
    while !wire.contains("\r\n\r\n") {
        if wire.len() > 16384 || std::time::unix_ms() - start > 3000 || !readable(fd,1000) { return; }
        let chunk = std::net::read(fd,8192);
        if chunk == "" { return; }
        wire.push_str(chunk);
    }
    let pos: i64 = wire.find("\r\n\r\n");
    if pos < 0 { return; }
    let headers = wire.slice(0,pos as usize).split("\r\n");
    if !headers[0].starts_with("POST /mcp HTTP/") { http_reply(fd,"405 Method Not Allowed",""); return; }
    let mut auth = false;
    let mut len: i64 = -1;
    let mut i: usize = 1;
    while i < headers.len() {
        let line = headers[i].clone();
        if line.to_lowercase().starts_with("authorization:") { auth = line.slice(14,line.len()).trim() == format!("Bearer {}",token); }
        if line.to_lowercase().starts_with("content-length:") { len = line.slice(15,line.len()).trim().parse_i64().unwrap_or(-1); }
        i = i + 1;
    }
    if !auth { http_reply(fd,"401 Unauthorized",""); return; }
    if len <= 0 || len > 1048576 { http_reply(fd,"400 Bad Request",""); return; }
    let mut body = wire.slice((pos as usize) + 4,wire.len());
    while (body.len() as i64) < len {
        if std::time::unix_ms() - start > 5000 || !readable(fd,1000) { return; }
        let chunk = std::net::read(fd,8192);
        if chunk == "" { return; }
        body.push_str(chunk);
    }
    let parsed = std::json::parse(body);
    if parsed.is_err() { http_reply(fd,"400 Bad Request",""); return; }
    let msg: Json = parsed.unwrap();
    if j::text(&msg,"jsonrpc") != "2.0" { http_reply(fd,"400 Bad Request",""); return; }
    if !msg.has("id") { http_reply(fd,"202 Accepted",""); return; }
    http_reply(fd,"200 OK",mcp(cfg,root,&msg,events_ch,steer_ch));
}

fn bridge_loop(channel: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(channel).unwrap());
    let root = j::field(&cfg,"bridge-root");
    let listener = j::int(&cfg,"listener");
    let events_ch = j::int(&cfg,"events-ch");
    let steer_ch = j::int(&cfg,"steer-ch");
    while true {
        match std::sync::channel_try_recv(channel) {
            Some(stop) => { let _ = stop; break; }
            None => {}
        }
        if readable(listener,50) {
            let fd = std::net::tcp_accept(listener);
            if fd >= 0 { serve(fd,&cfg,&root,j::text(&cfg,"token"),events_ch,steer_ch); std::net::close(fd); }
        }
    }
    std::net::close(listener);
    std::sync::channel_send(channel,j::dump(&root));
    0
}

pub fn bridge_start(cfg: &Json, root: &Json, cancel_file: String) -> Json {
    let listener = std::net::tcp_listen("127.0.0.1",0);
    let port = listener_port(listener);
    if listener < 0 || port <= 0 { return j::obj(); }
    let channel = std::sync::channel_new();
    let events_ch = std::sync::channel_new();
    let steer_ch = std::sync::channel_new();
    let token = nonce();
    let info = j::copy(cfg);
    // Bridge thread never paints TUI or touches ui_transcript directly; it streams structured events to main thread.
    info.set("tui",j::flag(false));
    info.set("bridge_mode",j::flag(true));
    j::put(&info,"bridge_cancel",cancel_file.clone());
    info.set("display_log",j::arr());
    info.set("steer",j::obj());
    let temp = j::obj();
    temp.set("todos",j::field(root,"todos"));
    info.set("bridge-root",temp);
    info.set("listener",j::num(listener));
    info.set("events-ch",j::num(events_ch));
    info.set("steer-ch",j::num(steer_ch));
    j::put(&info,"token",token.clone());
    std::sync::channel_send(channel,j::dump(&info));
    let thread = std::thread::spawn(bridge_loop,channel);
    if thread < 1 { std::net::close(listener); std::sync::channel_drop(channel); std::sync::channel_drop(events_ch); std::sync::channel_drop(steer_ch); return j::obj(); }
    let server = j::parse_json("{\"type\":\"http\",\"name\":\"gauss-tools\"}");
    let header = j::parse_json("{\"name\":\"Authorization\"}");
    j::put(&header,"value",format!("Bearer {}",token));
    j::put(&server,"url",format!("http://127.0.0.1:{}/mcp",port));
    server.set("headers",j::single(header));
    let bridge = j::obj();
    bridge.set("channel",j::num(channel));
    bridge.set("events",j::num(events_ch));
    bridge.set("steer",j::num(steer_ch));
    bridge.set("thread",j::num(thread));
    j::put(&bridge,"cancel_file",cancel_file);
    bridge.set("server",server);
    bridge
}

pub fn drain_bridge(cfg: &Json, root: &Json, bridge: &Json) -> bool {
    let mut saw_tool = false;
    let events_ch = j::int(bridge,"events");
    if events_ch >= 0 {
        while true {
            match std::sync::channel_try_recv(events_ch) {
                Some(raw) => {
                    let parsed = std::json::parse(raw);
                    if parsed.is_ok() {
                        let ev: Json = parsed.unwrap();
                        let kind = j::text(&ev,"event");
                        if kind == "tool_start" {
                            saw_tool = true;
                            let id = j::text(&ev,"id");
                            let name = j::text(&ev,"name");
                            let summary = j::text(&ev,"summary");
                            let input = j::field(&ev,"input");
                            tui_chrome::tool_start(cfg,id.clone(),name.clone(),summary);
                            ui_transcript::emit_tool_call(cfg,id,name,&input);
                        } else if kind == "tool_end" {
                            saw_tool = true;
                            let id = j::text(&ev,"id");
                            let name = j::text(&ev,"name");
                            let summary = j::text(&ev,"summary");
                            let content = j::text(&ev,"content");
                            let is_err = j::truth(&ev,"is_error");
                            let elapsed_ms = j::int(&ev,"elapsed_ms");
                            let todos = j::field(&ev,"todos");
                            if todos.is_array() {
                                root.set("todos",todos.clone());
                                cfg.set("live_todos",todos);
                            }
                            let err_line = if is_err { tui_chrome::first_error_snippet(content.clone(),120) } else { String::new() };
                            tui_chrome::tool_end(cfg,id.clone(),name.clone(),summary,!is_err,elapsed_ms,err_line);
                            ui_transcript::emit_tool_result(cfg,id,name,content,is_err);
                            let deliv = j::field(&ev,"delivered_steers");
                            if deliv.is_array() && deliv.len() > 0 {
                                let rec = if cfg.get("agy_consumed_steers").is_array() { j::field(cfg,"agy_consumed_steers") } else { j::arr() };
                                let mut di: usize = 0;
                                while di < deliv.len() {
                                    let stxt = j::item(&deliv,di).as_str();
                                    let sblocks = images::user_content_blocks(stxt.clone());
                                    if j::truth(cfg,"tui") { tui_chrome::render_user_blocks(cfg,stxt.clone(),&sblocks); }
                                    ui_transcript::emit_user(cfg,stxt.clone());
                                    rec.push(j::strval(stxt));
                                    di = di + 1;
                                }
                                cfg.set("agy_consumed_steers",rec);
                            }
                            store::write_meta(cfg,root,"running");
                        }
                    }
                }
                None => { break; }
            }
        }
    }
    let steer_ch = j::int(bridge,"steer");
    if steer_ch >= 0 {
        let queued = tui_chrome::pop_steering(cfg);
        let mut i: usize = 0;
        while i < queued.len() {
            std::sync::channel_send(steer_ch,queued[i].clone());
            i = i + 1;
        }
    }
    saw_tool
}

pub fn bridge_end(bridge: &Json, root: &Json, cfg: &Json) -> bool {
    let cancel_file = j::text(bridge,"cancel_file");
    if cancel_file != "" { let _ = std::fs::write_atomic(cancel_file,"1"); }
    let channel = j::int(bridge,"channel");
    let events_ch = j::int(bridge,"events");
    let steer_ch = j::int(bridge,"steer");
    std::sync::channel_send(channel,"stop");
    std::thread::join(j::int(bridge,"thread"));
    let saw_tool = drain_bridge(cfg,root,bridge);
    // Any steering message sent to bridge that never had a subsequent tool call returns to steer.queue so it is NEVER dropped!
    if steer_ch >= 0 && cfg.has("steer") {
        let steer = j::field(cfg,"steer");
        let q = j::field(&steer,"queue");
        let mut restored = false;
        while true {
            match std::sync::channel_try_recv(steer_ch) {
                Some(s) => {
                    if s.trim() != "" { q.push(j::strval(s)); restored = true; }
                }
                None => { break; }
            }
        }
        if restored {
            steer.set("queue",q);
            cfg.set("steer",steer);
        }
    }
    let temp = j::parse_json(std::sync::channel_recv(channel).unwrap());
    let todos = j::field(&temp,"todos");
    if todos.is_array() {
        root.set("todos",todos.clone());
        cfg.set("live_todos",todos);
    }
    std::sync::channel_drop(channel);
    std::sync::channel_drop(events_ch);
    std::sync::channel_drop(steer_ch);
    saw_tool
}

fn bridge_call(call: &Json) -> bool {
    let name = j::text(call,"name");
    let mut args = j::field(call,"rawInput");
    if call.has("args") { args = j::field(call,"args"); }
    let server = j::text(&args,"ServerName");
    if server != "" && server != "gauss-tools" { return false; }
    if name.starts_with("mcp__gauss-tools__") { return bridge_allowed(name.slice(18,name.len())); }
    if name.starts_with("mcp_gauss-tools_") { return bridge_allowed(name.slice(16,name.len())); }
    let mcp_name = name == "call_mcp_tool" || name == "mcp_tool" || name == "mcp";
    if mcp_name && server == "gauss-tools" { return bridge_allowed(j::text(&args,"ToolName")); }
    let title = j::text(call,"title");
    if (name == "" || mcp_name) && title.starts_with("MCP Tool ") { return bridge_allowed(title.slice(9,title.len())); }
    false
}

fn permission(msg: &Json) -> Json {
    let reply = rpc_reply(msg);
    if j::text(msg,"method") != "session/request_permission" {
        rpc_error(&reply,-32601,"ACP method not permitted");
        return reply;
    }
    let params = j::field(msg,"params");
    let call = j::field(&params,"toolCall");
    let allow = bridge_call(&call);
    let options = j::field(&params,"options");
    let choice = j::parse_json("{\"outcome\":\"cancelled\"}");
    let mut i: usize = 0;
    while i < options.len() {
        let opt = j::item(&options,i);
        let kind = j::text(&opt,"kind");
        if (allow && kind == "allow_once") || (!allow && kind.starts_with("reject")) {
            j::put(&choice,"outcome","selected");
            choice.set("optionId",j::field(&opt,"optionId"));
            break;
        }
        i = i + 1;
    }
    let result = j::obj();
    result.set("outcome",choice);
    reply.set("result",result);
    reply
}

// AGY creates one ACP session per completion. The cursor (including partial
// line position and seen step IDs) lives for precisely that session.
fn transcript_path(sid: String) -> String {
    if sid.len() != 36 { return ""; }
    let mut i: usize = 0;
    while i < 36 {
        let part = sid.slice(i,i + 1);
        if i == 8 || i == 13 || i == 18 || i == 23 {
            if part != "-" { return ""; }
        } else if !"0123456789ABCDEFabcdef".contains(part) { return ""; }
        i = i + 1;
    }
    let mut home = j::env("HOME");
    if home == "" { home = std::env::home_dir(); }
    if home == "" { return ""; }
    std::path::join(home,format!(".gemini/antigravity-cli/brain/{}/.system_generated/logs/transcript.jsonl",sid))
}

fn token_field(record: &Json, aliases: String) -> i64 {
    let names = aliases.split(" ");
    let mut i: usize = 0;
    while i < names.len() {
        let mut n = j::int(record,names[i].clone());
        if n == 0 { n = j::text(record,names[i].clone()).parse_i64().unwrap_or(0); }
        if n > 0 && n <= 1000000000 { return n; }
        i = i + 1;
    }
    0
}

fn planner_step(cursor: &Json, line: String) {
    if !line.contains("PLANNER_RESPONSE") { return; }
    let parsed = std::json::parse(line);
    if parsed.is_err() { return; }
    let step: Json = parsed.unwrap();
    if j::text(&step,"type") != "PLANNER_RESPONSE" { return; }
    if step.get("step_index").is_int() {
        let key = format!("step:{}",j::int(&step,"step_index"));
        if cursor.has(key.clone()) { return; }
        cursor.set(key,j::flag(true));
    }
    let input = token_field(&step,"input_tokens");
    let read = token_field(&step,"cache_read_tokens");
    let output = token_field(&step,"output_tokens");
    let used = input + read + output;
    if used == 0 { return; }
    cursor.set("input",j::num(j::int(cursor,"input") + input));
    cursor.set("cacheRead",j::num(j::int(cursor,"cacheRead") + read));
    cursor.set("output",j::num(j::int(cursor,"output") + output));
    cursor.set("contextTokens",j::num(used));
}

fn scan_transcript(state: &Json) {
    let path = j::text(state,"transcript");
    if path == "" || !std::fs::is_file(path.clone()) { return; }
    let size = std::fs::file_size(path.clone());
    let mut cursor = j::field(state,"cursor");
    let mut offset = j::int(&cursor,"offset");
    if size < offset { cursor = j::obj(); offset = 0; }
    if size <= offset || size - offset > 67108864 { return; }
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(format!("+{}",offset + 1));
    args.push(path);
    let result = std::process::run_timeout("/usr/bin/tail",args,"/",1500);
    if result.code != 0 { return; }
    let lines = result.stdout.split("\n");
    let mut i: usize = 0;
    while i + 1 < lines.len() {
        planner_step(&cursor,lines[i].clone());
        offset = offset + (lines[i].len() as i64) + 1;
        i = i + 1;
    }
    cursor.set("offset",j::num(offset));
    state.set("cursor",cursor);
}

fn acp_meter(state: &Json, u: &Json, aliases: String, key: String) {
    let n = token_field(u,aliases);
    if n > 0 { state.set(key,j::num(n)); }
}

fn acp_usage(state: &Json, u: &Json, end: bool) {
    acp_meter(state,u,"inputTokens input_tokens","input");
    acp_meter(state,u,"cachedReadTokens cacheReadTokens cache_read_tokens cachedTokens","cacheRead");
    acp_meter(state,u,"cachedWriteTokens cacheWriteTokens cache_write_tokens","cacheWrite");
    acp_meter(state,u,"outputTokens output_tokens","output");
    acp_meter(state,u,"size contextWindow maxTokens","contextWindow");
    acp_meter(state,u,"used totalTokens total_tokens contextTokens","contextTokens");
    if !end { acp_meter(state,u,"used totalTokens total_tokens","lastOccupancy"); }
    stream::reported_cost(state,u);
}

fn build_live_step(state: &Json) -> Json {
    let step = j::obj();
    let exact = j::field(state,"cursor");
    if j::int(&exact,"contextTokens") > 0 {
        step.set("input",j::field(&exact,"input"));
        step.set("cacheRead",j::field(&exact,"cacheRead"));
        step.set("cacheWrite",j::num(0));
        step.set("output",j::field(&exact,"output"));
        step.set("contextTokens",j::field(&exact,"contextTokens"));
    } else {
        step.set("input",j::num(j::int(state,"input")));
        step.set("cacheRead",j::num(j::int(state,"cacheRead")));
        step.set("cacheWrite",j::num(j::int(state,"cacheWrite")));
        step.set("output",j::num(j::int(state,"output")));
        let mut ctx = j::int(state,"contextTokens");
        if ctx <= 0 { ctx = j::int(state,"input") + j::int(state,"cacheRead") + j::int(state,"cacheWrite"); }
        step.set("contextTokens",j::num(ctx));
    }
    let win = j::int(state,"contextWindow");
    if win > 0 { step.set("contextWindow",j::num(win)); }
    if state.has("costUsd") { step.set("costUsd",j::field(state,"costUsd")); }
    step
}

fn push_live_usage(cfg: &Json, root: &Json, state: &Json, base_ui: &Json) {
    let step = build_live_step(state);
    if j::int(&step,"contextTokens") > 0 || j::int(&step,"input") > 0 || j::int(&step,"output") > 0 {
        tui_chrome::sync_live_usage(cfg,base_ui,&step);
        store::write_meta(cfg,root,"running");
    }
}

fn final_usage(state: &Json, response: &Json) {
    let usage = j::field(response,"usage");
    acp_usage(state,&usage,true);
    stream::reported_cost(state,response);
    scan_transcript(state);
    let exact = j::field(state,"cursor");
    if j::int(&exact,"contextTokens") > 0 {
        state.set("input",j::field(&exact,"input"));
        state.set("cacheRead",j::field(&exact,"cacheRead"));
        state.set("cacheWrite",j::num(0));
        state.set("output",j::field(&exact,"output"));
        state.set("contextTokens",j::field(&exact,"contextTokens"));
    }
    let last = j::int(state,"lastOccupancy");
    let mut ctx = j::int(state,"contextTokens");
    if ctx <= 0 { ctx = j::int(state,"input") + j::int(state,"cacheRead") + j::int(state,"cacheWrite"); }
    if last > 0 && last < ctx { ctx = last; }
    if ctx > 0 { state.set("contextTokens",j::num(ctx)); }
}

fn acp_update(cfg: &Json, root: &Json, state: &Json, base_ui: &Json, update: &Json) {
    let tag = j::text(update,"sessionUpdate");
    if tag == "agent_message_chunk" {
        let content = j::field(update,"content");
        let chunk = j::text(&content,"text");
        if chunk != "" {
            let mut text = j::text(state,"text");
            text.push_str(chunk.clone());
            j::put(state,"text",text);
            tui_chrome::stream_chunk(cfg,chunk);
        } else {
            tui_chrome::set_phase(cfg,"responding");
        }
    } else if tag == "usage_update" {
        let nested = j::field(update,"usage");
        acp_usage(state,&nested,false);
        acp_usage(state,update,false);
        scan_transcript(state);
        push_live_usage(cfg,root,state,base_ui);
    } else if tag == "agent_thought_chunk" { tui_chrome::set_phase(cfg,"thinking"); }
    else if tag == "tool_call" { tui_chrome::set_phase(cfg,"running"); }
}

fn acp_poll_line(cfg: &Json, root: &Json, bridge: &Json, state: &Json, base_ui: &Json, h: i64) -> Option<String> {
    let start = std::time::monotonic_ns();
    let mut last_scan = j::int(state,"last_scan_ns");
    if last_scan <= 0 { last_scan = start; state.set("last_scan_ns",j::num(last_scan)); }
    let mut empty: i64 = 0;
    while std::time::monotonic_ns() - start < 300000000000 {
        let _ = drain_bridge(cfg,root,bridge);
        tui_chrome::poll_steering(cfg);
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return None; }
        let now = std::time::monotonic_ns();
        if now - last_scan >= 1500000000 {
            last_scan = now;
            state.set("last_scan_ns",j::num(last_scan));
            scan_transcript(state);
            push_live_usage(cfg,root,state,base_ui);
        }
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,80) {
            Some(line) => { return Some(line); }
            None => {
                if std::time::monotonic_ns() - began < 40000000 { empty = empty + 1; } else { empty = 0; }
                if empty >= 3 { break; }
            }
        }
    }
    None
}

fn acp(cfg: &Json, root: &Json, bridge: &Json, base_ui: &Json, h: i64, id: i64, method: String, params: Json, state: &Json) -> Json {
    let req = j::parse_json("{\"jsonrpc\":\"2.0\"}");
    req.set("id",j::num(id));
    j::put(&req,"method",method);
    req.set("params",params);
    if !std::process::pipe_write(h,format!("{}\n",j::dump(&req))) { return j::obj(); }
    while true {
        match acp_poll_line(cfg,root,bridge,state,base_ui,h) {
            Some(line) => {
                let _ = drain_bridge(cfg,root,bridge);
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let msg: Json = parsed.unwrap();
                    let kind = j::text(&msg,"method");
                    if kind == "" && j::int(&msg,"id") == id {
                        if msg.has("error") {
                            let err = j::field(&msg,"error");
                            let emsg = j::text(&err,"message");
                            let ecode = j::int(&err,"code");
                            if emsg != "" {
                                if ecode != 0 { j::put(state,"error_msg",format!("{} (code {})",emsg,ecode)); }
                                else { j::put(state,"error_msg",emsg); }
                            } else if ecode != 0 {
                                j::put(state,"error_msg",format!("ACP error code {}",ecode));
                            }
                            state.set("failed",j::flag(true));
                            return j::obj();
                        }
                        let result = msg.get("result");
                        return result;
                    } else if kind != "" && msg.has("id") {
                        let reply = permission(&msg);
                        if !std::process::pipe_write(h,format!("{}\n",j::dump(&reply))) { break; }
                    } else if kind == "session/update" {
                        let p = j::field(&msg,"params");
                        let update = j::field(&p,"update");
                        acp_update(cfg,root,state,base_ui,&update);
                    }
                }
            }
            None => { break; }
        }
    }
    state.set("failed",j::flag(true));
    j::obj()
}

fn format_prompt_blocks(msgs: &Json) -> Json {
    let out = j::arr();
    let img_blocks = j::arr();
    let mut text = String::new();
    if msgs.len() == 1 {
        let first = j::item(msgs,0);
        let blocks = j::blocks(&first);
        text = j::plain(&blocks);
        let mut n: usize = 0;
        while n < blocks.len() {
            let b = j::item(&blocks,n);
            if j::text(&b,"type") == "image" { img_blocks.push(b); }
            n = n + 1;
        }
    } else {
        let mut i: usize = 0;
        while i < msgs.len() {
            let m = j::item(msgs,i);
            let role = j::text(&m,"role");
            let is_last = i + 1 == msgs.len();
            if role == "user" {
                let blocks = j::blocks(&m);
                let plain = j::plain(&blocks);
                if is_last {
                    if text != "" { text.push_str("\n\n---\n\n"); }
                    text.push_str(plain);
                } else {
                    if text != "" { text.push_str("\n\n"); }
                    text.push_str(format!("User: {}",plain));
                }
                let mut n: usize = 0;
                while n < blocks.len() {
                    let b = j::item(&blocks,n);
                    if j::text(&b,"type") == "image" { img_blocks.push(b); }
                    n = n + 1;
                }
            } else if role == "assistant" {
                let blocks = j::blocks(&m);
                let plain = j::plain(&blocks);
                if plain != "" {
                    if text != "" { text.push_str("\n\n"); }
                    text.push_str(format!("Assistant: {}",store::preview(plain,4000)));
                }
            } else if role == "tool" {
                let body = store::preview(j::text(&m,"content"),1500);
                if text != "" { text.push_str("\n\n"); }
                text.push_str(format!("Result of {}: {}",j::text(&m,"name"),body));
            }
            i = i + 1;
        }
    }
    if text != "" { out.push(j::block(text)); }
    let mut k: usize = 0;
    while k < img_blocks.len() {
        let raw = j::item(&img_blocks,k);
        let resolved = images::resolve_image_block(&raw);
        if j::text(&resolved,"type") == "image" {
            let p = j::obj();
            j::put(&p,"type","image");
            j::put(&p,"mimeType",j::text(&resolved,"mime"));
            j::put(&p,"data",j::text(&resolved,"data"));
            out.push(p);
        } else {
            out.push(resolved);
        }
        k = k + 1;
    }
    if out.len() == 0 { out.push(j::block(" ")); }
    out
}

fn acp_session(h: i64, cfg: &Json, root: &Json, msgs: &Json, bridge: &Json, state: &Json, base_ui: &Json) -> bool {
    let init = j::parse_json("{\"protocolVersion\":1,\"clientCapabilities\":{},\"clientInfo\":{\"name\":\"gauss\"}}");
    let cinfo = j::field(&init,"clientInfo");
    j::put(&cinfo,"version",j::version());
    init.set("clientInfo",cinfo);
    let hello = acp(cfg,root,bridge,base_ui,h,1,"initialize",init,state);
    if j::int(&hello,"protocolVersion") != 1 { return false; }
    let create = j::obj();
    j::put(&create,"cwd",j::text(cfg,"cwd"));
    create.set("mcpServers",j::single(j::field(bridge,"server")));
    let system = j::obj();
    j::put(&system,"append",format!("{} Use only the gauss-tools MCP server; no native tools.",request::instructions(cfg,msgs)));
    let ag = j::obj();
    ag.set("systemPrompt",system);
    let meta = j::obj();
    meta.set("antigravity",ag);
    create.set("_meta",meta);
    let session = acp(cfg,root,bridge,base_ui,h,2,"session/new",create,state);
    let sid = j::text(&session,"sessionId");
    if sid == "" { return false; }
    j::put(state,"transcript",transcript_path(sid.clone()));
    state.set("cursor",j::obj());
    let options = j::field(&session,"configOptions");
    let mut i: usize = 0;
    while i < options.len() {
        let opt = j::item(&options,i);
        let key = j::text(&opt,"id");
        let mut value = String::new();
        if key == "model" || j::text(&opt,"category") == "model" { value = j::text(cfg,"model"); }
        if key == "thought_level" || key == "effort" { value = j::text(cfg,"effort"); }
        if value != "" && value != j::text(&opt,"currentValue") {
            let change = j::obj();
            j::put(&change,"sessionId",sid.clone());
            j::put(&change,"configId",key);
            j::put(&change,"value",value);
            acp(cfg,root,bridge,base_ui,h,4 + (i as i64),"session/set_config_option",change,state);
            if j::truth(state,"failed") { return false; }
        }
        i = i + 1;
    }
    let prompt = j::obj();
    j::put(&prompt,"sessionId",sid);
    prompt.set("prompt",format_prompt_blocks(msgs));
    let response = acp(cfg,root,bridge,base_ui,h,3,"session/prompt",prompt,state);
    let _ = drain_bridge(cfg,root,bridge);
    final_usage(state,&response);
    if j::text(state,"text") == "" { j::put(state,"text",j::text(&response,"text")); }
    !j::truth(state,"failed") && j::text(state,"text") != ""
}

pub fn agy_complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    // Launch from an isolated agent definition so agy never receives native
    // tools. The actual workspace travels separately in session/new.
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-agy-{}",nonce()));
    let folder = std::path::join(dir.clone(),".agents/agents/gauss-bridge");
    let spec = "---\nname: gauss-bridge\ndescription: Gauss MCP bridge\ntools: []\nexcludeDefaultComponents: true\nmainAgent: true\nsubagent: false\ncommandExecutionPolicy: off\n---\nUse only the declared gauss-tools MCP tools. Never call native tools.\n";
    if std::fs::create_dir_all(folder.clone()).is_err() || std::fs::write_atomic(std::path::join(folder,"agent.md"),spec).is_err() { return stream::provider_error(cfg,"agy: cannot create isolated agent"); }
    let bin = agy_bin();
    if bin.contains("/") && !std::fs::is_file(bin.clone()) { std::fs::remove_dir_all(dir); return stream::provider_error(cfg,format!("agy binary not found: {}",bin)); }
    let stderr_path = std::path::join(dir.clone(),"agy.stderr");
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("exec \"$@\" 2>\"$0\"");
    args.push(stderr_path.clone());
    args.push(bin);
    args.push("acp");
    args.push("--agent");
    args.push("gauss-bridge");
    args.push("--process-per-session");
    args.push("--disable-telemetry");
    args.push("--add-dir");
    args.push(j::text(cfg,"cwd"));
    let h = usap::spawn_pipe(cfg,"/bin/sh",args,dir.clone());
    if h < 1 { std::fs::remove_dir_all(dir); return stream::provider_error(cfg,"could not launch agy acp"); }
    let base_ui = j::copy(&j::field(cfg,"ui"));
    let cancel_file = std::path::join(dir.clone(),"bridge.cancel");
    let bridge = bridge_start(cfg,root,cancel_file);
    if !bridge.has("server") { std::process::pipe_close_stdin(h); usap::finish_pipe(cfg,h,true); std::fs::remove_dir_all(dir); return stream::provider_error(cfg,"agy: cannot start loopback MCP listener"); }
    let state = j::parse_json("{\"order\":[]}");
    let ok = acp_session(h,cfg,root,msgs,&bridge,&state,&base_ui);
    std::process::pipe_close_stdin(h);
    usap::finish_pipe(cfg,h,true);
    let _ = bridge_end(&bridge,root,cfg);
    tui_chrome::clear_active_tools(cfg);
    let mut detail = j::text(&state,"error_msg");
    if !ok && detail == "" && std::fs::is_file(stderr_path.clone()) {
        let err_read = std::fs::read_to_string(stderr_path);
        if err_read.is_ok() { detail = tui_chrome::first_error_snippet(err_read.unwrap(), 180); }
    }
    std::fs::remove_dir_all(dir);
    // Restore base_ui right before stream::finish so final authoritative totals are added exactly once.
    if j::truth(cfg,"tui") { cfg.set("ui",base_ui); }
    if !ok {
        if tui_chrome::steer_cancelled(cfg) { return j::arr(); }
        if detail != "" { return stream::provider_error(cfg,format!("agy ACP failed: {}",detail)); }
        return stream::provider_error(cfg,"agy ACP failed; check GAUSS_AGY_BIN, login, and HTTP MCP support");
    }
    let text = j::text(&state,"text");
    let blocks = stream::finish(cfg,state,text.clone(),total,turn);
    if !j::truth(cfg,"json") { agent::display(cfg,text); }
    blocks
}

#[test]
fn declared_only() {
    let native = j::parse_json("{\"name\":\"bash\"}");
    let registered = j::parse_json("{\"name\":\"mcp__gauss-tools__bash\"}");
    let other = j::parse_json("{\"name\":\"mcp__other__bash\"}");
    assert!(!bridge_call(&native));
    assert!(bridge_call(&registered));
    assert!(!bridge_call(&other));
    let loader = j::parse_json("{\"name\":\"call_mcp_tool\",\"rawInput\":{\"ServerName\":\"gauss-tools\",\"ToolName\":\"load_tools\"}}");
    assert!(bridge_call(&loader));
    let other_loader = j::parse_json("{\"name\":\"call_mcp_tool\",\"rawInput\":{\"ServerName\":\"other\",\"ToolName\":\"load_tools\"}}");
    assert!(!bridge_call(&other_loader));
}
