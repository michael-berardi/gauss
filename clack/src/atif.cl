// Only the prompt loop owns a trajectory. It is neither session context (which can
// compact) nor part of cfg (which is copied to provider and tool threads).
pub struct Trace { path: String, doc: Json, prior: Json, cursor: usize }

pub fn prepare(cfg: &Json) {
    let path = config::abs_path(j::text(cfg,"atif"));
    let session = j::text(cfg,"session");
    if path == "" || path == session || std::fs::is_dir(path.clone()) || (session != "" && path == std::path::join(std::path::parent(session),"meta.json")) {
        agent::fail("--atif requires a file separate from the session");
    }
    if std::fs::create_dir_all(std::path::parent(path.clone())).is_err() { agent::fail(format!("cannot create trajectory directory for {}",path)); }
    j::put(cfg,"atif",path);
}

// Inverse of config's civil date conversion. Unix seconds, UTC, independent of TZ.
fn timestamp(seconds: i64) -> String {
    let days = seconds / 86400 + 719468;
    let era = days / 146097;
    let day = days % 146097;
    let y = (day - day / 1460 + day / 36524 - day / 146096) / 365;
    let doy = day - (365 * y + y / 4 - y / 100);
    let m = (5 * doy + 2) / 153;
    let year = era * 400 + y + (if m >= 10 { 1 } else { 0 });
    let month = if m < 10 { m + 3 } else { m - 9 };
    let d = doy - (153 * m + 2) / 5 + 1;
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",year,month,d,seconds / 3600 % 24,seconds / 60 % 60,seconds % 60)
}

fn step(steps: &Json, source: String, message: String) -> Json {
    let s = j::obj();
    s.set("step_id",j::num(steps.len() as i64 + 1));
    j::put(&s,"timestamp",timestamp(std::time::unix_ms() / 1000));
    j::put(&s,"source",source);
    j::put(&s,"message",message);
    s
}

fn document(cfg: &Json, msgs: &Json, path: String) -> Json {
    let session = j::text(cfg,"session");
    let mut id = if std::path::file_name(session.clone()) == "transcript.json" { std::path::file_name(std::path::parent(session)) }
        else { std::path::file_name(session) };
    if id == "" {
        if !cfg.has("atif-id") { j::put(cfg,"atif-id",agy::uuid()); }
        id = j::text(cfg,"atif-id");
    }
    // Continue the same export across prompts (RPC, terminal or --resume).
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(saved) = std::json::parse(raw) {
            if j::text(&saved,"schema_version") == "ATIF-v1.6" && j::text(&saved,"session_id") == id && saved.get("steps").is_array() && saved.get("final_metrics").is_object() { return saved; }
        }
    }
    let doc = j::parse_json(r#"{"schema_version":"ATIF-v1.6","agent":{"name":"gauss"},"final_metrics":{"total_prompt_tokens":0,"total_completion_tokens":0,"total_cached_tokens":0}}"#);
    j::put(&doc,"session_id",id);
    let agent = j::field(&doc,"agent");
    j::put(&agent,"version",j::version());
    j::put(&agent,"model_name",j::text(cfg,"model"));
    doc.set("agent",agent);
    doc.set("steps",j::single(step(&j::arr(),"system",request::instructions(cfg,msgs))));
    doc
}

fn flush(trace: &Trace, steps: Json) {
    let totals = j::field(&trace.doc,"final_metrics");
    totals.set("total_steps",j::num(steps.len() as i64));
    trace.doc.set("final_metrics",totals);
    trace.doc.set("steps",steps);
    if std::fs::write_atomic(trace.path.clone(),j::dump(&trace.doc)).is_err() { agent::fail(format!("cannot write trajectory {}",trace.path)); }
}

pub fn begin(cfg: &Json, msgs: &Json, usage: &Json) -> Trace {
    let path = j::text(cfg,"atif");
    let doc = document(cfg,msgs,path.clone());
    cfg.remove("atif-calls");
    cfg.remove("atif-results");
    let cursor = if msgs.len() > 0 { msgs.len() - 1 } else { 0 };
    Trace { path:path, doc:doc, prior:j::copy(usage), cursor:cursor }
}

// Only messages added since the previous step, before fit_context can discard them.
pub fn pending(trace: &mut Trace, msgs: &Json) {
    if trace.cursor >= msgs.len() { return; }
    let steps = j::field(&trace.doc,"steps");
    while trace.cursor < msgs.len() {
        let m = j::item(msgs,trace.cursor);
        trace.cursor += 1;
        if j::text(&m,"role") == "user" { steps.push(step(&steps,"user",j::plain(&j::blocks(&m)))); }
    }
    flush(trace,steps);
}

