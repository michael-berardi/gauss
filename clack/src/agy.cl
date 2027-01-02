// Clack's std::net has no getsockname and no timed accept. Only request
// the first four bytes of sockaddr_in; bytes 2 and 3 are the big-endian port.
use crate::j::Blank;
#[repr(C)]
struct AddressPrefix { family: u16, high: u8, low: u8 }
#[repr(C)]
struct PollFd { fd: i32, events: i16, revents: i16 }
#[repr(C)]
struct SendTimeout { seconds: i64, micros: i64 }
extern "C" {
    #[axiom] fn getsockname(fd: i32, buf: &AddressPrefix, len: &u32) -> i32;
    #[axiom] fn poll(fd: &PollFd, n: usize, ms: i32) -> i32;
    #[axiom] fn setsockopt(fd: i32, level: i32, name: i32, value: &SendTimeout, len: u32) -> i32;
}
#[cfg(target_os = "macos")]
extern "C" { #[axiom] fn arc4random() -> u32; }
#[cfg(target_os = "linux")]
extern "C" { #[axiom] fn getrandom(buf: &u32, len: usize, flags: u32) -> isize; }

#[cfg(target_os = "macos")]
fn rand_u32() -> u32 { unsafe { arc4random() } }

#[cfg(target_os = "linux")]
fn rand_u32() -> u32 {
    let r: u32 = 0;
    let _ = unsafe { getrandom(&r, 4, 0) };
    r
}

pub fn nonce() -> String {
    let mut s = String::new();
    let mut n: i64 = 0;
    while n < 5 {
        let r = rand_u32();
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
    name == "bash" || name == "todo" || name == "view_image" || name == "usap_subagents" || name == "usap_hub"
}

fn bridge_allowed(name: String) -> bool {
    declared(name.clone()) || name == "load_tools"
}

const TOOL_NAMES: String = "bash, todo, view_image, usap_subagents, usap_hub";

// Models guess names such as read_file or list_tools. The answer says what there is, so the next call can be right.
fn unknown_tool(name: String) -> String {
    format!("There is no tool named {}. The gauss-tools tools are: {}. Use bash to read, list, search or edit files.",tui::truncate(tui_chrome::clean_single(name),80),TOOL_NAMES)
}

// Everything except a declared tool call, which goes through the calls below.
fn mcp(cfg: &Json, msg: &Json, most: i64) -> String {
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
    } else if method == "tools/list" { result.set("tools",request::declarations(cfg,"mcp",most)); }
    else if method == "tools/call" {
        let name = j::text(&params,"name");
        if declared(name.clone()) {
            rpc_error(&reply,-32602,format!("{} needs its arguments as a JSON object",name));
            return j::dump(&reply);
        }
        let known = name == "load_tools";
        result.set("content",j::single(j::block(if known { format!("All gauss-tools tools ({}) are already loaded and ready to call directly; load_tools is retired.",TOOL_NAMES) } else { unknown_tool(name) })));
        result.set("isError",j::flag(!known));
    } else if method != "ping" {
        rpc_error(&reply,-32601,"method not found");
        return j::dump(&reply);
    }
    reply.set("result",result);
    j::dump(&reply)
}

// ---- Bridge sockets: owned by the bridge thread only ----

// The kernel gives up on a write after two seconds without progress, so a client that stops reading cannot hold the bridge.
fn bound_writes(fd: i64) {
    let limit = SendTimeout { seconds:2, micros:0 };
    let mac = std::env::os() == "macos";
    let _ = unsafe { setsockopt(fd as i32,if mac { 65535 } else { 1 },if mac { 4101 } else { 21 },&limit,16) };
}

fn writable(fd: i64) -> bool {
    let item = PollFd { fd:fd as i32, events:4, revents:0 };
    let rc = unsafe { poll(&item,1,0) };
    rc > 0
}

fn send_all(fd: i64, data: String) -> bool { std::net::write(fd,data.clone()) == (data.len() as i64) }

// The client sent its last byte. It may still be reading (a half-closed request), so it always gets the reply, but a hang-up
// looks the same from here, so nothing that must not get lost goes with it.
fn client_finished(fd: i64) -> bool { readable(fd,0) && std::net::read(fd,1) == "" }

fn http_reply(fd: i64, status: String, body: String) -> bool { send_all(fd,http_text(status,body)) }

// A tool call can run for minutes, and MCP clients give up on a request that shows no response headers (Claude Code after
// 60 s). Clients that accept an event stream get the headers at once, a comment every 15 s, and the result when it is ready.
fn stream_open(fd: i64) -> bool { send_all(fd,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n: running\n\n") }

fn http_text(status: String, body: String) -> String {
    format!("HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",status,body.len(),body)
}

// ---- Replies: written in small pieces while the socket has room, so a slow reader never holds up other calls or a cancel ----

fn send_later(state: &Json, call: &Json, data: String, steers: Json, ev: Json) {
    let out = j::obj();
    out.set("id",j::field(call,"id"));
    out.set("fd",j::num(j::int(call,"fd")));
    j::put(&out,"data",data);
    out.set("sent",j::num(0));
    out.set("moved",j::num(std::time::unix_ms()));
    out.set("steers",steers);
    out.set("event",ev);
    let outs = j::field(state,"outs");
    outs.push(out);
    state.set("outs",outs);
}

// Write what fits. A reply that makes no progress for two seconds, or whose client is gone, is dropped, and the steering
// messages it carried go back to the front of the line.
fn flush_replies(cfg: &Json, state: &Json, live: bool) {
    let outs = j::field(state,"outs");
    if outs.len() == 0 { return; }
    let left = j::arr();
    let mut i: usize = 0;
    while i < outs.len() {
        let out = j::item(&outs,i);
        i = i + 1;
        let fd = j::int(&out,"fd");
        // Copying a large reply on every pass to a client that is not reading costs more than sending it.
        let dropped = j::truth(&out,"dropped");
        if live && !dropped && std::time::unix_ms() - j::int(&out,"moved") < 2000 && !writable(fd) { left.push(out); continue; }
        let data = j::text(&out,"data");
        let total = data.len() as i64;
        let from = j::int(&out,"sent");
        let mut at = from;
        let mut broken = !live || dropped;
        while !broken && at < total && writable(fd) {
            let end = if total - at > 2048 { at + 2048 } else { total };
            if send_all(fd,data.slice(at as usize,end as usize)) { at = end; } else { broken = true; }
        }
        let now = std::time::unix_ms();
        if at < total && !broken && (at > from || now - j::int(&out,"moved") < 2000) {
            if at > from { out.set("sent",j::num(at)); out.set("moved",j::num(now)); }
            left.push(out);
            continue;
        }
        let steers = j::field(&out,"steers");
        let ev = j::field(&out,"event");
        if at == total { usap::commit_receipts(cfg,&ev); }
        else if dropped { ev.set("cancelled",j::flag(true)); }
        else { ev.set("delivery_failed",j::flag(true)); }
        ev.remove("mcp_receipts");
        if steers.len() > 0 {
            if at == total { ev.set("delivered_steers",steers); }
            else {
                let newer = j::field(state,"steers");
                let mut k: usize = 0;
                while k < newer.len() { steers.push(j::item(&newer,k)); k = k + 1; }
                state.set("steers",steers);
                // The model has not read them after all, so a wait for workers ends for them again.
                if live { let _ = std::fs::write_atomic(typed_mark(j::text(cfg,"bridge_cancel")),"1"); }
            }
        }
        std::net::close(fd);
        std::sync::channel_send(j::int(cfg,"events-ch"),j::dump(&ev));
    }
    state.set("outs",left);
}

// The client cancelled a call whose reply is still being written: it will not read the rest, so nothing may ride on it.
fn drop_reply(state: &Json, id: String) {
    let outs = j::field(state,"outs");
    let kept = j::arr();
    let mut i: usize = 0;
    while i < outs.len() {
        let out = j::item(&outs,i);
        if j::dump(&j::field(&out,"id")) == id { out.set("dropped",j::flag(true)); }
        kept.push(out);
        i = i + 1;
    }
    state.set("outs",kept);
}

fn steers_in_flight(state: &Json) -> bool {
    let outs = j::field(state,"outs");
    let mut i: usize = 0;
    while i < outs.len() { let steers = j::field(&j::item(&outs,i),"steers"); if steers.len() > 0 { return true; } i = i + 1; }
    false
}

// ---- Tool calls: queued, run on their own thread within a limit, answered by the bridge thread ----

// Names output files, event ids and cancel markers, so it must never repeat within a bridge.
fn next_turn(state: &Json) -> i64 {
    let now = std::time::monotonic_ns();
    let last = j::int(state,"turn");
    let turn = if now > last { now } else { last + 1 };
    state.set("turn",j::num(turn));
    turn
}

fn new_call(msg: &Json, fd: i64, streamed: bool, turn: i64) -> Json {
    let params = j::field(msg,"params");
    let name = j::text(&params,"name");
    let args = j::field(&params,"arguments");
    let call = j::obj();
    call.set("id",j::field(msg,"id"));
    call.set("fd",j::num(fd));
    call.set("streamed",j::flag(streamed));
    call.set("beat",j::num(std::time::unix_ms()));
    call.set("turn",j::num(turn));
    j::put(&call,"callId",format!("mcp-{}",turn));
    j::put(&call,"name",name.clone());
    j::put(&call,"summary",tools::tool_summary(name,&args));
    call.set("input",args);
    call
}

fn call_event(call: &Json, kind: String) -> Json {
    let ev = j::obj();
    j::put(&ev,"event",kind);
    j::put(&ev,"id",j::text(call,"callId"));
    j::put(&ev,"name",j::text(call,"name"));
    j::put(&ev,"summary",j::text(call,"summary"));
    ev
}

fn call_started(call: &Json, events_ch: i64) {
    call.set("started",j::num(std::time::unix_ms()));
    let ev = call_event(call,"tool_start");
    ev.set("input",j::field(call,"input"));
    std::sync::channel_send(events_ch,j::dump(&ev));
}

fn run_call(cfg: &Json, root: &Json, call: &Json) -> Json {
    let item = j::obj();
    j::put(&item,"name",j::text(call,"name"));
    j::put(&item,"id",j::text(call,"callId"));
    item.set("input",j::field(call,"input"));
    let calls = j::single(item);
    let outputs = j::arr();
    tools::execute(root,&calls,&outputs,cfg,j::int(call,"turn"));
    let out = j::item(&outputs,0);
    // Read and encoded here, on the thread of the call: the bridge answers others meanwhile.
    if out.has("images") { out.set("images",images::of_result(&out)); }
    out
}

// Every steering message no client has taken yet, oldest first.
fn waiting_steers(cfg: &Json, state: &Json) -> Json {
    let steers = j::field(state,"steers");
    while true {
        match std::sync::channel_try_recv(j::int(cfg,"steer-ch")) {
            Some(s) => { if s.trim_c() != "" { steers.push(j::strval(s)); } }
            None => { break; }
        }
    }
    state.set("steers",j::copy(&steers));
    steers
}

// A message that has no room beside a result goes into a file in the folder of this run, and the model is told how to read it.
// Its shell results are cut at about 8 KB, so it reads in parts. "" when the file cannot be written.
fn in_a_file(cfg: &Json, text: String) -> String {
    let dir = std::path::parent(j::text(cfg,"bridge_cancel"));
    if j::text(cfg,"bridge_cancel") == "" { return ""; }
    let file = std::path::join(dir,format!("message-{}.txt",std::time::monotonic_ns()));
    if !store::replace_private(file.clone(),text.clone()) { return ""; }
    let part: usize = 7000;
    let more = if text.len() > part { format!(", then tail -c +{} '{}' | head -c {} and so on",part + 1,file,part) } else { String::new() };
    format!("\n\n[message from the user {}]\nIt has {} bytes and is in a file. Read all of it now, then answer it: head -c {} '{}'{}",j::text(cfg,"message_mark"),text.len(),part,file,more)
}

// Queue the answer; the main thread hears about it once it is sent. A steering message rides on a tool result, and it counts
// as delivered only when a client that is certainly connected took that result; otherwise it waits, in order, for the next
// call or the next turn.
fn attach_mcp_receipts(is_usap: bool, preview: bool, closed: bool, has_receipts: bool) -> bool {
    (!preview || is_usap) && !closed && has_receipts
}

fn preview_receipts(receipts: &Json, preview: bool) -> Json {
    if !preview || !receipts.is_array() { return receipts.clone(); }
    let out = j::arr();
    let mut i: usize = 0;
    while i < receipts.len() {
        let key = receipts.at(i).as_str();
        if key != "" {
            out.push(j::strval(if key.starts_with("waited/") { key } else { format!("waited/{}",key) }));
        }
        i = i + 1;
    }
    out
}

fn call_finished(cfg: &Json, root: &Json, call: &Json, out: &Json, state: &Json, answer: bool) {
    let fd = j::int(call,"fd");
    let content = j::text(out,"content");
    let is_err = j::truth(out,"is_error");
    let ev = call_event(call,"tool_end");
    j::put(&ev,"content",content.clone());
    ev.set("is_error",j::flag(is_err));
    ev.set("elapsed_ms",j::num(std::time::unix_ms() - j::int(call,"started")));
    if out.has("atif_ref") { ev.set("atif_ref",j::field(out,"atif_ref")); }
    // Only a todo call changes the list; a call on its own thread has no current copy to report.
    if j::text(call,"name") == "todo" { ev.set("todos",j::field(root,"todos")); ev.set("turn",j::field(call,"turn")); }
    if !answer {
        if j::truth(call,"cancelled") { ev.set("cancelled",j::flag(true)); }
        else { ev.set("delivery_failed",j::flag(true)); }
        std::net::close(fd);
        std::sync::channel_send(j::int(cfg,"events-ch"),j::dump(&ev));
        return;
    }
    let closed = client_finished(fd);
    let short = tools::short_bridge(cfg);
    let mut shown = content;
    let is_usap = j::text(call,"name").starts_with("usap_");
    let preview = short && tools::bridge_bytes(shown.clone()) > 8704;
    if preview {
        shown = if is_usap { usap::bridge_summary(cfg,shown) }
            else { tools::bridge_excerpt(shown,"bridge preview",8704) };
    }
    if attach_mcp_receipts(is_usap, preview, closed, out.has("mcp_receipts")) {
        ev.set("mcp_receipts",preview_receipts(&j::field(out,"mcp_receipts"), preview));
    }
    let steers = j::arr();
    // A preview can fit in the socket even when its reader has stopped; leave steering queued
    // for a complete answer instead of acknowledging it on a preview.
    if !preview && !closed && !steers_in_flight(state) {
        let waiting = waiting_steers(cfg,state);
        let rest = j::arr();
        let mut i: usize = 0;
        while i < waiting.len() {
            let message = j::item(&waiting,i);
            let mut note = format!("\n\n[message from the user {}]\n{}",j::text(cfg,"message_mark"),message.as_str());
            if rest.len() == 0 && short && tools::bridge_bytes(shown.clone()) + tools::bridge_bytes(note.clone()) > 9500 {
                let told = in_a_file(cfg,message.as_str());
                if told != "" { note = told; }
            }
            // What still has no room stays queued, in order.
            if rest.len() > 0 || (short && tools::bridge_bytes(shown.clone()) + tools::bridge_bytes(note.clone()) > 9500) { rest.push(message); }
            else { shown.push_str(note); steers.push(message); }
            i = i + 1;
        }
        if steers.len() > 0 && rest.len() == 0 { let _ = std::fs::remove_file(typed_mark(j::text(cfg,"bridge_cancel"))); }
        state.set("steers",rest);
    } else if preview && !steers_in_flight(state) && waiting_steers(cfg,state).len() > 0 {
        shown.push_str("\n[The user sent a message. It waits for a result that is not cut: make a small call, such as todo list, to get it.]");
    }
    let bmark = budget_mark(j::text(cfg,"bridge_cancel"));
    if j::text(cfg,"bridge_cancel") != "" && std::fs::exists(bmark.clone()) {
        let bread = std::fs::read_to_string(bmark.clone());
        let _ = std::fs::remove_file(bmark);
        if bread.is_ok() {
            let bnote = bread.unwrap().trim_c();
            if bnote != "" && (!short || tools::bridge_bytes(bnote.clone()) < 400) { shown.push_str(format!("\n\n{}",bnote)); }
        }
    }
    let result = j::obj();
    let parts = j::single(j::block(shown));
    let pictures = j::field(out,"images");
    let mut n: usize = 0;
    while pictures.is_array() && n < pictures.len() {
        let img = j::item(&pictures,n);
        if j::text(&img,"type") == "image" {
            let p = j::obj();
            j::put(&p,"type","image");
            j::put(&p,"mimeType",j::text(&img,"mime"));
            j::put(&p,"data",j::text(&img,"data"));
            parts.push(p);
        } else { parts.push(img); }
        n = n + 1;
    }
    result.set("content",parts);
    result.set("isError",j::flag(is_err));
    let reply = rpc_reply(call);
    reply.set("result",result);
    let body = j::dump(&reply);
    send_later(state,call,if j::truth(call,"streamed") { format!("event: message\ndata: {}\n\n",body) } else { http_text("200 OK",body) },steers,ev);
}

fn call_worker(inbox: i64) -> i64 {
    let job = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let cfg = j::field(&job,"cfg");
    let call = j::field(&job,"call");
    let root = j::parse_json("{\"todos\":[]}");
    std::sync::channel_send(j::int(&job,"reply"),j::dump(&run_call(&cfg,&root,&call)));
    0
}

// The file that says the user wrote and the model has not read it yet. It ends one wait for workers.
pub fn typed_mark(cancel_file: String) -> String { format!("{}.typed",cancel_file) }
pub fn budget_mark(cancel_file: String) -> String { format!("{}.budget",cancel_file) }

fn cancel_marker(cfg: &Json, call: &Json) -> String {
    let base = j::text(cfg,"bridge_cancel");
    if base == "" { return String::new(); }
    format!("{}.{}",base,j::int(call,"turn"))
}

fn start_call(cfg: &Json, call: &Json, events_ch: i64) -> bool {
    let inbox = std::sync::channel_new();
    let reply = std::sync::channel_new();
    let own = j::copy(cfg);
    j::put(&own,"call_cancel",cancel_marker(cfg,call));
    let job = j::obj();
    job.set("cfg",own);
    job.set("call",j::copy(call));
    job.set("reply",j::num(reply));
    std::sync::channel_send(inbox,j::dump(&job));
    let thread = std::thread::spawn(call_worker,inbox);
    call_started(call,events_ch);
    if thread < 1 { std::sync::channel_drop(inbox); std::sync::channel_drop(reply); return false; }
    call.set("inbox",j::num(inbox));
    call.set("reply",j::num(reply));
    call.set("thread",j::num(thread));
    true
}

// bash obeys --max-parallel. Dispatches run one at a time: each checks its ownedPaths against the runs already published.
fn lane_limit(cfg: &Json, name: String) -> i64 {
    if name == "bash" { return core::parallel(j::int(cfg,"max-parallel"),32); }
    if name == "usap_subagents" { return 1; }
    4
}

fn has_open(calls: &Json, id: String) -> bool {
    let mut i: usize = 0;
    while i < calls.len() { if j::dump(&j::field(&j::item(calls,i),"id")) == id { return true; } i = i + 1; }
    false
}

fn is_cancelled(state: &Json, call: &Json) -> bool {
    let ids = j::field(state,"cancel");
    let id = j::dump(&j::field(call,"id"));
    let mut i: usize = 0;
    while i < ids.len() { if j::item(&ids,i).as_str() == id { return true; } i = i + 1; }
    false
}

// Answer finished calls, keep open streams alive, and start waiting calls in order while their tool has room.
// `live` is false once the provider has gone: nothing is written and no waiting call starts. Returns the calls left.
fn step_calls(cfg: &Json, root: &Json, calls: &Json, state: &Json, live: bool) -> Json {
    let events_ch = j::int(cfg,"events-ch");
    let open = j::arr();
    let used = j::obj();
    let mut i: usize = 0;
    while i < calls.len() {
        let call = j::item(calls,i);
        i = i + 1;
        let fd = j::int(&call,"fd");
        let running = j::int(&call,"thread") > 0;
        if is_cancelled(state,&call) {
            if !running { std::net::close(fd); continue; }
            let marker = cancel_marker(cfg,&call);
            if marker != "" { let _ = std::fs::write_atomic(marker,"1"); }
            call.set("cancelled",j::flag(true));
        }
        if running {
            match std::sync::channel_try_recv(j::int(&call,"reply")) {
                Some(raw) => {
                    std::thread::join(j::int(&call,"thread"));
                    std::sync::channel_drop(j::int(&call,"inbox"));
                    std::sync::channel_drop(j::int(&call,"reply"));
                    let out = j::parse_json(raw);
                    call_finished(cfg,root,&call,&out,state,live && !j::truth(&call,"cancelled"));
                    continue;
                }
                None => {}
            }
            let name = j::text(&call,"name");
            used.set(name.clone(),j::num(j::int(&used,name) + 1));
        } else if !live { std::net::close(fd); continue; }
        let now = std::time::unix_ms();
        if live && j::truth(&call,"streamed") && now - j::int(&call,"beat") >= 15000 {
            if writable(fd) { let _ = send_all(fd,": running\n\n"); }
            call.set("beat",j::num(now));
        }
        open.push(call);
    }
    state.set("cancel",j::arr());
    let left = j::arr();
    i = 0;
    while i < open.len() {
        let call = j::item(&open,i);
        i = i + 1;
        let name = j::text(&call,"name");
        if live && j::int(&call,"thread") < 1 && j::int(&used,name.clone()) < lane_limit(cfg,name.clone()) {
            if !start_call(cfg,&call,events_ch) {
                let out = j::obj();
                j::put(&out,"content",format!("{}: could not start a thread for this call",name));
                out.set("is_error",j::flag(true));
                call_finished(cfg,root,&call,&out,state,true);
                continue;
            }
            used.set(name.clone(),j::num(j::int(&used,name) + 1));
        }
        left.push(call);
    }
    left
}

// Returns true when the connection now belongs to a call or its reply, false when the caller should close it.
fn serve(fd: i64, cfg: &Json, root: &Json, calls: &Json, state: &Json) -> bool {
    let mut wire = String::new();
    let start = std::time::unix_ms();
    while !wire.contains("\r\n\r\n") {
        if wire.len() > 16384 || std::time::unix_ms() - start > 3000 || !readable(fd,1000) { return false; }
        let chunk = std::net::read(fd,8192);
        if chunk == "" { return false; }
        wire.push_str(chunk);
    }
    let pos: i64 = wire.find("\r\n\r\n");
    if pos < 0 { return false; }
    let headers = wire.slice(0,pos as usize).split("\r\n");
    if !headers[0].starts_with("POST /mcp HTTP/") { http_reply(fd,"405 Method Not Allowed",""); return false; }
    let mut auth = false;
    let mut len: i64 = -1;
    let mut streamed = false;
    let mut i: usize = 1;
    while i < headers.len() {
        let line = headers[i].clone();
        if line.to_lowercase().starts_with("authorization:") { auth = line.slice(14,line.len()).trim_c() == format!("Bearer {}",j::text(cfg,"token")); }
        if line.to_lowercase().starts_with("accept:") { streamed = line.to_lowercase().contains("text/event-stream"); }
        if line.to_lowercase().starts_with("content-length:") { len = line.slice(15,line.len()).trim_c().parse_i64().unwrap_or(-1); }
        i = i + 1;
    }
    if !auth { http_reply(fd,"401 Unauthorized",""); return false; }
    if len <= 0 || len > 1048576 { http_reply(fd,"400 Bad Request",""); return false; }
    let mut body = wire.slice((pos as usize) + 4,wire.len());
    while (body.len() as i64) < len {
        if std::time::unix_ms() - start > 5000 || !readable(fd,1000) { return false; }
        let chunk = std::net::read(fd,8192);
        if chunk == "" { return false; }
        body.push_str(chunk);
    }
    let parsed = std::json::parse(body);
    if parsed.is_err() { http_reply(fd,"400 Bad Request",""); return false; }
    let msg: Json = parsed.unwrap();
    if j::text(&msg,"jsonrpc") != "2.0" { http_reply(fd,"400 Bad Request",""); return false; }
    let params = j::field(&msg,"params");
    if !msg.has("id") {
        if j::text(&msg,"method") == "notifications/cancelled" && params.has("requestId") {
            // Only what is open now: a cancel that arrives after the answer must not stop a later call with the same id.
            let id = j::dump(&j::field(&params,"requestId"));
            if has_open(calls,id.clone()) {
                let ids = j::field(state,"cancel");
                ids.push(j::strval(id));
                state.set("cancel",ids);
            } else { drop_reply(state,id); }
        }
        http_reply(fd,"202 Accepted","");
        return false;
    }
    let name = j::text(&params,"name");
    if j::text(&msg,"method") != "tools/call" || !declared(name.clone()) || !params.get("arguments").is_object() {
        http_reply(fd,"200 OK",mcp(cfg,&msg,tools::longest_call(j::text(cfg,"provider"))));
        return false;
    }
    let replies = j::field(state,"outs");
    if calls.len() + replies.len() >= 64 {
        let reply = rpc_reply(&msg);
        rpc_error(&reply,-32000,"64 tool calls are already open; wait for one to finish");
        http_reply(fd,"200 OK",j::dump(&reply));
        return false;
    }
    let events_ch = j::int(cfg,"events-ch");
    if name == "todo" {
        let call = new_call(&msg,fd,false,next_turn(state));
        call_started(&call,events_ch);
        let out = run_call(cfg,root,&call);
        call_finished(cfg,root,&call,&out,state,true);
        return true;
    }
    if streamed && !stream_open(fd) { return false; }
    calls.push(new_call(&msg,fd,streamed,next_turn(state)));
    true
}

pub fn uuid() -> String {
    let digits = "0123456789abcdef";
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < 32 {
        if i == 8 || i == 12 || i == 16 || i == 20 { out.push_str("-"); }
        let r = rand_u32();
        let mut v = ((r as i64) % 16 + 16) % 16;
        if i == 12 { v = 4; }
        if i == 16 { v = 8 + v % 4; }
        out.push_str(digits.slice(v as usize,(v + 1) as usize));
        i = i + 1;
    }
    out
}

fn bridge_loop(channel: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(channel).unwrap());
    let root = j::field(&cfg,"bridge-root");
    let listener = j::int(&cfg,"listener");
    let state = j::parse_json("{\"cancel\":[],\"steers\":[],\"outs\":[]}");
    let mut calls = j::arr();
    while true {
        match std::sync::channel_try_recv(channel) {
            Some(stop) => { let _ = stop; break; }
            None => {}
        }
        let replies = j::field(&state,"outs");
        let mut accepted: i64 = 0;
        let drain_start = std::time::unix_ms();
        let mut wait_ms: i32 = if calls.len() + replies.len() > 0 { 10 } else { 50 };
        while accepted < 16 && (accepted == 0 || std::time::unix_ms() - drain_start < 250) && readable(listener,wait_ms) {
            wait_ms = 0;
            accepted = accepted + 1;
            let fd = std::net::tcp_accept(listener);
            if fd >= 0 {
                bound_writes(fd);
                if !serve(fd,&cfg,&root,&calls,&state) { std::net::close(fd); }
            }
        }
        if calls.len() > 0 { calls = step_calls(&cfg,&root,&calls,&state,true); }
        flush_replies(&cfg,&state,true);
    }
    std::net::close(listener);
    // bridge_end sets the cancel marker before it asks for the stop, so running calls end within one poll.
    calls = step_calls(&cfg,&root,&calls,&state,false);
    while calls.len() > 0 { std::time::sleep_ms(10); calls = step_calls(&cfg,&root,&calls,&state,false); }
    flush_replies(&cfg,&state,false);
    let unsent = waiting_steers(&cfg,&state);
    let mut i: usize = 0;
    while i < unsent.len() { std::sync::channel_send(j::int(&cfg,"steer-ch"),j::item(&unsent,i).as_str()); i = i + 1; }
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
    if j::text(cfg,"provider") == "agy" && cfg.has("steer") && j::text(cfg,"message_mark") == "" { j::put(cfg,"message_mark",uuid().slice(0,8)); }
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

// What a worker call did, without the workers' own words: a failed one quotes its provider's error.
fn worker_states(result: String) -> String {
    let parsed = std::json::parse(result.clone());
    // A long result was cut in the middle and is no longer JSON.
    if parsed.is_err() { return store::preview(result.split("\"output\"")[0].clone(),400); }
    let value: Json = parsed.unwrap();
    let runs = if value.is_array() { value } else { j::single(value) };
    let mut out = String::new();
    let mut i: usize = 0;
    while i < runs.len() {
        let run = j::item(&runs,i);
        // A status asked for one worker carries just that one.
        let workers = if run.has("worker") { j::single(j::field(&run,"worker")) } else { j::field(&run,"workers") };
        let mut line = format!("{} {}",j::text(&run,"runId"),j::text(&run,"state"));
        let mut n: usize = 0;
        while workers.is_array() && n < workers.len() {
            let w = j::item(&workers,n);
            line = format!("{}{} {}",line,if n == 0 { format!(": {}",j::text(&w,"label")) } else { format!(", {}",j::text(&w,"label")) },j::text(&w,"status"));
            if w.has("verdict") { line.push_str(format!(" [{}]",j::text(&w,"verdict"))); }
            n = n + 1;
        }
        out = if out == "" { line } else { format!("{}\n{}",out,line) };
        i = i + 1;
    }
    if out == "" { "no runs" } else { store::preview(out,400) }
}

// One line per finished call, kept until the model call ends, so a run that is stopped halfway can say what it did.
pub fn keep_work(cfg: &Json, line: String) {
    let all = if cfg.get("work").is_array() { j::field(cfg,"work") } else { j::arr() };
    let work = j::arr();
    let mut i: usize = if all.len() >= 64 { 1 } else { 0 };
    if i > 0 { cfg.set("work_dropped",j::num(j::int(cfg,"work_dropped") + 1)); }
    while i < all.len() { work.push(j::item(&all,i)); i = i + 1; }
    work.push(j::strval(line));
    cfg.set("work",work);
}

pub fn work_line(name: String, did: String, content: String, failed: bool) -> String {
    let result = content.trim_c();
    // A command's last lines carry its status.
    let shown = if name == "bash" && failed && result.len() > 400 {
        format!("{}\n[...]\n{}",store::preview(result.clone(),196),store::tail_preview(result,196))
    } else if name == "bash" { store::tail_preview(result,400) } else if name.starts_with("usap_") { worker_states(result) } else { store::preview(result,400) };
    format!("- {}: {}\n  => {}",name,did.trim_c().replace("\n","\n  "),shown.replace("\n","\n     "))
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
                        if cfg.has("atif") { atif::bridge_event(cfg,&ev); }
                        if kind == "tool_start" {
                            saw_tool = true;
                            bridge.set("running",j::num(j::int(bridge,"running") + 1));
                            let id = j::text(&ev,"id");
                            let name = j::text(&ev,"name");
                            let summary = j::text(&ev,"summary");
                            let input = j::field(&ev,"input");
                            tui_chrome::tool_start(cfg,id.clone(),name.clone(),summary.clone(),&input);
                            let command = j::text(&input,"command");
                            let did = store::preview(if name == "bash" && command != "" { command } else { summary.clone() },500);
                            j::put(bridge,format!("did-{}",id),did.clone());
                            agent::log_call(cfg,root,id.clone(),name.clone(),did,"");
                            cfg.set("live_tool_calls",j::num(j::int(cfg,"live_tool_calls") + 1));
                            agent::report_worker_progress(cfg,format!("{}: {}",name,store::preview(summary,80)),false);
                            ui_transcript::emit_tool_call(cfg,id,name,&input);
                        } else if kind == "tool_end" {
                            saw_tool = true;
                            bridge.set("running",j::num(j::int(bridge,"running") - 1));
                            if j::truth(&ev,"delivery_failed") { bridge.set("delivery_failed",j::flag(true)); }
                            else if !j::truth(&ev,"cancelled") {
                                bridge.set("delivery_failed",j::flag(false));
                                bridge.set("delivered",j::num(j::int(bridge,"delivered") + 1));
                            }
                            let id = j::text(&ev,"id");
                            let name = j::text(&ev,"name");
                            let summary = j::text(&ev,"summary");
                            let content = j::text(&ev,"content");
                            let is_err = j::truth(&ev,"is_error");
                            let elapsed_ms = j::int(&ev,"elapsed_ms");
                            let todos = j::field(&ev,"todos");
                            // Replies can finish out of order; an older list must not replace a newer one.
                            if todos.is_array() && j::int(&ev,"turn") > j::int(bridge,"todo_turn") {
                                bridge.set("todo_turn",j::field(&ev,"turn"));
                                root.set("todos",todos.clone());
                                cfg.set("live_todos",todos);
                            }
                            if name == "todo" {
                                let lists = if bridge.get("lists").is_array() { j::field(bridge,"lists") } else { j::arr() };
                                lists.push(j::strval(if is_err { "" } else { content.clone() }));
                                bridge.set("lists",lists);
                            }
                            let err_line = if is_err { tui_chrome::step_failure(content.clone(),120) } else { String::new() };
                            tui_chrome::tool_end(cfg,id.clone(),name.clone(),summary.clone(),!is_err,elapsed_ms,err_line);
                            agent::report_worker_progress(cfg,format!("{}: {}",name,store::preview(summary,80)),false);
                            let line = work_line(name.clone(),j::text(bridge,format!("did-{}",id)),content.clone(),is_err);
                            keep_work(cfg,line.clone());
                            agent::log_call(cfg,root,id.clone(),name.clone(),"",line);
                            ui_transcript::emit_tool_result(cfg,id,name,content,is_err);
                            let deliv = j::field(&ev,"delivered_steers");
                            if deliv.is_array() && deliv.len() > 0 {
                                let rec = if cfg.get("delivered").is_array() { j::field(cfg,"delivered") } else { j::arr() };
                                let mut di: usize = 0;
                                while di < deliv.len() {
                                    let stxt = j::item(&deliv,di).as_str();
                                    ui_transcript::emit_user(cfg,stxt.clone());
                                    agent::log_message(cfg,stxt.clone());
                                    let row = j::obj();
                                    j::put(&row,"role","user");
                                    j::put(&row,"text",stxt);
                                    rec.push(row);
                                    di = di + 1;
                                }
                                cfg.set("delivered",rec);
                                cfg.set("reply_due",j::flag(true));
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
    if steer_ch >= 0 && !j::truth(bridge,"own_messages") {
        let queued = tui_chrome::pop_steering(cfg);
        // The mark comes first: the thread that takes the messages removes it.
        let mark = typed_mark(j::text(bridge,"cancel_file"));
        if queued.len() > 0 { let _ = std::fs::write_atomic(mark,"1"); }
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
                    if s.trim_c() != "" { q.push(j::strval(s)); restored = true; }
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

// agy ends the whole turn when a call is refused, so every call to gauss-tools goes through: the bridge runs only its own
// tools and answers any other name with the list of them. Other servers and agy's native tools stay refused.
fn call_args(call: &Json) -> Json {
    if call.get("args").is_object() { j::field(call,"args") } else { j::field(call,"rawInput") }
}

fn bridge_call(call: &Json) -> bool {
    let name = j::text(call,"name");
    let args = call_args(call);
    let server = j::text(&args,"ServerName");
    if server != "" && server != "gauss-tools" { return false; }
    if name.starts_with("mcp__gauss-tools__") { return true; }
    // With single underscores the server could be another one whose name only starts like ours.
    if name.starts_with("mcp_gauss-tools_") { return bridge_allowed(name.slice(16,name.len())); }
    let mcp_name = name == "call_mcp_tool" || name == "mcp_tool" || name == "mcp";
    if mcp_name && server == "gauss-tools" { return true; }
    let title = j::text(call,"title");
    if (name == "" || mcp_name) && title.starts_with("MCP Tool ") { return bridge_allowed(title.slice(9,title.len())); }
    false
}

fn permission(cfg: &Json, root: &Json, bridge: &Json, msg: &Json, state: &Json) -> Json {
    let reply = rpc_reply(msg);
    if j::text(msg,"method") != "session/request_permission" {
        rpc_error(&reply,-32601,"ACP method not permitted");
        return reply;
    }
    let params = j::field(msg,"params");
    let call = j::field(&params,"toolCall");
    let allow = bridge_call(&call);
    if !allow {
        // Like any call it ends the words before it, which are progress. Only what comes after it can be the answer.
        read_lists(bridge,state,false);
        // Not under its name: a refused `todo` of another server is no list of ours.
        agent::step_begins(cfg,root,state,"");
        j::put(state,"refused",asked_for(&call));
    }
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

// What a refused call wanted, for the message that explains it.
fn asked_for(call: &Json) -> String {
    let args = call_args(call);
    let server = j::text(&args,"ServerName");
    let mut name = j::text(&args,"ToolName");
    if name == "" { name = j::text(call,"name"); }
    if name == "" { name = j::text(call,"title"); }
    if name == "" { return "a tool without a name"; }
    tui::truncate(tui_chrome::clean_single(if server != "" { format!("{} of the MCP server {}",name,server) } else { name }),120)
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

// A growing unfinished record is activity too. Keep its size separate from the offset of parsed lines.
fn scan_transcript(state: &Json) -> bool {
    let path = j::text(state,"transcript");
    if path == "" || !std::fs::is_file(path.clone()) { return false; }
    let size = std::fs::file_size(path.clone());
    let mut cursor = j::field(state,"cursor");
    let mut offset = j::int(&cursor,"offset");
    if size < offset { cursor = j::obj(); offset = 0; }
    let grew = size > j::int(&cursor,"size");
    cursor.set("size",j::num(size));
    state.set("cursor",j::copy(&cursor));
    if size <= offset || size - offset > 67108864 { return grew; }
    let read = std::fs::read_range(path,offset,size - offset);
    if read.is_err() { return grew; }
    // Split as bytes: the offset counts what is in the file, also where that is not valid UTF-8.
    let bytes = read.unwrap();
    let mut start: usize = 0;
    let mut i: usize = 0;
    while i < bytes.len() {
        if bytes[i] == 10 {
            planner_step(&cursor,images::bytes_text(&bytes[start..i]));
            start = i + 1;
        }
        i = i + 1;
    }
    offset = offset + (start as i64);
    cursor.set("offset",j::num(offset));
    state.set("cursor",cursor);
    grew
}

// `end` marks the totals of the finished run, where a reported zero is a count and replaces the live value.
fn acp_meter(state: &Json, u: &Json, aliases: String, key: String, end: bool) {
    let n = token_field(u,aliases.clone());
    let mut reported = n > 0;
    if end && !reported {
        let names = aliases.split(" ");
        let mut i: usize = 0;
        while i < names.len() { if u.get(names[i].clone()).is_int() { reported = true; } i = i + 1; }
    }
    if reported { state.set(key,j::num(n)); }
}

fn acp_usage(state: &Json, u: &Json, end: bool) {
    acp_meter(state,u,"inputTokens input_tokens","input",end);
    acp_meter(state,u,"cachedReadTokens cacheReadTokens cache_read_tokens cachedTokens","cacheRead",end);
    acp_meter(state,u,"cachedWriteTokens cacheWriteTokens cache_write_tokens","cacheWrite",end);
    acp_meter(state,u,"outputTokens output_tokens","output",end);
    acp_meter(state,u,"size contextWindow maxTokens","contextWindow",false);
    acp_meter(state,u,"used totalTokens total_tokens contextTokens","contextTokens",false);
    if !end { acp_meter(state,u,"used totalTokens total_tokens","lastOccupancy",false); }
    stream::reported_cost(state,u);
}

// agy counts each prompt of a session on its own; its transcript, when there is one, counts all of them.
fn earlier(state: &Json, key: String) -> i64 { j::int(&j::field(state,"earlier"),key) }

fn total_cost(state: &Json) -> f64 { j::decimal(state,"costUsd") + j::decimal(&j::field(state,"earlier"),"costUsd") }

fn has_cost(state: &Json) -> bool { state.has("costUsd") || j::field(state,"earlier").has("costUsd") }

// Before another prompt in the same session: what the last one used is kept, and the live values start again.
fn next_round(state: &Json) {
    let kept = j::obj();
    let mut keys = "input cacheRead cacheWrite output".split(" ");
    let mut i: usize = 0;
    while i < keys.len() {
        kept.set(keys[i].clone(),j::num(earlier(state,keys[i].clone()) + j::int(state,keys[i].clone())));
        state.set(keys[i].clone(),j::num(0));
        i = i + 1;
    }
    if has_cost(state) { kept.set("costUsd",j::parse_json(format!("{}",total_cost(state)))); }
    kept.set("contextTokens",j::num(if j::int(state,"contextTokens") > 0 { j::int(state,"contextTokens") } else { earlier(state,"contextTokens") }));
    state.remove("costUsd");
    state.set("contextTokens",j::num(0));
    state.set("lastOccupancy",j::num(0));
    state.set("earlier",kept);
}

// The totals of the whole session, for the finished turn.
fn settle_usage(state: &Json) {
    let step = build_live_step(state);
    let mut keys = "input cacheRead cacheWrite output costUsd contextTokens".split(" ");
    let mut i: usize = 0;
    while i < keys.len() {
        if step.has(keys[i].clone()) { state.set(keys[i].clone(),j::field(&step,keys[i].clone())); }
        i = i + 1;
    }
    state.set("earlier",j::obj());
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
        step.set("input",j::num(j::int(state,"input") + earlier(state,"input")));
        step.set("cacheRead",j::num(j::int(state,"cacheRead") + earlier(state,"cacheRead")));
        step.set("cacheWrite",j::num(j::int(state,"cacheWrite") + earlier(state,"cacheWrite")));
        step.set("output",j::num(j::int(state,"output") + earlier(state,"output")));
        let mut ctx = j::int(state,"contextTokens");
        if ctx <= 0 { ctx = j::int(state,"input") + j::int(state,"cacheRead") + j::int(state,"cacheWrite"); }
        if ctx <= 0 { ctx = earlier(state,"contextTokens"); }
        step.set("contextTokens",j::num(ctx));
    }
    let win = j::int(state,"contextWindow");
    if win > 0 { step.set("contextWindow",j::num(win)); }
    if has_cost(state) { step.set("costUsd",j::parse_json(format!("{}",total_cost(state)))); }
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
    let _ = scan_transcript(state);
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

fn call_name(call: &Json) -> String {
    let name = j::text(call,"name");
    let args = call_args(call);
    let title = j::text(call,"title");
    if j::text(&args,"ToolName") != "todo" && name != "todo" && !name.ends_with("_todo") && title != "todo" && title != "MCP Tool todo" { return name; }
    // The list of another server is a step like any other.
    if bridge_call(call) { "todo" } else { "" }
}

// agy reports a failure of its service as words of the model: one piece of its own, "\n⚠ <what failed>\n", and then a normal end.
fn sounds_failed(chunk: String) -> bool { chunk.starts_with("\n⚠") && chunk.ends_with("\n") }

// More came after the warning, so the run went on and the warning is only a part of what was said.
fn take_warning(state: &Json) {
    let held = j::text(state,"warning");
    if held == "" { return; }
    j::put(state,"warning","");
    j::put(state,"text",format!("{}{}",j::text(state,"text"),held));
    j::put(state,"answer",format!("{}{}",j::text(state,"answer"),held));
}

// The failure that ended a prompt in place of an answer, or "". `said` is all the prompt brought, `used` the tokens it took.
fn service_failure(state: &Json, said: String, used: i64) -> String {
    let held = j::text(state,"warning");
    if held != "" { j::put(state,"warning",""); return bare_warning(held); }
    if used > 0 || !said.trim_c().starts_with("⚠") { return ""; }
    let text = j::text(state,"text");
    j::put(state,"text",text.slice(0,text.len() - said.len()));
    state.set("words",j::num(j::int(state,"words_before")));
    j::put(state,"answer","");
    bare_warning(said)
}

// Generic mid-stream HTTP 400 ("Request contains an invalid argument.") during session/prompt:
// distinct from setup/schema 400s (e.g. "no such field" or session/new failures), which still fail fast.
fn mid_turn_invalid_arg(state: &Json, why: String) -> bool {
    if !j::truth(state,"asked") || lasting(why.clone()) { return false; }
    let low = why.to_lower();
    low.contains("request contains an invalid argument") && !low.contains("no such field")
}

// Why a run of agy ended, when its last words or its error reply name a cause, and whether that passes by itself.
fn note_cause(state: &Json) {
    let held = j::text(state,"warning");
    if held != "" {
        j::put(state,"warning","");
        if j::text(state,"error_msg") == "" { j::put(state,"error_msg",bare_warning(held)); }
    }
    let why = j::text(state,"error_msg");
    if why != "" && passing(why.clone()) {
        state.set("broke",j::flag(true));
        state.set("answered",j::flag(true));
        state.remove("gone");
    } else if why != "" && mid_turn_invalid_arg(state,why.clone()) {
        state.set("broke",j::flag(true));
        state.set("answered",j::flag(true));
        state.set("invalid_arg",j::flag(true));
        state.remove("gone");
    } else if lasting(why) { state.remove("broke"); }
}

fn bare_warning(raw: String) -> String { tui_chrome::clean_single(raw.trim_c().replace("⚠\u{fe0f}","").replace("⚠","")).trim_c() }

// A failure that passes by itself. A used-up quota or a missing sign-in does not.
fn passing(why: String) -> bool {
    if lasting(why.clone()) { return false; }
    names_one(why,"unavailable|overloaded|failed to construct executor|failed to get|deadline exceeded|timed out|timeout|connection|network|internal error|(code 500)|(code 502)|(code 503)|(code 504)|eof|try again")
}

fn lasting(why: String) -> bool { names_one(why,"quota|limit|exhausted|upgrade|sign in|log in|logged in|permission|denied") }

fn names_one(why: String, words: String) -> bool {
    let low = why.to_lower();
    let list = words.split("|");
    let mut i: usize = 0;
    while i < list.len() { if low.contains(list[i].clone()) { return true; } i = i + 1; }
    false
}

// Failed tool execution (including a non-zero shell exit) is not a broken
// transport. Only trust ACP tool events for this server, never assistant prose.
fn track_delivery(bridge: &Json, update: &Json) {
    let id = j::text(update,"toolCallId");
    let key = format!("acp:{}",id);
    let status = j::text(update,"status");
    if bridge_call(update) {
        if !bridge.has(key.clone()) { bridge.set(key.clone(),j::num(j::int(bridge,"delivered"))); }
    } else if !bridge.has(key.clone()) { return; }
    if status != "failed" && status != "completed" { return; }
    let before = j::int(bridge,key.clone());
    bridge.remove(key);
    if status == "completed" { bridge.set("delivery_failed",j::flag(false)); return; }
    let reason = format!("{} {} {}",j::dump(&j::field(update,"error")),j::dump(&j::field(update,"content")),j::dump(&j::field(update,"rawOutput"))).to_lower();
    let transport = names_one(reason.clone(),"connection refused|connect: operation timed out|dial tcp|rejected by transport|transport closed|connection reset by peer|failed to connect|bridge unavailable|mcp server disconnected|connection timed out");
    // A delivered bash error may itself quote a network failure. Do not
    // treat a command diagnostic as a failure of the MCP connection.
    if reason.contains("[exit ") { return; }
    if transport || (before == j::int(bridge,"delivered") && !update.has("content") && !update.has("rawOutput") && !update.has("error")) {
        bridge.set("delivery_failed",j::flag(true));
    }
}

fn acp_update(cfg: &Json, root: &Json, state: &Json, base_ui: &Json, update: &Json) {
    let tag = j::text(update,"sessionUpdate");
    if tag == "agent_message_chunk" {
        let content = j::field(update,"content");
        let chunk = j::text(&content,"text");
        let part = j::text(update,"messageId");
        // The last paragraph of an answer belongs to the message before it; a failure is a message of its own.
        let own = part == "" || part != j::text(state,"part");
        if chunk != "" { j::put(state,"part",part); }
        if own && sounds_failed(chunk.clone()) {
            take_warning(state);
            j::put(state,"warning",chunk);
        } else if chunk != "" {
            take_warning(state);
            state.set("words",j::num(j::int(state,"words") + (chunk.trim_c().len() as i64)));
            let mut text = j::text(state,"text");
            text.push_str(chunk.clone());
            if j::env("GAUSS_WORKER") == "1" { j::put(cfg,"progress_said",store::tail_preview(text.clone(),600)); }
            j::put(state,"text",text);
            let mut said = j::text(state,"answer");
            said.push_str(chunk);
            j::put(state,"answer",said);
        }
        tui_chrome::set_phase(cfg,"responding");
    } else if tag == "usage_update" {
        let nested = j::field(update,"usage");
        // Tokens are counted for words of the model, never for a failure: then the warning was a part of the answer.
        let meta = j::field(update,"_meta");
        let counted = token_field(&j::field(&j::field(&meta,"antigravity"),"turnUsage"),"outputTokens output_tokens");
        if counted > j::int(state,"counted") { take_warning(state); state.set("counted",j::num(counted)); }
        acp_usage(state,&nested,false);
        acp_usage(state,update,false);
        let _ = scan_transcript(state);
        push_live_usage(cfg,root,state,base_ui);
    } else if tag == "agent_thought_chunk" { tui_chrome::set_phase(cfg,"thinking"); }
    else if tag == "tool_call" { agent::tally(cfg,0,1); take_warning(state); agent::step_begins(cfg,root,state,call_name(update)); tui_chrome::set_phase(cfg,"running"); }
}

// How long agy may stay silent with no tool running. The variable is for tests.
fn quiet_limit_ms() -> i64 {
    let set = j::env("GAUSS_AGY_QUIET_MS").parse_i64().unwrap_or(0);
    if set > 0 { set } else { 300000 }
}

fn acp_poll_line(cfg: &Json, root: &Json, bridge: &Json, state: &Json, base_ui: &Json, h: i64) -> Option<String> {
    let mut start = std::time::monotonic_ns();
    let mut last_scan = j::int(state,"last_scan_ns");
    if last_scan <= 0 { last_scan = start; state.set("last_scan_ns",j::num(last_scan)); }
    let mut empty: i64 = 0;
    let limit = quiet_limit_ms() * 1000000;
    while std::time::monotonic_ns() - start < limit {
        if drain_bridge(cfg,root,bridge) || j::int(bridge,"running") > 0 { start = std::time::monotonic_ns(); }
        tui_chrome::poll_steering(cfg);
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return None; }
        let now = std::time::monotonic_ns();
        if now - last_scan >= 1500000000 || now - last_scan >= limit / 2 {
            last_scan = now;
            state.set("last_scan_ns",j::num(last_scan));
            if scan_transcript(state) { start = std::time::monotonic_ns(); }
            push_live_usage(cfg,root,state,base_ui);
        }
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,80) {
            Some(line) => { return Some(line); }
            None => {
                if std::time::monotonic_ns() - began < 40000000 { empty = empty + 1; } else { empty = 0; }
                if empty >= 3 { j::put(state,"lost","agy ended before it finished the turn"); return None; }
            }
        }
    }
    j::put(state,"lost",format!("agy sent nothing for {} seconds",limit / 1000000000));
    state.set("broke",j::flag(true));
    None
}

fn acp(cfg: &Json, root: &Json, bridge: &Json, base_ui: &Json, h: i64, id: i64, method: String, params: Json, state: &Json) -> Json {
    let req = j::parse_json("{\"jsonrpc\":\"2.0\"}");
    req.set("id",j::num(id));
    j::put(&req,"method",method.clone());
    req.set("params",params);
    if !std::process::pipe_write(h,format!("{}\n",j::dump(&req))) {
        j::put(state,"lost",format!("agy ended before it answered {}",method));
        state.set("failed",j::flag(true));
        return j::obj();
    }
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
                        let reply = permission(cfg,root,bridge,&msg,state);
                        if !std::process::pipe_write(h,format!("{}\n",j::dump(&reply))) { break; }
                    } else if kind == "session/update" {
                        let p = j::field(&msg,"params");
                        let update = j::field(&p,"update");
                        let call = j::text(&update,"sessionUpdate") == "tool_call";
                        if call { read_lists(bridge,state,false); }
                        if call || j::text(&update,"sessionUpdate") == "tool_call_update" { track_delivery(bridge,&update); }
                        acp_update(cfg,root,state,base_ui,&update);
                        if call && call_name(&update) == "todo" { state.set("todo_calls",j::num(j::int(state,"todo_calls") + 1)); }
                    }
                }
            }
            None => { break; }
        }
    }
    state.set("failed",j::flag(true));
    j::obj()
}

// The list as each of its updates left it, in the order of agy's own stream: the bridge has often run a later update than the
// words being read. A step begins once the calls before it have answered, so their lists count, and no newer one does.
fn read_lists(bridge: &Json, state: &Json, all: bool) {
    let lists = j::field(bridge,"lists");
    if !lists.is_array() { return; }
    let mut n = j::int(state,"lists_read");
    while n < (lists.len() as i64) && (all || n < j::int(state,"todo_calls")) {
        agent::list_result(state,&j::item(&lists,n as usize));
        n = n + 1;
    }
    state.set("lists_read",j::num(n));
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
                    text.push_str(format!("Assistant: {}",if j::truth(&m,"interrupted") { store::tail_preview(plain,4000) } else { store::preview(plain,4000) }));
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
    if j::int(&hello,"protocolVersion") != 1 {
        if !j::truth(state,"failed") { j::put(state,"lost",format!("agy speaks ACP version {}, Gauss needs version 1; update agy",j::int(&hello,"protocolVersion"))); }
        return false;
    }
    let create = j::obj();
    j::put(&create,"cwd",j::text(cfg,"cwd"));
    create.set("mcpServers",j::single(j::field(bridge,"server")));
    let system = j::obj();
    j::put(&system,"append",format!("{} Use only the gauss-tools MCP server; no native tools.{}",request::instructions(cfg,msgs),request::mcp_guide(cfg,tools::longest_call("agy"))));
    let ag = j::obj();
    ag.set("systemPrompt",system);
    let meta = j::obj();
    meta.set("antigravity",ag);
    create.set("_meta",meta);
    // After a break the same conversation is opened again: agy still has every call and every word of it.
    let known = j::text(state,"resume");
    if known != "" { j::put(&create,"sessionId",known.clone()); }
    let session = acp(cfg,root,bridge,base_ui,h,2,if known != "" { "session/resume" } else { "session/new" },create,state);
    if known != "" && (j::truth(state,"failed") || !session.is_object()) {
        if !j::truth(state,"broke") { state.set("gone",j::flag(true)); }
        return false;
    }
    let sid = if known != "" { known.clone() } else { j::text(&session,"sessionId") };
    if sid == "" {
        if !j::truth(state,"failed") { j::put(state,"lost","agy opened no session; check its login with: agy models"); }
        return false;
    }
    j::put(state,"transcript",transcript_path(sid.clone()));
    if known == "" { state.set("cursor",j::obj()); }
    j::put(state,"sid",sid.clone());
    // Apply model first and refresh configOptions from its response so thought_level/effort reflects the new model.
    let mut options = j::field(&session,"configOptions");
    models::record_agy_config_options(&options);
    let mut pass: i64 = 0;
    let mut req_id: i64 = 4;
    while pass < 2 {
        let mut i: usize = 0;
        let mut switched = false;
        while options.is_array() && i < options.len() {
            let opt = j::item(&options,i);
            let key = j::text(&opt,"id");
            let cat = j::text(&opt,"category");
            let is_model = key == "model" || cat == "model";
            let is_effort = key == "thought_level" || key == "effort" || cat == "thought_level";
            let mut value = String::new();
            if pass == 0 && is_model { value = j::text(cfg,"model"); }
            if pass == 1 && is_effort { value = j::text(cfg,"effort"); }
            if value != "" && value != j::text(&opt,"currentValue") {
                let change = j::obj();
                j::put(&change,"sessionId",sid.clone());
                j::put(&change,"configId",key);
                j::put(&change,"value",value);
                let updated = acp(cfg,root,bridge,base_ui,h,req_id,"session/set_config_option",change,state);
                req_id = req_id + 1;
                if j::truth(state,"failed") { return false; }
                let next_opts = j::field(&updated,"configOptions");
                if next_opts.is_array() { options = next_opts; switched = true; break; }
            }
            i = i + 1;
        }
        if switched && pass == 0 { pass = 1; continue; }
        pass = pass + 1;
    }
    let resume_note = if j::text(state,"resume_hint") != "" { j::text(state,"resume_hint") } else { GO_ON };
    state.remove("resume_hint");
    let mut blocks = if known != "" { j::single(j::block(resume_note)) } else { format_prompt_blocks(msgs) };
    let mut round: i64 = 0;
    while true {
        let prompt = j::obj();
        j::put(&prompt,"sessionId",sid.clone());
        prompt.set("prompt",blocks);
        j::put(state,"refused","");
        let before = j::text(state,"text").len();
        state.set("asked",j::flag(true));
        state.set("words_before",j::num(j::int(state,"words")));
        state.set("counted",j::num(0));
        let response = acp(cfg,root,bridge,base_ui,h,if round == 0 { 3 } else { 1000 + round },"session/prompt",prompt,state);
        let _ = drain_bridge(cfg,root,bridge);
        final_usage(state,&response);
        if j::text(state,"text").len() == before && j::text(&response,"text") != "" {
            let mut text = j::text(state,"text");
            text.push_str(j::text(&response,"text"));
            j::put(state,"text",text);
            j::put(state,"answer",j::text(&response,"text"));
        }
        if j::truth(state,"failed") || j::truth(bridge,"delivery_failed") { return false; }
        let whole = j::text(state,"text");
        let spent = j::field(&response,"usage");
        let failure = service_failure(state,whole.slice(before as i64,whole.len() as i64),token_field(&spent,"outputTokens output_tokens"));
        if failure != "" {
            j::put(state,"error_msg",failure);
            return false;
        }
        // Only words of this round count: what an earlier one said on the way is not an answer.
        let refused = j::text(state,"refused");
        let all = j::text(state,"text");
        if all.slice(before as i64,all.len() as i64).trim_c() != "" && (refused == "" || j::text(state,"answer").trim_c() != "") { settle_usage(state); return true; }
        // The turn ended in the middle of the work: agy stops at a refused call, and a model sometimes ends without a word.
        // The session still knows everything, so it is asked to go on instead of losing the work.
        if round >= 2 {
            let stop = j::text(&response,"stopReason");
            j::put(state,"lost",if refused != "" { format!("agy ended the turn after the model asked for {}, which Gauss does not offer",refused) } else { format!("the model ended the turn without an answer (stop reason: {})",if stop != "" { stop } else { "none given" }) });
            return false;
        }
        round = round + 1;
        next_round(state);
        if j::text(state,"text") != "" { let mut text = j::text(state,"text"); text.push_str("\n\n"); j::put(state,"text",text); }
        blocks = j::single(j::block(if refused != "" { format!("The call to {} was refused: it is not available here. Use only the gauss-tools tools ({}); bash reads, searches and edits files. Go on with the task.",refused,TOOL_NAMES) } else { "You ended the turn without an answer. Finish the task and give the answer." }));
    }
    false
}

const GO_ON: String = "The connection to the model broke off there. Go on with the task from where it stopped. Check what your last call left behind and repeat nothing that is done.";
const GO_ON_INVALID_ARG: String = "The previous step hit an Antigravity 400 INVALID_ARGUMENT (often caused by a very large or combined tool-call turn, such as todo + usap_subagents together). Go on from where work stopped without repeating completed calls; emit one smaller tool call at a time and keep per-task briefs concise (point workers to brief files on disk).";

// After a break of the service: true when agy is to be started again. What was done stays: the same conversation is resumed when
// it holds any work, and the bridge with its tools runs on. It is tried three times without a new call or word, and 20 times in all.
fn try_again(cfg: &Json, root: &Json, bridge: &Json, state: &Json) -> bool {
    note_cause(state);
    if !j::truth(state,"broke") || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return false; }
    let _ = drain_bridge(cfg,root,bridge);
    let bad_arg = j::truth(state,"invalid_arg");
    let done = j::field(cfg,"work").len() as i64 + j::int(cfg,"work_dropped") + j::int(state,"words");
    if done > j::int(state,"done_before") { state.set("breaks",j::num(0)); }
    state.set("done_before",j::num(done));
    let breaks = j::int(state,"breaks") + 1;
    let total = j::int(state,"all_breaks") + 1;
    if breaks > 3 || total > 20 { return false; }
    state.set("breaks",j::num(breaks));
    state.set("all_breaks",j::num(total));
    let mut why = j::text(state,"error_msg");
    if why == "" { why = j::text(state,"lost"); }
    let failed_at_once = j::truth(state,"answered");
    // A prompt that agy refused before the model saw it is asked again; one that went out is in the conversation.
    let before = j::text(state,"resume");
    let resume = if before != "" { before } else if j::truth(state,"asked") && (done > 0 || j::int(bridge,"running") > 0 || !failed_at_once) { j::text(state,"sid") } else { "" };
    // A repeated mid-turn 400 INVALID_ARGUMENT (or one with no prior steps to resume) may mean the ACP trajectory itself is poisoned:
    // hand off to a fresh ACP conversation with the recorded work log and split-call guidance.
    if bad_arg && (breaks >= 2 || resume == "") {
        state.set("gone",j::flag(true));
        j::put(cfg,"go_hint",GO_ON_INVALID_ARG);
        return false;
    }
    let note = format!("Trying Antigravity again ({} of 3). {}",breaks,why);
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,note,"warning"); }
    else if !j::truth(cfg,"json") { std::io::eprintln(format!("gauss: {}",note)); }
    // Words without a call after them were cut off, so they are progress and no part of the answer.
    agent::step_begins(cfg,root,state,"");
    next_round(state);
    let mut gone = "failed broke answered asked lost error_msg refused part invalid_arg".split(" ");
    let mut i: usize = 0;
    while i < gone.len() { state.remove(gone[i].clone()); i = i + 1; }
    if bad_arg { j::put(state,"resume_hint",GO_ON_INVALID_ARG); }
    j::put(state,"resume",resume);
    if j::text(state,"text") != "" { j::put(state,"text",format!("{}\n\n",j::text(state,"text"))); }
    // A silent service has been waited for; one that answers with an error needs a moment.
    if !failed_at_once { return true; }
    let set = j::env("GAUSS_AGY_RETRY_MS").parse_i64().unwrap_or(-1);
    let wait: i64 = if set >= 0 { set } else if breaks == 1 { 5000 } else if breaks == 2 { 15000 } else { 45000 };
    stream::pause(cfg,wait)
}

