// Provider-adaptive /login support: delegates to each CLI provider's native sign-in
// command while suspending and restoring the TUI cleanly, or explains API-key setup
// for direct HTTP providers.

use std::process::Command;

fn normalize_provider(raw: String) -> String {
    let p = raw.trim_c().to_lowercase();
    if p == "claude" || p == "claude-code" { return String::from("claude-code"); }
    if p == "codex" || p == "openai-codex" { return String::from("openai-codex"); }
    if p == "antigravity" || p == "agy" { return String::from("agy"); }
    if p == "anthropic" || p == "openai" || p == "openai-chat" || p == "gemini" { return p; }
    String::new()
}

fn split_words(raw: String) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let trimmed = raw.trim_c();
    if trimmed == "" { return out; }
    let parts = trimmed.split(" ");
    let mut i: usize = 0;
    while i < parts.len() {
        let w = parts[i].trim_c();
        if w != "" { out.push(w); }
        i = i + 1;
    }
    out
}

fn join_cmd(bin: String, args: &Json) -> String {
    let mut out = bin;
    let mut i: usize = 0;
    while args.is_array() && i < args.len() {
        out.push_str(" ");
        out.push_str(j::item(args,i).as_str());
        i = i + 1;
    }
    out
}

/// Pure login planner for a session configuration and optional `/login` arguments.
/// Supports `/login [flags...]` (for the active provider) and `/login <provider> [flags...]`.
pub fn plan(cfg: &Json, raw_arg: String) -> Json {
    let out = j::obj();
    let words = split_words(raw_arg);
    let active_prov = normalize_provider(j::text(cfg,"provider"));
    let mut prov = active_prov.clone();
    let mut start: usize = 0;
    if words.len() > 0 {
        let explicit = normalize_provider(words[0].clone());
        if explicit != "" {
            prov = explicit;
            start = 1;
        }
    }
    let same_prov = prov != "" && prov == active_prov;
    out.set("sameProvider",j::flag(same_prov));
    if prov == "" {
        j::put(&out,"kind","error");
        j::put(&out,"message",format!("No provider selected. Run /model <provider>/<model> or /login <provider> ({}).",config::providers().replace("|",", ")));
        return out;
    }
    j::put(&out,"provider",prov.clone());

    if prov == "anthropic" || prov == "openai" || prov == "openai-chat" || prov == "gemini" {
        let mut var = if same_prov { j::text(cfg,"api-key-env") } else { String::new() };
        if var == "" {
            if prov == "anthropic" { var = String::from("ANTHROPIC_API_KEY"); }
            else if prov == "gemini" { var = String::from("GEMINI_API_KEY"); }
            else { var = String::from("OPENAI_API_KEY"); }
        }
        let configured = (same_prov && j::text(cfg,"api-key") != "") || j::env(var.clone()) != "";
        j::put(&out,"kind","api-key");
        j::put(&out,"envKey",var.clone());
        out.set("configured",j::flag(configured));
        let msg = if configured {
            format!("Provider '{}' uses API key authentication ({} is set).",prov,var)
        } else {
            format!("Provider '{}' uses API key authentication. Set {} in your environment or start Gauss with --api-key / --api-key-env <VAR>.",prov,var)
        };
        j::put(&out,"message",msg);
        return out;
    }

    let args = j::arr();
    let mut bin = String::new();
    let mut env_key = String::new();
    let mut env_val = String::new();
    let mut label = String::new();
    let mut action = String::from("login");

    if prov == "claude-code" {
        let target = claude_code::login_target(cfg,same_prov);
        bin = j::text(&target,"bin");
        env_val = j::text(&target,"dir");
        label = j::text(&target,"label");
        if env_val != "" { env_key = String::from("CLAUDE_CONFIG_DIR"); }
        args.push(j::strval("auth"));
        let first = if start < words.len() { words[start].to_lowercase() } else { String::new() };
        if first == "status" { action = String::from("status"); }
        else if first == "logout" { action = String::from("logout"); }
        if first != "login" && first != "status" && first != "logout" {
            args.push(j::strval("login"));
        }
    } else if prov == "openai-codex" {
        bin = codex_auth::binary();
        let first = if start < words.len() { words[start].to_lowercase() } else { String::new() };
        if first == "status" { action = String::from("status"); }
        args.push(j::strval("login"));
    } else if prov == "agy" {
        bin = agy::agy_bin();
        let mut wi = start;
        while wi < words.len() {
            if words[wi] == "--status" { action = String::from("status"); }
            wi = wi + 1;
        }
        args.push(j::strval("login"));
    } else {
        j::put(&out,"kind","error");
        j::put(&out,"message",format!("Login is not supported for provider '{}'.",prov));
        return out;
    }

    let mut i = start;
    while i < words.len() {
        args.push(j::strval(words[i].clone()));
        i = i + 1;
    }

    j::put(&out,"kind","cli");
    j::put(&out,"action",action);
    j::put(&out,"bin",bin.clone());
    out.set("args",j::copy(&args));
    j::put(&out,"envKey",env_key);
    j::put(&out,"envVal",env_val);
    j::put(&out,"label",label);
    j::put(&out,"display",join_cmd(bin,&args));
    out
}

