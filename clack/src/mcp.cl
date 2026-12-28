// `gauss mcp`: an MCP server on stdin and stdout that offers another agent program only usap_subagents and usap_hub, run by
// the same engine as in a Gauss session. One JSON-RPC message per line; stdout carries nothing else.
use crate::j::Blank;

fn version(asked: String) -> String {
    if asked == "2024-11-05" || asked == "2025-03-26" || asked == "2025-06-18" { asked }
    else { String::from("2025-11-25") }
}

pub fn usage() {
    println!("Usage: gauss mcp [--session <id>] [--data <dir>] [--events <file>] [-C <dir>]");
    println!("  MCP server on stdio with two tools, usap_subagents and usap_hub. Worker kinds and models come from config.json.");
    println!("  --session <id>   Keep runs under this id; a restarted server with the same id sees them (default: a new id)");
    println!("  --data <dir>     Where runs are kept (default: mcp/ beside the sessions folder)");
    println!("  --events <file>  Append one JSON line when a run that was still working at its reply has finished");
    println!("  -C, --cwd <dir>  Working directory of the workers");
}

fn absolute(path: String) -> String {
    let p = usap::expand_home(path);
    if p.starts_with("/") { p } else { std::path::join(std::env::current_dir(),p) }
}

fn setup(cfg: &Json, args: &Vec<String>) -> bool {
    let mut session = format!("{}-{}",std::time::unix_ms(),agy::nonce());
    let mut data = String::new();
    let mut i: usize = 2;
    while i < args.len() {
        let flag = args[i].clone();
        i = i + 1;
        if flag == "-h" || flag == "--help" { usage(); return false; }
        if i >= args.len() { agent::fail(format!("missing value for {}",flag)); }
        let value = args[i].clone();
        i = i + 1;
        if flag == "--session" {
            if value == "." || !config::is_valid_session_id(value.clone()) { agent::fail(format!("invalid session id: {}",value)); }
            session = value;
        } else if flag == "--data" { data = value; }
        else if flag == "--events" { j::put(cfg,"events",absolute(value)); }
        else if flag == "-C" || flag == "--cwd" { j::put(cfg,"cwd",value); }
        else { agent::fail(format!("unknown option {}",flag)); }
    }
    let cwd = j::text(cfg,"cwd");
    if !std::fs::is_dir(cwd.clone()) { agent::fail(format!("not a directory: {}",cwd)); }
    j::put(cfg,"cwd",usap::collapse_path(absolute(cwd)));
    if data == "" { data = std::path::join(std::path::parent(config::sessions_root()),"mcp"); }
    let dir = std::path::join(absolute(data),session);
    if std::fs::create_dir_all(dir.clone()).is_err() { agent::fail(format!("cannot create the run folder {}",dir)); }
    j::put(cfg,"mcp-dir",dir);
    cfg.set("mcp",j::flag(true));
    true
}

fn send(out: i64, reply: &Json) {
    let line = j::dump(reply);
    std::sync::mutex_lock(out);
    println!("{}",line);
    std::io::flush();
    std::sync::mutex_unlock(out);
}

fn refuse(out: i64, msg: &Json, code: i64, why: String) {
    let reply = agy::rpc_reply(msg);
    agy::rpc_error(&reply,code,why);
    send(out,&reply);
}

// The two schemas of a Gauss session, and nothing else of it.
fn offered(cfg: &Json) -> Json {
    let all = request::declarations(cfg,"mcp",tools::longest_call(j::text(cfg,"provider")));
    let out = j::arr();
    let mut i: usize = 0;
    while i < all.len() {
        let t = j::item(&all,i);
        if j::text(&t,"name").starts_with("usap_") { out.push(t); }
        i = i + 1;
    }
    out
}

// Each request has one flag until join. A completed reply cannot be cancelled,
// and neither cancellation nor shutdown leaves state behind for the next server.
const OPEN: i64 = 0;
const CANCEL: i64 = 1;
const SHUTDOWN: i64 = 2;
const ANSWERED: i64 = 3;

fn claim(cancel: i64) -> bool { std::sync::atomic_cas(cancel,OPEN,ANSWERED,4) }

