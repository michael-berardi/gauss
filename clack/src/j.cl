pub fn version() -> String { "2.1.0" }
// Bind the constructors in Clack 0.3's own runtime (not yet namespaced in std::json).
extern "C" {
    #[axiom] fn clack_json_str(s: String) -> Json;
    #[axiom] fn clack_json_int(i: i64) -> Json;
    #[axiom] fn clack_json_bool(b: bool) -> Json;
    #[axiom] fn clack_json_object() -> Json;
    #[axiom] fn clack_json_array() -> Json;
}
pub fn strval(s: String) -> Json { unsafe { clack_json_str(s) } }
pub fn num(i: i64) -> Json { unsafe { clack_json_int(i) } }
pub fn flag(b: bool) -> Json { unsafe { clack_json_bool(b) } }
pub fn obj() -> Json { unsafe { clack_json_object() } }
pub fn arr() -> Json { unsafe { clack_json_array() } }
pub fn put(o: &Json, key: String, s: String) { o.set(key, strval(s)); }
pub fn text(o: &Json, key: String) -> String {
    let value = o.get(key);
    if value.is_str() { return value.as_str(); }
    ""
}
pub fn int(o: &Json, key: String) -> i64 {
    let value = o.get(key);
    if value.is_int() { return value.as_i64(); }
    0
}
pub fn dump(o: &Json) -> String { std::json::stringify(o) }
pub fn field(o: &Json, key: String) -> Json { o.get(key) }
pub fn item(o: &Json, i: usize) -> Json { o.at(i) }
pub fn copy(o: &Json) -> Json { o.clone() }
pub fn parse_json(raw: String) -> Json { std::json::parse(raw).unwrap() }
pub fn single(v: Json) -> Json { let a = arr(); a.push(v); a }
pub fn block(s: String) -> Json {
    let t = obj();
    put(&t,"type","text");
    put(&t,"text",s);
    t
}
pub fn message(role: String, content: Json) -> Json {
    let m = obj();
    put(&m,"role",role);
    m.set("content",content);
    m
}
pub fn fatal(msg: String) {
    std::io::eprintln(format!("gauss: {}",msg));
    std::process::exit(1);
}
pub fn env(key: String) -> String { std::env::var(key).unwrap_or("") }
pub fn truth(o: &Json, key: String) -> bool {
    let v = o.get(key);
    if v.is_bool() { return v.as_bool(); }
    false
}
pub fn blocks(m: &Json) -> Json {
    let parts = field(m,"content");
    if parts.is_str() { return single(block(parts.as_str())); }
    parts
}
pub fn plain(parts: &Json) -> String {
    let mut out = String::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let b = item(parts,i);
        out.push_str(text(&b,"text"));
        i = i + 1;
    }
    out
}