fn spawn_login(bin: String, args: &Json, env_key: String, env_val: String, interactive: bool) -> Json {
    let out = j::obj();
    let mut cmd = Command::new(bin.clone());
    let mut i: usize = 0;
    while args.is_array() && i < args.len() {
        let a: String = j::item(args,i).as_str();
        let _ = cmd.arg(a);
        i = i + 1;
    }
    if env_key != "" && env_val != "" {
        let _ = cmd.env(env_key,env_val);
    }
    if interactive {
        // Install a caught no-op SIGINT handler in the parent while the child owns the TTY:
        // POSIX resets caught handlers to SIG_DFL across execve, so Ctrl-C cancels the child without killing Gauss.
        let prev = signals::pause_sigint();
        let st_res = cmd.status();
        signals::restore_sigint(prev);
        match st_res {
            Ok(st) => {
                out.set("ok",j::flag(st.success()));
                match st.code() {
                    Some(c) => { out.set("code",j::num(c as i64)); }
                    None => { out.set("code",j::num(130)); out.set("cancelled",j::flag(true)); }
                }
            }
            Err(e) => {
                out.set("ok",j::flag(false));
                j::put(&out,"error",format!("could not start '{}': {}",bin,e));
            }
        }
        return out;
    }
    match cmd.output() {
        Ok(res) => {
            out.set("ok",j::flag(res.status.success()));
            out.set("code",j::num(res.status.code().unwrap_or(-1) as i64));
            let err_s = String::from_utf8_lossy(&res.stderr).trim_c();
            let out_s = String::from_utf8_lossy(&res.stdout).trim_c();
            let detail = if err_s != "" { err_s } else { out_s };
            if detail != "" { j::put(&out,"detail",tui_chrome::first_error_snippet(detail,200)); }
        }
        Err(e) => {
            out.set("ok",j::flag(false));
            j::put(&out,"error",format!("could not start '{}': {}",bin,e));
        }
    }
    out
}

/// Runs the provider-adaptive login flow, suspending raw TUI mode while an interactive
/// CLI sign-in owns the terminal and refreshing session credentials on success.
pub fn run(cfg: &Json, raw_arg: String) -> Json {
    let out = j::obj();
    let p = plan(cfg,raw_arg);
    let kind = j::text(&p,"kind");
    if kind == "api-key" {
        out.set("ok",j::flag(true));
        j::put(&out,"tone","muted");
        j::put(&out,"note",j::text(&p,"message"));
        return out;
    }
    if kind != "cli" {
        out.set("ok",j::flag(false));
        j::put(&out,"tone","error");
        j::put(&out,"note",j::text(&p,"message"));
        return out;
    }

    let prov = j::text(&p,"provider");
    let same_prov = j::truth(&p,"sameProvider");
    let action = j::text(&p,"action");
    let bin = j::text(&p,"bin");
    let args = j::field(&p,"args");
    let env_key = j::text(&p,"envKey");
    let env_val = j::text(&p,"envVal");
    let label = j::text(&p,"label");
    let display = j::text(&p,"display");
    let interactive = j::truth(cfg,"tui") || tui::is_interactive();

    if interactive {
        std::io::eprint(tui_chrome::tui_mode_exit());
        if j::truth(cfg,"session_raw") { std::term::raw_exit(); }
        let who = if label != "" { format!("{} ({})",prov,label) } else { prov.clone() };
        std::io::eprint(format!("\r\nRunning login for {} [{}]...\r\n",who,display));
    }

    let res = spawn_login(bin,&args,env_key.clone(),env_val.clone(),interactive);

    if interactive {
        if j::truth(cfg,"session_raw") { let _ = std::term::raw_enter(); }
        std::io::eprint(tui_chrome::tui_mode_enter());
        cfg.set("draw_cols",j::num(0));
        cfg.set("redraw",j::flag(true));
    }

    if j::truth(&res,"ok") {
        // Only mutate active-session credentials when logging into the currently active provider.
        if same_prov && action == "login" {
            if prov == "claude-code" { claude_code::after_login_ok(cfg,env_val); }
            else if prov == "openai-codex" {
                let auth = codex_auth::read_auth();
                let tok = j::text(&auth,"api-key");
                if tok != "" {
                    j::put(cfg,"api-key",tok);
                    j::put(cfg,"account",j::text(&auth,"account"));
                }
            }
            if cfg.has("route-error") && config::sign_in(cfg) == "" { cfg.remove("route-error"); }
        }
        let who = if label != "" { format!("{} ({})",prov,label) } else { prov };
        let detail = j::text(&res,"detail");
        let verb = if action == "status" { "Login status checked for" } else if action == "logout" { "Signed out for" } else { "Signed in for" };
        out.set("ok",j::flag(true));
        j::put(&out,"tone","muted");
        j::put(&out,"note",if !interactive && detail != "" { format!("{} {}: {}",verb,who,detail) } else { format!("{} {}.",verb,who) });
        return out;
    }

    let err = j::text(&res,"error");
    let detail = j::text(&res,"detail");
    let code = j::int(&res,"code");
    let msg = if j::truth(&res,"cancelled") || code == 130 {
        format!("Login for {} cancelled.",prov)
    } else if err != "" {
        format!("Login for {} failed: {}",prov,err)
    } else if detail != "" {
        format!("Login for {} exited with status {}: {}",prov,code,detail)
    } else {
        format!("Login for {} exited with status {}.",prov,code)
    };
    out.set("ok",j::flag(false));
    j::put(&out,"tone",if j::truth(&res,"cancelled") || code == 130 { "warning" } else { "error" });
    j::put(&out,"note",msg);
    out
}

