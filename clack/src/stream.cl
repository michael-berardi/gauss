// Accumulate argument fragments by stream index (not by the most recent
// call). Each provider can interleave several calls in the same response.
fn slot(state: &Json, idx: i64) -> Json {
    let key = format!("call{}",idx);
    if !state.has(key.clone()) {
        let order = j::field(state,"order");
        order.push(j::strval(key.clone()));
        state.set("order",order);
        return j::obj();
    }
    j::field(state,key)
}

fn fragment(state: &Json, idx: i64, id: String, name: String, args: String, full: bool) {
    let call = slot(state,idx);
    if id != "" { j::put(&call,"id",id); }
    if name != "" { j::put(&call,"name",name); }
    if args != "" {
        let mut buffer = String::new();
        if !full { buffer.push_str(j::text(&call,"arguments")); }
        buffer.push_str(args);
        j::put(&call,"arguments",buffer);
    }
    state.set(format!("call{}",idx),call);
}

fn meter(state: &Json, usage: &Json, from: String, to: String) {
    let n = j::int(usage,from);
    if n > 0 && n <= 1000000000 { state.set(to,j::num(n)); }
}

fn openai_usage(state: &Json, msg: &Json, chat: bool) {
    let usage = j::field(msg,"usage");
    let mut detail = "input_tokens_details";
    if chat {
        meter(state,&usage,"prompt_tokens","input");
        meter(state,&usage,"completion_tokens","output");
        detail = "prompt_tokens_details";
    } else {
        meter(state,&usage,"input_tokens","input");
        meter(state,&usage,"output_tokens","output");
    }
    let extra = j::field(&usage,detail);
    meter(state,&extra,"cached_tokens","cacheRead");
}

pub fn anthropic_usage(state: &Json, msg: &Json) {
    let u = j::field(msg,"usage");
    meter(state,&u,"input_tokens","input");
    meter(state,&u,"output_tokens","output");
    meter(state,&u,"cache_read_input_tokens","cacheRead");
    meter(state,&u,"cache_creation_input_tokens","cacheWrite");
}

pub fn block_start(state: &Json, b: &Json, idx: i64) -> String {
    if j::text(b,"type") == "tool_use" {
        let input = j::field(b,"input");
        let mut raw = String::new();
        if input.len() > 0 { raw = j::dump(&input); }
        fragment(state,idx,j::text(b,"id"),j::text(b,"name"),raw,true);
    }
    j::text(b,"text")
}

fn anthropic(state: &Json, ev: &Json) -> String {
    let kind = j::text(ev,"type");
    let idx = j::int(ev,"index");
    let mut text = String::new();
    if kind == "message_start" {
        let msg = j::field(ev,"message");
        anthropic_usage(state,&msg);
    } else if kind == "content_block_start" {
        let b = j::field(ev,"content_block");
        text.push_str(block_start(state,&b,idx));
    } else if kind == "content_block_delta" {
        let d = j::field(ev,"delta");
        if j::text(&d,"type") == "input_json_delta" {
            fragment(state,idx,"","",j::text(&d,"partial_json"),false);
        } else { text.push_str(j::text(&d,"text")); }
    } else if kind == "message_delta" { anthropic_usage(state,ev); }
    else if kind == "message_stop" { state.set("done",j::flag(true)); }
    else if ev.has("content") {
        anthropic_usage(state,ev);
        let parts = j::field(ev,"content");
        let mut i: usize = 0;
        while i < parts.len() {
            let part = j::item(&parts,i);
            text.push_str(block_start(state,&part,i as i64));
            i = i + 1;
        }
        state.set("done",j::flag(true));
    }
    text
}

fn chat_delta(state: &Json, ev: &Json) -> String {
    openai_usage(state,ev,true);
    let choices = j::field(ev,"choices");
    let choice = j::item(&choices,0);
    let mut d = j::field(&choice,"delta");
    if choice.has("message") { d = j::field(&choice,"message"); }
    if j::text(&choice,"finish_reason") != "" { state.set("done",j::flag(true)); }
    let calls = j::field(&d,"tool_calls");
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(&calls,i);
        let f = j::field(&c,"function");
        let mut idx = i as i64;
        if c.has("index") { idx = j::int(&c,"index"); }
        fragment(state,idx,j::text(&c,"id"),j::text(&f,"name"),j::text(&f,"arguments"),false);
        i = i + 1;
    }
    let mut text = String::new();
    text.push_str(j::text(&d,"content"));
    text
}

fn response_item(state: &Json, item: &Json, idx: i64) {
    if j::text(item,"type") == "function_call" {
        let mut id = j::text(item,"call_id");
        if id == "" { id = j::text(item,"id"); }
        fragment(state,idx,id,j::text(item,"name"),j::text(item,"arguments"),true);
    }
}

