use crate::j::Blank;
fn resolve(program: String) -> String {
    if program.contains("/") {
        if std::fs::is_file(program.clone()) { return program; }
        return "";
    }
    let paths = j::env("PATH").split(":");
    let mut i: usize = 0;
    while i < paths.len() {
        let file = std::path::join(paths[i].clone(),program.clone());
        if std::fs::is_file(file.clone()) { return file; }
        i = i + 1;
    }
    ""
}

pub fn discover() -> String {
    let custom = j::env("GAUSS_ULTRACOMPRESS_BIN");
    if custom != "" { return resolve(custom); }
    let home = std::env::home_dir();
    let local = std::path::join(home.clone(),".local/bin/ultracompress");
    if std::fs::is_file(local.clone()) { return local; }
    let ultra = std::path::join(home,".ultraterm/bin/ultracompress");
    if std::fs::is_file(ultra.clone()) { return ultra; }
    resolve("ultracompress")
}

// The native `ultracompress compact` protocol accepts a bare message array
// on stdin. Keep its cut aligned with the first retained user turn; never
// strand a tool result or promote a generated summary to system authority.
fn external(cfg: &Json, msgs: &Json, limit: i64) -> Json {
    let bin = j::text(cfg,"ultracompress");
    if bin == "" || msgs.len() == 0 { return j::arr(); }
    // write_atomic creates a private 0600 file. A timeout also bounds hooks
    // that exit without consuming their stdin (no blocking pipe_write).
    let file = std::path::join(std::env::temp_dir(),format!("gauss-compress-{}.json",agy::nonce()));
    if std::fs::write_atomic(file.clone(),j::dump(msgs)).is_err() { return j::arr(); }
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("exec \"$1\" compact < \"$2\"");
    args.push("gauss-compress");
    args.push(bin);
    args.push(file.clone());
    let output = std::process::run_timeout("/bin/sh",args,j::text(cfg,"cwd"),10000);
    std::fs::remove_file(file);
    if !output.ok { return j::arr(); }
    let parsed = std::json::parse(output.stdout_str);
    if parsed.is_err() { return j::arr(); }
    let response: Json = parsed.unwrap();
    let stats = j::field(&response,"stats");
    let summary = j::text(&response,"summary");
    let asked = j::int(&stats,"summarized_messages");
    let cut = if asked > 0 && asked < (msgs.len() as i64) { store::turn_start(msgs,asked as usize,0) as i64 } else { asked };
    if summary != "" && cut > 0 && cut < (msgs.len() as i64) {
        let retained = j::item(msgs,cut as usize);
        if j::text(&retained,"role") != "user" { return j::arr(); }
        let compacted = j::arr();
        let mut n: usize = 0;
        while n < msgs.len() {
            let m = j::item(msgs,n);
            if (n as i64) == cut {
                let text = format!("[compacted: UltraCompress]\n{}",summary);
                compacted.push(j::message("user",j::single(j::block(text))));
                store::keep_requests(&compacted,msgs,0,n,limit);
            }
            if (n as i64) >= cut || j::text(&m,"role") == "system" { compacted.push(m); }
            n = n + 1;
        }
        return compacted;
    }
    let mut next: Json = response.get("messages");
    if response.is_array() { next = response; }
    if !next.is_array() { return j::arr(); }
    let mut i: usize = 0;
    while i < next.len() {
        let m = j::item(&next,i);
        if j::text(&m,"role") == "" || !m.has("content") { return j::arr(); }
        i = i + 1;
    }
    // A hook returning a replacement history must retain the requests in
    // order. Otherwise use the bounded built-in compactor instead.
    i = 0;
    let mut at: usize = 0;
    while i < msgs.len() {
        let text = store::request_text(&j::item(msgs,i));
        i = i + 1;
        if text == "" { continue; }
        while at < next.len() && store::request_text(&j::item(&next,at)) != text { at = at + 1; }
        if at == next.len() { return j::arr(); }
        at = at + 1;
    }
    next
}

pub fn fit_context(cfg: &Json, msgs: &Json, force: bool) -> Json {
    let context = j::int(cfg,"context");
    let limit = core::window(context) - 4096;
    if force || store::estimate(j::dump(msgs).len() as i64) > limit {
        let next = external(cfg,msgs,limit);
        if next.len() > 0 {
            if force || store::estimate(j::dump(&next).len() as i64) <= limit { return next; }
        }
        if force { return store::compact(msgs,limit); }
        return store::fit(msgs,context);
    }
    j::copy(msgs)
}

