pub fn version() -> String { "2.1.40" }
// The Clack release this binary is built with; test_gauss_clack.sh fails when it differs from the compiler.
pub fn clack_version() -> String { "0.10.0" }
pub fn strval(s: String) -> Json { std::Json::str(s) }
pub fn num(i: i64) -> Json { parse_json(format!("{}",i)) }
pub fn flag(b: bool) -> Json { std::Json::bool(b) }
pub fn obj() -> Json { std::Json::object() }
pub fn arr() -> Json { std::Json::array() }
pub fn decimal(o: &Json, key: String) -> f64 {
    let v = o.get(key);
    if v.is_int() || v.is_float() { return v.as_f64(); }
    0.0
}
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

// Blank space is ASCII's here, as before Clack 0.8.0, whose trim also takes U+00A0, U+3000 and the like: they are part of a
// reply, a message, a task or a file name.
fn ascii_blank(c: char) -> bool { c == ' ' || (c >= '\t' && c <= '\r') }
pub trait Blank { fn trim_c(&self) -> String; }
impl Blank for str { fn trim_c(&self) -> String { String::from(self.trim_matches(ascii_blank)) } }
impl Blank for String { fn trim_c(&self) -> String { String::from(self.trim_matches(ascii_blank)) } }
pub fn trimmed(s: String) -> String { String::from(s.as_str().trim_matches(ascii_blank)) }