// Some ACP sessions finish normally but expose only resource tools to the model.
// Inspect the answer, never the user's prompt, a tool result or an ACP permission error.
fn missing_bridge(answer: String) -> bool {
    let s = store::preview(answer,600).trim_c().to_lower().replace("’","'").replace("`","");
    if !s.contains("gauss-tools") && !s.contains("call_mcp_tool") { return false; }
    if !s.starts_with("i ") && !s.starts_with("the server ") { return false; }
    let limited = s.contains("list_resources") && (s.contains("read_resource") || s.contains("manage_task"));
    let missing = limited || s.contains("server gauss-tools is not allowed in this context") || s.contains("unknown tool: \"call_mcp_tool\"");
    missing && names_one(s,"i don't have access|i do not have access|i can't run|i still can't run|i cannot run|i have no shell|i can't access|i cannot access")
}

pub fn agy_complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    // Launch from an isolated agent definition so agy never receives native
    // tools. The actual workspace travels separately in session/new.
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-agy-{}",nonce()));
    let folder = std::path::join(dir.clone(),".agents/agents/gauss-bridge");
    let spec = "---\nname: gauss-bridge\ndescription: Gauss MCP bridge\ntools: []\nexcludeDefaultComponents: true\nmainAgent: true\nsubagent: false\ncommandExecutionPolicy: off\n---\nUse only the declared gauss-tools MCP tools. Never call native tools.\n";
    if std::fs::create_dir_all(folder.clone()).is_err() || std::fs::write_atomic(std::path::join(folder,"agent.md"),spec).is_err() {
        std::fs::remove_dir_all(dir);
        return stream::provider_error(cfg,"agy: cannot create isolated agent");
    }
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
    let base_ui = j::copy(&j::field(cfg,"ui"));
    let cancel_file = std::path::join(dir.clone(),"bridge.cancel");
    gc::claim(dir.clone());
    let bridge = bridge_start(cfg,root,cancel_file);
    if !bridge.has("server") { std::fs::remove_dir_all(dir); return stream::provider_error(cfg,"agy: cannot start loopback MCP listener"); }
    let state = j::parse_json("{\"order\":[]}");
    state.set("list_open",j::num(tools::open_count(&j::field(root,"todos"))));
    let mut ok = false;
    while true {
        bridge.set("delivery_failed",j::flag(false));
        let h = usap::spawn_pipe(cfg,"/bin/sh",args.clone(),dir.clone());
        if h < 1 { j::put(&state,"lost","could not launch agy acp"); break; }
        ok = acp_session(h,cfg,root,msgs,&bridge,&state,&base_ui);
        std::process::pipe_close_stdin(h);
        usap::finish_pipe(cfg,h,true);
        if ok || j::truth(&bridge,"delivery_failed") || !try_again(cfg,root,&bridge,&state) { break; }
    }
    let failed_delivery = j::truth(&bridge,"delivery_failed");
    let _ = bridge_end(&bridge,root,cfg);
    read_lists(&bridge,&state,true);
    // Only after joining the bridge do we know even a late call didn't run. Reopen once
    // with a new listener and ACP session, keeping the original input (including images).
    let missing = ok && j::int(cfg,"live_tool_calls") == 0 && missing_bridge(j::text(&state,"answer"));
    if missing || failed_delivery || (!ok && j::truth(&bridge,"delivery_failed")) {
        ok = false;
        j::put(&state,"text","");
        let detail = if missing { "Antigravity did not expose gauss-tools. No Gauss tool ran. Check the Antigravity connection and MCP permissions." }
            else { "gauss-tools MCP transport failed during tool delivery. Check the work log and files before continuing." };
        j::put(&state,"error_msg",detail);
        let retry = !j::truth(cfg,"bridge_reconnected") && !tui_chrome::steer_cancelled(cfg) && usap::parent_alive();
        state.set("gone",j::flag(retry));
        if retry {
            cfg.set("bridge_reconnected",j::flag(true));
            j::put(cfg,"go_hint","Gauss reconnected its MCP server after a tool delivery failure. Continue the original request using the work log. Check existing effects first; never repeat completed mutations. Use call_mcp_tool with ServerName=gauss-tools and ToolName=bash for shell commands.");
            if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,"gauss-tools delivery failed. Reconnecting once.","warning"); }
        }
    }
    if !ok { let _ = scan_transcript(&state); }
    tui_chrome::clear_active_tools(cfg);
    let mut detail = j::text(&state,"error_msg");
    if !ok && detail == "" {
        detail = j::text(&state,"lost");
        let err_read = std::fs::read_to_string(stderr_path);
        let said = if err_read.is_ok() { tui_chrome::first_error_snippet(err_read.unwrap(), 180) } else { "" };
        if said != "" { detail = if detail != "" { format!("{}: {}",detail,said) } else { said }; }
    }
    std::fs::remove_dir_all(dir);
    if !ok {
        j::put(cfg,"partial",j::text(&state,"text"));
        // A stopped or failed turn still used its tokens.
        if j::truth(cfg,"tui") { cfg.set("ui",base_ui); }
        stream::account(cfg,&build_live_step(&state),total);
        // Nobody is left to read an error of a turn that was stopped, or whose parent is gone.
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return j::arr(); }
        // agy no longer has the conversation: a new one goes on with what Gauss wrote down of the work.
        if j::truth(&state,"gone") && j::int(cfg,"moves") < 3 {
            cfg.set("moves",j::num(j::int(cfg,"moves") + 1));
            j::put(cfg,"go_from","a new conversation");
            cfg.set("go_on",j::flag(true));
            return j::arr();
        }
        return stream::provider_error(cfg,format!("agy ACP failed: {}",if detail != "" { detail } else { "agy stopped and gave no reason" }));
    }
    // Restore base_ui right before stream::finish so final authoritative totals are added exactly once.
    if j::truth(cfg,"tui") { cfg.set("ui",base_ui); }
    let text = agent::run_answer(cfg,root,&state);
    agent::show_answer(cfg);
    stream::finish(cfg,state,text,total,turn)
}

