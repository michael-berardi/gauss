mod update;
mod compress;
mod tui;
mod j;
mod usap;
mod agy;
mod claude_code;
mod codex_auth;
mod core;
mod store;
mod tools;
mod request;
mod stream;
mod agent;

fn usage() {
    println!("gauss {} — native coding agent (runs model-provided Bash commands)",j::version());
    println!("Usage: gauss --provider <anthropic|openai|openai-chat|gemini|openai-codex|claude-code|agy> --model <id> [options]");
    println!("       gauss ctx stat|prune|compact [path]");
    println!("  -p, --prompt <text>    Run once (otherwise read stdin line by line)");
    println!("  --base-url <url>       API base (include /v1 for OpenAI, /v1beta for Gemini)");
    println!("  --api-key <key>        Otherwise use the provider API key environment variable");
    println!("  --max-turns <n>        1–1000 (default 48)");
    println!("  --max-parallel <n>     Concurrent Bash commands (default 4, cap 32)");
    println!("  --session <path>       Transcript JSON file (defaults to GAUSS_TRANSCRIPT or a new session)");
    println!("  --no-persist           In-memory only; no saved outputs");
    println!("  --cwd <dir>            Working directory for commands");
    println!("  --json                 Emit one JSON result per prompt instead of streaming text");
    println!("  --effort <level>       Model reasoning effort");
    println!("  --config-dir <dirs>    Claude config directory (comma-separated for failover)");
    println!("  --rpc                  Newline-delimited JSON-RPC on stdin and stdout");
    println!("  doctor [--json]        Inspect runtime and provider readiness");
    println!("  update [--check]       Check for or install the latest native release");
    println!("  --version, --help");
}

fn defaults() -> Json {
    let cfg = j::parse_json("{\"max-turns\":48,\"max-parallel\":4}");
    j::put(&cfg,"cwd",std::env::current_dir());
    j::put(&cfg,"session",j::env("GAUSS_TRANSCRIPT"));
    j::put(&cfg,"provider",j::env("GAUSS_PROVIDER"));
    j::put(&cfg,"model",j::env("GAUSS_MODEL"));
    j::put(&cfg,"effort",j::env("GAUSS_EFFORT"));
    j::put(&cfg,"config-dir",j::env("CLAUDE_CONFIG_DIR"));
    j::put(&cfg,"base-url",j::env("GAUSS_BASE_URL"));
    cfg.set("context",j::num(j::env("GAUSS_CONTEXT_WINDOW").parse_i64().unwrap_or(128000)));
    cfg
}

fn option(cfg: &Json, flag: String, value: String) {
    if flag == "--prompt" || flag == "-p" { j::put(cfg,"prompt",value); }
    else if flag == "--max-turns" || flag == "--max-parallel" {
        let integer = value.parse_i64();
        if integer.is_err() { agent::fail(format!("{} requires an integer",flag)); }
        cfg.set(flag.slice(2,flag.len()),j::num(integer.unwrap()));
    } else if flag == "--provider" || flag == "--model" || flag == "--base-url" || flag == "--api-key" || flag == "--session" || flag == "--cwd" || flag == "--config-dir" || flag == "--effort" {
        j::put(cfg,flag.slice(2,flag.len()),value);
    } else { agent::fail(format!("unknown option {}",flag)); }
}

fn setup(cfg: &Json) {
    let provider = j::text(cfg,"provider");
    workspace(cfg);
    if provider == "antigravity" { j::put(cfg,"provider","agy"); return; }
    if provider == "agy" || provider == "claude-code" { return; }
    if provider == "" && j::truth(cfg,"rpc") { return; }
    if provider == "openai-codex" {
        let auth = codex_auth::read_auth();
        let token = j::text(&auth,"api-key");
        if token == "" { agent::fail("openai-codex: sign in with codex or set GAUSS_CODEX_AUTH_PATH"); }
        j::put(cfg,"api-key",token);
        j::put(cfg,"account",j::text(&auth,"account"));
        if j::text(cfg,"model") == "" { j::put(cfg,"model","gpt-5-codex"); }
        return;
    }
    let mut var: String = "OPENAI_API_KEY";
    if provider == "anthropic" { var = "ANTHROPIC_API_KEY"; }
    else if provider == "gemini" { var = "GEMINI_API_KEY"; }
    else if provider != "openai" && provider != "openai-chat" { agent::fail("specify --provider anthropic|openai|openai-chat|gemini|openai-codex|claude-code|agy"); }
    if j::text(cfg,"model") == "" { agent::fail("specify --model <id>"); }
    if !cfg.has("api-key") { j::put(cfg,"api-key",j::env(var.clone())); }
    let key = j::text(cfg,"api-key");
    if key.contains("\n") || key.contains("\r") { agent::fail("invalid API key"); }
    if key == "" && j::text(cfg,"base-url") == "" { agent::fail(format!("set {} or pass --api-key",var)); }
}