// One tool call, on its own thread so that pings, status and cancels are answered while a wait goes on.
fn call_worker(inbox: i64) -> i64 {
    let job = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let cfg = j::field(&job,"cfg");
    let msg = j::field(&job,"msg");
    let params = j::field(&msg,"params");
    let name = j::text(&params,"name");
    let args = if params.has("arguments") { j::field(&params,"arguments") } else { j::obj() };
    let result = j::obj();
    let cancel = j::int(&cfg,"mcp-cancel");
    let mut started = String::new();
    if std::sync::atomic_load(cancel,4) == OPEN {
        if name == "usap_hub" { usap::hub(&cfg,&args,&result); }
        else { started = usap::dispatch(&cfg,&args,&result); }
    }
    if claim(cancel) {
        usap::commit_receipts(&cfg,&result);
        if started != "" { std::sync::channel_send(j::int(&cfg,"watch-ch"),started); }
        let answer = j::obj();
        answer.set("content",j::single(j::block(j::text(&result,"content"))));
        answer.set("isError",j::flag(j::truth(&result,"is_error")));
        let reply = agy::rpc_reply(&msg);
        reply.set("result",answer);
        send(j::int(&cfg,"out-lock"),&reply);
    } else if std::sync::atomic_load(cancel,4) == CANCEL && started != "" && !j::truth(&args,"background") {
        // The client gave up on a foreground run and never learned its id, so nothing of it goes on.
        let stop = j::obj();
        j::put(&stop,"action","cancel");
        j::put(&stop,"runId",started);
        usap::hub(&cfg,&stop,&j::obj());
    } else if started != "" {
        std::sync::channel_send(j::int(&cfg,"watch-ch"),started);
    } else {
        let run_id = j::text(&result,"mcp_run_id");
        if run_id != "" && (std::sync::atomic_load(cancel,4) == SHUTDOWN || j::truth(&args,"background")) {
            std::sync::channel_send(j::int(&cfg,"watch-ch"),run_id);
        }
    }
    std::sync::channel_send(j::int(&job,"reply"),"done");
    0
}

// What the parent is told of a run that finished after its reply.
fn event(run: &Json) -> String {
    let id = j::text(run,"runId");
    let workers = j::field(run,"workers");
    let mut said = format!("{} \"{}\" {}.",id,store::preview(j::text(run,"goal"),200),j::text(run,"state"));
    let mut i: usize = 0;
    while i < workers.len() {
        let w = j::item(&workers,i);
        said.push_str(format!("\n- {} {}: {}",j::text(&w,"label"),j::text(&w,"status"),store::preview(j::text(&w,"output"),600)));
        i = i + 1;
    }
    said.push_str(format!("\nusap_hub status with runId {} gives the whole reports.",id));
    let out = j::obj();
    out.set("at",j::num(std::time::unix_ms()));
    j::put(&out,"runId",id.clone());
    out.set("runIds",j::single(j::strval(id)));
    j::put(&out,"state",j::text(run,"state"));
    j::put(&out,"text",said);
    j::dump(&out)
}

fn watch(inbox: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let file = j::text(&cfg,"events");
    let mut open: Vec<String> = Vec::new();
    let mut ended: Vec<i64> = Vec::new();
    while true {
        let stopping = std::sync::channel_try_recv(j::int(&cfg,"watch-stop")).is_some();
        while true {
            match std::sync::channel_try_recv(j::int(&cfg,"watch-ch")) {
                Some(id) => { if !open.contains(&id) { open.push(id); ended.push(0); } }
                None => { break; }
            }
        }
        let mut left: Vec<String> = Vec::new();
        let mut since: Vec<i64> = Vec::new();
        let now = std::time::unix_ms();
        let mut i: usize = 0;
        while i < open.len() {
            let run = usap::run_snapshot(&cfg,open[i].clone());
            let state = j::text(&run,"state");
            let mut at = ended[i];
            if state != "running" && at == 0 { at = now; }
            // A wait that is under way reads the result first; a run the parent has read, stopped or lost is not told again.
            if !stopping && (at == 0 || now - at < 1000) { left.push(open[i].clone()); since.push(at); }
            else if (state == "completed" || state == "failed") && usap::unread(&cfg,&run) && file != "" {
                if std::fs::append_str(file.clone(),format!("{}\n",event(&run))).is_err() { std::io::eprintln(format!("gauss mcp: cannot write the events file {}",file)); }
            }
            i = i + 1;
        }
        if stopping { break; }
        open = left;
        ended = since;
        std::time::sleep_ms(200);
    }
    0
}

struct Call { id: String, cancel: i64, thread: i64, inbox: i64, reply: i64 }

fn join_call(c: &Call) {
    std::thread::join(c.thread);
    std::sync::atomic_drop(c.cancel);
    std::sync::channel_drop(c.inbox);
    std::sync::channel_drop(c.reply);
}

fn reap(calls: Vec<Call>) -> Vec<Call> {
    let mut left: Vec<Call> = Vec::new();
    let mut i: usize = 0;
    while i < calls.len() {
        let c = Call { id: calls[i].id.clone(), cancel: calls[i].cancel, thread: calls[i].thread, inbox: calls[i].inbox, reply: calls[i].reply };
        if std::sync::channel_try_recv(c.reply).is_some() { join_call(&c); } else { left.push(c); }
        i = i + 1;
    }
    left
}

