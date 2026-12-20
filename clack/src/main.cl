mod j;
mod core;
mod store;
mod tools;
mod request;
mod stream;
mod agent;

fn usage() {
    println!("gauss-clack 1.2.0 — native coding agent (runs model-provided Bash commands)");
    println!("Usage: gauss-clack --provider <anthropic|openai|openai-chat|gemini> --model <id> [options]");
    println!("       gauss-clack ctx stat|prune|compact [path]");
    println!("  -p, --prompt <text>    Run once (otherwise read stdin line by line)");
    println!("  --base-url <url>       API base (include /v1 for OpenAI, /v1beta for Gemini)");
    println!("  --api-key <key>        Otherwise use the provider API key environment variable");
    println!("  --max-turns <n>        1–1000 (default 48)");
    println!("  --max-parallel <n>     Concurrent Bash commands (default 4, cap 32)");
    println!("  --session <path>       Transcript JSON file (defaults to GAUSS_TRANSCRIPT or a new session)");
    println!("  --no-persist           In-memory only; no saved outputs");
    println!("  --cwd <dir>            Working directory for commands");
    println!("  --json                 Emit one JSON result per prompt instead of streaming text");
    println!("  --version, --help");
}

fn defaults() -> Json {
    let cfg = j::parse_json("{\"max-turns\":48,\"max-parallel\":4}");
    j::put(&cfg,"cwd",std::env::current_dir());
    j::put(&cfg,"session",j::env("GAUSS_TRANSCRIPT"));
    j::put(&cfg,"provider",j::env("GAUSS_PROVIDER"));
    j::put(&cfg,"model",j::env("GAUSS_MODEL"));
    j::put(&cfg,"base-url",j::env("GAUSS_BASE_URL"));
    cfg.set("context",j::num(j::env("GAUSS_CONTEXT_WINDOW").parse_i64().unwrap_or(128000)));
    cfg
}

fn option(cfg: &Json, flag: String, value: String) {
    if flag == "--prompt" || flag == "-p" { j::put(cfg,"prompt",value); }
    else if flag == "--max-turns" || flag == "--max-parallel" {
        let integer = value.parse_i64();
        if integer.is_err() { j::fatal(format!("{} requires an integer",flag)); }
        cfg.set(flag.slice(2,flag.len()),j::num(integer.unwrap()));
    } else if flag == "--provider" || flag == "--model" || flag == "--base-url" || flag == "--api-key" || flag == "--session" || flag == "--cwd" {
        j::put(cfg,flag.slice(2,flag.len()),value);
    } else { j::fatal(format!("unknown option {}",flag)); }
}

fn setup(cfg: &Json) {
    let provider = j::text(cfg,"provider");
    let mut var: String = "OPENAI_API_KEY";
    if provider == "anthropic" { var = "ANTHROPIC_API_KEY"; }
    else if provider == "gemini" { var = "GEMINI_API_KEY"; }
    else if provider != "openai" && provider != "openai-chat" { j::fatal("specify --provider anthropic|openai|openai-chat|gemini"); }
    if j::text(cfg,"model") == "" { j::fatal("specify --model <id>"); }
    if !cfg.has("api-key") { j::put(cfg,"api-key",j::env(var.clone())); }
    let key = j::text(cfg,"api-key");
    if key.contains("\n") || key.contains("\r") { j::fatal("invalid API key"); }
    if key == "" && j::text(cfg,"base-url") == "" { j::fatal(format!("set {} or pass --api-key",var)); }
    workspace(cfg);
}

fn workspace(cfg: &Json) {
    let cwd = j::text(cfg,"cwd");
    if !std::fs::is_dir(cwd.clone()) { j::fatal(format!("not a directory: {}",cwd)); }
    j::put(cfg,"cwd",std::fs::canonicalize(cwd));
    let mut path = j::text(cfg,"session");
    if path == "" {
        path = format!("{}/.local/share/gauss/sessions/{}-{}/transcript.json",std::env::home_dir(),std::time::unix_ms(),std::time::monotonic_ns());
    } else if std::fs::is_dir(path.clone()) { path = std::path::join(path,"transcript.json"); }
    if !path.starts_with("/") { path = std::path::join(std::env::current_dir(),path); }
    if j::truth(cfg,"no-persist") { path = ""; }
    j::put(cfg,"session",path.clone());
    std::env::set_var("GAUSS_TRANSCRIPT",path);
}

fn main() {
    let args = std::env::args();
    let mut i: usize = 1;
    let cfg = defaults();
    while i < args.len() {
        let flag = args[i].clone();
        i = i + 1;
        if flag == "--version" || flag == "-V" { println!("gauss-clack 1.2.0"); return; }
        if flag == "--help" || flag == "-h" { usage(); return; }
        if flag == "ctx" {
            if i >= args.len() { j::fatal("expected ctx stat|prune|compact [path]"); }
            let op = args[i].clone();
            i = i + 1;
            let mut path = j::text(&cfg,"session");
            if i < args.len() { path = args[i].clone(); i = i + 1; }
            if i != args.len() { j::fatal("too many ctx arguments"); }
            store::inspect(op,path);
            return;
        }
        if flag == "--json" || flag == "--no-persist" { cfg.set(flag.slice(2,flag.len()),j::flag(true)); }
        else {
            if i >= args.len() { j::fatal(format!("missing value for {}",flag)); }
            option(&cfg,flag,args[i].clone());
            i = i + 1;
        }
    }
    setup(&cfg);
    let root = store::load(j::text(&cfg,"session"));
    if cfg.has("prompt") { agent::run_prompt(&cfg,&root,j::text(&cfg,"prompt")); return; }
    while true {
        if std::io::is_tty() { std::io::eprint("gauss> "); std::io::flush(); }
        match std::io::read_line() {
            Some(line) => {
                if line.trim() == "/exit" || line.trim() == "/quit" { break; }
                if line.trim() != "" { agent::run_prompt(&cfg,&root,line); }
            }
            None => { break; }
        }
    }
}
