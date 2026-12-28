// Codex owns login and refresh. Read only the two fields needed for a request.
pub fn binary() -> String {
    let bin = j::env("GAUSS_CODEX_BIN");
    if bin == "" { return "codex"; }
    bin
}

fn auth_path() -> String {
    let path = j::env("GAUSS_CODEX_AUTH_PATH");
    if path != "" { return path; }
    let mut home = j::env("CODEX_HOME");
    if home == "" { home = std::path::join(std::env::home_dir(),".codex"); }
    std::path::join(home,"auth.json")
}

fn extract(auth: Json) -> Json {
    let tokens = j::field(&auth,"tokens");
    let mut key = j::text(&tokens,"access_token");
    if key == "" { key = j::text(&auth,"access_token"); }
    let mut account = j::text(&tokens,"account_id");
    if account == "" { account = j::text(&tokens,"chatgpt_account_id"); }
    if account == "" { account = j::text(&auth,"chatgpt_account_id"); }
    if account == "" { account = j::text(&auth,"account_id"); }
    let out = j::obj();
    if key.contains("\n") || key.contains("\r") || account.contains("\n") || account.contains("\r") { return out; }
    j::put(&out,"api-key",key);
    j::put(&out,"account",account);
    out
}

pub fn read_auth() -> Json {
    let data = std::fs::read_to_string(auth_path());
    if data.is_err() { return j::obj(); }
    let parsed = std::json::parse(data.unwrap());
    if parsed.is_err() { return j::obj(); }
    let auth: Json = parsed.unwrap();
    let result = extract(auth);
    result
}

// A random routing hint, never a transcript path, account name or prompt.
// Resume reuses the hint. Only a UUID may travel from an editable file into a header.
pub fn cache_key(cfg: &Json, root: &Json) {
    let mut key = j::text(root,"codexCacheKey");
    if !ui_transcript::valid_uuid(key.clone()) {
        key = agy::uuid();
        j::put(root,"codexCacheKey",key.clone());
    }
    j::put(cfg,"codexCacheKey",key);
}

pub fn add_headers(cfg: &Json, headers: &Json) {
    j::put(headers,"session-id",j::text(cfg,"codexCacheKey"));
    let account = j::text(cfg,"account");
    if account != "" { j::put(headers,"ChatGPT-Account-Id",account); }
    j::put(headers,"OpenAI-Beta","responses=experimental");
    j::put(headers,"originator","gauss");
}

#[test]
fn codex_fields() {
    let auth = j::parse_json("{\"tokens\":{\"access_token\":\"mock\",\"account_id\":\"test\"}}");
    let fields = extract(auth);
    assert_eq!(j::text(&fields,"api-key"),"mock");
    assert_eq!(j::text(&fields,"account"),"test");
}