fn workspace(cfg: &Json) {
    let cwd = j::text(cfg,"cwd");
    if !std::fs::is_dir(cwd.clone()) { agent::fail(format!("not a directory: {}",cwd)); }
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
    let bin = std::path::file_name(args[0].clone());
    if bin == "gauss-agy" { j::put(&cfg,"provider","agy"); }
    if bin == "gauss-claude" { j::put(&cfg,"provider","claude-code"); }
    while i < args.len() {
        let flag = args[i].clone();
        i = i + 1;
        if flag == "--version" || flag == "-V" { println!("gauss {}",j::version()); return; }
        if flag == "--help" || flag == "-h" { usage(); return; }
        if flag == "doctor" { cfg.set("doctor",j::flag(true)); continue; }
        if flag == "update" { cfg.set("update",j::flag(true)); continue; }
        if flag == "--check" { cfg.set("check",j::flag(true)); continue; }
        if flag == "--rpc" { cfg.set("json",j::flag(true)); cfg.set("rpc",j::flag(true)); continue; }
        if flag == "ctx" {
            if i >= args.len() { agent::fail("expected ctx stat|prune|compact [path]"); }
            let op = args[i].clone();
            i = i + 1;
            let mut path = j::text(&cfg,"session");
            if i < args.len() { path = args[i].clone(); i = i + 1; }
            if i != args.len() { agent::fail("too many ctx arguments"); }
            store::inspect(op,path);
            return;
        }
        if flag == "--json" || flag == "--no-persist" { cfg.set(flag.slice(2,flag.len()),j::flag(true)); }
        else {
            if i >= args.len() { agent::fail(format!("missing value for {}",flag)); }
            option(&cfg,flag,args[i].clone());
            i = i + 1;
        }
    }
    j::put(&cfg,"ultracompress",compress::discover());
    if j::truth(&cfg,"update") { update::run(&cfg,j::truth(&cfg,"check")); return; }
    if j::truth(&cfg,"doctor") { compress::doctor(&cfg); return; }
    setup(&cfg);
    let root = store::load(j::text(&cfg,"session"));
    usap::init(&cfg,args[0].clone());
    if j::truth(&cfg,"rpc") { compress::rpc_loop(&cfg,&root); }
    else if cfg.has("prompt") { agent::run_prompt(&cfg,&root,j::text(&cfg,"prompt")); }
    else { interactive(&cfg,&root); }
    usap::shutdown(&cfg);
}

fn interactive(cfg: &Json, root: &Json) {
    let history = j::arr();
    if tui::is_interactive() && !j::truth(cfg,"json") {
        cfg.set("tui",j::flag(true));
        tui::banner(j::version(),j::text(cfg,"provider"),j::text(cfg,"model"),j::text(cfg,"cwd"));
    }
    while true {
        match tui::prompt_line("gauss> ",&history) {
            Some(line) => {
                if line.trim() == "/exit" || line.trim() == "/quit" { break; }
                if line.trim() != "" {
                    let start = std::time::unix_ms();
                    agent::run_prompt(cfg,root,line);
                    if j::truth(cfg,"tui") {
                        let usage = j::field(root,"usage");
                        let todos = j::field(root,"todos");
                        tui::render_todo_bar(&todos);
                        std::io::eprintln(tui::format_meter(j::int(root,"turn"),j::int(&usage,"input"),j::int(&usage,"output"),tools::open_count(&todos),std::time::unix_ms() - start));
                    }
                }
            }
            None => { break; }
        }
    }
}
