// Only the prompt loop owns a trajectory. It is neither session context (which can
// compact) nor part of cfg (which is copied to provider and tool threads).
pub struct Trace { path: String, doc: Json, prior: Json, cursor: usize, refs: Json }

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
            let ver = j::text(&saved,"schema_version");
            if (ver == "ATIF-v1.6" || ver == "ATIF-v1.7") && j::text(&saved,"session_id") == id && saved.get("steps").is_array() && saved.get("final_metrics").is_object() {
                j::put(&saved,"schema_version","ATIF-v1.7");
                return saved;
            }
        }
    }
    let doc = j::parse_json(r#"{"schema_version":"ATIF-v1.7","agent":{"name":"gauss"},"final_metrics":{"total_prompt_tokens":0,"total_completion_tokens":0,"total_cached_tokens":0}}"#);
    j::put(&doc,"session_id",id);
    let tid = j::env("GAUSS_ATIF_TRAJECTORY_ID").trim_c();
    if tid != "" { j::put(&doc,"trajectory_id",tid); }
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
    let sid = j::text(&doc,"session_id");
    let refs = if j::text(cfg,"atif-refs-session") == sid && cfg.get("atif-pending-refs").is_array() {
        j::field(cfg,"atif-pending-refs")
    } else { j::arr() };
    j::put(cfg,"atif-refs-session",sid);
    cfg.remove("atif-calls");
    cfg.remove("atif-results");
    cfg.remove("atif-tool-refs");
    let cursor = if msgs.len() > 0 { msgs.len() - 1 } else { 0 };
    Trace { path:path, doc:doc, prior:j::copy(usage), cursor:cursor, refs:refs }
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
    list.push(if start { tool_call(id.clone(),j::text(ev,"name"),j::field(ev,"input")) } else { result(id.clone(),j::text(ev,"content")) });
    cfg.set(key,list);
    if !start && ev.has("atif_ref") && id != "" {
        let refs = if cfg.has("atif-tool-refs") { j::field(cfg,"atif-tool-refs") } else { j::obj() };
        refs.set(id,j::field(ev,"atif_ref"));
        cfg.set("atif-tool-refs",refs);
    }
}

fn sort_strings(items: &mut Vec<String>) {
    let mut i: usize = 0;
    while i < items.len() {
        let mut best = i;
        let mut k = i + 1;
        while k < items.len() {
            if items[k] < items[best] { best = k; }
            k = k + 1;
        }
        if best != i {
            let tmp = items[i].clone();
            items[i] = items[best].clone();
            items[best] = tmp;
        }
        i = i + 1;
    }
}

fn matching_subagent_refs(trace: &Trace, spec: &Json) -> Json {
    let out = j::arr();
    if !trace.doc.get("subagent_trajectories").is_array() { return out; }
    let run_id = j::text(spec,"runId");
    if run_id == "" { return out; }
    let wi = j::int(spec,"workerIndex");
    let exact = if wi >= 0 { format!("{}-{}",run_id,wi) } else { String::new() };
    let retry_prefix = if wi >= 0 { format!("{}-{}-r",run_id,wi) } else { String::new() };
    let run_prefix = format!("{}-",run_id);
    let subs = j::field(&trace.doc,"subagent_trajectories");
    let mut i: usize = 0;
    while i < subs.len() {
        let tid = j::text(&j::item(&subs,i),"trajectory_id");
        let hit = if wi >= 0 { tid == exact || tid.starts_with(retry_prefix.clone()) } else { tid.starts_with(run_prefix.clone()) };
        if hit {
            let r = j::obj();
            j::put(&r,"trajectory_id",tid);
            out.push(r);
        }
        i = i + 1;
    }
    out
}

// Backfill subagent_trajectory_ref on earlier steps when background/queued workers or route retries write later.
fn backfill_refs(trace: &mut Trace) -> bool {
    if !trace.refs.is_array() || trace.refs.len() == 0 { return false; }
    let mut steps = j::field(&trace.doc,"steps");
    let mut changed = false;
    let mut ri: usize = 0;
    while ri < trace.refs.len() {
        let rec = j::item(&trace.refs,ri);
        ri = ri + 1;
        let refs = matching_subagent_refs(trace,&rec);
        if refs.len() == 0 { continue; }
        let want_step = j::int(&rec,"step_id");
        let want_call = j::text(&rec,"source_call_id");
        if want_step < 1 || (want_step as usize) > steps.len() { continue; }
        let idx = (want_step - 1) as usize;
        let st = j::item(&steps,idx);
        if !st.get("observation").is_object() { continue; }
        let obs = j::field(&st,"observation");
        let results = j::field(&obs,"results");
        if !results.is_array() { continue; }
        let next_res = j::arr();
        let mut row_changed = false;
        let mut k: usize = 0;
        while k < results.len() {
            let row = j::item(&results,k);
            if j::text(&row,"source_call_id") == want_call {
                let prev = if row.has("subagent_trajectory_ref") { j::dump(&j::field(&row,"subagent_trajectory_ref")) } else { String::new() };
                let now = j::dump(&refs);
                if prev != now {
                    row.set("subagent_trajectory_ref",refs.clone());
                    row_changed = true;
                }
            }
            next_res.push(row);
            k = k + 1;
        }
        if row_changed {
            obs.set("results",next_res);
            st.set("observation",obs);
            let next_steps = j::arr();
            let mut si: usize = 0;
            while si < steps.len() {
                if si == idx { next_steps.push(st.clone()); } else { next_steps.push(j::item(&steps,si)); }
                si = si + 1;
            }
            trace.doc.set("steps",next_steps.clone());
            steps = next_steps;
            changed = true;
        }
    }
    changed
}