#[test]
fn failure_preview_and_delivery_are_separate() {
    let body = format!("panic: first\n{}\ntail\n[exit 7]","🔥".repeat(300));
    let line = work_line("bash","run",body,true);
    assert!(line.contains("panic: first") && line.contains("tail") && line.contains("[exit 7]"));
    let bridge = j::obj();
    track_delivery(&bridge,&j::parse_json(r#"{"toolCallId":"one","name":"mcp__gauss-tools__bash"}"#));
    bridge.set("delivered",j::num(1));
    track_delivery(&bridge,&j::parse_json(r#"{"toolCallId":"one","status":"failed","content":"connection refused [exit 7]"}"#));
    assert!(!j::truth(&bridge,"delivery_failed"));
    track_delivery(&bridge,&j::parse_json(r#"{"toolCallId":"two","name":"mcp__gauss-tools__bash"}"#));
    track_delivery(&bridge,&j::parse_json(r#"{"toolCallId":"two","status":"failed","error":"rejected by transport: Post http://127.0.0.1:52409/mcp: dial tcp 127.0.0.1:52409: connect: operation timed out"}"#));
    assert!(j::truth(&bridge,"delivery_failed"));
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
    // A guessed name on this server is answered by the bridge; refusing it would end the turn.
    let guessed = j::parse_json("{\"name\":\"call_mcp_tool\",\"rawInput\":{\"ServerName\":\"gauss-tools\",\"ToolName\":\"read_file\"}}");
    assert!(bridge_call(&guessed));
    let titled = j::parse_json("{\"title\":\"MCP Tool read_file\"}");
    assert!(!bridge_call(&titled));
    assert!(unknown_tool("read_file").contains("no tool named read_file. The gauss-tools tools are: bash, todo"));
    let other_loader = j::parse_json("{\"name\":\"call_mcp_tool\",\"rawInput\":{\"ServerName\":\"other\",\"ToolName\":\"load_tools\"}}");
    assert!(!bridge_call(&other_loader));
}

#[test]
fn a_failure_of_the_service_is_known() {
    assert!(sounds_failed("\n⚠ UNAVAILABLE (code 503): down\n"));
    assert!(!sounds_failed("⚠ Mind the gap."));
    assert!(passing("UNAVAILABLE (code 503): The service is currently unavailable."));
    assert!(passing(bare_warning("\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n")));
    assert!(passing("failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found"));
    assert!(!passing("Individual quota reached. Resets in 3h7m54s."));
    assert!(!passing("INVALID_ARGUMENT (code 400): no such field"));
    let st_idle = j::obj();
    assert!(!mid_turn_invalid_arg(&st_idle,"INVALID_ARGUMENT (code 400): Request contains an invalid argument."));
    let st_asked = j::parse_json("{\"asked\":true}");
    assert!(mid_turn_invalid_arg(&st_asked,"INVALID_ARGUMENT (code 400): Request contains an invalid argument."));
    assert!(!mid_turn_invalid_arg(&st_asked,"INVALID_ARGUMENT (code 400): no such field"));
    assert!(!mid_turn_invalid_arg(&st_asked,"Individual quota reached."));
}

#[test]
fn a_growing_transcript_is_not_silence() {
    let path = std::path::join(std::env::temp_dir(), format!("gauss-agy-quiet-{}", std::time::monotonic_ns()));
    assert!(std::fs::write_atomic(path.clone(), "").is_ok());
    std::env::set_var("GAUSS_AGY_QUIET_MS", "2500");
    let cfg = j::obj();
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    // Writes to the transcript for 4.8 seconds without a line on stdout, longer than the limit.
    args.push(format!("i=0; while [ $i -lt 8 ]; do echo '{{}}' >> '{}'; sleep 0.6; i=$((i+1)); done; echo done; sleep 20", path));
    let h = usap::spawn_pipe(&cfg,"/bin/sh",args,"/");
    let state = j::obj();
    j::put(&state,"transcript",path.clone());
    state.set("cursor",j::obj());
    let line = acp_poll_line(&cfg,&j::obj(),&j::obj(),&state,&j::obj(),h);
    assert_eq!(line.unwrap_or(String::new()).trim_c(), "done");
    // Nothing on stdout and no growth: still given up.
    assert!(acp_poll_line(&cfg,&j::obj(),&j::obj(),&state,&j::obj(),h).is_none());
    assert_eq!(j::text(&state,"lost"), "agy sent nothing for 2 seconds");
    std::process::pipe_kill(h);
    std::env::set_var("GAUSS_AGY_QUIET_MS", "");
    let _ = std::fs::remove_file(path);
}

#[test]
fn unfinished_record_counts_only_when_it_grows() {
    let path = std::path::join(std::env::temp_dir(),format!("gauss-agy-growth-{}",std::time::monotonic_ns()));
    let state = j::parse_json(r#"{"cursor":{}}"#);
    j::put(&state,"transcript",path.clone());
    assert!(std::fs::write_atomic(path.clone(),r#"{"type":"PLANNER_RESPONSE", "#).is_ok());
    assert!(scan_transcript(&state));
    assert!(!scan_transcript(&state));
    assert!(std::fs::append_str(path.clone(),r#""output_tokens":7}"#).is_ok());
    assert!(scan_transcript(&state));
    assert_eq!(j::int(&j::field(&state,"cursor"),"offset"),0);
    assert!(std::fs::append_str(path.clone(),"\n").is_ok());
    assert!(scan_transcript(&state));
    assert!(!scan_transcript(&state));
    assert_eq!(j::int(&j::field(&state,"cursor"),"output"),7);
    // A byte that is no UTF-8 counts as one byte, and the line after it is read from its start.
    assert!(std::process::run_timeout("/bin/sh",vec![String::from("-c"),String::from("printf '\\377\\n' >> \"$0\""),path.clone()],"/",5000).ok);
    assert!(std::fs::append_str(path.clone(),"{\"type\":\"PLANNER_RESPONSE\",\"output_tokens\":5}\nhalf").is_ok());
    assert!(scan_transcript(&state));
    assert_eq!(j::int(&j::field(&state,"cursor"),"offset"),std::fs::file_size(path.clone()) - 4);
    assert_eq!(j::int(&j::field(&state,"cursor"),"output"),12);
    let _ = std::fs::remove_file(path);
}

#[test]
fn usap_bridge_preview_attaches_mcp_receipts_only_when_open() {
    assert!(attach_mcp_receipts(true, true, false, true));
    assert!(attach_mcp_receipts(true, false, false, true));
    assert!(!attach_mcp_receipts(true, true, true, true));
    assert!(!attach_mcp_receipts(true, true, false, false));
    assert!(!attach_mcp_receipts(false, true, false, true));
    assert!(attach_mcp_receipts(false, false, false, true));
    let raw = j::parse_json(r#"["usap-1/a","waited/usap-1/b"]"#);
    let prev = preview_receipts(&raw, true);
    assert_eq!(prev.at(0).as_str(), "waited/usap-1/a");
    assert_eq!(prev.at(1).as_str(), "waited/usap-1/b");
    let full = preview_receipts(&raw, false);
    assert_eq!(full.at(0).as_str(), "usap-1/a");
}