#[test]
fn login_plan_adapts_to_each_provider() {
    let c1 = j::parse_json("{\"provider\":\"claude-code\",\"config-dir\":\"/tmp/c-acct\"}");
    let p1 = plan(&c1,String::new());
    assert_eq!(j::text(&p1,"kind"),"cli");
    assert_eq!(j::text(&p1,"action"),"login");
    assert_eq!(j::text(&p1,"envKey"),"CLAUDE_CONFIG_DIR");
    assert_eq!(j::text(&p1,"envVal"),"/tmp/c-acct");
    assert!(j::truth(&p1,"sameProvider"));
    assert_eq!(j::dump(&j::field(&p1,"args")),"[\"auth\",\"login\"]");

    let p1s = plan(&c1,String::from("status"));
    assert_eq!(j::text(&p1s,"action"),"status");
    assert_eq!(j::dump(&j::field(&p1s,"args")),"[\"auth\",\"status\"]");

    let p1o = plan(&c1,String::from("logout"));
    assert_eq!(j::text(&p1o,"action"),"logout");
    assert_eq!(j::dump(&j::field(&p1o,"args")),"[\"auth\",\"logout\"]");

    // Cross-provider /login codex from claude-code with multi-folder config-dir must NOT pass config-dir as CODEX_HOME
    let c_multi = j::parse_json("{\"provider\":\"claude-code\",\"config-dir\":\"/tmp/a,/tmp/b\"}");
    let p_cross = plan(&c_multi,String::from("codex"));
    assert_eq!(j::text(&p_cross,"provider"),"openai-codex");
    assert!(!j::truth(&p_cross,"sameProvider"));
    assert_eq!(j::text(&p_cross,"envKey"),"");
    assert_eq!(j::text(&p_cross,"envVal"),"");

    // Even if config-dir was populated from CLAUDE_CONFIG_DIR, openai-codex never maps it to CODEX_HOME.
    let c2 = j::parse_json("{\"provider\":\"openai-codex\",\"config-dir\":\"/tmp/claude-dir\"}");
    let p2 = plan(&c2,String::from("--device-auth"));
    assert_eq!(j::text(&p2,"kind"),"cli");
    assert_eq!(j::text(&p2,"envKey"),"");
    assert_eq!(j::text(&p2,"envVal"),"");
    assert_eq!(j::dump(&j::field(&p2,"args")),"[\"login\",\"--device-auth\"]");

    let c3 = j::parse_json("{\"provider\":\"antigravity\"}");
    let p3 = plan(&c3,String::from("--no-browser"));
    assert_eq!(j::text(&p3,"kind"),"cli");
    assert_eq!(j::text(&p3,"provider"),"agy");
    assert_eq!(j::dump(&j::field(&p3,"args")),"[\"login\",\"--no-browser\"]");

    // Cross-provider API-key check must not treat active provider's api-key as configured for another provider
    let c4 = j::parse_json("{\"provider\":\"anthropic\",\"api-key\":\"secret-anth\"}");
    let p4_anth = plan(&c4,String::new());
    assert!(j::truth(&p4_anth,"configured"));
    let p4_gem = plan(&c4,String::from("gemini"));
    assert_eq!(j::text(&p4_gem,"envKey"),"GEMINI_API_KEY");
    assert!(!j::truth(&p4_gem,"sameProvider"));
}