fn responses(state: &Json, ev: &Json) -> String {
    let kind = j::text(ev,"type");
    let idx = j::int(ev,"output_index");
    let mut text = String::new();
    if kind == "response.output_text.delta" { text.push_str(j::text(ev,"delta")); }
    else if kind == "response.output_item.added" || kind == "response.output_item.done" {
        let item = j::field(ev,"item");
        response_item(state,&item,idx);
    } else if kind == "response.function_call_arguments.delta" {
        fragment(state,idx,j::text(ev,"call_id"),j::text(ev,"name"),j::text(ev,"delta"),false);
    } else if kind == "response.function_call_arguments.done" {
        fragment(state,idx,j::text(ev,"call_id"),j::text(ev,"name"),j::text(ev,"arguments"),true);
    } else if kind == "response.completed" || ev.has("output") {
        let mut response = j::field(ev,"response");
        if ev.has("output") { response = j::copy(ev); }
        openai_usage(state,&response,false);
        let output = j::field(&response,"output");
        let mut i: usize = 0;
        while i < output.len() {
            let item = j::item(&output,i);
            response_item(state,&item,i as i64);
            if !state.has("text_seen") {
                let content = j::field(&item,"content");
                text.push_str(j::plain(&content));
            }
            i = i + 1;
        }
        state.set("done",j::flag(true));
    }
    text
}

fn gemini(state: &Json, ev: &Json) -> String {
    let usage = j::field(ev,"usageMetadata");
    meter(state,&usage,"promptTokenCount","input");
    meter(state,&usage,"candidatesTokenCount","output");
    meter(state,&usage,"cachedContentTokenCount","cacheRead");
    let candidates = j::field(ev,"candidates");
    let first = j::item(&candidates,0);
    let content = j::field(&first,"content");
    let parts = j::field(&content,"parts");
    let mut text = String::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let part = j::item(&parts,i);
        if !j::truth(&part,"thought") { text.push_str(j::text(&part,"text")); }
        if part.has("functionCall") {
            let f = j::field(&part,"functionCall");
            let idx = state.get("order").len() as i64;
            let call = slot(state,idx);
            j::put(&call,"name",j::text(&f,"name"));
            j::put(&call,"id",j::text(&f,"id"));
            if part.has("thoughtSignature") { call.set("thoughtSignature",j::field(&part,"thoughtSignature")); }
            call.set("input",j::field(&f,"args"));
            state.set(format!("call{}",idx),call);
        }
        i = i + 1;
    }
    if first.has("finishReason") || parts.len() > 0 { state.set("done",j::flag(true)); }
    text
}

fn decode(provider: String, state: &Json, ev: &Json) -> String {
    let kind = j::text(ev,"type");
    if ev.get("error").is_object() || kind == "error" || kind == "response.failed" || kind == "response.incomplete" {
        state.set("failed",j::flag(true));
        return "";
    }
    if provider == "anthropic" { return anthropic(state,ev); }
    if provider == "openai-chat" { return chat_delta(state,ev); }
    if provider == "openai" || provider == "openai-codex" { return responses(state,ev); }
    gemini(state,ev)
}

fn canonical(state: Json, text: String, turn: i64) -> Json {
    let blocks = j::arr();
    if text != "" { blocks.push(j::block(text)); }
    let order = j::field(&state,"order");
    let mut i: usize = 0;
    while i < order.len() {
        let call = j::field(&state,order.at(i).as_str());
        let mut id = j::text(&call,"id");
        if id == "" { id = format!("call_{}_{}",turn,i); }
        let b = j::parse_json("{\"type\":\"tool_use\"}");
        j::put(&b,"id",id);
        j::put(&b,"name",j::text(&call,"name"));
        let mut input = j::field(&call,"input");
        if call.has("arguments") {
            let parsed = std::json::parse(j::text(&call,"arguments"));
            if parsed.is_err() { agent::fail("invalid streamed tool arguments; no commands executed"); }
            input = parsed.unwrap();
        }
        if !input.is_object() { input = j::obj(); }
        b.set("input",input);
        if call.has("thoughtSignature") { b.set("thoughtSignature",j::field(&call,"thoughtSignature")); }
        blocks.push(b);
        i = i + 1;
    }
    if blocks.len() == 0 { agent::fail("provider returned an empty response"); }
    blocks
}

fn endpoint(cfg: &Json, stream: bool) -> String {
    let provider = j::text(cfg,"provider");
    let mut base = j::text(cfg,"base-url");
    while base.ends_with("/") { base = base.slice(0,base.len() - 1); }
    if provider == "anthropic" {
        if base == "" { base = "https://api.anthropic.com"; }
        if base.ends_with("/v1") { return format!("{}/messages",base); }
        return format!("{}/v1/messages",base);
    }
    if provider == "gemini" {
        if base == "" { base = "https://generativelanguage.googleapis.com/v1beta"; }
        let model = j::text(cfg,"model");
        if stream { return format!("{}/models/{}:streamGenerateContent?alt=sse",base,model); }
        return format!("{}/models/{}:generateContent",base,model);
    }
    if provider == "openai-codex" {
        if base == "" { base = "https://chatgpt.com/backend-api/codex"; }
        if base.ends_with("/responses") { return base; }
    }
    if base == "" { base = "https://api.openai.com/v1"; }
    if provider == "openai-chat" { return format!("{}/chat/completions",base); }
    format!("{}/responses",base)
}

