// Accumulate argument fragments by stream index (not by the most recent
// call). Each provider can interleave several calls in the same response.
use crate::j::Blank;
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
    reported_cost(state,&usage);
    reported_cost(state,msg);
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
    reported_cost(state,&u);
    reported_cost(state,msg);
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

// The reply ended because the model may not write more, not because it was finished.
fn note_limit(state: &Json, reason: String) {
    if reason == "max_tokens" || reason == "length" || reason == "MAX_TOKENS" || reason == "max_output_tokens" { state.set("limit",j::flag(true)); }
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
    } else if kind == "message_delta" {
        anthropic_usage(state,ev);
        note_limit(state,j::text(&j::field(ev,"delta"),"stop_reason"));
    }
    else if kind == "message_stop" { state.set("done",j::flag(true)); }
    else if ev.has("content") {
        anthropic_usage(state,ev);
        note_limit(state,j::text(ev,"stop_reason"));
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

fn chat_delta(state: &Json, ev: &Json, reasoning: &mut Option<String>) -> String {
    openai_usage(state,ev,true);
    let choices = j::field(ev,"choices");
    let choice = j::item(&choices,0);
    let mut d = j::field(&choice,"delta");
    if choice.has("message") { d = j::field(&choice,"message"); }
    // Keep a single buffer for this attempt, never in the display stream or a tool argument.
    if d.has("reasoning_content") {
        let part = j::text(&d,"reasoning_content");
        if part != "" {
            if let Some(buffer) = reasoning { buffer.push_str(part); }
            else { *reasoning = Some(part); }
        }
    }
    if j::text(&choice,"finish_reason") != "" { state.set("done",j::flag(true)); }
    note_limit(state,j::text(&choice,"finish_reason"));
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
    } else if kind == "response.completed" || kind == "response.incomplete" || ev.has("output") {
        let mut response = j::field(ev,"response");
        if ev.has("output") { response = j::copy(ev); }
        note_limit(state,j::text(&j::field(&response,"incomplete_details"),"reason"));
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
    reported_cost(state,&usage);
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
    let reason = j::text(&first,"finishReason").trim_c();
    note_limit(state,reason.clone());
    if reason != "" && reason != "FINISH_REASON_UNSPECIFIED" { state.set("done",j::flag(true)); }
    text
}

fn letter_or_digit(text: String, at: i64) -> bool {
    if at < 0 || at >= (text.len() as i64) { return false; }
    let c = text.as_bytes()[at as usize] as i64;
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

// Hide the key in use wherever it stands. A key of a few letters can also be part of a word, so that one must stand alone.
fn hide_own_key(said: String, key: String) -> String {
    if key == "" { return said; }
    if key.len() >= 6 { return said.replace(key,"[hidden]"); }
    let mut out = String::new();
    let mut from: usize = 0;
    let mut look: usize = 0;
    while true {
        let next = said.slice(look,said.len()).find(key.clone());
        if next < 0 { break; }
        let at = look + (next as usize);
        let end = at + key.len();
        if letter_or_digit(said.clone(),(at as i64) - 1) || letter_or_digit(said.clone(),end as i64) { look = at + 1; continue; }
        out.push_str(said.slice(from,at));
        out.push_str("[hidden]");
        from = end;
        look = end;
    }
    out.push_str(said.slice(from,said.len()));
    out
}

// A provider message can quote a key; hide anything that could be one before it is shown or saved.
fn hide_keys(said: String) -> String {
    let words = said.replace("\n"," ").replace("\r"," ").replace("\t"," ").split(" ");
    let mut out = String::new();
    let mut after = false;
    let mut i: usize = 0;
    while i < words.len() {
        let w = words[i].clone();
        i = i + 1;
        if w == "" { continue; }
        let low = w.to_lower();
        let hide = after || w.len() >= 32 || low.contains("sk-") || low.contains("key=") || low.contains("token=") || w.starts_with("AIza") || w.starts_with("eyJ");
        after = low.ends_with("bearer");
        if out != "" { out.push_str(" "); }
        out.push_str(if hide { "[hidden]" } else { w });
    }
    store::preview(out,240)
}

// An error code such as unsupported_country_region_territory is long too, but it is only small letters and underscores.
fn is_name(code: String) -> bool {
    let mut run = 0;
    let mut i: usize = 0;
    while i < code.len() {
        let c = code.slice(i,i + 1);
        run = if c == "_" { 0 } else { run + 1 };
        if run > 16 || !"abcdefghijklmnopqrstuvwxyz_".contains(c) { return false; }
        i = i + 1;
    }
    code.contains("_") && code.len() < 48
}

fn temporary(code: String) -> bool {
    code.contains("server_error") || code.contains("api_error") || code.contains("overloaded")
        || code.contains("unavailable") || code.contains("internal") || code.contains("timeout")
        || code.contains("bad_gateway") || code.contains("502") || code.contains("503")
        || code.contains("504") || code.contains("529")
}

fn is_context_overflow(status: i64, body: String) -> bool {
    if status != 400 && status != 413 && status != 422 { return false; }
    let b = body.to_lower();
    if b.contains("rate_limit") || b.contains("rate limit") || b.contains("per minute")
        || b.contains("per second") || b.contains("per hour") || b.contains("per day")
        || b.contains("quota") || b.contains("too_many_requests") { return false; }
    b.contains("context_length_exceeded") || b.contains("maximum context length")
        || b.contains("prompt is too long") || b.contains("prompt_too_long")
        || b.contains("input is too long") || b.contains("exceeds the context window")
        || b.contains("context window exceeded") || b.contains("context_window_exceeded")
        || b.contains("request_too_large") || b.contains("exceeds maximum input")
        || (status == 413 && (b.contains("too large") || b.contains("context") || b.contains("prompt")))
}

// Keep what the provider said about a failed stream, and whether the same request can succeed a moment later.
fn note_failure(cfg: &Json, state: &Json, ev: &Json) {
    let response = j::field(ev,"response");
    let mut e = j::field(ev,"error");
    if !e.is_object() { e = j::field(&response,"error"); }
    if !e.is_object() { e = j::field(&response,"incomplete_details"); }
    if !e.is_object() { e = j::copy(ev); }
    let number = j::int(&e,"code");
    let mut code = j::text(&e,"code");
    if code == "" { code = j::text(&e,"status"); }
    if code == "" && number > 0 { code = format!("{}",number); }
    if code == "" { code = j::text(&e,"type"); }
    if code == "" { code = j::text(&e,"reason"); }
    if code == "error" { code = ""; }
    // Only a failure without any code is judged by its sentence, so a named refusal or rate limit always ends the turn.
    let words = j::text(&e,"message").to_lower();
    let sounds = code == "" && !words.contains("limit") && !words.contains("not retry")
        && (words.contains("overloaded") || words.contains("retry your request") || words.contains("temporarily unavailable"));
    if number >= 500 || temporary(code.to_lower()) || sounds { state.set("retry",j::flag(true)); }
    if is_context_overflow(400,format!("{} {}",code,words)) { state.set("overflow",j::flag(true)); }
    let key = j::text(cfg,"api-key");
    code = hide_own_key(code,key.clone());
    if !is_name(code.clone()) { code = hide_keys(code); }
    let said = hide_keys(hide_own_key(j::text(&e,"message"),key));
    j::put(state,"reason",if code != "" && said != "" { format!("{}: {}",code,said) } else { format!("{}{}",code,said) });
}

fn decode(provider: String, state: &Json, ev: &Json, reasoning: &mut Option<String>) -> String {
    reported_cost(state,ev);
    let kind = j::text(ev,"type");
    let limit = j::text(&j::field(&j::field(ev,"response"),"incomplete_details"),"reason") == "max_output_tokens";
    if ev.get("error").is_object() || kind == "error" || kind == "response.failed" || (kind == "response.incomplete" && !limit) {
        state.set("failed",j::flag(true));
        return "";
    }
    if provider == "anthropic" { return anthropic(state,ev); }
    if provider == "openai-chat" { return chat_delta(state,ev,reasoning); }
    if provider == "openai" || provider == "openai-codex" { return responses(state,ev); }
    gemini(state,ev)
}

fn canonical(cfg: &Json, state: Json, text: String, turn: i64) -> Json {
    let blocks = j::arr();
    if text != "" { blocks.push(j::block(text)); }
    let order = j::field(&state,"order");
    let limit = j::truth(&state,"limit");
    let bad = j::obj();
    let mut i: usize = 0;
    while i < order.len() {
        let call = j::field(&state,order.at(i).as_str());
        let mut id = j::text(&call,"id");
        if id == "" { id = format!("call_{}_{}",turn,i); }
        let b = j::parse_json("{\"type\":\"tool_use\"}");
        j::put(&b,"id",id.clone());
        j::put(&b,"name",j::text(&call,"name"));
        let mut input = j::field(&call,"input");
        let raw = j::text(&call,"arguments").trim_c();
        if raw != "" {
            let parsed = std::json::parse(raw.clone());
            if parsed.is_ok() { input = parsed.unwrap(); }
        }
        // The model gets this as the result of the call and can send it again. The other calls of the step run. Without a word of
        // arguments the call has none, unless the limit came first.
        if !input.is_object() && (raw != "" || limit) {
            j::put(&bad,id.clone(),if limit { "Not run: the reply reached the output limit in the middle of this call. Send a shorter one; write a long file in parts." }
                else { "Not run: the arguments of this call are not a JSON object. Send the call again." });
        }
        if !input.is_object() { input = j::obj(); }
        b.set("input",input);
        if call.has("thoughtSignature") { b.set("thoughtSignature",j::field(&call,"thoughtSignature")); }
        blocks.push(b);
        i = i + 1;
    }
    if blocks.len() == 0 {
        if !limit && state.has("reasoning_content") && j::text(&state,"reasoning_content").trim_c() != "" {
            cfg.set("reasoning_content",j::field(&state,"reasoning_content"));
            cfg.set("thinking_only",j::flag(true));
            return j::arr();
        }
        return provider_error(cfg,if limit { "the reply reached the output limit before it said anything" } else { "provider returned an empty response" });
    }
    if state.has("reasoning_content") { cfg.set("reasoning_content",j::field(&state,"reasoning_content")); }
    cfg.set("bad_calls",bad);
    cfg.set("at_limit",j::flag(limit));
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
    // Otherwise curl asks before it sends more than a megabyte, and waits a second for servers that never answer that.
    // A blank value (not an empty one) means: leave this header out.
    j::put(&h,"Expect"," ");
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

fn check_status(provider: String, status: i64) -> String {
    if status == 429 { return format!("{} HTTP 429: rate limited; retry later",provider); }
    if status >= 500 { return format!("{} HTTP {}: server error",provider,status); }
    if status < 200 || status >= 300 { return format!("{} HTTP {}: request failed",provider,status); }
    ""
}

// How long a provider may send nothing. Tests shorten it.
fn reply_timeout_from(set: String) -> i64 {
    let ms = set.trim_c().parse_i64().unwrap_or(0);
    if ms <= 0 { 180000 } else if ms < 100 { 100 } else if ms > 3600000 { 3600000 } else { ms }
}

fn reply_timeout() -> i64 { reply_timeout_from(j::env("GAUSS_SSE_TIMEOUT_MS")) }

#[test]
fn a_provider_may_be_quiet_for_three_minutes() {
    assert_eq!(reply_timeout_from(""),180000);
    assert_eq!(reply_timeout_from("nonsense"),180000);
    assert_eq!(reply_timeout_from("-5"),180000);
    assert_eq!(reply_timeout_from("1"),100);
    assert_eq!(reply_timeout_from("2500"),2500);
    assert_eq!(reply_timeout_from("999999999"),3600000);
}

// TUI and child worker requests run all blocking HTTP operations (including opening the stream
// and the non-SSE fallback) off the terminal thread. Only strings cross threads.
fn http_response(cfg: &Json, msgs: &Json, state: &Json, events: i64, cancel_ch: i64) -> String {
    if j::truth(cfg,"unstreamed") { return unstreamed(cfg,msgs,state); }
    let provider = j::text(cfg,"provider");
    let body = request::payload(cfg,msgs,true);
    let sse = std::http::sse_open("POST",endpoint(cfg,true),headers(cfg,true),j::dump(&body),reply_timeout());
    if sse <= 0 { state.set("retry",j::flag(true)); return "could not open HTTP stream"; }
    // With a thread of its own the stream is closed by the one that waits for it. Without, a signal has to.
    if events < 0 { signals::waits_on(sse); }
    // The supervising thread can wake sse_next even when no more bytes arrive.
    if events >= 0 { std::sync::channel_send(events,format!("sse:{}",sse)); }
    let mut text = String::new();
    let mut seen = false;
    let mut reasoning: Option<String> = None;
    let buffered = !j::truth(cfg,"json") && !j::truth(cfg,"tui") && (j::truth(cfg,"print-mode") || j::truth(cfg,"print-stdin"));
    let emit = !j::truth(cfg,"json") && !j::truth(cfg,"tui") && !buffered;
    while true {
        if !usap::parent_alive() || (cancel_ch >= 0 && std::sync::channel_try_recv(cancel_ch).is_some()) {
            std::http::sse_close(sse);
            j::put(state,"cancelled","1");
            return "";
        }
        match std::http::sse_next(sse) {
            Some(raw) => {
                let envelope = j::parse_json(raw);
                let data = j::text(&envelope,"data");
                if data == "[DONE]" {
                    if provider != "gemini" { state.set("done",j::flag(true)); }
                    break;
                }
                if data.trim_c() != "" {
                    seen = true;
                    let parsed = std::json::parse(data);
                    if parsed.is_err() { state.set("failed",j::flag(true)); break; }
                    let event: Json = parsed.unwrap();
                    if !event.has("type") && envelope.has("event") { j::put(&event,"type",j::text(&envelope,"event")); }
                    let delta = decode(provider.clone(),state,&event,&mut reasoning);
                    if j::truth(state,"failed") && !state.has("reason") { note_failure(cfg,state,&event); }
                    if emit && delta != "" { std::io::print(delta.clone()); std::io::flush(); }
                    if delta != "" {
                        if events >= 0 && j::truth(cfg,"tui") { std::sync::channel_send(events,format!("delta:{}",delta)); }
                        if !state.has("text_seen") { state.set("text_seen",j::flag(true)); }
                    }
                    text.push_str(delta);
                }
            }
            None => { break; }
        }
    }
    if events < 0 { signals::waits_on(0); }
    let status = std::http::sse_status(sse);
    let error = std::http::sse_error(sse);
    let heads = std::http::sse_headers(sse);
    std::http::sse_close(sse);
    if status <= 0 {
        state.set("retry",j::flag(true));
        let detail = hide_keys(hide_own_key(error.clone(),j::text(cfg,"api-key")));
        if no_connection(detail.clone()) { state.set("outage",j::flag(true)); }
        if detail != "" { return format!("{}: no reply from the server: {}",provider,detail); }
        return format!("{}: no reply from the server",provider);
    }
    let failed = check_status(provider.clone(),status);
    if failed != "" { note_status(state,status,error,heads); return failed; }
    if error != "" { state.set("retry",j::flag(true)); return format!("{}: stream transport failed: {}",provider,hide_keys(tui::truncate(error.trim_c(),160))); }
    if cancel_ch >= 0 && std::sync::channel_try_recv(cancel_ch).is_some() {
        j::put(state,"cancelled","1");
        return "";
    }
    if !seen { return unstreamed(cfg,msgs,state); }
    let problem = settle(provider,state);
    if problem != "" { return problem; }
    if emit && text != "" { println!(""); }
    else if buffered && text != "" { println!("{}",text); }
    if let Some(thought) = reasoning { j::put(state,"reasoning_content",thought); }
    j::put(state,"text",text);
    ""
}

// What a refused request leaves for the next step. The body may quote a key, so only the time in it is kept.
fn note_status(state: &Json, status: i64, body: String, heads: String) {
    state.set("status",j::num(status));
    state.set("retry",j::flag(status == 429 || status >= 500));
    if is_context_overflow(status,body.clone()) { state.set("overflow",j::flag(true)); }
    if status != 429 { return; }
    state.set("rate_limited",j::flag(true));
    let now = std::time::unix_ms();
    let wait = limit_ends_in(body,heads,now);
    if wait > 0 { state.set("until",j::num(now + wait)); }
}

// In how many ms a limit ends, as the reply to a 429 says it: in words, in a field of its JSON, or in Retry-After. 0 when it does not.
fn limit_ends_in(body: String, heads: String, now: i64) -> i64 {
    let mut most = usap::resets_in(body.clone());
    let parsed = std::json::parse(body);
    if parsed.is_ok() { most = longest_wait(&parsed.unwrap(),most,now,0); }
    if most > 0 { return most; }
    let all = std::json::parse(heads);
    if all.is_ok() { longest_wait(&all.unwrap(),0,now,0) } else { 0 }
}

fn longest_wait(v: &Json, found: i64, now: i64, depth: i64) -> i64 {
    let mut most = found;
    if depth > 6 { return most; }
    if v.is_array() {
        let mut i: usize = 0;
        while i < v.len() { most = longest_wait(&j::item(v,i),most,now,depth + 1); i = i + 1; }
    }
    if !v.is_object() { return most; }
    for key in v.keys().iter() {
        let one = j::field(v,key.clone());
        if one.is_object() || one.is_array() { most = longest_wait(&one,most,now,depth + 1); continue; }
        let mut said = if one.is_str() { j::text(v,key.clone()).trim_c() } else { j::dump(&one) };
        if said.ends_with("s") { said = said.slice(0,said.len() - 1); }
        let secs = said.split(".")[0].parse_i64().unwrap_or(0);
        if secs <= 0 || secs > 100000000000 { continue; }
        let low = key.to_lower().replace("_","").replace("-","");
        let ms = if low == "resetsinseconds" || low == "retryafter" || low == "retryafterseconds" || low == "retrydelay" { secs * 1000 }
            else if low == "resetsat" { secs * 1000 - now } else { 0 };
        if ms > most { most = ms; }
    }
    most
}

#[test]
fn the_time_a_limit_ends_is_read_from_the_reply() {
    let now: i64 = 1700000000000;
    for row in ["{\"error\":{\"message\":\"Quota used up. Resets in 1h53m\"}}|6780000", "{\"error\":{\"type\":\"usage_limit_reached\",\"resets_in_seconds\":7200,\"resets_at\":1700007200}}|7200000",
        "{\"error\":{\"resets_at\":1700000060}}|60000", "[{\"error\":{\"details\":[{\"retryDelay\":\"34.5s\"}]}}]|34000", "Too many requests, try again in 45 minutes|2700000", "{\"error\":{\"message\":\"slow down\",\"code\":429}}|0", "|0"].iter() {
        let parts = row.split("|");
        assert_eq!(format!("{}",limit_ends_in(parts[0].clone(),"{}",now)),parts[1].clone());
    }
    assert_eq!(limit_ends_in("slow down","{\"retry-after\":\"90\"}",now),90000);
    assert_eq!(limit_ends_in("slow down","{\"retry-after\":\"Wed, 21 Oct 2026 07:28:00 GMT\"}",now),0);
    // The body itself goes nowhere.
    let state = j::obj();
    note_status(&state,429,"key sk-123 is out. Resets in 2h","{}");
    assert!(j::int(&state,"until") > std::time::unix_ms() + 7000000 && !j::dump(&state).contains("sk-"));
}

fn settle(provider: String, state: &Json) -> String {
    if j::truth(state,"failed") {
        let reason = j::text(state,"reason");
        return if reason != "" { format!("{} stream error: {}",provider,reason) } else { format!("{} stream error",provider) };
    }
    if !j::truth(state,"done") { state.set("retry",j::flag(true)); return format!("{} incomplete response",provider); }
    ""
}

// A server that answers without streaming gets the same request as a plain one; another try starts here, not at the stream.
fn unstreamed(cfg: &Json, msgs: &Json, state: &Json) -> String {
    let provider = j::text(cfg,"provider");
    state.set("unstreamed",j::flag(true));
    let body = request::payload(cfg,msgs,false);
    // Not post_json: it gives up after a minute, and a whole answer can take longer than that. `headers` names the content type.
    let response = std::http::request("POST",endpoint(cfg,false),headers(cfg,false),j::dump(&body),reply_timeout());
    if !response.ok { state.set("retry",j::flag(true)); return "HTTP transport failure"; }
    let refused = check_status(provider.clone(),response.status);
    if refused != "" { note_status(state,response.status,response.body,response.headers); return refused; }
    let parsed = std::json::parse(response.body);
    if parsed.is_err() { return "invalid JSON response"; }
    let event: Json = parsed.unwrap();
    let mut reasoning: Option<String> = None;
    let text = decode(provider.clone(),state,&event,&mut reasoning);
    if j::truth(state,"failed") { note_failure(cfg,state,&event); }
    let problem = settle(provider,state);
    if problem != "" { return problem; }
    if !j::truth(cfg,"json") && !j::truth(cfg,"tui") && text != "" { println!("{}",text); }
    if let Some(thought) = reasoning { j::put(state,"reasoning_content",thought); }
    j::put(state,"text",text);
    ""
}

fn http_worker(inbox: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let msgs = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let events = j::int(&cfg,"events");
    let cancel_ch = j::int(&cfg,"cancel_ch");
    let state = j::parse_json("{\"order\":[]}");
    let err = http_response(&cfg,&msgs,&state,events,cancel_ch);
    j::put(&state,"problem",err);
    std::sync::channel_send(events,j::dump(&state));
    0
}

pub fn wait_worker_cancel(cfg: &Json, inbox: i64, events: i64, thread: i64, cancel_ch: i64) -> String {
    if thread < 1 {
        if j::truth(cfg,"tui") { std::io::eprint(tui_chrome::tui_mode_exit()); std::term::raw_exit(); }
        agent::fail("could not start worker");
    }
    let mut result = String::new();
    let mut sent_cancel = false;
    let mut sse: i64 = 0;
    let mut since: i64 = 0;
    while true {
        tui_chrome::poll_steering(cfg);
        if !sent_cancel && cancel_ch >= 0 && (tui_chrome::steer_cancelled(cfg) || !usap::parent_alive()) {
            std::sync::channel_send(cancel_ch, "1");
            sent_cancel = true;
            since = std::time::unix_ms();
        }
        // Closing an SSE handle wakes blocked readers. A plain HTTP fallback has no handle;
        // bound the wait for that thread too. Neither can run tools on its own.
        if sent_cancel && sse > 0 { std::http::sse_close(sse); sse = 0; }
        if sent_cancel && std::time::unix_ms() - since > 1000 { return "{\"cancelled\":\"1\"}"; }
        match std::sync::channel_try_recv(events) {
            Some(msg) => {
                if msg.starts_with("sse:") {
                    sse = msg.slice(4,msg.len()).parse_i64().unwrap_or(0);
                } else if msg == "responding" {
                    if !sent_cancel { tui_chrome::set_phase(cfg,"responding"); }
                } else if msg.starts_with("delta:") {
                    if !sent_cancel { tui_chrome::stream_chunk(cfg,msg.slice(6,msg.len())); }
                } else {
                    result = msg;
                    break;
                }
            }
            None => { std::time::sleep_ms(35); }
        }
    }
    std::thread::join(thread);
    std::sync::channel_drop(inbox);
    std::sync::channel_drop(events);
    if cancel_ch >= 0 { std::sync::channel_drop(cancel_ch); }
    if sent_cancel { String::from(r#"{"cancelled":"1"}"#) } else { result }
}

pub fn wait_worker(cfg: &Json, inbox: i64, events: i64, thread: i64) -> String {
    wait_worker_cancel(cfg,inbox,events,thread,-1)
}

fn cancellable_http(cfg: &Json, msgs: &Json) -> Json {
    let inbox = std::sync::channel_new();
    let events = std::sync::channel_new();
    let cancel_ch = std::sync::channel_new();
    let info = j::copy(cfg);
    info.set("display_log",j::arr());
    info.set("steer",j::obj());
    info.set("events",j::num(events));
    info.set("cancel_ch",j::num(cancel_ch));
    std::sync::channel_send(inbox,j::dump(&info));
    std::sync::channel_send(inbox,j::dump(msgs));
    let thread = std::thread::spawn(http_worker,inbox);
    j::parse_json(wait_worker_cancel(cfg,inbox,events,thread,cancel_ch))
}

pub fn provider_error(cfg: &Json, message: String) -> Json {
    j::put(cfg,"last_error",message.clone());
    ui_transcript::emit_end(cfg,"error",message.clone());
    j::put(cfg,"phase","error");
    if j::truth(cfg,"tui") { tui_chrome::render_note(cfg,message,"error"); }
    j::arr()
}

// The request never got to the server. A server that is only slow is another matter: it may be at work on the reply.
fn no_connection(detail: String) -> bool {
    let low = detail.to_lower();
    // A connection that is cut was made first, and the provider may have taken the request.
    if low.contains("reset") { return false; }
    low.contains("resolve") || low.contains("connect") || low.contains("network") || low.contains("unreachable") || low.contains("no route")
}

// How long to wait after the n-th failure to connect, counted from 0, or -1 to give up. A worker has nobody who sends its task
// again, so it outlasts an outage of about three minutes; anybody else hears of it sooner.
fn outage_wait(n: i64, patient: bool) -> i64 {
    let waits = "2000 5000 15000 30000 60000 60000".split(" ");
    if n < (if patient { 6 } else { 3 }) { waits[n as usize].parse_i64().unwrap_or(-1) } else { -1 }
}

// Wait before sending a request again; false when the user or the parent stopped it meanwhile.
pub fn pause(cfg: &Json, ms: i64) -> bool {
    let until = std::time::unix_ms() + ms;
    while std::time::unix_ms() < until {
        tui_chrome::poll_steering(cfg);
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return false; }
        std::time::sleep_ms(50);
    }
    true
}

pub fn complete(cfg: &Json, root: &Json, msgs: &Json, total: &Json, turn: i64) -> Json {
    let provider = j::text(cfg,"provider");
    if provider == "agy" { return agy::agy_complete(cfg,root,msgs,total,turn); }
    if provider == "claude-code" { return claude_code::claude_complete(cfg,root,msgs,total,turn); }
    let set_retries = j::env("GAUSS_MAX_RETRIES").trim_c().parse_i64().unwrap_or(-1);
    let retries = if set_retries >= 0 { set_retries } else { 4 };
    let mut state = j::obj();
    let mut tried: i64 = 0;
    let mut outages: i64 = 0;
    let mut sent = j::copy(msgs);
    let mut bare = false;
    let mut compacted_retry = false;
    let mut compacted_raw = j::arr();
    cfg.remove("overflow_base");
    cfg.set("unstreamed",j::flag(false));
    cfg.set("out_until",j::num(0));
    while true {
        state = j::parse_json("{\"order\":[]}");
        if j::truth(cfg,"tui") || j::env("GAUSS_WORKER") == "1" { state = cancellable_http(cfg,&sent); }
        else {
            let problem = http_response(cfg,&sent,&state,-1,-1);
            j::put(&state,"problem",problem);
        }
        let error = j::text(&state,"problem");
        // Tools run only after a complete reply, so a failed request can be sent again, unless its text is already on screen.
        let shown = j::truth(&state,"text_seen") && (j::truth(cfg,"tui") || (!j::truth(cfg,"json") && !j::truth(cfg,"print-mode") && !j::truth(cfg,"print-stdin")));
        let away = if j::truth(&state,"outage") { outage_wait(outages,j::env("GAUSS_WORKER") == "1") } else { -1 };
        let left = if j::truth(&state,"outage") && set_retries < 0 { away > 0 } else { tried - (if set_retries < 0 { outages } else { 0 }) < retries };
        let again = error != "" && j::truth(&state,"retry") && !shown && left;
        let raw_override = j::env("GAUSS_RETRY_MS").trim_c().parse_i64().unwrap_or(0);
        let retry_override = if raw_override > 60000 { 60000 } else { raw_override };
        let hinted = j::int(&state,"until") - std::time::unix_ms();
        let retry_after_ms = if j::truth(&state,"rate_limited") && hinted >= 500 && hinted <= 60000 { hinted } else { 0 };
        let wait_ms = if retry_override > 0 { retry_override }
            else if away > 0 { away }
            else if retry_after_ms > 0 { retry_after_ms }
            else if j::truth(&state,"rate_limited") { if tried == 0 { 2000 } else if tried == 1 { 4000 } else if tried == 2 { 8000 } else { 12000 } }
            else { if tried == 0 { 1500 } else if tried == 1 { 3000 } else if tried == 2 { 6000 } else { 10000 } };
        if again && wait_ms >= 15000 && j::truth(cfg,"tui") {
            let notice = if away > 0 { format!("No connection to the provider. Trying again in {} seconds.",wait_ms / 1000) }
                else { format!("Rate limited by the provider. Trying again in {} seconds.",wait_ms / 1000) };
            tui_chrome::render_note(cfg,notice,"warning");
        }
        if j::text(&state,"cancelled") != "" || (again && !pause(cfg,wait_ms)) || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() {
            j::put(cfg,"phase","stopped");
            return j::arr();
        }
        if error == "" { break; }
        // One opened picture that the provider does not take would end this turn and every later one. It gets the request once more
        // without them; the conversation loses them only when that was the reason.
        let status = j::int(&state,"status");
        if !bare && (status == 400 || status == 413 || status == 415 || status == 422) && images::has_views(&sent) {
            sent = images::without_views(&sent);
            bare = true;
            continue;
        }
        // Provider context-overflow refusal: compact clean transcript once and retry rather than aborting.
        if !compacted_retry && j::truth(&state,"overflow") {
            let raw_msgs = j::field(root,"messages");
            if raw_msgs.len() > 2 {
                let before_bytes = j::dump(&raw_msgs).len();
                let mut smaller = compress::fit_context(cfg,&raw_msgs,true);
                if j::dump(&smaller).len() >= before_bytes {
                    let half = store::estimate(before_bytes as i64) / 2;
                    smaller = store::compact(&raw_msgs,if half < 4096 { 4096 } else { half });
                }
                if j::dump(&smaller).len() < before_bytes {
                    compacted_raw = smaller;
                    sent = agent::with_notes(&compacted_raw);
                    if bare { sent = images::without_views(&sent); }
                    compacted_retry = true;
                    continue;
                }
            }
        }
        if !again { cfg.set("out_until",j::num(j::int(&state,"until"))); }
        if !again { return provider_error(cfg,if tried > 0 { format!("{} (tried {} times)",error,tried + 1) } else { error }); }
        tried = tried + 1;
        if j::truth(&state,"outage") { outages = outages + 1; }
        cfg.set("unstreamed",j::field(&state,"unstreamed"));
    }
    if bare { root.set("messages",images::without_views(&j::field(root,"messages"))); }
    if compacted_retry {
        let saved = if bare { images::without_views(&compacted_raw) } else { compacted_raw };
        cfg.set("overflow_base",j::num(saved.len() as i64));
        root.set("messages",saved);
    }
    let text = j::text(&state,"text");
    if j::truth(cfg,"tui") && text != "" { agent::display(cfg,text.clone()); }
    finish(cfg,state,text,total,turn)
}

fn accumulate(total: &Json, state: &Json, key: String) {
    total.set(key.clone(),j::num(j::int(total,key.clone()) + j::int(state,key)));
}

fn read_cost(state: &Json, record: &Json, key: String) {
    let value = j::field(record,key.clone());
    if value.is_int() || value.is_float() {
        if value.as_f64() >= 0.0 { state.set("costUsd",value); }
    } else if value.is_object() && j::text(&value,"currency") == "USD" { read_cost(state,&value,"amount"); }
}

pub fn reported_cost(state: &Json, msg: &Json) {
    read_cost(state,msg,"cost");
    read_cost(state,msg,"costUsd");
    read_cost(state,msg,"total_cost_usd");
}

fn charge(state: &Json, rates: &Json, field: String, short: String) -> f64 {
    let rate = if rates.has(short.clone()) { j::decimal(rates,short) } else { j::decimal(rates,field.clone()) };
    (j::int(state,field) as f64) * rate
}

fn priced(state: &Json, rates: &Json) -> f64 {
    if state.has("costUsd") { return j::decimal(state,"costUsd"); }
    charge(state,rates,"input","i") + charge(state,rates,"cacheRead","cr") + charge(state,rates,"cacheWrite","cw") + charge(state,rates,"output","o")
}

fn add_usage(total: &Json, state: &Json) {
    accumulate(total,state,"input");
    accumulate(total,state,"output");
    accumulate(total,state,"cacheRead");
    accumulate(total,state,"cacheWrite");
    if j::int(state,"cacheWrite1h") > 0 { accumulate(total,state,"cacheWrite1h"); }
    let usd = j::decimal(total,"costUsd") + j::decimal(state,"costUsd");
    if usd > 0.0 { total.set("costUsd",std::Json::float(usd)); }
    meter(total,state,"contextTokens","contextTokens");
    meter(total,state,"contextWindow","contextWindow");
}

pub fn finish(cfg: &Json, state: Json, text: String, total: &Json, turn: i64) -> Json {
    account(cfg,&state,total);
    canonical(cfg,state,text,turn)
}

// Add one model step to the run and session totals. Call it once per step, whether the step succeeded or not.
pub fn account(cfg: &Json, state: &Json, total: &Json) {
    // OpenAI and Gemini include cached tokens in their prompt counts.
    let provider = j::text(cfg,"provider");
    if provider == "openai" || provider == "openai-chat" || provider == "openai-codex" || provider == "gemini" {
        let prompt = j::int(state,"input");
        let cached = j::int(state,"cacheRead");
        if cached > 0 && cached <= prompt { state.set("input",j::num(prompt - cached)); }
    }
    let rates = j::field(cfg,"rates");
    let cost = priced(state,&rates);
    state.set("costUsd",std::Json::float(cost));
    add_usage(total,state);
    // Always update session usage totals (both TUI and non-TUI) so meta.json stays accurate.
    let ui = if cfg.get("ui").is_object() { j::field(cfg,"ui") } else { j::obj() };
    add_usage(&ui,state);
    let prompt = j::int(state,"input") + j::int(state,"cacheRead") + j::int(state,"cacheWrite");
    let ctx = j::int(state,"contextTokens");
    if ctx <= 0 && prompt > 0 { ui.set("contextTokens",j::num(prompt)); }
    ui.set("contextIsPrompt",j::flag(true));
    if prompt == 0 && ctx > j::int(&ui,"occupancyFallback") { ui.set("occupancyFallback",j::num(ctx)); }
    cfg.set("ui",ui);
}

// Clack returns None both on timeout and EOF. A timeout consumes the
// requested interval; repeated immediate empty reads indicate a closed pipe.
pub fn provider_line(cfg: &Json, h: i64) -> Option<String> {
    let start = std::time::monotonic_ns();
    let mut empty: i64 = 0;
    while std::time::monotonic_ns() - start < 180000000000 {
        tui_chrome::poll_steering(cfg);
        if tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return None; }
        let began = std::time::monotonic_ns();
        match std::process::pipe_read_line(h,100) {
            Some(line) => { return Some(line); }
            None => {
                if std::time::monotonic_ns() - began < 50000000 { empty = empty + 1; } else { empty = 0; }
                if empty >= 3 { break; }
            }
        }
    }
    None
}

#[test]
fn gemini_parts_do_not_finish_a_reply() {
    let state = j::parse_json(r#"{"order":[]}"#);
    let part = j::parse_json(r#"{"candidates":[{"content":{"parts":[{"text":"partial"},{"functionCall":{"name":"bash","args":{}}}]}}]}"#);
    assert_eq!(gemini(&state,&part),"partial");
    assert_eq!(state.get("order").len(),1);
    let _ = gemini(&state,&j::parse_json(r#"{"candidates":[{"finishReason":""}]}"#));
    assert_eq!(settle("gemini",&state),"gemini incomplete response");
    let _ = gemini(&state,&j::parse_json(r#"{"candidates":[{"finishReason":"MAX_TOKENS"}]}"#));
    assert_eq!(settle("gemini",&state),"");
    assert!(j::truth(&state,"limit"));
}

#[test]
fn chat_reasoning_is_not_display_text() {
    let state = j::parse_json(r#"{"order":[]}"#);
    let mut reasoning: Option<String> = None;
    let empty = j::parse_json(r#"{"choices":[{"delta":{"reasoning_content":"","content":"visible"}}]}"#);
    assert_eq!(chat_delta(&state,&empty,&mut reasoning),"visible");
    assert!(reasoning.is_none());
    let first = j::parse_json(r#"{"choices":[{"delta":{"reasoning_content":"one "}}]}"#);
    let second = j::parse_json(r#"{"choices":[{"delta":{"reasoning_content":"two"}}]}"#);
    assert_eq!(chat_delta(&state,&first,&mut reasoning),"");
    assert_eq!(chat_delta(&state,&second,&mut reasoning),"");
    assert_eq!(reasoning.unwrap(),"one two");
}

#[test]
fn an_outage_is_waited_out() {
    for text in "Couldn't resolve host name|Couldn't connect to server|Connection refused|Network is unreachable|SSL connect error".split("|").iter() { assert!(no_connection(text.clone())); }
    for text in "Timeout was reached|Recv failure: Connection reset by peer|OpenSSL SSL_read: Connection reset by peer, errno 54".split("|").iter() { assert!(!no_connection(text.clone())); }
    let mut total: i64 = 0;
    let mut n: i64 = 0;
    while outage_wait(n,true) > 0 { assert!(n == 0 || outage_wait(n,true) >= outage_wait(n - 1,true)); total = total + outage_wait(n,true); n = n + 1; }
    assert_eq!(total,172000);
    assert_eq!(outage_wait(2,false),15000);
    assert_eq!(outage_wait(3,false),-1);
}
