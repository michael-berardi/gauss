use crate::j::Blank;
mod images;
mod reload;
mod shell;
mod signals;
mod gc;
mod config;
mod models;
mod ui_transcript;
mod update;
mod login;
mod compress;
mod tui;
mod tui_chrome;
mod j;
mod usap;
mod mcp;
mod input;
mod agy;
mod claude_code;
mod codex_auth;
mod core;
mod store;
mod tools;
mod request;
mod stream;
mod agent;
mod atif;

extern "C" {
    #[axiom] fn dlsym(image: i64, name: &CName) -> i64;
    #[axiom] fn sigaction(sig: i32, next: &SigAction, last: &SigAction) -> i32;
}

struct CName { bytes: i64 }
// The handler and zeroes: no mask and no flags, whatever order the platform keeps them in (152 bytes on Linux, 16 on macOS).
struct SigAction { handler: i64, a: i64, b: i64, c: i64, d: i64, e: i64, f: i64, g: i64, h: i64, i: i64, j: i64, k: i64, l: i64, m: i64, n: i64, o: i64, p: i64, q: i64, r: i64, s: i64 }

fn sig_action(handler: i64) -> SigAction {
    SigAction { handler:handler, a:0, b:0, c:0, d:0, e:0, f:0, g:0, h:0, i:0, j:0, k:0, l:0, m:0, n:0, o:0, p:0, q:0, r:0, s:0 }
}

// Writing to a program that has gone must not end Gauss. Ignoring SIGPIPE would do that, but an ignored signal stays ignored
// in every command Gauss starts, and then `ls | head` fails with "Broken pipe". A handler is reset when a command starts.
// getpid does nothing as a handler and is safe to call from one.
//
// SIGTTIN (21, on macOS and Linux) gets it too: when a command took the terminal, reading a key must fail and not stop Gauss.
fn survive_broken_pipes() {
    let name = CName { bytes:110404021020007 }; // "getpid" and its end, as the bytes C reads
    let image: i64 = if std::env::os() == "macos" { -2 } else { 0 };
    let handler = unsafe { dlsym(image,&name) };
    if handler == 0 { return; }
    let next = sig_action(handler);
    let last = sig_action(0);
    let _ = unsafe { sigaction(13,&next,&last) };
    let _ = unsafe { sigaction(21,&next,&last) };
}

fn usage() {
    println!("gauss {} — native coding agent (runs model-provided Bash commands)", j::version());
    println!("Usage: gauss                     Open a new chat using the last terminal selection");
    println!("       gauss --provider <anthropic|openai|openai-chat|gemini|openai-codex|claude-code|agy> --model <id> [options]");
    println!("       gauss ctx stat|prune|compact [path]");
    println!("       gauss mcp [--session <id>] [--data <dir>]   MCP server with usap_subagents and usap_hub");
    println!("       gauss models [--json] [--refresh] | sessions | config | doctor [--json] | update [--check|--skip|--rollback|--auto on|off|status]");
    println!("  -p, --prompt <text>         Run once (alias: --print; reads stdin if omitted)");
    println!("  -m, --model <id>            Model id (or <provider>/<model> shorthand)");
    println!("  --provider <name>           Provider: anthropic|openai|openai-chat|gemini|openai-codex|claude-code|agy");
    println!("  --effort, --thinking <lvl>  Reasoning effort (off|minimal|low|medium|high|xhigh|max)");
    println!("  --base-url, --api-base <u>  API base (include /v1 for OpenAI, /v1beta for Gemini)");
    println!("  --api-key <key>             Explicit API key (or --api-key-env <VAR>)");
    println!("  -c, --continue              Resume the most recent saved session");
    println!("  -r, --resume <id>           Resume a saved session by id or transcript path");
    println!("  --session <path>            Transcript JSON file (default: a new session)");
    println!("  --no-persist, --no-session  In-memory only; no saved outputs");
    println!("  -C, --cwd <dir>             Working directory for commands");
    println!("  --max-turns <n>             0 for unlimited or 1–1000 (default 400)");
    println!("  --max-parallel <n>          Concurrent Bash commands (default 4, cap 32)");
    println!("  --max-workers <n>           Concurrent subagents per provider (default 8, cap 32)");
    println!("  --context-window <n>        Override context window size in tokens");
    println!("  --max-output-tokens <n>     Output cap for openai-chat or Anthropic (latter defaults to 16384)");
    println!("  --atif <path>               Export ATIF-v1.7 after each step (or GAUSS_ATIF_PATH)");
    println!("  --json                      Emit one JSON result per prompt instead of streaming text");
    println!("  --tool-gate <program>       Ask this program before every Bash command; only exit 0 lets it run");
    println!("  --config-dir <dirs>         Claude config directory (comma-separated for failover)");
    println!("  --rpc                       Newline-delimited JSON-RPC on stdin and stdout");
    println!("  doctor [--json]             Inspect runtime and provider readiness");
    println!("  update                      Install the latest release (--check: only look, --skip: do not mention it again)");
    println!("  update --rollback           Go back to the version before the last update");
    println!("  update --auto on|off|status Install new releases by itself, off unless you turn it on");
    println!("  models [--json] [--refresh] List configured and discovered models");
    println!("  sessions                    List saved sessions");
    println!("  -v, --version, -h, --help");
}