pub fn doctor(cfg: &Json) {
    let info = j::obj();
    j::put(&info,"version",format!("gauss {}",j::version()));
    j::put(&info,"runtime",format!("clack {}",j::clack_version()));
    j::put(&info,"ultracompress",j::text(cfg,"ultracompress"));
    info.set("clackFirst", j::field(cfg,"clackFirst"));
    info.set("clackiumFirst", j::field(cfg,"clackiumFirst"));
    let auth = codex_auth::read_auth();
    let providers = j::obj();
    providers.set("anthropic",j::flag(j::env("ANTHROPIC_API_KEY") != ""));
    providers.set("openai",j::flag(j::env("OPENAI_API_KEY") != ""));
    providers.set("openai-chat",j::flag(j::env("OPENAI_API_KEY") != ""));
    providers.set("gemini",j::flag(j::env("GEMINI_API_KEY") != ""));
    providers.set("openai-codex",j::flag(j::text(&auth,"api-key") != ""));
    providers.set("claude-code",j::flag(resolve(claude_code::binary()) != ""));
    providers.set("agy",j::flag(resolve(agy::agy_bin()) != ""));
    info.set("providers",j::copy(&providers));
    if j::truth(cfg,"json") { println!("{}",j::dump(&info)); return; }
    println!("gauss {} · clack {}",j::version(),j::clack_version());
    println!("Clack first: {} · Clackium first: {}",j::truth(cfg,"clackFirst"),j::truth(cfg,"clackiumFirst"));
    println!("Provider credentials / CLI availability:");
    let names = "anthropic openai openai-chat gemini openai-codex claude-code agy".split(" ");
    let mut i: usize = 0;
    while i < names.len() {
        let name = names[i].clone();
        let ready = if j::truth(&providers,name.clone()) { "ready" } else { "not configured" };
        println!("  {}: {}",name,ready);
        i = i + 1;
    }
    let path = j::text(cfg,"ultracompress");
    if path == "" { println!("ultracompress: built-in fallback"); }
    else { println!("ultracompress: {}",path); }
}

fn rpc_line(cfg: &Json, root: &Json, raw: String) -> bool {
    let parsed = std::json::parse(raw);
    if parsed.is_err() {
        println!("{}","{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}");
        return false;
    }
    let req: Json = parsed.unwrap();
    let reply = agy::rpc_reply(&req);
    let method = j::text(&req,"method");
    let params = j::field(&req,"params");
    if method == "ping" { j::put(&reply,"result","pong"); }
    else if method == "shutdown" { reply.set("result",j::flag(true)); }
    else if method == "todos" { reply.set("result",j::field(root,"todos")); }
    else if method == "status" || method == "compact" {
        let prev = j::field(root,"messages");
        if method == "compact" {
            let msgs = fit_context(cfg,&prev,true);
            root.set("messages",msgs);
            store::save(j::text(cfg,"session"),root);
            store::note_saved(cfg);
        }
        let current = j::field(root,"messages");
        let info = store::stats(&current);
        j::put(&info,"provider",j::text(cfg,"provider"));
        j::put(&info,"model",j::text(cfg,"model"));
        j::put(&info,"session",j::text(cfg,"session"));
        info.set("turn",j::num(j::int(root,"turn")));
        reply.set("result",info);
    } else if method == "prompt" {
        let mut text = j::text(&params,"prompt");
        if text == "" { text = j::text(&params,"text"); }
        if params.is_str() { text = params.as_str(); }
        if text.trim_c() == "" { agy::rpc_error(&reply,-32602,"expected prompt text"); }
        else if j::text(cfg,"provider") == "" { agy::rpc_error(&reply,-32602,"specify --provider"); }
        else {
            agent::run_prompt(cfg,root,text);
            reply.set("result",j::field(cfg,"answer"));
        }
    } else if method == "" { agy::rpc_error(&reply,-32600,"Invalid request"); }
    else { agy::rpc_error(&reply,-32601,"Method not found"); }
    if req.has("id") || method == "" { println!("{}",j::dump(&reply)); }
    method == "shutdown"
}

pub fn rpc_loop(cfg: &Json, root: &Json) {
    while true {
        match std::io::read_line() {
            Some(raw) => {
                let done = rpc_line(cfg,root,raw);
                std::io::flush();
                if done { break; }
            }
            None => { break; }
        }
    }
}