fn headers(cfg: &Json, stream: bool) -> String {
    let h = j::obj();
    j::put(&h,"Content-Type","application/json");
    if stream { j::put(&h,"Accept","text/event-stream"); }
    let provider = j::text(cfg,"provider");
    let key = j::text(cfg,"api-key");
    if provider == "anthropic" {
        j::put(&h,"anthropic-version","2023-06-01");
        j::put(&h,"x-api-key",key);
    } else if provider == "gemini" { j::put(&h,"x-goog-api-key",key); }
    else if key != "" { j::put(&h,"Authorization",format!("Bearer {}",key)); }
    if provider == "openai-codex" { codex_auth::add_headers(cfg,&h); }
    let s = j::dump(&h);
    format!("{}",s)
}

fn check_status(provider: String, status: i64) {
    if status == 429 { agent::fail(format!("{} HTTP 429: rate limited; retry later",provider)); }
    if status >= 500 { agent::fail(format!("{} HTTP {}: server error",provider,status)); }
    if status < 200 || status >= 300 { agent::fail(format!("{} HTTP {}: request failed",provider,status)); }
}

fn post(cfg: &Json, msgs: &Json, state: &Json) -> String {
    let body = request::payload(cfg,msgs,false);
    let response = std::http::post_json(endpoint(cfg,false),headers(cfg,false),j::dump(&body));
    if !response.ok { agent::fail("HTTP transport failure"); }
    check_status(j::text(cfg,"provider"),response.status);
    let parsed = std::json::parse(response.body);
    if parsed.is_err() { agent::fail("invalid JSON response"); }
    let event: Json = parsed.unwrap();
    let mut text = String::new();
    text.push_str(decode(j::text(cfg,"provider"),state,&event));
    text
}

fn accumulate(total: &Json, state: &Json, key: String) {
    total.set(key.clone(),j::num(j::int(total,key.clone()) + j::int(state,key)));
}

pub fn complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let provider = j::text(cfg,"provider");
    if provider == "agy" { return agy::agy_complete(cfg,root,msgs,total,turn); }
    if provider == "claude-code" { return claude_code::claude_complete(cfg,msgs,total,turn); }
    let state = j::parse_json("{\"order\":[]}");
    let body = request::payload(cfg,msgs,true);
    let sse = std::http::sse_open("POST",endpoint(cfg,true),headers(cfg,true),j::dump(&body),180000);
    if sse <= 0 { agent::fail("could not open HTTP stream"); }
    let mut text = String::new();
    let mut seen = false;
    let emit = !j::truth(cfg,"json") && !j::truth(cfg,"tui");
    while true {
        match std::http::sse_next(sse) {
            Some(raw) => {
                let envelope = j::parse_json(raw);
                let data = j::text(&envelope,"data");
                if data == "[DONE]" { state.set("done",j::flag(true)); break; }
                if data.trim() != "" {
                    seen = true;
                    let parsed = std::json::parse(data);
                    if parsed.is_err() { state.set("failed",j::flag(true)); break; }
                    let event: Json = parsed.unwrap();
                    if !event.has("type") && envelope.has("event") { j::put(&event,"type",j::text(&envelope,"event")); }
                    if j::truth(cfg,"tui") { tui_chrome::poll_steering(cfg); }
                    let delta = decode(provider.clone(),&state,&event);
                    if emit && delta != "" { std::io::print(delta.clone()); std::io::flush(); }
                    if delta != "" { state.set("text_seen",j::flag(true)); }
                    text.push_str(delta);
                }
            }
            None => { break; }
        }
    }
    let status = std::http::sse_status(sse);
    let error = std::http::sse_error(sse);
    std::http::sse_close(sse);
    check_status(provider.clone(),status);
    if error != "" { agent::fail(format!("{}: stream transport failed",provider)); }
    // Some compatible endpoints return a JSON body instead of SSE. Only
    // fall back before receiving any event; never repeat a partial stream.
    if !seen {
        text = post(cfg,msgs,&state);
        if emit { std::io::print(text.clone()); }
    }
    if j::truth(&state,"failed") { agent::fail(format!("{} stream error",provider)); }
    if !j::truth(&state,"done") { agent::fail(format!("{} incomplete response",provider)); }
    if emit && text != "" { println!(""); }
    if j::truth(cfg,"tui") && text != "" { agent::display(cfg,text.clone()); }
    finish(state,text,total,turn)
}

pub fn finish(state: Json, text: String, total: &Json, turn: i64) -> Json {
    accumulate(total,&state,"input");
    accumulate(total,&state,"output");
    accumulate(total,&state,"cacheRead");
    accumulate(total,&state,"cacheWrite");
    let blocks = canonical(state,text,turn);
    blocks
}