pub fn run(cfg: &Json, args: Vec<String>) {
    if !setup(cfg,&args) { return; }
    usap::init(cfg,args[0].clone());
    signals::watch(cfg);
    let out = std::sync::mutex_new();
    cfg.set("out-lock",j::num(out));
    cfg.set("watch-ch",j::num(std::sync::channel_new()));
    cfg.set("watch-stop",j::num(std::sync::channel_new()));
    let watch_in = std::sync::channel_new();
    std::sync::channel_send(watch_in,j::dump(cfg));
    let watcher = std::thread::spawn(watch,watch_in);
    let mut calls: Vec<Call> = Vec::new();
    let mut input = input::open();
    while true {
        let line = match input::next_line(&mut input) { Some(l) => l, None => { break; } };
        if signals::pending() { break; }
        calls = reap(calls);
        if line.trim_c() == "" { continue; }
        let parsed = std::json::parse(line);
        if parsed.is_err() {
            send(out,&j::parse_json("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"parse error\"}}"));
            continue;
        }
        let msg: Json = parsed.unwrap();
        let id = j::field(&msg,"id");
        let valid_id = id.is_str() || id.is_int() || id.is_float() || id.is_null();
        if !msg.is_object() || j::text(&msg,"jsonrpc") != "2.0" || !valid_id || !msg.get("method").is_str() {
            let bad = j::parse_json(r#"{"id":null}"#);
            if msg.has("id") && valid_id { bad.set("id",id); }
            refuse(out,&bad,-32600,"Invalid Request");
            continue;
        }
        let method = j::text(&msg,"method");
        let params = j::field(&msg,"params");
        if (msg.has("params") || method == "initialize" || method == "tools/call") && !params.is_object() {
            if msg.has("id") { refuse(out,&msg,-32602,"params must be an object"); }
            continue;
        }
        if !msg.has("id") {
            if method == "notifications/cancelled" && params.has("requestId") {
                let id = j::dump(&j::field(&params,"requestId"));
                let mut i: usize = 0;
                while i < calls.len() {
                    if calls[i].id == id { let _ = std::sync::atomic_cas(calls[i].cancel,OPEN,CANCEL,4); }
                    i = i + 1;
                }
            }
            continue;
        }
        let reply = agy::rpc_reply(&msg);
        if method == "initialize" {
            let asked = j::text(&params,"protocolVersion");
            let result = j::parse_json("{\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"gauss\"}}");
            j::put(&result,"protocolVersion",version(asked));
            let info = j::field(&result,"serverInfo");
            j::put(&info,"version",j::version());
            result.set("serverInfo",info);
            reply.set("result",result);
            send(out,&reply);
        } else if method == "ping" {
            reply.set("result",j::obj());
            send(out,&reply);
        } else if method == "tools/list" {
            let result = j::obj();
            result.set("tools",offered(cfg));
            reply.set("result",result);
            send(out,&reply);
        } else if method == "tools/call" {
            let name = j::text(&params,"name");
            if name != "usap_subagents" && name != "usap_hub" { refuse(out,&msg,-32602,format!("unknown tool: {}; this server has usap_subagents and usap_hub",name)); continue; }
            if params.has("arguments") && !j::field(&params,"arguments").is_object() { refuse(out,&msg,-32602,format!("{} needs its arguments as a JSON object",name)); continue; }
            let cancel = std::sync::atomic_new(OPEN);
            let own = j::copy(cfg);
            own.set("mcp-cancel",j::num(cancel));
            let inbox = std::sync::channel_new();
            let done = std::sync::channel_new();
            let job = j::obj();
            job.set("cfg",own);
            job.set("msg",j::copy(&msg));
            job.set("reply",j::num(done));
            std::sync::channel_send(inbox,j::dump(&job));
            let thread = std::thread::spawn(call_worker,inbox);
            if thread < 1 { std::sync::atomic_drop(cancel); refuse(out,&msg,-32603,"could not start a thread for this call"); std::sync::channel_drop(inbox); std::sync::channel_drop(done); continue; }
            calls.push(Call { id: j::dump(&j::field(&msg,"id")), cancel: cancel, thread: thread, inbox: inbox, reply: done });
        } else { refuse(out,&msg,-32601,format!("method not found: {}",method)); }
    }
    // The client has gone: end the waits, mark what still runs, then stop its workers.
    signals::leaving();
    calls = reap(calls);
    let mut i: usize = 0;
    while i < calls.len() { let _ = std::sync::atomic_cas(calls[i].cancel,OPEN,SHUTDOWN,4); i = i + 1; }
    i = 0;
    while i < calls.len() { join_call(&calls[i]); i = i + 1; }
    // Freeze running snapshots before the final drain, including runs still in the wait grace period.
    usap::interrupt_runs(cfg);
    std::sync::channel_send(j::int(cfg,"watch-stop"),"stop");
    std::thread::join(watcher);
    std::sync::channel_drop(watch_in);
    std::sync::channel_drop(j::int(cfg,"watch-stop"));
    std::sync::channel_drop(j::int(cfg,"watch-ch"));
    std::sync::mutex_drop(out);
    usap::shutdown(cfg);
    signals::finish();
}