fn defaults() -> Json {
    let cfg = j::parse_json("{\"max-turns\":400,\"max-parallel\":4,\"max-workers\":8}");
    j::put(&cfg, "cwd", std::env::current_dir());
    j::put(&cfg, "session", "");
    j::put(&cfg, "provider", j::env("GAUSS_PROVIDER"));
    j::put(&cfg, "model", j::env("GAUSS_MODEL"));
    let mut eff = j::env("GAUSS_EFFORT");
    if eff == "" { eff = j::env("GAUSS_THINKING"); }
    if eff != "" { j::put(&cfg, "effort", eff); }
    let mut cdir = j::env("GAUSS_CLAUDE_CODE_CONFIG_DIR");
    if cdir == "" { cdir = j::env("CLAUDE_CONFIG_DIR"); }
    j::put(&cfg, "config-dir", cdir);
    let cw = j::env("GAUSS_CONTEXT_WINDOW").parse_i64().unwrap_or(0);
    if cw > 0 { cfg.set("context", j::num(cw)); }
    let mo = j::env("GAUSS_MAX_OUTPUT_TOKENS").parse_i64().unwrap_or(0);
    if mo > 0 { cfg.set("max-output", j::num(mo)); }
    config::apply_file_defaults(&cfg);
    cfg
}

