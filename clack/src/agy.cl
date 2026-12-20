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

fn mcp(cfg: &Json, root: &Json, msg: &Json) -> String {
    let method = j::text(msg,"method");
    let params = j::field(msg,"params");
    let reply = rpc_reply(msg);
    let mut result = j::obj();
    if method == "initialize" {
        result = j::parse_json("{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"gauss-tools\",\"version\":\"2.1.2\"}}");
        if params.has("protocolVersion") { result.set("protocolVersion",j::field(&params,"protocolVersion")); }
    } else if method == "tools/list" { result.set("tools",request::declarations("mcp")); }
    else if method == "tools/call" {
        let name = j::text(&params,"name");
        if !declared(name.clone()) || !params.get("arguments").is_object() {
            rpc_error(&reply,-32602,"undeclared tool or invalid arguments");
            return j::dump(&reply);
        }
        let call = j::obj();
        j::put(&call,"name",name);
        j::put(&call,"id",format!("mcp-{}",std::time::monotonic_ns()));
        call.set("input",j::field(&params,"arguments"));
        let calls = j::single(call);
        let outputs = j::arr();
        tools::execute(root,&calls,&outputs,cfg,std::time::monotonic_ns());
        let out = j::item(&outputs,0);
        result.set("content",j::single(j::block(j::text(&out,"content"))));
        result.set("isError",j::flag(j::truth(&out,"is_error")));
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

fn serve(fd: i64, cfg: &Json, root: &Json, token: String) {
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
    http_reply(fd,"200 OK",mcp(cfg,root,&msg));
}

fn bridge_loop(channel: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(channel).unwrap());
    let root = j::field(&cfg,"bridge-root");
    let listener = j::int(&cfg,"listener");
    while true {
        match std::sync::channel_try_recv(channel) {
            Some(stop) => { break; }
            None => {}
        }
        if readable(listener,50) {
            let fd = std::net::tcp_accept(listener);
            if fd >= 0 { serve(fd,&cfg,&root,j::text(&cfg,"token")); std::net::close(fd); }
        }
    }
    std::net::close(listener);
    std::sync::channel_send(channel,j::dump(&root));
    0
}

fn bridge_start(cfg: &Json, root: &Json) -> Json {
    let listener = std::net::tcp_listen("127.0.0.1",0);
    let port = listener_port(listener);
    if listener < 0 || port <= 0 { agent::fail("agy: cannot bind loopback MCP listener"); }
    let channel = std::sync::channel_new();
    let token = nonce();
    let info = j::copy(cfg);
    // The bridge thread must not paint over the ACP thread's live composer.
    info.set("tui",j::flag(false));
    info.set("display_log",j::arr());
    let temp = j::obj();
    temp.set("todos",j::field(root,"todos"));
    info.set("bridge-root",temp);
    info.set("listener",j::num(listener));
    j::put(&info,"token",token.clone());
    std::sync::channel_send(channel,j::dump(&info));
    let thread = std::thread::spawn(bridge_loop,channel);
    if thread < 1 { agent::fail("agy: cannot start MCP listener"); }
    let server = j::parse_json("{\"type\":\"http\",\"name\":\"gauss-tools\"}");
    let header = j::parse_json("{\"name\":\"Authorization\"}");
    j::put(&header,"value",format!("Bearer {}",token));
    j::put(&server,"url",format!("http://127.0.0.1:{}/mcp",port));
    server.set("headers",j::single(header));
    let bridge = j::obj();
    bridge.set("channel",j::num(channel));
    bridge.set("thread",j::num(thread));
    bridge.set("server",server);
    bridge
}

fn bridge_end(bridge: &Json, root: &Json) {
    let channel = j::int(bridge,"channel");
    std::sync::channel_send(channel,"stop");
    std::thread::join(j::int(bridge,"thread"));
    let temp = j::parse_json(std::sync::channel_recv(channel).unwrap());
    root.set("todos",j::field(&temp,"todos"));
    std::sync::channel_drop(channel);
}

fn bridge_call(call: &Json) -> bool {
    let name = j::text(call,"name");
    let mut args = j::field(call,"rawInput");
    if call.has("args") { args = j::field(call,"args"); }
    let server = j::text(&args,"ServerName");
    if server != "" && server != "gauss-tools" { return false; }
    if name.starts_with("mcp__gauss-tools__") { return declared(name.slice(18,name.len())); }
    if name.starts_with("mcp_gauss-tools_") { return declared(name.slice(16,name.len())); }
    let mcp_name = name == "call_mcp_tool" || name == "mcp_tool" || name == "mcp";
    if mcp_name && server == "gauss-tools" { return declared(j::text(&args,"ToolName")); }
    let title = j::text(call,"title");
    if (name == "" || mcp_name) && title.starts_with("MCP Tool ") { return declared(title.slice(9,title.len())); }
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
    // Clack 0.4 has no seek. Read new bytes only, bounding the scan and
    // never passing the provider's session id to a shell.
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

fn acp_update(cfg: &Json, state: &Json, update: &Json) {
    let tag = j::text(update,"sessionUpdate");
    if tag == "agent_message_chunk" {
        tui_chrome::set_phase(cfg,"responding");
        let content = j::field(update,"content");
        let mut text = j::text(state,"text");
        text.push_str(j::text(&content,"text"));
        j::put(state,"text",text);
    } else if tag == "usage_update" {
        let nested = j::field(update,"usage");
        acp_usage(state,&nested,false);
        acp_usage(state,update,false);
        scan_transcript(state);
    } else if tag == "agent_thought_chunk" { tui_chrome::set_phase(cfg,"thinking"); }
    else if tag == "tool_call" { tui_chrome::set_phase(cfg,"running"); }
}

fn acp(cfg: &Json, h: i64, id: i64, method: String, params: Json, state: &Json) -> Json {
    let req = j::parse_json("{\"jsonrpc\":\"2.0\"}");
    req.set("id",j::num(id));
    j::put(&req,"method",method);
    req.set("params",params);
    if !std::process::pipe_write(h,format!("{}\n",j::dump(&req))) { return j::obj(); }
    while true {
        match stream::provider_line(cfg,h) {
            Some(line) => {
                let parsed = std::json::parse(line);
                if parsed.is_ok() {
                    let msg: Json = parsed.unwrap();
                    let kind = j::text(&msg,"method");
                    if kind == "" && j::int(&msg,"id") == id {
                        if msg.has("error") { state.set("failed",j::flag(true)); return j::obj(); }
                        let result = msg.get("result");
                        return result;
                    } else if kind != "" && msg.has("id") {
                        let reply = permission(&msg);
                        if !std::process::pipe_write(h,format!("{}\n",j::dump(&reply))) { break; }
                    } else if kind == "session/update" {
                        let p = j::field(&msg,"params");
                        let update = j::field(&p,"update");
                        acp_update(cfg,state,&update);
                    }
                }
            }
            None => { break; }
        }
    }
    state.set("failed",j::flag(true));
    j::obj()
}

fn acp_session(h: i64, cfg: &Json, msgs: &Json, bridge: &Json, state: &Json) -> bool {
    let init = j::parse_json("{\"protocolVersion\":1,\"clientCapabilities\":{},\"clientInfo\":{\"name\":\"gauss\",\"version\":\"2.1.2\"}}");
    let hello = acp(cfg,h,1,"initialize",init,state);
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
    let session = acp(cfg,h,2,"session/new",create,state);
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
            acp(cfg,h,4 + (i as i64),"session/set_config_option",change,state);
            if j::truth(state,"failed") { return false; }
        }
        i = i + 1;
    }
    let prompt = j::obj();
    j::put(&prompt,"sessionId",sid);
    let mut text = j::dump(msgs);
    if msgs.len() == 1 {
        let first = j::item(msgs,0);
        let blocks = j::blocks(&first);
        text = j::plain(&blocks);
    }
    prompt.set("prompt",j::single(j::block(text)));
    let response = acp(cfg,h,3,"session/prompt",prompt,state);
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
    if std::fs::create_dir_all(folder.clone()).is_err() || std::fs::write_atomic(std::path::join(folder,"agent.md"),spec).is_err() { agent::fail("agy: cannot create isolated agent"); }
    let mut args: Vec<String> = Vec::new();
    args.push("acp");
    args.push("--agent");
    args.push("gauss-bridge");
    args.push("--process-per-session");
    args.push("--disable-telemetry");
    args.push("--add-dir");
    args.push(j::text(cfg,"cwd"));
    let h = usap::spawn_pipe(cfg,agy_bin(),args,dir.clone());
    if h < 1 { std::fs::remove_dir_all(dir); return stream::provider_error(cfg,"could not launch agy acp"); }
    let bridge = bridge_start(cfg,root);
    let state = j::parse_json("{\"order\":[]}");
    let ok = acp_session(h,cfg,msgs,&bridge,&state);
    std::process::pipe_close_stdin(h);
    usap::finish_pipe(cfg,h,true);
    bridge_end(&bridge,root);
    std::fs::remove_dir_all(dir);
    if !ok { if tui_chrome::steer_cancelled(cfg) { return j::arr(); } return stream::provider_error(cfg,"agy ACP failed; check GAUSS_AGY_BIN, login, and HTTP MCP support"); }
    let text = j::text(&state,"text");
    if !j::truth(cfg,"json") { agent::display(cfg,text.clone()); }
    stream::finish(cfg,state,text,total,turn)
}

#[test]
fn declared_only() {
    let native = j::parse_json("{\"name\":\"bash\"}");
    let registered = j::parse_json("{\"name\":\"mcp__gauss-tools__bash\"}");
    let other = j::parse_json("{\"name\":\"mcp__other__bash\"}");
    assert!(!bridge_call(&native));
    assert!(bridge_call(&registered));
    assert!(!bridge_call(&other));
}