// Only scan the current conversation's run-dir so switched sessions never leak unrelated workers.
fn sync_subagents(trace: &mut Trace, cfg: &Json) -> bool {
    if j::env("GAUSS_WORKER") == "1" { return false; }
    let dir = j::text(cfg,"run-dir");
    if dir == "" || !std::fs::is_dir(dir.clone()) { return false; }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() { return false; }
    let raw_names: Vec<String> = entries.unwrap();
    let mut names: Vec<String> = Vec::new();
    let mut ri: usize = 0;
    while ri < raw_names.len() {
        let rn = raw_names[ri].clone();
        if rn.starts_with("atif-") && rn.ends_with(".json") { names.push(rn); }
        ri = ri + 1;
    }
    sort_strings(&mut names);
    let mut subs = if trace.doc.get("subagent_trajectories").is_array() { j::field(&trace.doc,"subagent_trajectories") } else { j::arr() };
    let mut changed = false;
    let mut ni: usize = 0;
    while ni < names.len() {
        let name = names[ni].clone();
        ni = ni + 1;
        let full = std::path::join(dir.clone(),name.clone());
        let raw = std::fs::read_to_string(full);
        if raw.is_err() { continue; }
        let parsed = std::json::parse(raw.unwrap());
        if parsed.is_err() { continue; }
        let sub: Json = parsed.unwrap();
        if !sub.is_object() || !sub.get("steps").is_array() || sub.get("steps").len() == 0 || !sub.get("agent").is_object() { continue; }
        let mut tid = j::text(&sub,"trajectory_id");
        if tid == "" && name.len() > 10 { tid = name.slice(5,name.len() - 5); }
        if tid == "" { continue; }
        j::put(&sub,"schema_version","ATIF-v1.7");
        j::put(&sub,"trajectory_id",tid.clone());
        sub.remove("subagent_trajectories");
        let encoded = j::dump(&sub);
        let mut found = false;
        let next = j::arr();
        let mut si: usize = 0;
        while si < subs.len() {
            let cur = j::item(&subs,si);
            if j::text(&cur,"trajectory_id") == tid {
                found = true;
                if j::dump(&cur) != encoded { changed = true; next.push(sub.clone()); }
                else { next.push(cur); }
            } else {
                next.push(cur);
            }
            si = si + 1;
        }
        if !found { next.push(sub); changed = true; }
        subs = next;
    }
    if subs.len() > 0 {
        j::put(&trace.doc,"schema_version","ATIF-v1.7");
        trace.doc.set("subagent_trajectories",subs);
    }
    let linked = backfill_refs(trace);
    changed || linked
}

fn attach_ref(trace: &mut Trace, step_id: i64, tool_refs: &Json, row: &Json) {
    let cid = j::text(row,"source_call_id");
    if cid == "" || !tool_refs.has(cid.clone()) { return; }
    let spec = j::field(tool_refs,cid.clone());
    let rec = j::copy(&spec);
    rec.set("step_id",j::num(step_id));
    j::put(&rec,"source_call_id",cid);
    trace.refs.push(rec);
    let refs = matching_subagent_refs(trace,&spec);
    if refs.len() > 0 { row.set("subagent_trajectory_ref",refs); }
}

fn tools(trace: &mut Trace, cfg: &Json, s: &Json, blocks: &Json, msgs: &Json, from: usize) {
    let calls = if cfg.has("atif-calls") { j::field(cfg,"atif-calls") } else { j::arr() };
    let bridge_results = if cfg.has("atif-results") { j::field(cfg,"atif-results") } else { j::arr() };
    let tool_refs = if cfg.has("atif-tool-refs") { j::field(cfg,"atif-tool-refs") } else { j::obj() };
    cfg.remove("atif-calls");
    cfg.remove("atif-results");
    cfg.remove("atif-tool-refs");
    let step_id = j::int(s,"step_id");
    let results = j::arr();
    let mut bi: usize = 0;
    while bi < bridge_results.len() {
        let row = j::item(&bridge_results,bi);
        attach_ref(trace,step_id,&tool_refs,&row);
        results.push(row);
        bi += 1;
    }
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
        let row = result(j::text(&m,"tool_use_id"),j::text(&m,"content"));
        attach_ref(trace,step_id,&tool_refs,&row);
        results.push(row);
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
    let _ = sync_subagents(trace,cfg);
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
            tools(trace,cfg,&s,&blocks,msgs,i);
            account(trace,&s,usage);
        }
        steps.push(s);
    }
    trace.cursor = msgs.len();
    flush(trace,steps);
}

pub fn finish(trace: &mut Trace, cfg: &Json) {
    cfg.set("atif-pending-refs",j::copy(&trace.refs));
    if sync_subagents(trace,cfg) {
        let steps = j::field(&trace.doc,"steps");
        flush(trace,steps);
    }
}

#[test]
fn utc_dates() {
    assert_eq!(timestamp(0),"1970-01-01T00:00:00Z");
    assert_eq!(timestamp(951782400),"2000-02-29T00:00:00Z");
    assert_eq!(timestamp(1704067199),"2023-12-31T23:59:59Z");
}