fn option(cfg: &Json, flag: String, value: String) {
    if flag == "--prompt" || flag == "-p" || flag == "--print" {
        j::put(cfg, "prompt", value);
        if flag == "--print" { cfg.set("print-mode", j::flag(true)); }
    } else if flag == "-m" || flag == "--model" {
        let named = config::split_provider_model(value.clone());
        if named[0] != "" { j::put(cfg, "model-provider", named[0].clone()); }
        j::put(cfg, "model-flag", value);
    } else if flag == "--thinking" || flag == "--effort" {
        j::put(cfg, "effort", value);
    } else if flag == "--api-base" || flag == "--base-url" {
        j::put(cfg, "given-base-url", value);
    } else if flag == "-C" || flag == "--cwd" {
        j::put(cfg, "cwd", value);
    } else if flag == "-r" || flag == "--resume" || flag == "--conversation" {
        j::put(cfg, "resume", value);
    } else if flag == "--session-id" {
        if !config::is_valid_session_id(value.clone()) { agent::fail(format!("invalid session id: {}", value)); }
        j::put(cfg, "session", std::path::join(std::path::join(config::sessions_root(), value), "transcript.json"));
    } else if flag == "--output-format" {
        if value == "json" { cfg.set("json", j::flag(true)); }
    } else if flag == "--context-window" {
        let integer = value.parse_i64();
        if integer.is_err() || integer.unwrap() <= 0 { agent::fail("--context-window requires a positive integer"); }
        cfg.set("context", j::num(integer.unwrap()));
    } else if flag == "--max-output-tokens" {
        let integer = value.parse_i64();
        if integer.is_err() || integer.unwrap() <= 0 { agent::fail("--max-output-tokens requires a positive integer"); }
        cfg.set("max-output", j::num(integer.unwrap()));
    } else if flag == "--max-turns" || flag == "--max-parallel" || flag == "--max-workers" {
        let integer = value.parse_i64();
        if integer.is_err() { agent::fail(format!("{} requires an integer", flag)); }
        cfg.set(flag.slice(2, flag.len()), j::num(integer.unwrap()));
        if flag == "--max-turns" { cfg.set("turns-given",j::flag(true)); }
    } else if flag == "--atif" {
        if value.trim_c() == "" { agent::fail("--atif requires a path"); }
        j::put(cfg,"atif",value);
    } else if flag == "--tool-gate" {
        // Workers and nested runs read the variable, so none of them starts without the gate.
        if !value.starts_with("/") || !std::fs::is_file(value.clone()) { agent::fail("--tool-gate requires the absolute path of a program"); }
        std::env::set_var("GAUSS_TOOL_GATE", value);
    } else if flag == "--api-key" {
        j::put(cfg, "given-api-key", value.clone());
        std::env::set_var("GAUSS_WORKER_KEY", value); // for workers of the same provider
    } else if flag == "--api-key-env" {
        j::put(cfg, "given-api-key-env", value);
    } else if flag == "--provider" || flag == "--session" || flag == "--config-dir" {
        j::put(cfg, flag.slice(2, flag.len()), value);
        if flag == "--provider" { cfg.set("provider-flag", j::flag(true)); }
    } else {
        agent::fail(format!("unknown option {}", flag));
    }
}

fn setup(cfg: &Json) {
    survive_broken_pipes();
    let provider = j::text(cfg, "provider");
    // Before any session file, request or child process. Workers are Gauss processes, so they refuse here too.
    let refusal = config::route_refusal(provider.clone(), j::text(cfg, "model"));
    let bare = j::truth(cfg,"bare");
    if refusal != "" && !bare { agent::fail(refusal.clone()); }
    workspace(cfg);
    let _ = update::ensure_clack(cfg);
    if j::int(cfg, "context") <= 0 {
        cfg.set("context", j::num(config::default_context_window(j::text(cfg, "model"))));
    }
    if provider == "antigravity" { j::put(cfg, "provider", "agy"); }
    if provider == "" && j::truth(cfg, "rpc") { return; }
    let refused = refusal != "";
    let missing = if refused { refusal }
        else if bare && provider == "" { String::from("Choose a model to start.") }
        else { config::sign_in(cfg) };
    if missing != "" {
        let can_login = !refused && !cfg.has("prompt") && !j::truth(cfg,"print-stdin") && !j::truth(cfg,"rpc") && tui::is_interactive();
        if !bare && !can_login { agent::fail(missing.clone()); }
        j::put(cfg,"route-error",format!("{} Use /model to choose a model or /login to sign in.",missing));
    }
}

fn workspace(cfg: &Json) {
    let cwd = j::text(cfg, "cwd");
    if !std::fs::is_dir(cwd.clone()) { agent::fail(format!("not a directory: {}", cwd)); }
    j::put(cfg, "cwd", std::fs::canonicalize(cwd));
    let mut path = j::text(cfg, "session");
    let resume = j::text(cfg, "resume");
    if j::truth(cfg, "no-persist") {
        path = "";
    } else {
        if resume != "" {
            let resolved = config::resolve_session_path(resume.clone());
            if resolved == "" { agent::fail(format!("session not found: {}", resume)); }
            path = resolved;
        } else if j::truth(cfg, "continue") {
            let latest = config::latest_session_path();
            if latest != "" { path = latest; }
        }
        if path == "" {
            let sroot = config::sessions_root();
            if sroot == "" { agent::fail("invalid sessions directory"); }
            path = format!("{}/{}-{}/transcript.json", sroot, std::time::unix_ms(), std::time::monotonic_ns());
        } else if std::fs::is_dir(path.clone()) {
            path = std::path::join(path, "transcript.json");
        }
        path = config::abs_path(path);
        if path == "" { agent::fail("invalid session path"); }
    }
    j::put(cfg, "session", path.clone());
    if !config::export_session(path.clone(),resume != "" || std::fs::is_file(path.clone())) {
        agent::fail(format!("cannot lock session: {}",path));
    }
}

