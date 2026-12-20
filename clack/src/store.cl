// On disk we use Gauss's provider-neutral message format. Never split a
// contiguous assistant/tool group, even when several commands ran at once.
pub fn load(path: String) -> Json {
    if path == "" || !std::fs::exists(path.clone()) {
        return j::parse_json("{\"messages\":[],\"todos\":[]}");
    }
    let data = std::fs::read_to_string(path.clone());
    if data.is_err() { j::fatal(format!("cannot read {}",path)); }
    let parsed = std::json::parse(data.unwrap());
    if parsed.is_err() { j::fatal(format!("invalid transcript: {}",path)); }
    let root: Json = parsed.unwrap();
    if !root.get("messages").is_array() { j::fatal("transcript must have a messages array"); }
    if !root.has("todos") { root.set("todos",j::arr()); }
    if !root.get("todos").is_array() { j::fatal("invalid todos array"); }
    root
}

pub fn save(path: String, root: &Json) {
    if path == "" { return; }
    let dir = std::path::parent(path.clone());
    if std::fs::create_dir_all(dir).is_err() || std::fs::write_atomic(path.clone(),j::dump(root)).is_err() {
        j::fatal(format!("cannot write {}",path));
    }
}

pub fn estimate(chars: i64) -> i64 {
    if chars >= 0 && chars <= 1000000000000 { return core::tokens(chars); }
    250000000000
}

// Count Unicode scalar values, not bytes, for the rough token meter.
fn char_count(s: String) -> i64 {
    let bytes = s.as_bytes();
    let mut i: usize = 0;
    let mut n: i64 = 0;
    while i < bytes.len() {
        let v = bytes[i] as i64;
        if v < 128 || v >= 192 { n = n + 1; }
        i = i + 1;
    }
    n
}

pub fn stats(msgs: &Json) -> Json {
    let mut i: usize = 0;
    let mut output: i64 = 0;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        if j::text(&m,"role") == "tool" { output = output + (j::text(&m,"content").len() as i64); }
        i = i + 1;
    }
    let chars = char_count(j::dump(msgs));
    let info = j::obj();
    info.set("messages",j::num(msgs.len() as i64));
    info.set("chars",j::num(chars));
    info.set("tokens",j::num(estimate(chars)));
    info.set("tool_output_bytes",j::num(output));
    info
}

pub fn preview(s: String, limit: usize) -> String {
    if s.len() <= limit { return s; }
    let bytes = s.as_bytes();
    let mut end = limit;
    while end > 0 {
        let b = bytes[end] as i64;
        if b < 128 || b >= 192 { break; }
        end = end - 1;
    }
    s.slice(0,end)
}

pub fn prune(msgs: &Json) -> Json {
    let kept = j::arr();
    let mut i: usize = 0;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        i = i + 1;
        if i < msgs.len() && j::text(&m,"role") == "tool" {
            let s = j::text(&m,"content");
            if s.len() > 512 {
                let note = format!("{}\n[pruned {} bytes] {}",preview(s.clone(),128),s.len(),j::text(&m,"out_path"));
                j::put(&m,"content",note);
            }
        }
        kept.push(m);
    }
    kept
}

fn role_at(msgs: &Json, n: usize) -> String {
    let m = j::item(msgs,n);
    j::text(&m,"role")
}

pub fn compact(msgs: &Json) -> Json {
    let n = msgs.len();
    let mut head: usize = 0;
    while head < n && role_at(msgs,head) == "system" { head = head + 1; }
    if n <= head + 5 { return prune(msgs); }
    head = head + 1;
    while head < n && role_at(msgs,head) == "tool" { head = head + 1; }
    let cleaned = prune(msgs);
    let mut cut = n - 3;
    while cut > head && role_at(msgs,cut) == "tool" { cut = cut - 1; }
    let kept = j::arr();
    let mut i: usize = 0;
    while i < n {
        if i < head || i >= cut || role_at(msgs,i) == "system" { kept.push(j::item(&cleaned,i)); }
        i = i + 1;
    }
    kept
}

pub fn fit(msgs: &Json, context: i64) -> Json {
    let size = core::window(context);
    if size >= 8192 && size <= 2000000 {
        let max = core::budget(size,4096);
        if estimate(j::dump(msgs).len() as i64) > max { return compact(msgs); }
    }
    j::copy(msgs)
}

pub fn inspect(op: String, path: String) {
    if path == "" || !std::fs::is_file(path.clone()) { j::fatal("ctx needs a transcript path or GAUSS_TRANSCRIPT"); }
    let root = load(path.clone());
    let msgs = j::field(&root,"messages");
    if op == "prune" { root.set("messages",prune(&msgs)); }
    else if op == "compact" { root.set("messages",compact(&msgs)); }
    else if op != "stat" { j::fatal("expected ctx stat, prune or compact"); }
    if op != "stat" { save(path,&root); }
    let result = j::field(&root,"messages");
    let info = stats(&result);
    println!("{}",j::dump(&info));
}

#[test]
fn utf8_boundaries() {
    assert_eq!(preview("a😂b",3),"a");
    assert_eq!(char_count("a😂b"),3);
}