fn tool_call(id: String, name: String, input: Json) -> Json {
    let call = j::obj();
    j::put(&call,"tool_call_id",id);
    j::put(&call,"function_name",name);
    call.set("arguments",input);
    call
}

fn result(id: String, content: String) -> Json {
    let row = j::obj();
    j::put(&row,"source_call_id",id);
    j::put(&row,"content",content);
    row
}

// External CLIs execute calls inside a model step instead of returning tool blocks.
pub fn bridge_event(cfg: &Json, ev: &Json) {
    let start = j::text(ev,"event") == "tool_start";
    let key = if start { "atif-calls" } else { "atif-results" };
    let list = if cfg.has(key.clone()) { j::field(cfg,key.clone()) } else { j::arr() };
    let id = j::text(ev,"id");
    list.push(if start { tool_call(id,j::text(ev,"name"),j::field(ev,"input")) } else { result(id,j::text(ev,"content")) });
    cfg.set(key,list);
}

fn tools(cfg: &Json, s: &Json, blocks: &Json, msgs: &Json, from: usize) {
    let calls = if cfg.has("atif-calls") { j::field(cfg,"atif-calls") } else { j::arr() };
    let results = if cfg.has("atif-results") { j::field(cfg,"atif-results") } else { j::arr() };
    cfg.remove("atif-calls");
    cfg.remove("atif-results");
    let mut i: usize = 0;
    while i < blocks.len() {
        let b = j::item(blocks,i);
        if j::text(&b,"type") == "tool_use" { calls.push(tool_call(j::text(&b,"id"),j::text(&b,"name"),j::field(&b,"input"))); }
        i += 1;
    }
    if calls.len() == 0 { return; }
    s.set("tool_calls",calls);
    i = from;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        if j::text(&m,"role") != "tool" { break; }
        results.push(result(j::text(&m,"tool_use_id"),j::text(&m,"content")));
        i += 1;
    }
    if results.len() > 0 {
        let obs = j::obj();
        obs.set("results",results);
        s.set("observation",obs);
    }
}

fn token_count(metrics: &Json, totals: &Json, key: String, value: i64) {
    metrics.set(key.clone(),j::num(value));
    let total = format!("total_{}",key);
    totals.set(total.clone(),j::num(j::int(totals,total) + value));
}

// Gauss keeps cache hits and writes separate from input. ATIF prompt counts include both.
fn account(trace: &mut Trace, s: &Json, usage: &Json) {
    let cached = j::int(usage,"cacheRead") - j::int(&trace.prior,"cacheRead");
    let prompt = j::int(usage,"input") - j::int(&trace.prior,"input") + cached + j::int(usage,"cacheWrite") - j::int(&trace.prior,"cacheWrite");
    let output = j::int(usage,"output") - j::int(&trace.prior,"output");
    trace.prior = j::copy(usage);
    if prompt == 0 && output == 0 && cached == 0 { return; }
    let metrics = j::obj();
    let totals = j::field(&trace.doc,"final_metrics");
    token_count(&metrics,&totals,"prompt_tokens",prompt);
    token_count(&metrics,&totals,"completion_tokens",output);
    token_count(&metrics,&totals,"cached_tokens",cached);
    trace.doc.set("final_metrics",totals);
    s.set("metrics",metrics);
}

pub fn completed(trace: &mut Trace, cfg: &Json, msgs: &Json, from: usize, usage: &Json) {
    let steps = j::field(&trace.doc,"steps");
    let mut i = from;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        i += 1;
        let role = j::text(&m,"role");
        if role != "assistant" && role != "user" { continue; }
        let blocks = j::blocks(&m);
        let s = step(&steps,if role == "user" { "user" } else { "agent" },j::plain(&blocks));
        if role == "assistant" {
            if m.has("reasoning_content") { s.set("reasoning_content",j::field(&m,"reasoning_content")); }
            tools(cfg,&s,&blocks,msgs,i);
            account(trace,&s,usage);
        }
        steps.push(s);
    }
    trace.cursor = msgs.len();
    flush(trace,steps);
}

#[test]
fn utc_dates() {
    assert_eq!(timestamp(0),"1970-01-01T00:00:00Z");
    assert_eq!(timestamp(951782400),"2000-02-29T00:00:00Z");
    assert_eq!(timestamp(1704067199),"2023-12-31T23:59:59Z");
}