fn main() {
    let args = std::env::args();
    if args.len() > 1 && (args[1] == "--pipe-shell" || args[1] == "--batch-shell") {
        shell::launch(args);
        std::process::exit(126);
    }
    let mut i: usize = 1;
    let cfg = defaults();
    if args.len() > 1 && args[1] == "mcp" {
        survive_broken_pipes();
        // A server has no UI log of its own. Do not pass the coordinator's log to its children.
        std::env::set_var("ULTRATERM_UI_TRANSCRIPT_FILE", "");
        std::env::set_var("ULTRATERM_UI_SESSION_ID", "");
        std::env::set_var("ULTRATERM_MAIN_SCREEN", "");
        config::find_address(&cfg);
        mcp::run(&cfg,args);
        return;
    }
    let bin = std::path::file_name(args[0].clone());
    if bin == "gauss-agy" { option(&cfg, "--provider", "agy"); }
    if bin == "gauss-claude" { option(&cfg, "--provider", "claude-code"); }
    while i < args.len() {
        let flag = args[i].clone();
        i = i + 1;
        if flag == "--version" || flag == "-V" || flag == "-v" { println!("gauss {}", j::version()); return; }
        if flag == "--help" || flag == "-h" { usage(); return; }
        if flag == "doctor" { cfg.set("doctor", j::flag(true)); continue; }
        if flag == "models" { cfg.set("models-cmd", j::flag(true)); continue; }
        if flag == "--refresh" { cfg.set("models-refresh", j::flag(true)); continue; }
        if flag == "update" { cfg.set("update", j::flag(true)); continue; }
        if flag == "sessions" { cfg.set("sessions", j::flag(true)); continue; }
        if flag == "config" { println!("{}", config::config_path()); return; }
        if flag == "--rollback" || flag == "--skip" || flag == "--background" || flag == "--clack" { cfg.set(format!("update-{}", flag.slice(2, flag.len())), j::flag(true)); continue; }
        if flag == "--auto" {
            let given = i < args.len() && !args[i].starts_with("-");
            j::put(&cfg, "update-auto", if given { args[i].clone() } else { String::from("status") });
            if given { i = i + 1; }
            continue;
        }
        if flag == "--check" { cfg.set("check", j::flag(true)); continue; }
        if flag == "--rpc" { cfg.set("json", j::flag(true)); cfg.set("rpc", j::flag(true)); continue; }
        if flag == "-c" || flag == "--continue" { cfg.set("continue", j::flag(true)); continue; }
        if flag == "--no-persist" || flag == "--no-session" || flag == "--no-session-persistence" {
            cfg.set("no-persist", j::flag(true));
            continue;
        }
        if flag == "--json" { cfg.set("json", j::flag(true)); continue; }
        if flag == "ctx" {
            if i >= args.len() { agent::fail("expected ctx stat|prune|compact [path]"); }
            let op = args[i].clone();
            i = i + 1;
            let mut path = j::text(&cfg, "session");
            if path == "" { path = j::env("GAUSS_TRANSCRIPT"); }
            if i < args.len() { path = args[i].clone(); i = i + 1; }
            if i != args.len() { agent::fail("too many ctx arguments"); }
            store::inspect(op, path);
            return;
        }
        if flag == "--print" && (i >= args.len() || args[i].starts_with("-")) {
            cfg.set("print-stdin", j::flag(true));
            cfg.set("print-mode", j::flag(true));
            continue;
        }
        if i >= args.len() { agent::fail(format!("missing value for {}", flag)); }
        option(&cfg, flag, args[i].clone());
        i = i + 1;
    }
    // Only now is it known whether the command line names a provider; one from the environment or config.json is a default.
    if cfg.has("model-flag") {
        let route = config::named_route(if j::truth(&cfg, "provider-flag") { j::text(&cfg, "provider") } else { String::new() }, j::text(&cfg, "model-flag"));
        // A wrapper can give -m <provider>/<model>, and its user another -m <model> behind it.
        let named = if route[0] == "" { j::text(&cfg, "model-provider") } else { route[0].clone() };
        if named != "" { j::put(&cfg, "provider", named); }
        j::put(&cfg, "model", route[1].clone());
    }
    if args.len() == 1 && bin != "gauss-agy" && bin != "gauss-claude" && tui::is_interactive() && j::env("GAUSS_WORKER") != "1" {
        cfg.set("bare",j::flag(true));
        config::recall_route(&cfg);
    }
    j::put(&cfg, "first-provider", j::text(&cfg, "provider"));
    reload::take_handoff(&cfg);
    config::find_address(&cfg);
    j::put(&cfg, "ultracompress", compress::discover());
    if j::truth(&cfg, "update") { update::run(&cfg); return; }
    if j::truth(&cfg, "check") || j::truth(&cfg, "update-rollback") || j::truth(&cfg, "update-skip") || j::truth(&cfg, "update-background") || j::truth(&cfg, "update-clack") || cfg.has("update-auto") {
        agent::fail("--check, --rollback, --skip, --clack and --auto belong to `gauss update`");
    }
    if j::truth(&cfg, "sessions") { config::print_sessions(!j::truth(&cfg, "no-persist")); return; }
    if j::truth(&cfg, "models-cmd") { models::print_cli(&cfg, j::truth(&cfg, "models-refresh")); return; }
    if j::truth(&cfg, "models-refresh") { agent::fail("--refresh belongs to `gauss models`"); }
    if j::truth(&cfg, "doctor") { compress::doctor(&cfg); return; }
    // Worker prompts too large for argv arrive verbatim, including trailing newlines.
    if j::truth(&cfg,"print-stdin") && j::env("GAUSS_WORKER") == "1" && !cfg.has("prompt") && !j::truth(&cfg,"rpc") {
        j::put(&cfg,"prompt",std::io::read_stdin());
    }
    if let Some(path) = std::env::var("GAUSS_ATIF_PATH") {
        if path != "" {
            // Workers and commands must not overwrite their parent's trajectory.
            std::env::set_var("GAUSS_ATIF_PATH","");
            if !cfg.has("atif") { j::put(&cfg,"atif",path); }
        }
    }
    setup(&cfg);
    if cfg.has("atif") { atif::prepare(&cfg); }
    // Looked at before it is read: what changes in between is seen as a change.
    store::note_saved(&cfg);
    let root = store::load(j::text(&cfg, "session"));
    let kept = if cfg.has("checkpoint") { -1 } else { agent::recover(&cfg, &root) };
    cfg.set("recovered", j::num(kept));
    ui_transcript::open_log(&cfg, &j::field(&root, "messages"));
    cfg.set("ui", store::saved_usage(&root));
    let sess_path = j::text(&cfg, "session");
    let fresh = sess_path != "" && !std::fs::exists(sess_path.clone());
    let meta = std::path::join(std::path::parent(sess_path.clone()),"meta.json");
    if fresh {
        store::save(sess_path, &root);
        store::note_saved(&cfg);
    }
    // load reconciles a dead turn. Merely opening a conversation must not clear its state or reorder it.
    if cfg.has("checkpoint") { store::write_meta(&cfg, &root, "running"); }
    else if fresh || !std::fs::is_file(meta) { store::write_meta(&cfg, &root, "idle"); }
    usap::init(&cfg, args[0].clone());
    signals::watch(&cfg);
    gc::start(&cfg);
    if j::truth(&cfg, "rpc") {
        compress::rpc_loop(&cfg, &root);
    } else if cfg.has("prompt") {
        agent::run_prompt(&cfg, &root, j::text(&cfg, "prompt"));
    } else if j::truth(&cfg, "print-stdin") {
        let mut all = String::new();
        while true {
            match std::io::read_line() {
                Some(ln) => { if all.len() > 0 { all.push_str("\n"); } all.push_str(ln); }
                None => { break; }
            }
        }
        // Half of a prompt is not one.
        if all.trim_c() != "" && !signals::pending() { agent::run_prompt(&cfg, &root, all); }
    } else {
        interactive(&cfg, &root);
    }
    signals::leaving();
    usap::shutdown(&cfg);
    signals::finish();
}

fn interactive(cfg: &Json, root: &Json) {
    let history = if cfg.get("input_history").is_array() { j::field(cfg,"input_history") } else { j::arr() };
    cfg.remove("input_history");
    let init_msgs = j::field(root, "messages");
    let tty_tui = tui::is_interactive() && !j::truth(cfg, "json");
    if tty_tui {
        cfg.set("tui", j::flag(true));
        if std::term::raw_enter() { cfg.set("session_raw", j::flag(true)); }
        let hot = j::truth(cfg,"redraw");
        if hot || init_msgs.len() > 0 { tui_chrome::restore_screen(cfg,root); }
        else { tui_chrome::start_screen(cfg,false); }
        if cfg.has("route-error") { tui_chrome::render_note(cfg,j::text(cfg,"route-error"),"muted"); }
        else { config::remember_route(cfg); }
        let news = if hot { String::new() } else { update::notice(cfg) };
        if news != "" { tui_chrome::render_note(cfg, news, "muted"); }
        if j::int(cfg, "recovered") >= 0 { tui_chrome::render_note(cfg, agent::recovered_note(j::int(cfg, "recovered")), "warning"); }
    }
    while true {
        if tty_tui && cfg.has("checkpoint") {
            agent::run_prompt(cfg,root,"");
            tui_chrome::save_screen(cfg);
        }
        if tty_tui && reload::requested(cfg) && !reload::busy(cfg) {
            reload::attempt(cfg,&history);
        }
        let line_opt = if tty_tui {
            tui_chrome::prompt_composer(cfg, root, &history)
        } else {
            tui::prompt_line("gauss> ", &history)
        };
        match line_opt {
            Some(line) => {
                if signals::pending() { break; }
                let trimmed = line.trim_c();
                // A message sent during the last turn was shown when it was sent.
                let on_screen = j::truth(cfg, "on_screen");
                cfg.set("on_screen", j::flag(false));
                if trimmed == "" { continue; }
                if tty_tui {
                    if trimmed.to_lower() == "/reload" {
                        cfg.set("reload_pending",j::flag(true));
                        if reload::busy(cfg) { tui_chrome::render_note(cfg,"Reload queued until helpers finish.","muted"); }
                        continue;
                    }
                    let action = tui_chrome::handle_slash(cfg, root, trimmed.clone());
                    if action == 2 { break; }
                    if action == 1 { continue; }
                    if cfg.has("route-error") { tui_chrome::render_note(cfg,j::text(cfg,"route-error"),"warning"); continue; }
                    if !on_screen { tui_chrome::render_user(cfg,trimmed.clone()); }
                } else if trimmed == "/exit" || trimmed == "/quit" {
                    break;
                } else if trimmed.to_lower() == "/login" || trimmed.to_lower().starts_with("/login ") {
                    let arg = if trimmed.len() > 6 { trimmed.slice(6, trimmed.len()).trim_c() } else { String::new() };
                    let res = login::run(cfg, arg);
                    std::io::eprintln(j::text(&res, "note"));
                    continue;
                }
                agent::run_prompt(cfg, root, line);
                if tty_tui { tui_chrome::save_screen(cfg); }
            }
            None => { break; }
        }
    }
    signals::leaving();
    if tty_tui { tui_chrome::end_screen(cfg); tui_chrome::save_screen(cfg); }
    if j::truth(cfg, "session_raw") { let _ = tui::hold_terminal(cfg); std::term::raw_exit(); }
}
