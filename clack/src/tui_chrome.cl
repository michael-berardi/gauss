// Node-Gauss-identical TUI chrome: muted neutral truecolor/256 palette, `GAUSS` header,
// raised user message band, `model · effort ━━━━──── ◫ pct%/ctx · tok · cache` status band,
// rounded TODO box, synchronized `╰─  Message` composer, slash-command suggestions & handlers.
use crate::j::Blank;

// ---- palette (exact match to src/tui/term.js DARK / LIGHT) ----

pub fn is_light_theme() -> bool {
    let theme = j::env("GAUSS_THEME").to_lower();
    if theme == "light" { return true; }
    if theme == "dark" { return false; }
    let cfgbg = j::env("COLORFGBG");
    cfgbg.ends_with(";7") || cfgbg.ends_with(";15")
}

pub fn use_truecolor() -> bool {
    let ct = j::env("COLORTERM").to_lower();
    ct.contains("truecolor") || ct.contains("24bit")
}

fn fg_code(role: String, light: bool, tc: bool) -> String {
    if role == "brand" { return if tc { "38;2;255;59;40" } else { "38;5;196" }; }
    if !light {
        if tc {
            if role == "bright" { return "38;2;236;238;241"; }
            if role == "text" { return "38;2;211;214;219"; }
            if role == "muted" { return "38;2;155;161;170"; }
            if role == "dim" { return "38;2;108;114;123"; }
            if role == "accent" { return "38;2;167;179;195"; }
            if role == "success" { return "38;2;141;184;151"; }
            if role == "warning" { return "38;2;205;178;124"; }
            if role == "error" { return "38;2;216;141;141"; }
            if role == "code" { return "38;2;169;189;213"; }
            if role == "rule" { return "38;2;58;63;71"; }
        } else {
            if role == "bright" { return "38;5;255"; }
            if role == "text" { return "38;5;252"; }
            if role == "muted" { return "38;5;247"; }
            if role == "dim" { return "38;5;60"; }
            if role == "accent" { return "38;5;146"; }
            if role == "success" { return "38;5;108"; }
            if role == "warning" { return "38;5;180"; }
            if role == "error" { return "38;5;174"; }
            if role == "code" { return "38;5;146"; }
            if role == "rule" { return "38;5;237"; }
        }
    } else {
        if tc {
            if role == "bright" { return "38;2;22;24;28"; }
            if role == "text" { return "38;2;43;47;54"; }
            if role == "muted" { return "38;2;85;92;103"; }
            if role == "dim" { return "38;2;107;114;124"; }
            if role == "accent" { return "38;2;71;88;111"; }
            if role == "success" { return "38;2;44;115;66"; }
            if role == "warning" { return "38;2;128;96;15"; }
            if role == "error" { return "38;2;169;56;56"; }
            if role == "code" { return "38;2;47;85;131"; }
            if role == "rule" { return "38;2;195;200;208"; }
        } else {
            if role == "bright" { return "38;5;234"; }
            if role == "text" { return "38;5;236"; }
            if role == "muted" { return "38;5;240"; }
            if role == "dim" { return "38;5;60"; }
            if role == "accent" { return "38;5;60"; }
            if role == "success" { return "38;5;29"; }
            if role == "warning" { return "38;5;94"; }
            if role == "error" { return "38;5;131"; }
            if role == "code" { return "38;5;24"; }
            if role == "rule" { return "38;5;251"; }
        }
    }
    ""
}

fn raised_bg_code(light: bool, tc: bool) -> String {
    if !light {
        if tc { return "48;2;30;33;39"; }
        return "48;5;234";
    }
    if tc { return "48;2;233;235;239"; }
    "48;5;254"
}

fn p_style(text: String, role: String, bold: bool, color: bool) -> String {
    if !color || text == "" { return text; }
    let code = fg_code(role, is_light_theme(), use_truecolor());
    if code == "" && !bold { return text; }
    if bold && code != "" { return format!("\x1b[1;{}m{}\x1b[0m", code, text); }
    if bold { return format!("\x1b[1m{}\x1b[0m", text); }
    format!("\x1b[{}m{}\x1b[0m", code, text)
}

fn p_strike(text: String, role: String, color: bool) -> String {
    if !color || text == "" { return text; }
    let code = fg_code(role, is_light_theme(), use_truecolor());
    if code != "" { return format!("\x1b[9;{}m{}\x1b[0m", code, text); }
    format!("\x1b[9m{}\x1b[0m", text)
}

fn p_raised(text: String, role: String, color: bool) -> String {
    if !color || text == "" { return text; }
    let light = is_light_theme();
    let tc = use_truecolor();
    let bg = raised_bg_code(light, tc);
    let fg = fg_code(role, light, tc);
    if fg != "" { return format!("\x1b[{};{}m{}\x1b[0m", bg, fg, text); }
    format!("\x1b[{}m{}\x1b[0m", bg, text)
}

fn rep(unit: String, count: i64) -> String {
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < count {
        out.push_str(unit.clone());
        i = i + 1;
    }
    out
}

pub fn clean_single(s: String) -> String {
    let clean = tui::sanitize(s.replace("\n", " ").replace("\r", " ").replace("\t", " "));
    let parts = clean.split(" ");
    let mut out = String::new();
    let mut i: usize = 0;
    while i < parts.len() {
        if parts[i] != "" {
            if out.len() > 0 { out.push_str(" "); }
            out.push_str(parts[i].clone());
        }
        i = i + 1;
    }
    out
}

// ---- compact token & elapsed formatters matching src/tui/term.js ----

// Round before formatting and retain at most three significant digits.
pub fn fmt_tokens(n: i64) -> String {
    if n <= 0 { return "0"; }
    if n < 1000 { return format!("{}", n); }
    let unit = if n >= 1000000000 { 1000000000 } else if n >= 1000000 { 1000000 } else { 1000 };
    let suffix = if unit == 1000000000 { "B" } else if unit == 1000000 { "M" } else { "k" };
    let mut step = unit / 100;
    while n / step >= 1000 { step = step * 10; }
    let rounded = n / step + if n % step >= step / 2 { 1 } else { 0 };
    if step >= unit { return format!("{}{}", rounded * (step / unit), suffix); }
    let hundredths = rounded * (step / (unit / 100));
    if hundredths % 100 == 0 { return format!("{}{}", hundredths / 100, suffix); }
    if hundredths % 10 == 0 { return format!("{}.{}{}", hundredths / 100, hundredths / 10 % 10, suffix); }
    format!("{}.{}{}{}", hundredths / 100, hundredths / 10 % 10, hundredths % 10, suffix)
}

fn fmt_cost(usd: f64) -> String {
    if usd <= 0.0 || usd > 1000000000000.0 { return ""; }
    let mills = (usd * 1000.0 + 0.5) as i64;
    format!("${}.{}{}{}", mills / 1000, mills / 100 % 10, mills / 10 % 10, mills % 10)
}

#[total]
pub fn fmt_elapsed_short(ms: i64) -> String {
    if ms < 0 { return "0s"; }
    let s = ms / 1000;
    if s < 60 { return format!("{}s", s); }
    let m = s / 60;
    if m < 60 { return format!("{}m {}s", m, s % 60); }
    format!("{}h {}m", m / 60, m % 60)
}

#[total]
pub fn clamp_pct(num: i64, den: i64) -> i64
    ensures { result >= 0 && result <= 100 }
{
    if num <= 0 || den <= 0 { return 0; }
    if num >= den { return 100; }
    let mut a = num;
    let mut b = den;
    if b > 1000000000000 {
        a = a / 1000000;
        b = b / 1000000;
    }
    if b <= 0 { return 100; }
    if a >= b { return 100; }
    let p = (a * 100 + b / 2) / b;
    if p < 0 { 0 } else if p > 100 { 100 } else { p }
}

// ---- 1. Header row ----

pub fn header_row(width: i64, color: bool) -> String {
    let left = p_style("GAUSS", "bright", true, color);
    let brand = "PARETO CYBERNETICS";
    let gap = width - tui::width_of("GAUSS") - tui::width_of(brand);
    if gap < 2 { return left; }
    format!("{}{}{}", left, rep(" ", gap), p_style(brand, "brand", false, color))
}

// ---- 2. Raised user message band (exact match to src/tui/app.js userRows) ----

pub fn user_band_text(text: String, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let inner = if w >= 4 { w - 2 } else { w };
    let lines = text.split("\n");
    let mut out = String::new();
    let mut li: usize = 0;
    while li < lines.len() {
        let mut rem = tui::sanitize(lines[li].clone());
        let mut first_chunk = true;
        while first_chunk || rem.len() > 0 {
            first_chunk = false;
            let mut chunk = tui::head_fit(rem.clone(), inner);
            let mut taken = chunk.len();
            let mut skip_sp: usize = 0;
            if taken > 0 && taken < rem.len() {
                let rb = rem.as_bytes();
                if (rb[taken] as i64) != 32 {
                    let min_sp = taken / 3;
                    let mut sp = taken;
                    while sp > min_sp {
                        if (rb[sp - 1] as i64) == 32 {
                            chunk = rem.slice(0, sp - 1);
                            taken = sp - 1;
                            skip_sp = 1;
                            break;
                        }
                        sp = sp - 1;
                    }
                } else {
                    skip_sp = 1;
                }
            }
            let row_text = if w >= 3 { format!(" {}", chunk) } else { chunk };
            let rw = tui::width_of(row_text.clone());
            let fill = if w > rw { rep(" ", w - rw) } else { String::new() };
            if out.len() > 0 { out.push_str("\n"); }
            out.push_str(p_raised(format!("{}{}", row_text, fill), "bright", color));
            if taken == 0 && skip_sp == 0 { break; }
            let next_pos = taken + skip_sp;
            if next_pos >= rem.len() { break; }
            rem = rem.slice(next_pos, rem.len());
        }
        li = li + 1;
    }
    out
}

pub fn render_user_band(cfg: &Json, text: String) {
    if !j::truth(cfg,"tui") { return; }
    let entry = j::obj();
    j::put(&entry,"kind","user");
    j::put(&entry,"text",text);
    commit(cfg,entry);
}

// ---- 3. Muted note rows (exact match to src/tui/app.js note()) ----

// An error names its cause at the end, so it takes the rows it needs instead of being cut to one.
fn error_rows(text: String, room: i64) -> Vec<String> {
    let lines = text.split("\n");
    let mut rows: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < lines.len() {
        let mut rest = tui::sanitize(lines[i].clone()).trim_c();
        while rest != "" {
            if rows.len() == 5 || tui::width_of(rest.clone()) <= room {
                rows.push(tui::truncate(rest.clone(),room));
                if rows.len() == 6 { return rows; }
                break;
            }
            let mut cut = tui::head_fit(rest.clone(),room).len();
            let b = rest.as_bytes();
            let mut space = cut;
            while space > cut / 3 && (b[space] as i64) != 32 { space = space - 1; }
            if (b[space] as i64) == 32 { cut = space; }
            rows.push(rest.slice(0,cut).trim_c());
            rest = rest.slice(cut,rest.len()).trim_c();
        }
        i = i + 1;
    }
    rows
}

pub fn note_text(text: String, tone: String, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let lines = if tone == "error" { error_rows(text,w - 3) } else { text.split("\n") };
    let mut out = String::new();
    let mut idx: usize = 0;
    let mut printed = false;
    while idx < lines.len() {
        let clean = tui::sanitize(lines[idx].clone());
        if clean.trim_c() != "" {
            let prefix = if !printed { format!(" {} ", p_style("◇", tone.clone(), false, color)) } else { "   " };
            let body = tui::truncate(clean, w - 3);
            if printed { out.push_str("\n"); }
            out.push_str(format!("{}{}", prefix, p_style(body, tone.clone(), false, color)));
            printed = true;
        }
        idx = idx + 1;
    }
    out
}

pub fn render_note(cfg: &Json, text: String, tone: String) {
    if !j::truth(cfg,"tui") { return; }
    let entry = j::obj();
    j::put(&entry,"kind","note");
    j::put(&entry,"text",text);
    j::put(&entry,"tone",tone);
    commit(cfg,entry);
}

// ---- 4. Unified themed Markdown renderer (Node Gauss src/tui/markdown.js parity) ----

fn theme_palette() -> Json {
    let light = is_light_theme();
    let tc = use_truecolor();
    let pal = j::obj();
    j::put(&pal, "text", fg_code("text", light, tc));
    j::put(&pal, "bright", fg_code("bright", light, tc));
    j::put(&pal, "muted", fg_code("muted", light, tc));
    j::put(&pal, "dim", fg_code("dim", light, tc));
    j::put(&pal, "code", fg_code("code", light, tc));
    j::put(&pal, "rule", fg_code("rule", light, tc));
    pal
}

pub fn markdown_themed_line(line: String, width: i64, in_fence: bool, color: bool) -> String {
    let pal = theme_palette();
    tui::markdown_line_styled(line, width, in_fence, color, &pal)
}

pub fn markdown_themed_table(rows: &Json, width: i64, color: bool) -> String {
    let pal = theme_palette();
    tui::render_table_styled(rows, width, color, &pal)
}

pub fn markdown_themed_doc(text: String, width: i64, color: bool) -> String {
    let pal = theme_palette();
    tui::markdown_doc_styled(text, width, color, &pal)
}

// ---- 5. Tool burst row & live step tree (Node Gauss / Steak Pi parity) ----

fn is_explore_summary(sum: String) -> bool {
    let s = sum.trim_c().to_lower();
    s.starts_with("cat ") || s.starts_with("head ") || s.starts_with("tail ")
        || s.starts_with("nl ") || s.starts_with("grep ") || s.starts_with("rg ")
        || s.starts_with("ls ") || s == "ls" || s.starts_with("find ")
        || s.starts_with("sed -n ") || s.starts_with("wc ") || s.starts_with("stat ")
        || s.starts_with("git status") || s.starts_with("git diff") || s.starts_with("git log")
        || s.starts_with("git show") || s.starts_with("git branch") || s.starts_with("pwd")
        || s.starts_with("which ") || s.starts_with("ps ") || s.starts_with("read ")
}

fn is_error_like_line(s: String) -> bool {
    let low = s.to_lower();
    let counts = format!(" {} ",low.replace(";"," ").replace(","," ").replace("."," ").replace(")"," ").replace("("," "));
    if counts.contains(" 0 failed ") || counts.contains(" 0 errors ") || counts.contains(" 0 failures ") || counts.contains(" errors: 0 ") || counts.contains(" failed: 0 ") { return false; }
    low.contains("error") || low.contains("traceback") || low.contains("exception")
        || low.contains("failed") || low.contains("not permitted") || low.contains("permission denied")
        || low.contains("fatal:") || low.contains("no such file") || low.contains("command not found")
        || low.contains("panic") || low.contains("cannot ") || low.contains("unable to ")
        || low.contains("timeout") || low.contains("timed out") || low.contains("unrecognized arguments")
        || low.contains("doesn't exist") || low.contains("not found")
}

fn is_snippet_noise_line(t: String) -> bool {
    t == "" || t.starts_with("[exit ") || t.starts_with("[hint]") || t.starts_with("[truncated") || t.starts_with("[... ")
        || t.starts_with("cargo:rerun-if-changed=") || t.starts_with("cargo:rerun-if-env-changed=")
        || t.starts_with("# Subtest:") || passed_test(t.clone())
        || t.starts_with("node:internal/") || t.starts_with("triggerUncaughtException(") || (t.starts_with("at ") && t.contains("node:internal/"))
}

// "ok 12 - keeps the error counter" or "PASS foo_error_test": the title of a test that passed.
fn passed_test(t: String) -> bool {
    if t.starts_with("PASS ") || t.starts_with("PASS:") || t.starts_with("PASSED ") || t.starts_with("✓ ") { return true; }
    if !t.starts_with("ok ") || t.len() < 4 { return false; }
    let c = t.as_bytes()[3] as i64;
    c >= 48 && c <= 57
}

// A line that is a failure and not only one that speaks of failing: a failed test, a panic, a compiler/CLI error, or a typed error.
fn names_failure(t: String) -> bool {
    if t.starts_with("not ok ") || t.starts_with("FAIL ") || t.starts_with("FAIL:")
        || t.starts_with("error[") || t.starts_with("error:")
        || t.contains(": error:") || t.contains(": fatal error:")
        || t.contains("panic: ") {
        return true;
    }
    let at: i64 = t.find(":");
    if at < 6 { return false; }
    let words = t.slice(0,at as usize).split(" [")[0].split(" ");
    let parts = words[words.len() - 1].split(".");
    let name = parts[parts.len() - 1].clone();
    let first = if name.len() > 5 { name.as_bytes()[0] as i64 } else { 0 };
    first >= 65 && first <= 90 && (name.ends_with("Error") || name.ends_with("Exception"))
}

// A reason that is too long loses folders before it loses words. What a panic says comes first: the path of a compiled snippet
// alone can fill the line.
fn fit_reason(t: String, lim: i64) -> String {
    let mut out = t.clone();
    if tui::width_of(out.clone()) > lim {
        let words = t.split(" ");
        out = "";
        let mut i: usize = 0;
        while i < words.len() {
            out.push_str(format!("{}{}",if i > 0 { " " } else { "" },without_folders(words[i].clone())));
            i = i + 1;
        }
    }
    let at: i64 = out.find("panic: ");
    if at > 40 { out = out.slice(at as usize,out.len()); }
    tui::truncate(out,lim)
}

fn without_folders(word: String) -> String {
    if word.len() <= 40 || !word.contains("/") || (word.contains("://") && !word.contains("file://")) { return word; }
    let parts = word.split("/");
    let name = parts[parts.len() - 1].clone();
    if name == "" { return word; }
    let first = word.slice(0,1);
    if first == "'" || first == "\"" || first == "(" || first == "`" { format!("{}{}",first,name) } else { name }
}

// A Python traceback starts with a line that says nothing; the exception is its first line that is not indented.
fn traceback_reason(lines: &Vec<String>, from: usize) -> String {
    let mut i = from + 1;
    while i < lines.len() {
        let raw = lines[i].clone();
        let t = clean_single(raw.clone());
        if !raw.starts_with(" ") && !is_snippet_noise_line(t.clone()) { return t; }
        i = i + 1;
    }
    clean_single(lines[from].clone())
}

fn error_line(content: String) -> String {
    let lines: Vec<String> = content.lines();
    let mut found = String::new();
    let mut i: usize = 0;
    while i < lines.len() {
        let t = clean_single(lines[i].clone());
        if !is_snippet_noise_line(t.clone()) {
            if t.starts_with("Traceback (most recent call last)") { return traceback_reason(&lines,i); }
            if names_failure(t.clone()) { return t; }
            if found == "" && is_error_like_line(t.clone()) { found = t; }
        }
        i = i + 1;
    }
    found
}

fn first_plain_line(content: String) -> String {
    let lines = content.lines();
    let mut i: usize = 0;
    while i < lines.len() {
        let t = clean_single(lines[i].clone());
        if !is_snippet_noise_line(t.clone()) { return t; }
        i = i + 1;
    }
    ""
}

/// The line that explains a failure, or the first line when none looks like an error.
pub fn first_error_snippet(content: String, max_cols: i64) -> String {
    let lim = if max_cols < 12 { 12 } else { max_cols };
    let hit = error_line(content.clone());
    fit_reason(if hit != "" { hit } else { first_plain_line(content) }, lim)
}

/// Why a step failed. Output that names no error is not shown as one; the exit status is. Empty when there was no output.
pub fn step_failure(content: String, max_cols: i64) -> String {
    let lim = if max_cols < 12 { 12 } else { max_cols };
    let lines: Vec<String> = content.trim_c().lines();
    let mut last = String::new();
    let mut before = String::new();
    for line in lines.iter() {
        let t = line.trim_c();
        if t.starts_with("[exit ") { last = t; }
        else if t.starts_with("[timeout ") || t.starts_with("[cancelled") || t.starts_with("Not run: the user stopped") { return tui::truncate(t,lim); }
        else if t != "" && !t.starts_with("[hint]") { before = t; }
    }
    // What Gauss writes for a command it stopped. Until 2.3.8 it could stand right behind the last output.
    if last == "[exit -1]" && before.ends_with("cancelled") { return "cancelled"; }
    let hit = error_line(content.clone());
    if hit != "" { return fit_reason(hit, lim); }
    let first = first_plain_line(content.clone());
    if !last.starts_with("[exit ") || !last.ends_with("]") { return tui::truncate(first, lim); }
    if before == "" && last == "[exit 1]" { return String::new(); }
    format!("exit {}", last.slice(6, last.len() - 1))
}

pub fn tool_burst_row(name: String, summary: String, ok: bool, elapsed_ms: i64, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let label = clean_single(name);
    let sum = clean_single(summary);
    let explore = ok && label == "bash" && is_explore_summary(sum.clone());
    let mark = if !ok {
        p_style("!", "error", true, color)
    } else if explore {
        p_style("•", "dim", false, color)
    } else {
        p_style("✓", "success", false, color)
    };
    let verb = if !ok { "" } else if explore { "Explored " } else if label == "bash" { "Ran " } else { "" };
    let detail = if label == "bash" && sum != "" {
        format!("{}{}", verb, sum)
    } else if sum != "" {
        format!("{} {}", label, sum)
    } else {
        label
    };
    let time_part = if elapsed_ms >= 50 { format!(" · {}", fmt_elapsed_short(elapsed_ms)) } else { String::new() };
    let room = w - 4 - tui::width_of(time_part.clone());
    let shown = tui::truncate(detail, if room < 4 { 4 } else { room });
    format!("  {} {}{}", mark, p_style(shown, if ok { "muted" } else { "error" }, false, color), p_style(time_part, "dim", false, color))
}

pub fn render_tool_burst_detail(cfg: &Json, name: String, summary: String, ok: bool, elapsed_ms: i64, err_line: String) {
    let entry = j::obj();
    j::put(&entry,"kind","tool");
    j::put(&entry,"name",name);
    j::put(&entry,"text",summary);
    j::put(&entry,"err",err_line);
    entry.set("ok",j::flag(ok));
    entry.set("ms",j::num(elapsed_ms));
    commit(cfg,entry);
}

pub fn render_tool_burst(cfg: &Json, name: String, summary: String, ok: bool, elapsed_ms: i64) {
    render_tool_burst_detail(cfg,name,summary,ok,elapsed_ms,"");
}

fn is_grep_no_match_call(c: &Json) -> bool {
    if j::truth(c, "ok") { return false; }
    if clean_single(j::text(c, "name")) != "bash" { return false; }
    if clean_single(j::text(c, "err")) != "" { return false; }
    let mut sm = clean_single(j::text(c, "summary")).to_lower();
    if sm.starts_with("timeout ") {
        let rest = sm.slice(8, sm.len()).trim_c();
        let sp = rest.find(" ");
        if sp > 0 { sm = rest.slice((sp as usize) + 1, rest.len()).trim_c(); }
    }
    sm.starts_with("grep ") || sm.starts_with("rg ") || sm.starts_with("egrep ") || sm.starts_with("fgrep ")
}

// No command hash in old or abbreviated logs: keep the failure visible.
fn burst_recovery_key(c: &Json) -> String {
    if j::text(c,"name") == "bash" { return j::text(c,"commandHash"); }
    ""
}

fn identify_command(c: &Json, args: &Json) {
    if j::text(c,"name") != "bash" { return; }
    let cmd = tools::raw_command(args);
    if cmd != "" { j::put(c,"commandHash",message_mark(&j::strval(cmd))); }
}

fn burst_latest_passes(calls: &Json) -> Json {
    let map = j::obj();
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls, i);
        let done = j::truth(&c, "done");
        let effective_ok = j::truth(&c, "ok") || is_grep_no_match_call(&c);
        if done && effective_ok {
            let key = burst_recovery_key(&c);
            if key != "" { map.set(key, j::num(i as i64)); }
        }
        i = i + 1;
    }
    map
}

fn burst_unrecovered_fail_indices(calls: &Json) -> Json {
    let passes = burst_latest_passes(calls);
    let out = j::arr();
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls, i);
        if j::truth(&c, "done") && !j::truth(&c, "ok") && !is_grep_no_match_call(&c) {
            let key = burst_recovery_key(&c);
            let recovered = key != "" && passes.has(key.clone()) && j::int(&passes, key) > (i as i64);
            if !recovered { out.push(j::num(i as i64)); }
        }
        i = i + 1;
    }
    out
}

fn burst_counts(calls: &Json) -> Json {
    let passes = burst_latest_passes(calls);
    let mut total: i64 = 0;
    let mut failed: i64 = 0;
    let mut recovered: i64 = 0;
    let mut cmds: i64 = 0;
    let mut explored: i64 = 0;
    let mut running: i64 = 0;
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls, i);
        total = total + 1;
        let done = j::truth(&c, "done");
        let ok = j::truth(&c, "ok");
        let nm = clean_single(j::text(&c, "name"));
        let sm = clean_single(j::text(&c, "summary"));
        if !done { running = running + 1; }
        else if !ok && !is_grep_no_match_call(&c) {
            let key = burst_recovery_key(&c);
            if key != "" && passes.has(key.clone()) && j::int(&passes, key) > (i as i64) {
                recovered = recovered + 1;
            } else {
                failed = failed + 1;
            }
        }
        if nm == "bash" && is_explore_summary(sm) { explored = explored + 1; }
        else if nm == "bash" { cmds = cmds + 1; }
        i = i + 1;
    }
    let out = j::obj();
    out.set("total", j::num(total));
    out.set("failed", j::num(failed));
    out.set("recovered", j::num(recovered));
    out.set("cmds", j::num(cmds));
    out.set("explored", j::num(explored));
    out.set("running", j::num(running));
    out
}

fn burst_summary_parts(c: &Json) -> String {
    let total = j::int(c, "total");
    let failed = j::int(c, "failed");
    let recovered = j::int(c, "recovered");
    let cmds = j::int(c, "cmds");
    let explored = j::int(c, "explored");
    let mut s = if total == 1 { String::from("1 step") } else { format!("{} steps", total) };
    if failed > 0 { s.push_str(format!(" · {} failed", failed)); }
    else if recovered > 0 { s.push_str(format!(" · {} recovered", recovered)); }
    if cmds > 0 { s.push_str(format!(" · {} {}", cmds, if cmds == 1 { "command" } else { "commands" })); }
    if explored > 0 { s.push_str(format!(" · {} explored", explored)); }
    s
}

fn burst_call_label(c: &Json) -> String {
    let nm = clean_single(j::text(c, "name"));
    let sm = clean_single(j::text(c, "summary"));
    if nm == "bash" && sm != "" { return sm; }
    if sm != "" { return format!("{} {}", nm, sm); }
    nm
}

fn burst_fail_tree_row(c: &Json, w: i64, color: bool) -> String {
    let lbl = burst_call_label(c);
    let err = clean_single(j::text(c, "err"));
    let avail = if w > 10 { w - 8 } else { 6 };
    let detail = if err != "" {
        let full = format!("{}: {}", lbl, err);
        if tui::width_of(full.clone()) <= avail {
            full
        } else {
            // Preserve the actual error reason on narrow panes instead of letting a long command swallow it.
            let half = (avail * 45) / 100;
            let cmd_budget = if half < 10 { 10 } else { half };
            let lbl_w = tui::width_of(lbl.clone());
            let cap = if lbl_w < cmd_budget { lbl_w } else { cmd_budget };
            format!("{}: {}", tui::truncate(lbl, cap), err)
        }
    } else {
        format!("{} failed", lbl)
    };
    let fit = tui::truncate(detail, avail);
    format!("   {} {} {}", p_style("└", "dim", false, color), p_style("!", "error", true, color), p_style(fit, "muted", false, color))
}

fn burst_expanded_call_row(c: &Json, w: i64, color: bool) -> String {
    let nm = clean_single(j::text(c, "name"));
    let sm = clean_single(j::text(c, "summary"));
    let ok = j::truth(c, "ok");
    let ms = j::int(c, "ms");
    let explore = ok && nm == "bash" && is_explore_summary(sm.clone());
    let mark = if !ok { p_style("!", "error", true, color) }
        else if explore { p_style("•", "dim", false, color) }
        else { p_style("✓", "success", false, color) };
    let verb = if !ok { "" } else if explore { "Explored " } else if nm == "bash" { "Ran " } else { "" };
    let mut body = if nm == "bash" && sm != "" { format!("{}{}", verb, sm) }
        else if sm != "" { format!("{} {}", nm, sm) }
        else { nm };
    let err = clean_single(j::text(c, "err"));
    if !ok && err != "" { body = format!("{}: {}", body, err); }
    let time_part = if ms >= 50 { format!(" · {}", fmt_elapsed_short(ms)) } else { String::new() };
    let room = w - 8 - tui::width_of(time_part.clone());
    let shown = tui::truncate(body, if room < 4 { 4 } else { room });
    format!(
        "   {} {} {}{}",
        p_style("└", "dim", false, color),
        mark,
        p_style(shown, if ok { "muted" } else { "error" }, false, color),
        p_style(time_part, "dim", false, color)
    )
}

pub fn burst_entry_rows(calls: &Json, expanded: bool, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    if !calls.is_array() || calls.len() == 0 { return String::new(); }
    if calls.len() == 1 && !expanded {
        let c = j::item(calls, 0);
        let mut row = tool_burst_row(j::text(&c, "name"), j::text(&c, "summary"), j::truth(&c, "ok"), j::int(&c, "ms"), w, color);
        let err = clean_single(j::text(&c, "err"));
        if !j::truth(&c, "ok") && err != "" {
            let sub = tui::truncate(err, if w > 10 { w - 7 } else { 6 });
            row.push_str(format!("\n   {} {}", p_style("└", "dim", false, color), p_style(sub, "muted", false, color)));
        }
        return format!("{}\n", row);
    }
    let cnt = burst_counts(calls);
    let failed = j::int(&cnt, "failed");
    let sum = burst_summary_parts(&cnt);
    let icon = if failed > 0 { p_style("!", "error", true, color) } else { p_style("✓", "success", false, color) };
    let mut out = if expanded {
        let hint: String = if mouse_enabled() && w >= 42 { " · click or Ctrl+O to collapse" } else { " · Ctrl+O to collapse" };
        let h_w = tui::width_of(hint.clone()) + 6;
        let fit = tui::truncate(sum, if w > h_w + 6 { w - h_w } else { 8 });
        format!(" {} {} {}{}", p_style("▾", "accent", false, color), icon, p_style(fit, "text", false, color), p_style(hint, "dim", false, color))
    } else {
        let fit = tui::truncate(sum, if w > 8 { w - 6 } else { 6 });
        format!(" {} {}", icon, p_style(fit, if failed > 0 { "text" } else { "muted" }, false, color))
    };
    if expanded {
        let mut i: usize = 0;
        while i < calls.len() {
            let c = j::item(calls, i);
            out.push_str(format!("\n{}", burst_expanded_call_row(&c, w, color)));
            i = i + 1;
        }
    } else if failed > 0 {
        let fails = burst_unrecovered_fail_indices(calls);
        let n_fails = fails.len();
        let start_f = if n_fails > 3 { n_fails - 3 } else { 0 };
        let mut fi = start_f;
        while fi < n_fails {
            let idx = j::item(&fails, fi).as_i64() as usize;
            let c = j::item(calls, idx);
            out.push_str(format!("\n{}", burst_fail_tree_row(&c, w, color)));
            fi = fi + 1;
        }
        if start_f > 0 {
            let hint = if mouse_enabled() && w >= 48 { " (click or Ctrl+O to expand)" } else { " (Ctrl+O to expand)" };
            let more_txt = tui::truncate(format!("… +{} more failed{}", start_f, hint), if w > 8 { w - 6 } else { 6 });
            out.push_str(format!("\n   {} {}", p_style("└", "dim", false, color), p_style(more_txt, "dim", false, color)));
        }
    }
    format!("{}\n", out)
}

// ---- 5b. Rounded USAP Subagents panel (exact match to src/tui/usap-panel.js) ----

fn box_frame_row(content: String, inner: i64, color: bool) -> String {
    let cw = tui::width_of(content.clone());
    let pad = if inner > cw { inner - cw } else { 0 };
    format!(
        "{} {}{}{}",
        p_style("│", "dim", false, color),
        content,
        rep(" ", pad),
        p_style(" │", "dim", false, color)
    )
}

fn usap_stopped(st: String) -> bool {
    st != "running" && st != "queued" && st != "waiting" && st != "completed" && st != "done" && st != ""
}

fn usap_icon(st: String, color: bool) -> String {
    if st == "completed" || st == "done" { return p_style("✓", "success", false, color); }
    if st == "queued" || st == "waiting" { return p_style("○", "dim", false, color); }
    if usap_stopped(st) { return p_style("!", "error", true, color); }
    p_style("◆", "accent", false, color)
}

fn numbered(s: String, prefix: String) -> bool {
    if !s.starts_with(prefix.clone()) || s.len() == prefix.len() { return false; }
    let b = s.as_bytes();
    let mut i = prefix.len();
    while i < b.len() {
        let v = b[i] as i64;
        if v < 48 || v > 57 { return false; }
        i = i + 1;
    }
    true
}

// What a worker does, never the number of its run. A worker that was given no label is named by its task, or else by the goal.
fn usap_title(wk: &Json, goal: String, alone: bool) -> String {
    let lbl = clean_single(j::text(wk, "label"));
    let is_run = numbered(lbl.clone(), "usap-");
    if lbl != "" && !is_run && !numbered(lbl.clone(), "worker-") { return lbl; }
    let title = clean_single(j::text(wk, "title"));
    if title != "" { return title; }
    let bare = lbl == "" || is_run;
    if goal != "" { return if alone || bare { goal } else { format!("{} · {}", lbl, goal) }; }
    if bare { "Worker" } else { lbl }
}

// The icon already says that a worker runs or is done, so only the time and the other states are written out.
fn usap_state_text(wk: &Json, now_ms: i64) -> String {
    let st = j::text(wk, "status");
    if st == "completed" || st == "done" { return String::new(); }
    if st != "running" { return clean_single(st.replace("_", " ")); }
    let started = j::int(wk, "startedAt");
    if started > 0 && now_ms >= started { fmt_elapsed_short(now_ms - started) } else { String::new() }
}

// Title on the left; model and time on the right. When they do not all fit, the title keeps two fifths of the row.
fn usap_worker_content(wk: &Json, inner: i64, now_ms: i64, color: bool) -> String {
    let st = j::text(wk, "status");
    let title = usap_title(wk, "", true);
    let avail = inner - 2;
    let mut state = usap_state_text(wk, now_ms);
    if tui::width_of(state.clone()) + 6 > avail { state = ""; }
    let state_w = tui::width_of(state.clone());
    let title_w = tui::width_of(title.clone());
    let least = if avail * 2 / 5 > 8 { avail * 2 / 5 } else { 8 };
    let room = avail - 2 - (if state_w > 0 { state_w + 3 } else { 0 }) - (if title_w < least { title_w } else { least });
    let mut model = clean_single(j::text(wk, "model"));
    // A route name such as vendor/model is shown by its last part.
    if model.contains("/") && !model.ends_with("/") {
        let parts = model.split("/");
        model = parts[parts.len() - 1].clone();
    }
    model = if room < 6 { String::new() } else { tui::truncate(model, room) };
    let sep = if model != "" && state != "" { " · " } else { "" };
    let right_w = tui::width_of(model.clone()) + tui::width_of(sep) + state_w;
    let left = tui::truncate(title, avail - right_w - (if right_w > 0 { 2 } else { 0 }));
    let gap = avail - tui::width_of(left.clone()) - right_w;
    format!(
        "{} {}{}{}{}",
        usap_icon(st.clone(), color),
        p_style(left, if st == "running" { "bright" } else { "muted" }, false, color),
        rep(" ", if gap > 0 { gap } else { 0 }),
        p_style(model, "muted", false, color),
        p_style(format!("{}{}", sep, state), if usap_stopped(st) { "error" } else { "dim" }, false, color)
    )
}

fn usap_counts(runs: &Json, all_rows: &Json) -> Json {
    let mut working: i64 = 0;
    let mut queued: i64 = 0;
    let mut done: i64 = 0;
    let mut failed: i64 = 0;
    let mut total: i64 = 0;
    let mut r: usize = 0;
    while r < runs.len() {
        let run = j::item(runs, r);
        let workers = j::field(&run, "workers");
        let goal = clean_single(j::text(&run, "goal"));
        let mut i: usize = 0;
        while i < workers.len() {
            let wk = j::item(&workers, i);
            let st = j::text(&wk, "status");
            j::put(&wk, "label", usap_title(&wk, goal.clone(), workers.len() == 1));
            total = total + 1;
            if st == "running" { working = working + 1; }
            else if st == "queued" || st == "waiting" { queued = queued + 1; }
            else if st == "completed" || st == "done" { done = done + 1; }
            else if usap_stopped(st) { failed = failed + 1; }
            all_rows.push(wk);
            i = i + 1;
        }
        r = r + 1;
    }
    let c = j::obj();
    c.set("working", j::num(working));
    c.set("queued", j::num(queued));
    c.set("done", j::num(done));
    c.set("failed", j::num(failed));
    c.set("total", j::num(total));
    c
}

fn usap_worker_total(runs: &Json) -> i64 {
    let mut n: i64 = 0;
    let mut r: usize = 0;
    while runs.is_array() && r < runs.len() {
        n = n + j::field(&j::item(runs, r), "workers").len() as i64;
        r = r + 1;
    }
    n
}

pub fn usap_box_text(runs: &Json, width: i64, color: bool) -> String {
    usap_box_text_opt(runs, width, color, false)
}

fn usap_box_header(c: &Json, inner: i64, expanded: bool, color: bool) -> String {
    let working = j::int(c, "working");
    let queued = j::int(c, "queued");
    let done = j::int(c, "done");
    let failed = j::int(c, "failed");
    let total = j::int(c, "total");
    let ended = format!(" · {}/{} done{}", done, total, if failed > 0 { format!(" · {} failed", failed) } else { String::new() });
    let mut counts = format!(" · {} working", working);
    if queued > 0 { counts.push_str(format!(" · {} queued", queued)); }
    counts.push_str(ended.clone());
    let click_hint = if expanded { " · click or Ctrl+U to collapse" } else { " · click or Ctrl+U to expand" };
    let short_hint = if expanded { " · Ctrl+U to collapse" } else { " · Ctrl+U to expand" };
    let mut hint = String::new();
    if mouse_enabled() && tui::width_of(format!("Subagents{}{}", counts, click_hint)) <= inner { hint = click_hint; }
    else if tui::width_of(format!("Subagents{}{}", counts, short_hint)) <= inner { hint = short_hint; }
    else if expanded && tui::width_of(format!("Subagents{} · Ctrl+U", ended)) <= inner {
        // Every worker is in view with its icon, so a narrow box drops the first counts and still says how to close it.
        hint = if tui::width_of(format!("Subagents{}{}", ended, short_hint)) <= inner { short_hint } else { " · Ctrl+U" };
        counts = ended;
    }
    let head_role = if failed > 0 { "warning" } else { "accent" };
    if tui::width_of(format!("Subagents{}", counts)) > inner {
        return p_style(tui::truncate(format!("Subagents{}", counts), inner), head_role, true, color);
    }
    format!(
        "{}{}{}",
        p_style("Subagents", head_role, true, color),
        p_style(counts, if failed > 0 { "warning" } else { "muted" }, false, color),
        p_style(hint, "dim", false, color)
    )
}

fn append_usap_rows(out: &mut String, rows: &Json, cap: usize, inner: i64, now_ms: i64, more_fmt: String, color: bool) {
    let shown = if rows.len() > cap { cap } else { rows.len() };
    let mut k: usize = 0;
    while k < shown {
        let wk = j::item(rows, k);
        out.push_str(format!("\n{}", box_frame_row(usap_worker_content(&wk, inner, now_ms, color), inner, color)));
        k = k + 1;
    }
    if rows.len() > shown {
        let more = format!("+{} {}", rows.len() - shown, more_fmt);
        out.push_str(format!("\n{}", box_frame_row(p_style(tui::truncate(more, inner), "dim", false, color), inner, color)));
    }
}

pub fn usap_box_text_opt(runs: &Json, width: i64, color: bool, expanded: bool) -> String {
    usap_box_fit(runs, width, color, expanded, if expanded { usap_worker_total(runs) } else { USAP_PREVIEW }, true)
}

// The workers a closed box shows at most. Expanded, it shows all of them, as far as the pane goes.
const USAP_PREVIEW: i64 = 6;

fn usap_box_fit(runs: &Json, width: i64, color: bool, expanded: bool, max_rows: i64, with_goal: bool) -> String {
    if width < 24 || !runs.is_array() || runs.len() == 0 { return String::new(); }
    let w = clamp_cols(width);
    if w < 24 { return String::new(); }
    let inner = w - 4;
    let all_rows = j::arr();
    let c = usap_counts(runs, &all_rows);
    if j::int(&c, "total") == 0 || (j::int(&c, "working") == 0 && j::int(&c, "queued") == 0) { return String::new(); }

    let horiz = rep("─", w - 2);
    let head = usap_box_header(&c, inner, expanded, color);
    let mut out = format!("{}\n{}", p_style(format!("╭{}╮", horiz), "dim", false, color), box_frame_row(head, inner, color));
    let now_ms = std::time::unix_ms();
    if expanded {
        let goal = if runs.len() == 1 { clean_single(j::text(&j::item(runs, 0), "goal")) } else { String::new() };
        let named = all_rows.len() == 1 && j::text(&j::item(&all_rows, 0), "label") == goal;
        if with_goal && goal != "" && !named { out.push_str(format!("\n{}", box_frame_row(p_style(tui::truncate(goal, inner), "muted", false, color), inner, color))); }
        // In-progress workers always come first, with completed workers grouped at the bottom.
        let rows = order_usap_rows(&all_rows, 3);
        append_usap_rows(&mut out, &rows, max_rows as usize, inner, now_ms, "more workers", color);
    } else {
        let active_rows = order_usap_rows(&all_rows, 1);
        let cap: i64 = if w < 70 { 3 } else { USAP_PREVIEW };
        append_usap_rows(&mut out, &active_rows, (if max_rows < cap { max_rows } else { cap }) as usize, inner, now_ms, "more · Ctrl+U to expand", color);
    }
    out.push_str(format!("\n{}", p_style(format!("╰{}╯", horiz), "dim", false, color)));
    out
}

fn usap_row_rank(st: String) -> i64 {
    if st == "running" { return 0; }
    if st == "queued" || st == "waiting" { return 1; }
    if st == "completed" || st == "done" { return 3; }
    2
}

fn order_usap_rows(rows: &Json, max_rank: i64) -> Json {
    let out = j::arr();
    let mut rank: i64 = 0;
    while rank <= max_rank {
        let mut i: usize = 0;
        while i < rows.len() {
            let wk = j::item(rows, i);
            if usap_row_rank(j::text(&wk, "status")) == rank { out.push(wk); }
            i = i + 1;
        }
        rank = rank + 1;
    }
    out
}

// ---- 6. Rounded TODO panel box (exact match to Steak Pi / Node Gauss src/tui/todo-panel.js) ----

fn todo_phase_of(task: &Json) -> i64 {
    let s = j::text(task, "status").to_lower();
    if s == "done" || s == "completed" { return 2; }
    if s == "in_progress" || s == "active" { return 1; }
    if s == "blocked" { return 3; }
    if s == "dropped" || s == "cancelled" || s == "canceled" { return 4; }
    0
}

fn todo_title_of(task: &Json) -> String {
    let mut t = j::text(task, "task");
    if t == "" { t = j::text(task, "content"); }
    if t == "" { t = j::text(task, "title"); }
    if t == "" { t = j::text(task, "text"); }
    let mut c = clean_single(t);
    if c == "" { return "Untitled task"; }
    if todo_phase_of(task) == 3 {
        let r = clean_single(j::text(task, "reason"));
        if r != "" { c = format!("{} — {}", c, r); }
    }
    c
}

fn todo_split_first_line(title: String, text_w: i64) -> Json {
    let first_fit = tui::head_fit(title.clone(), text_w);
    let mut first_txt = first_fit.clone();
    let mut rest = if first_fit.len() < title.len() { title.slice(first_fit.len(), title.len()).trim_c() } else { String::new() };
    if rest != "" && first_fit.contains(" ") {
        let mut cut = first_fit.len();
        let fb = first_fit.as_bytes();
        while cut > 0 && (fb[cut - 1] as i64) != 32 { cut = cut - 1; }
        if cut > 4 {
            first_txt = first_fit.slice(0, cut).trim_c();
            rest = title.slice(cut, title.len()).trim_c();
        }
    }
    let out = j::obj();
    j::put(&out, "first", first_txt);
    j::put(&out, "rest", rest);
    out
}

fn todo_item_rows(task: &Json, inner: i64, indent: String, color: bool) -> Vec<String> {
    let mut rows: Vec<String> = Vec::new();
    let p = todo_phase_of(task);
    let title = todo_title_of(task);
    let ind_w = tui::width_of(indent.clone());
    let mut glyph: String = "[ ]";
    let mut g_role: String = "dim";
    let mut g_bold = false;
    let mut t_role: String = "muted";
    let mut t_bold = false;
    let mut strike = false;
    if p == 2 { glyph = "[x]"; g_role = "success"; t_role = "success"; strike = true; }
    else if p == 1 { glyph = "[>]"; g_role = "accent"; g_bold = true; t_role = "bright"; t_bold = true; }
    else if p == 3 { glyph = "[!]"; g_role = "warning"; t_role = "warning"; }
    else if p == 4 { glyph = "[-]"; g_role = "dim"; t_role = "dim"; strike = true; }

    let text_w = if inner > ind_w + 4 { inner - ind_w - 4 } else { 4 };
    let sp = todo_split_first_line(title, text_w);
    let first_txt = j::text(&sp, "first");
    let rest = j::text(&sp, "rest");
    let styled_1 = if strike { p_strike(first_txt, t_role.clone(), color) } else { p_style(first_txt, t_role.clone(), t_bold, color) };
    rows.push(box_frame_row(format!("{}{} {}", indent, p_style(glyph, g_role, g_bold, color), styled_1), inner, color));
    if rest != "" {
        let second_txt = tui::truncate(rest, text_w);
        let styled_2 = if strike { p_strike(second_txt, t_role, color) } else { p_style(second_txt, t_role, t_bold, color) };
        rows.push(box_frame_row(format!("{}    {}", indent, styled_2), inner, color));
    }
    rows
}

fn todo_stats(tasks: &Json) -> Json {
    let mut done: i64 = 0;
    let mut total: i64 = 0;
    let mut blocked: i64 = 0;
    let n = tasks.len() as i64;
    let mut active_anchor: i64 = -1;
    let mut open_anchor: i64 = -1;
    let mut i: usize = 0;
    while i < tasks.len() {
        let t = j::item(tasks, i);
        let p = todo_phase_of(&t);
        if p != 4 { total = total + 1; }
        if p == 2 { done = done + 1; }
        if p == 3 { blocked = blocked + 1; }
        if p == 1 && active_anchor < 0 { active_anchor = i as i64; }
        if p != 2 && p != 4 && open_anchor < 0 { open_anchor = i as i64; }
        i = i + 1;
    }
    let anchor = if active_anchor >= 0 { active_anchor } else if open_anchor >= 0 { open_anchor } else { n };
    let s = j::obj();
    s.set("done", j::num(done));
    s.set("total", j::num(total));
    s.set("blocked", j::num(blocked));
    s.set("anchor", j::num(anchor));
    s
}

pub fn todo_box_text(tasks: &Json, width: i64, color: bool) -> String {
    todo_box_text_opt(tasks, width, color, false)
}

// `next` is what a click does: "expand", "collapse", or nothing when every task is already in view.
fn todo_box_header(done: i64, total: i64, blocked: i64, next: String, inner: i64, color: bool) -> String {
    let all_done = done == total;
    let counts = format!(" {}/{} done", done, total);
    let blk = if blocked > 0 { format!(" · {} blocked", blocked) } else { String::new() };
    let click_hint = if next != "" { format!(" · click or Ctrl+T to {}", next) } else { String::new() };
    let short_hint = if next != "" { format!(" · Ctrl+T to {}", next) } else { String::new() };
    let mut head = format!(
        "{}{}{}",
        p_style("TODO", if all_done { "success" } else { "accent" }, true, color),
        p_style(counts.clone(), "dim", false, color),
        p_style(blk.clone(), "warning", false, color)
    );
    if mouse_enabled() && tui::width_of(format!("TODO{}{}{}", counts, blk, click_hint)) <= inner {
        head.push_str(p_style(click_hint, "dim", false, color));
    } else if tui::width_of(format!("TODO{}{}{}", counts, blk, short_hint)) <= inner {
        head.push_str(p_style(short_hint, "dim", false, color));
    }
    head
}

pub fn todo_box_text_opt(tasks: &Json, width: i64, color: bool, expanded: bool) -> String {
    todo_box_fit(tasks, width, color, expanded, if expanded { tasks.len() as i64 } else { TODO_PREVIEW })
}

// The tasks a closed box shows: the ones around the current step. Expanded, it shows the whole list, as far as the pane goes.
// A finished list closes to its header.
const TODO_PREVIEW: i64 = 6;

fn todo_box_fit(tasks: &Json, width: i64, color: bool, expanded: bool, cap: i64) -> String {
    if width < 24 || !tasks.is_array() || tasks.len() == 0 { return String::new(); }
    let w = clamp_cols(width);
    if w < 24 { return String::new(); }
    let inner = w - 4;
    let st = todo_stats(tasks);
    let done = j::int(&st, "done");
    let total = j::int(&st, "total");
    let blocked = j::int(&st, "blocked");
    let anchor = j::int(&st, "anchor");
    if total == 0 { return String::new(); }

    let n = tasks.len() as i64;
    let horiz = rep("─", w - 2);
    let next = if expanded { "collapse" } else if !expanded && (done == total || n > cap) { "expand" } else { "" };
    let head = todo_box_header(done, total, blocked, next, inner, color);
    let show_body = (expanded || done != total) && cap > 0;
    let mut out = format!("{}\n{}", p_style(format!("╭{}╮", horiz), "dim", false, color), box_frame_row(head, inner, color));
    if !show_body {
        out.push_str(format!("\n{}", p_style(format!("╰{}╯", horiz), "dim", false, color)));
        return out;
    }

    let lead: i64 = if cap > 3 { 2 } else if cap > 1 { 1 } else { 0 };
    let mut from: i64 = 0;
    if n > cap && anchor > lead {
        from = anchor - lead;
        if from > n - cap { from = n - cap; }
    }
    let to = if n - from > cap { from + cap } else { n };
    if from > 0 {
        let earlier = format!("… {} earlier tasks", from);
        out.push_str(format!("\n{}", box_frame_row(p_style(tui::truncate(earlier, inner), "dim", false, color), inner, color)));
    }
    let mut cur_phase = String::new();
    let mut row_i = from;
    while row_i < to {
        let task = j::item(tasks, row_i as usize);
        let ph = clean_single(j::text(&task, "phase"));
        if ph != "" && ph != cur_phase {
            cur_phase = ph.clone();
            out.push_str(format!("\n{}", box_frame_row(p_style(tui::truncate(ph, inner), "bright", true, color), inner, color)));
        }
        let indent = if cur_phase != "" { String::from("  ") } else { String::new() };
        let item_rows = todo_item_rows(&task, inner, indent, color);
        let mut ri: usize = 0;
        while ri < item_rows.len() {
            out.push_str(format!("\n{}", item_rows[ri]));
            ri = ri + 1;
        }
        row_i = row_i + 1;
    }
    if to < n {
        let more = format!("… {} more tasks", n - to);
        out.push_str(format!("\n{}", box_frame_row(p_style(tui::truncate(more, inner), "dim", false, color), inner, color)));
    }
    out.push_str(format!("\n{}", p_style(format!("╰{}╯", horiz), "dim", false, color)));
    out
}

// ---- 7. Status band (exact match to src/tui/app.js bandRow) ----

#[total]
fn meter_used_cells(mw: i64, pct: i64) -> i64
    ensures { result >= 0 }
{
    if mw <= 0 || mw > 1000 || pct <= 0 { return 0; }
    let p = if pct > 100 { 100 } else { pct };
    let u = (mw * p + 99) / 100;
    if u < 1 { 1 } else if u > mw { mw } else { u }
}

fn meter_fill_text(spare: i64, pct: i64, has_window: bool, color: bool) -> String {
    if spare <= 0 || spare > 1000 { return String::new(); }
    if spare >= 4 && has_window {
        let mw = spare - 2;
        let used = meter_used_cells(mw, pct);
        let rem = if mw > used { mw - used } else { 0 };
        let m_role = if pct >= 90 { "error" } else if pct >= 70 { "warning" } else { "accent" };
        let mut mid = String::new();
        mid.push_str(" ");
        if used > 0 { mid.push_str(p_style(rep("━", used), m_role, false, color)); }
        if rem > 0 { mid.push_str(p_style(rep("─", rem), "rule", false, color)); }
        mid.push_str(" ");
        return mid;
    }
    rep(" ", spare)
}

fn clamp_cols(n: i64) -> i64 {
    if n < 0 { 0 } else if n > 1000 { 1000 } else { n }
}

fn band_left(mname: String, eff: String, st: String, tone: String, el: String, color: bool) -> String {
    let mut styled = p_style(mname, "text", true, color);
    if eff != "" {
        if styled != "" { styled.push_str(p_style(" · ", "dim", true, color)); }
        styled.push_str(p_style(eff, "text", true, color));
    }
    if st != "" {
        if styled != "" { styled.push_str(p_style(" · ", "dim", true, color)); }
        styled.push_str(p_style(st, tone, true, color));
        if el != "" { styled.push_str(p_style(format!(" {}", el), "dim", false, color)); }
    }
    styled
}

fn identity(model: String, effort: String, phase: String, ms: i64, w: i64, color: bool) -> String {
    let mut st: String = "● ready";
    let mut tone: String = "success";
    let mut el = String::new();
    if phase == "thinking" || phase == "responding" || phase == "running" {
        st = phase;
        tone = "accent";
        el = fmt_elapsed_short(ms);
    } else if phase == "complete" {
        st = "✓ complete";
        if ms >= 1000 { el = fmt_elapsed_short(ms); }
    } else if phase == "error" { st = "! error"; tone = "error"; }
    else if phase == "stopped" { st = "! stopped"; tone = "warning"; }
    let mut name = clean_single(model);
    let mut eff = tui::truncate(clean_single(effort), w / 5);
    let body = band_left(name.clone(), eff.clone(), st.clone(), tone.clone(), el.clone(), color);
    if tui::width_of(body.clone()) <= w { return body; }
    let mut status = st;
    if el != "" { status.push_str(format!(" {}",el)); }
    let budget = w - tui::width_of(status.clone()) - 3;
    if budget < 3 { return p_style(tui::truncate(status,w),tone,true,color); }
    if budget < tui::width_of(eff.clone()) + 5 { eff = ""; }
    let extra = if eff == "" { 0 } else { 1 + tui::width_of(eff.clone()) };
    name = tui::truncate(name,budget - extra);
    if eff != "" { name.push_str(format!(" {}",eff)); }
    band_left(name,"",status,tone,"",color)
}

// The second row is preferable to dropping cost/cache or cutting through numbers.
fn metric_row(m: &Json, pct: i64, density: i64, width: i64, color: bool) -> String {
    let tight = density == 2;
    let win = j::int(m,"ctx_window");
    let total = j::int(m,"total_tokens");
    let cached = j::int(m,"cache_pct");
    let role = if pct >= 90 { "error" } else if pct >= 70 { "warning" } else { "muted" };
    let label = if win > 0 { format!("{}%/{}",pct,fmt_tokens(win)) } else { "—" };
    let icon = if density == 0 { "◫ " } else { "◫" };
    let mut out = p_style(format!("{}{}",icon,label),role,false,color);
    let sep = p_style(if density == 0 { " · " } else { " " },"dim",false,color);
    let mut atoms: Vec<String> = Vec::new();
    if total > 0 { atoms.push(format!("{}{}",fmt_tokens(total),if tight { "t" } else { " tok" })); }
    if cached >= 0 { atoms.push(if tight { format!("c{}%",cached) } else { format!("{}% cache",cached) }); }
    let cost = fmt_cost(j::decimal(m,"costUsd"));
    if cost != "" { atoms.push(cost); }
    let mut i: usize = 0;
    while i < atoms.len() {
        let atom = format!("{}{}",sep,p_style(atoms[i].clone(),"muted",false,color));
        if tight && tui::width_of(out.clone()) + tui::width_of(atom.clone()) > width { break; }
        out.push_str(atom);
        i = i + 1;
    }
    out
}

pub fn status_band_text(model: String, effort: String, phase: String, elapsed_ms: i64, metrics: &Json, width: i64, color: bool) -> String {
    let w = clamp_cols(width);
    // One row or two holds for the whole turn: the words and the time in it change all the while, and all above would move.
    let working = phase == "thinking" || phase == "responding" || phase == "running";
    let longest = if working { tui::width_of(identity(model.clone(),effort.clone(),"responding",3599000,w,false)) } else { 0 };
    let left = identity(model,effort,phase,elapsed_ms,w,color);
    let pct = clamp_pct(j::int(metrics,"ctx_tokens"),j::int(metrics,"ctx_window"));
    let mut right = metric_row(metrics,pct,0,w,color);
    let spare = w - tui::width_of(left.clone()) - tui::width_of(right.clone());
    if spare > 0 && longest + tui::width_of(right.clone()) < w { return format!("{}{}{}",left,meter_fill_text(spare,pct,true,color),right); }
    if tui::width_of(right.clone()) > w { right = metric_row(metrics,pct,1,w,color); }
    if tui::width_of(right.clone()) > w { right = metric_row(metrics,pct,2,w,color); }
    let room = w - tui::width_of(right.clone());
    if room < 0 { return left; }
    let lead = if room >= 4 { meter_fill_text(room,pct,true,color) } else { "" };
    format!("{}\n{}{}",left,lead,right)
}

// ---- 8. Slash command catalog, live menu & Tab completion ----

fn slash_catalog() -> Json {
    j::parse_json("[[\"/help\",\"show commands and keys\"],[\"/new\",\"start a new session\"],[\"/resume\",\"resume a saved session: /resume [id]\"],[\"/model\",\"select or switch model: /model [filter | provider/model]\"],[\"/thinking\",\"set thinking effort: /thinking [off|minimal|low|medium|high|xhigh|max]\"],[\"/session\",\"show session info, usage and transcript path\"],[\"/context\",\"context, cache, account and transcript path\"],[\"/compact\",\"deterministic compaction now (no model call)\"],[\"/copy\",\"copy the last assistant reply to the clipboard\"],[\"/continue\",\"go on with the most recent other session\"],[\"/export\",\"export the conversation to Markdown\"],[\"/reload\",\"load the installed Gauss in this terminal\"],[\"/login\",\"sign in for the active provider\"],[\"/update\",\"check for a newer Gauss release\"],[\"/clear\",\"clear the current conversation\"],[\"/quit\",\"exit\"]]")
}

fn thinking_levels() -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    v.push("off");
    v.push("minimal");
    v.push("low");
    v.push("medium");
    v.push("high");
    v.push("xhigh");
    v.push("max");
    v
}

fn cached_menu_models(cfg: &Json) -> Json {
    let now = std::time::unix_ms();
    let key = format!("{}|{}|{}", j::text(cfg, "provider"), j::text(cfg, "model"), j::text(cfg, "effort"));
    if cfg.get("_menu_models").is_array()
        && j::text(cfg, "_menu_models_key") == key
        && now - j::int(cfg, "_menu_models_ts") < 2000
    {
        return j::field(cfg, "_menu_models");
    }
    let list = models::discover(cfg);
    cfg.set("_menu_models", j::copy(&list));
    j::put(cfg, "_menu_models_key", key);
    cfg.set("_menu_models_ts", j::num(now));
    list
}

fn invalidate_menu_models(cfg: &Json) {
    cfg.remove("_menu_models");
    cfg.remove("_menu_models_ts");
    cfg.remove("_menu_models_key");
}

pub fn slash_complete(buf: String) -> String {
    slash_complete_with_models(buf, &j::arr())
}

pub fn slash_complete_with_models(buf: String, list: &Json) -> String {
    if !buf.starts_with("/") { return buf; }
    if !buf.contains(" ") && buf.len() > 1 && buf.slice(1, buf.len()).contains("/") { return buf; }
    if buf.starts_with("/model ") {
        let arg = buf.slice(7, buf.len()).trim_c();
        let matches = models::filter_models(list, arg);
        if matches.len() > 0 {
            let top = j::item(&matches, 0);
            return format!("/model {}/{}", j::text(&top, "provider"), j::text(&top, "model"));
        }
        return buf;
    }
    if buf.starts_with("/thinking ") {
        let arg = buf.slice(10, buf.len()).to_lower();
        let levels = thinking_levels();
        let mut i: usize = 0;
        while i < levels.len() {
            if levels[i].starts_with(arg.clone()) {
                return format!("/thinking {}", levels[i]);
            }
            i = i + 1;
        }
        return buf;
    }
    if buf.contains(" ") { return buf; }
    let want = buf.to_lower();
    let cmds = slash_catalog();
    let mut i: usize = 0;
    while i < cmds.len() {
        let pair = j::item(&cmds, i);
        let cmd = j::item(&pair, 0).as_str();
        if cmd.starts_with(want.clone()) { return cmd; }
        i = i + 1;
    }
    buf
}

pub fn slash_menu_rows(buf: String, current_effort: String, hint: String, width: i64, color: bool) -> Vec<String> {
    slash_menu_rows_with_models(buf, current_effort, hint, width, color, &j::arr())
}

pub fn slash_menu_rows_with_models(buf: String, current_effort: String, hint: String, width: i64, color: bool, list: &Json) -> Vec<String> {
    let mut rows: Vec<String> = Vec::new();
    let w = if width < 24 { 24 } else { width };
    let pad_s = if w >= 6 { "   " } else { " " };
    let pad_w = tui::width_of(pad_s);
    if buf.starts_with("/") && !buf.contains(" ") && buf.len() > 1 && buf.slice(1, buf.len()).contains("/") { return rows; }

    if buf.starts_with("/model ") {
        let arg = buf.slice(7, buf.len()).trim_c();
        let matches = models::filter_models(list, arg);
        let room = if w - pad_w > 12 { w - pad_w } else { 12 };
        if matches.len() == 0 {
            let msg = if list.len() == 0 {
                String::from("Enter to open model selector, or type <provider>/<model> [effort]")
            } else {
                String::from("No matching model · Enter to switch directly or clear filter")
            };
            rows.push(format!("{}{}", pad_s, p_style(tui::truncate(msg, room), "dim", false, color)));
            return rows;
        }
        let cap: usize = 6;
        let shown = if matches.len() > cap { cap } else { matches.len() };
        let mut m: usize = 0;
        while m < shown {
            let item = j::item(&matches, m);
            let route = format!("{} / {}", j::text(&item, "provider"), j::text(&item, "model"));
            let eff = j::text(&item, "effort");
            let lbl = j::text(&item, "label");
            let mut meta = String::new();
            if eff != "" { meta.push_str(eff); }
            if lbl != "" {
                if meta != "" { meta.push_str(" · "); }
                meta.push_str(lbl);
            }
            if j::truth(&item, "current") {
                if meta != "" { meta.push_str(" · "); }
                meta.push_str("current");
            } else {
                let src = j::text(&item, "source");
                if src != "" {
                    if meta != "" { meta.push_str(" · "); }
                    meta.push_str(src);
                }
            }
            let route_col = if room > 44 { 34 } else { room / 2 };
            let r_trunc = tui::truncate(route, route_col);
            let rw = tui::width_of(r_trunc.clone());
            let gap = if route_col + 2 > rw { route_col + 2 - rw } else { 2 };
            let meta_room = room - rw - gap;
            let row = if meta != "" && meta_room > 4 {
                format!(
                    "{}{}{}{}",
                    pad_s,
                    p_style(r_trunc, if m == 0 { "bright" } else { "muted" }, false, color),
                    rep(" ", gap),
                    p_style(tui::truncate(meta, meta_room), if j::truth(&item, "current") { "accent" } else { "dim" }, false, color)
                )
            } else {
                format!("{}{}", pad_s, p_style(tui::truncate(format!("{} / {}", j::text(&item, "provider"), j::text(&item, "model")), room), if m == 0 { "bright" } else { "muted" }, false, color))
            };
            rows.push(row);
            m = m + 1;
        }
        if matches.len() > shown {
            let more = format!("… {} more (Tab completes · Enter for selector)", matches.len() - shown);
            rows.push(format!("{}{}", pad_s, p_style(tui::truncate(more, room), "dim", false, color)));
        }
        return rows;
    }

    if buf.starts_with("/thinking ") {
        let arg = buf.slice(10, buf.len()).to_lower();
        let levels = thinking_levels();
        let mut shown: i64 = 0;
        let mut i: usize = 0;
        while i < levels.len() {
            if levels[i].starts_with(arg.clone()) {
                let tag = if levels[i] == current_effort { "current" } else { "" };
                let lbl = format!("{}{}", levels[i], rep(" ", if 12 > (levels[i].len() as i64) { 12 - (levels[i].len() as i64) } else { 1 }));
                let row = format!(
                    "{}{}{}",
                    pad_s,
                    p_style(lbl, if shown == 0 { "bright" } else { "muted" }, false, color),
                    p_style(tui::truncate(tag, w - pad_w - 12), "dim", false, color)
                );
                rows.push(row);
                shown = shown + 1;
            }
            i = i + 1;
        }
        return rows;
    }

    if !buf.starts_with("/") || buf.contains(" ") || buf.contains("\n") {
        if hint != "" {
            let text = if hint.starts_with("◆ ") { hint } else { format!("◆ {}", hint) };
            rows.push(format!("{}{}", pad_s, p_style(tui::truncate(text, w - pad_w), "dim", false, color)));
        }
        return rows;
    }

    let want = buf.to_lower();
    let cmds = slash_catalog();
    let mut matches: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < cmds.len() {
        let pair = j::item(&cmds, i);
        if j::item(&pair, 0).as_str().starts_with(want.clone()) {
            matches.push(i);
        }
        i = i + 1;
    }
    let cap: usize = 6;
    let shown = if matches.len() > cap { cap } else { matches.len() };
    let mut m: usize = 0;
    while m < shown {
        let pair = j::item(&cmds, matches[m]);
        let cmd = j::item(&pair, 0).as_str();
        let desc = j::item(&pair, 1).as_str();
        let cw = cmd.len() as i64;
        let padded = format!("{}{}", cmd, rep(" ", if 11 > cw { 11 - cw } else { 1 }));
        let desc_room = w - pad_w - 11;
        rows.push(format!(
            "{}{}{}",
            pad_s,
            p_style(padded, if m == 0 { "bright" } else { "muted" }, false, color),
            p_style(tui::truncate(desc, if desc_room > 0 { desc_room } else { 0 }), "dim", false, color)
        ));
        m = m + 1;
    }
    if matches.len() > shown {
        let more = format!("… {} more (type to filter or /help)", matches.len() - shown);
        rows.push(format!("{}{}", pad_s, p_style(tui::truncate(more, w - pad_w), "dim", false, color)));
    }
    rows
}

// ---- 9. Synchronized live bottom composer ----

// The transcript log contains semantic entries, never physical terminal rows.
// Resize reflows it at the new width. The header and live UI are not entries.
// Nothing in the log is drawn over, so a long row may wrap there; only very narrow panes, which the layouts do not fit, cut it.
fn entry_rows(entry: &Json, cols: i64, color: bool) -> String {
    let rows = entry_layout(entry,cols,color);
    if cols >= 60 { rows } else { tui::fit_rows(rows,cols) }
}

fn entry_layout(entry: &Json, cols: i64, color: bool) -> String {
    let kind = j::text(entry,"kind");
    let text = j::text(entry,"text");
    if kind == "user" { return format!("{}\n",user_band_text(text,cols,color)); }
    if kind == "note" { return format!("{}\n",note_text(text,j::text(entry,"tone"),cols,color)); }
    if kind == "burst" {
        let calls = j::field(entry, "calls");
        return burst_entry_rows(&calls, j::truth(entry, "expanded"), cols, color);
    }
    if kind == "tool" {
        let mut row = tool_burst_row(j::text(entry,"name"),text,j::truth(entry,"ok"),j::int(entry,"ms"),cols,color);
        let err = j::text(entry,"err");
        if !j::truth(entry,"ok") && err != "" {
            let sub = tui::truncate(clean_single(err), if cols > 10 { cols - 7 } else { 6 });
            row.push_str(format!("\n   {} {}", p_style("└", "dim", false, color), p_style(sub, "muted", false, color)));
        }
        return row;
    }
    markdown_themed_doc(text, cols, color)
}

fn terminal_height() -> i64 {
    let h = std::term::rows();
    if h < 1 || h > 4096 { 24 } else { h }
}

fn resized(cfg: &Json) -> bool {
    j::int(cfg,"draw_cols") != tui::term_width() || j::int(cfg,"draw_rows") != terminal_height()
}

pub fn mouse_enabled() -> bool {
    j::env("GAUSS_NO_MOUSE") != "1"
}

pub fn tui_mode_enter() -> String {
    if mouse_enabled() {
        String::from("\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1006h")
    } else {
        String::from("\x1b[?2004h\x1b[?1004h")
    }
}

pub fn tui_mode_exit() -> String {
    if mouse_enabled() {
        String::from("\x1b[?1006l\x1b[?1000l\x1b[?1004l\x1b[?2004l\x1b[?25h")
    } else {
        String::from("\x1b[?1004l\x1b[?2004l\x1b[?25h")
    }
}

fn pending_phys_rows(rows: String, cols: i64) -> i64 {
    if rows == "" { return 0; }
    let trimmed = if rows.ends_with("\n") { rows.slice(0, rows.len() - 1) } else { rows };
    phys_lines_of(trimmed, cols)
}

fn replay(cfg: &Json, cols: i64, _height: i64) -> String {
    // ED2 and even ED0 from home can push stale rows into tmux history.
    // Overwrite every row in place from home instead of pre-blanking the viewport.
    cfg.set("viewport_scroll_top", j::num(0));
    let mut out = format!("{}\x1b[3J\x1b[1;1H", tui_mode_enter());
    let color = tui::use_color();
    let mut body = format!("{}\n\n", header_row(cols, color));
    let log = j::field(cfg,"display_log");
    let mut i: usize = 0;
    while i < log.len() {
        let entry = j::item(&log,i);
        body.push_str(entry_rows(&entry,cols,color));
        body.push_str("\n");
        i = i + 1;
    }
    cfg.set("replay_phys", j::num(pending_phys_rows(body.clone(), cols)));
    out.push_str(overwrite_rows(body, 0, cols));
    out
}

// One layout for both idle and working frames. Always leave the cursor hidden
// during erasure and while committing output, including between two frames.
fn frame_start(cfg: &Json, cols: i64, height: i64) -> String {
    let mut out = String::from("\x1b[?2026h\x1b[?25l");
    let rows = j::int(cfg,"live_rows");
    let up = j::int(cfg,"cursor_row");
    cfg.set("replay_phys", j::num(-1));
    if j::int(cfg,"draw_cols") != cols || j::int(cfg,"draw_rows") != height {
        out.push_str(replay(cfg,cols,height));
        // The log it replays has the waiting rows already.
        j::put(cfg,"pending_rows","");
    } else if rows > 0 {
        if up > 0 { out.push_str(format!("\x1b[{}A",up)); }
        out.push_str("\r\x1b[2K");
        let mut i: i64 = 1;
        while i < rows { out.push_str("\x1b[B\x1b[2K"); i = i + 1; }
        out.push_str("\x1b[0J");
        if rows > 1 { out.push_str(format!("\x1b[{}A",rows - 1)); }
    }
    cfg.set("draw_cols",j::num(cols));
    cfg.set("draw_rows",j::num(height));
    cfg.set("live_rows",j::num(0));
    j::put(cfg,"live_frame","");
    out
}

// ---- One frame per update ----
// Rows for the log wait in `pending_rows` and go out in the same write as the composer below them,
// so the composer is never off the screen between two writes.

fn emit(cfg: &Json, frame: String) {
    let sink = j::field(cfg,"frame_sink");
    if sink.is_array() { sink.push(j::strval(frame)); cfg.set("frame_sink",sink); return; }
    std::io::eprint(frame);
}

fn hold_frame(cfg: &Json) { cfg.set("frame_hold",j::num(j::int(cfg,"frame_hold") + 1)); }

fn release_frame(cfg: &Json) {
    cfg.set("frame_hold",j::num(j::int(cfg,"frame_hold") - 1));
    present_rows(cfg);
}

fn queue_rows(cfg: &Json, rendered: String) {
    let mut rows = j::text(cfg,"pending_rows");
    rows.push_str(rendered);
    rows.push_str("\n");
    j::put(cfg,"pending_rows",rows);
}

fn flush_rows(cfg: &Json) {
    let height = terminal_height();
    let mut frame = frame_start(cfg,tui::term_width(),height);
    let rphys = j::int(cfg,"replay_phys");
    frame.push_str(j::text(cfg,"pending_rows").replace("\n","\r\n"));
    j::put(cfg,"pending_rows","");
    if rphys >= 0 && rphys < height { frame.push_str("\x1b[0J"); }
    cfg.set("replay_phys", j::num(-1));
    frame.push_str("\x1b[?2026l");
    emit(cfg,frame);
}

fn present_rows(cfg: &Json) {
    if j::int(cfg,"frame_hold") > 0 || j::text(cfg,"pending_rows") == "" { return; }
    let steer = j::field(cfg,"steer");
    if j::int(cfg,"live_rows") > 0 && j::truth(&steer,"raw") { render_composer_block(cfg,&steer,""); }
    else if j::int(cfg,"live_rows") > 0 && j::truth(cfg,"session_raw") {
        // An idle submission or slash command replaces the old input with an empty editor.
        render_composer_block(cfg,&j::obj(),"");
    } else { flush_rows(cfg); }
}

// Draws over the old rows instead of blanking them first. The cursor starts on the first old row and ends on the last new one.
// Counts physical wrapped rows accurately so wrapped log lines overwrite in place without pre-blanking.
fn overwrite_rows(block: String, old_rows: i64, cols: i64) -> String {
    let w_cols = if cols < 1 { 1 } else { cols };
    let lines = block.replace("\r\n","\n").split("\n");
    let mut out = String::new();
    let mut phys: i64 = 0;
    let mut i: usize = 0;
    while i < lines.len() {
        let line = lines[i].clone();
        if i > 0 { out.push_str("\r\n"); } else { out.push_str("\r"); }
        // A tab skips cells without writing them.
        let tab = line.contains("\t");
        if tab { out.push_str("\x1b[2K"); }
        out.push_str(line.clone());
        let lw = tui::visible_width_ansi(line);
        let p = if lw <= w_cols { 1 } else { (lw + w_cols - 1) / w_cols };
        phys = phys + p;
        let rem = if lw == 0 { 0 } else { lw % w_cols };
        // After a full row the cursor still stands on the last cell, and erasing would take that cell.
        if !tab && (lw == 0 || rem > 0) { out.push_str("\x1b[K"); }
        i = i + 1;
    }
    if phys < old_rows { out.push_str("\r\n\x1b[0J\x1b[1A"); }
    out
}

pub fn start_screen(cfg: &Json, reset: bool) {
    cfg.set("display_log",j::arr());
    cfg.set("ui",j::obj());
    cfg.set("live_rows",j::num(0));
    j::put(cfg,"live_frame","");
    j::put(cfg,"pending_rows","");
    cfg.set("active_tools",j::arr());
    cfg.set("burst_calls",j::arr());
    j::put(cfg,"live_stream","");
    cfg.set("stream_fence",j::flag(false));
    cfg.set("stream_log_idx",j::num(-1));
    cfg.set("streamed_any",j::flag(false));
    cfg.set("todo_expanded",j::flag(false));
    cfg.set("live_burst_expanded",j::flag(false));
    cfg.set("unfocused",j::flag(false));
    cfg.set("viewport_scroll_top",j::num(0));
    cfg.set("log_rev",j::num(0));
    j::put(cfg,"phase","ready");
    if reset { cfg.set("draw_cols",j::num(0)); return; }
    let cols = tui::term_width();
    cfg.set("draw_cols",j::num(cols));
    cfg.set("draw_rows",j::num(terminal_height()));
    emit(cfg,format!("{}\x1b[?2026h\x1b[?25l{}\r\n\r\n\x1b[?2026l",tui_mode_enter(),header_row(cols,tui::use_color())));
}

// ---- 9b. The screen of a saved conversation ----
// A resumed conversation looks as it did. Beside the transcript lies a small copy of the display log, for the screen only: the
// model never reads it. Without one, or for messages that came after it, the rows are made from the transcript itself.

const SCREEN_ENTRIES: usize = 600;
const SCREEN_BYTES: usize = 524288;
const SCREEN_CALLS: usize = 400;

fn screen_file(session: String) -> String { if session == "" { session } else { format!("{}.screen.json",session) } }

// Names one message, so that the copy knows which part of the transcript it shows.
fn message_mark(msg: &Json) -> String {
    let raw = j::dump(msg);
    let b = raw.as_bytes();
    let mut sum: i64 = 7;
    let mut i: usize = 0;
    while i < b.len() { sum = (sum * 131 + (b[i] as i64)) % 1000000007; i = i + 1; }
    format!("{}-{}",raw.len(),sum)
}

// Only what the log draws, each part cut to a size a screen can use. An entry of another kind comes back empty.
fn screen_entry(entry: &Json) -> Json {
    let out = j::obj();
    let kind = j::text(entry,"kind");
    let text = j::text(entry,"text");
    if kind == "burst" {
        let calls = j::field(entry,"calls");
        if !calls.is_array() || calls.len() == 0 { return out; }
        let kept = j::arr();
        let mut i: usize = if calls.len() > SCREEN_CALLS { calls.len() - SCREEN_CALLS } else { 0 };
        while i < calls.len() {
            let c = j::item(&calls,i);
            let row = shown_call("",j::text(&c,"name"),j::text(&c,"summary"),true,j::truth(&c,"ok"),j::int(&c,"ms"),j::text(&c,"err"));
            if c.has("commandHash") { j::put(&row,"commandHash",store::preview(j::text(&c,"commandHash"),48)); }
            kept.push(row);
            i = i + 1;
        }
        out.set("calls",kept);
        out.set("expanded",j::flag(j::truth(entry,"expanded")));
    } else if kind == "tool" {
        j::put(&out,"name",j::text(entry,"name"));
        out.set("ok",j::flag(j::truth(entry,"ok")));
        out.set("ms",j::num(j::int(entry,"ms")));
        j::put(&out,"err",store::preview(j::text(entry,"err"),400));
    } else if kind == "note" { j::put(&out,"tone",j::text(entry,"tone")); }
    else if (kind != "user" && kind != "assistant") || text == "" { return out; }
    if kind != "burst" { j::put(&out,"text",store::preview(text,SCREEN_BYTES / 4)); }
    j::put(&out,"kind",kind);
    out
}

fn shown_call(id: String, name: String, summary: String, done: bool, ok: bool, ms: i64, err: String) -> Json {
    let c = j::obj();
    if id != "" { j::put(&c,"id",id); }
    j::put(&c,"name",store::preview(name,100));
    j::put(&c,"summary",store::preview(summary,400));
    c.set("done",j::flag(done));
    c.set("ok",j::flag(ok));
    c.set("ms",j::num(ms));
    j::put(&c,"err",store::preview(err,400));
    c
}

// The newest entries that fit. Each start shows hints such as the update notice again, so of equal ones the last stays.
fn newest_entries(log: &Json) -> Json {
    let back = j::arr();
    let hints = j::obj();
    let mut bytes: usize = 0;
    let mut cut = false;
    let mut i = log.len();
    while i > 0 && !cut {
        i = i - 1;
        let entry = screen_entry(&j::item(log,i));
        if !entry.has("kind") { continue; }
        if j::text(&entry,"kind") == "note" && j::text(&entry,"tone") == "muted" {
            let said = j::text(&entry,"text");
            if hints.has(said.clone()) { continue; }
            hints.set(said,j::flag(true));
        }
        bytes = bytes + j::dump(&entry).len();
        if bytes > SCREEN_BYTES || back.len() >= SCREEN_ENTRIES { cut = true; } else { back.push(entry); }
    }
    let entries = j::arr();
    i = back.len();
    while i > 0 { i = i - 1; entries.push(j::item(&back,i)); }
    let out = j::obj();
    out.set("entries",entries);
    out.set("cut",j::flag(cut));
    out
}

// Empty when there is no such copy, or the file is something else.
fn read_screen(path: String) -> Json {
    if path == "" || !std::fs::is_file(path.clone()) || std::fs::file_size(path.clone()) > 4194304 { return j::obj(); }
    let raw = std::fs::read_to_string(path);
    if raw.is_err() { return j::obj(); }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return j::obj(); }
    let snap: Json = parsed.unwrap();
    if snap.is_object() && j::text(&snap,"kind") == "gauss-screen" && snap.get("entries").is_array() { snap } else { j::obj() }
}

// The messages of a saved conversation; not an array when the file cannot be read as one.
fn saved_messages(path: String) -> Json {
    let raw = std::fs::read_to_string(path);
    if raw.is_err() { return j::obj(); }
    let parsed = std::json::parse(raw.unwrap());
    if parsed.is_err() { return j::obj(); }
    let root: Json = parsed.unwrap();
    if root.is_object() { j::field(&root,"messages") } else { j::obj() }
}

/// Keeps what the log shows, beside the transcript and only for its owner. Call it when a turn has ended and when Gauss ends.
/// A copy that cannot be written costs looks only: the transcript still has the conversation.
pub fn save_screen(cfg: &Json) {
    let session = j::text(cfg,"session");
    // After another Gauss went on with the conversation, this screen no longer shows all of it.
    if !j::truth(cfg,"tui") || j::truth(cfg,"no-persist") || session == "" || store::changed_by_another(cfg) { return; }
    let path = screen_file(session.clone());
    if std::fs::exists(path.clone()) && !read_screen(path.clone()).has("kind") { return; }
    let msgs = saved_messages(session);
    if !msgs.is_array() { return; }
    // Nothing of a cleared conversation stays behind.
    if msgs.len() == 0 { let _ = std::fs::remove_file(path); return; }
    let snap = newest_entries(&j::field(cfg,"display_log"));
    j::put(&snap,"kind","gauss-screen");
    j::put(&snap,"mark",message_mark(&j::item(&msgs,msgs.len() - 1)));
    j::put(&snap,"phase",j::text(cfg,"phase"));
    snap.set("elapsed",j::num(j::int(cfg,"elapsed")));
    snap.set("todo_expanded",j::flag(j::truth(cfg,"todo_expanded")));
    snap.set("usap_expanded",j::flag(j::truth(cfg,"usap_expanded")));
    let _ = store::replace_private(path,j::dump(&snap));
}

// How many messages the copy shows. The search starts at the end, because compaction takes messages out before it.
fn messages_shown(snap: &Json, msgs: &Json) -> usize {
    let mark = j::text(snap,"mark");
    let mut i = if mark == "" { 0 } else { msgs.len() };
    while i > 0 && message_mark(&j::item(msgs,i - 1)) != mark { i = i - 1; }
    i
}

fn push_said(out: &Json, said: String) {
    if said.trim_c() == "" { return; }
    let entry = j::obj();
    j::put(&entry,"kind","assistant");
    j::put(&entry,"text",said);
    out.push(entry);
}

fn push_burst(out: &Json, calls: &Json) {
    if calls.len() == 0 { return; }
    let done = j::arr();
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls,i);
        if !j::truth(&c,"done") {
            c.set("done",j::flag(true));
            c.set("ok",j::flag(false));
            j::put(&c,"err","no result");
        }
        done.push(c);
        i = i + 1;
    }
    let entry = j::obj();
    j::put(&entry,"kind","burst");
    entry.set("calls",done);
    entry.set("expanded",j::flag(false));
    out.push(entry);
}

// The calls with the result of one of them filled in.
fn with_result(calls: &Json, msg: &Json) -> Json {
    let out = j::arr();
    let mut found = false;
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls,i);
        if !found && !j::truth(&c,"done") && j::text(&c,"id") == j::text(msg,"tool_use_id") {
            let failed = j::truth(msg,"is_error");
            c.set("done",j::flag(true));
            c.set("ok",j::flag(!failed));
            if failed { j::put(&c,"err",step_failure(j::plain(&j::blocks(msg)),120)); }
            found = true;
        }
        out.push(c);
        i = i + 1;
    }
    out
}

fn logged_call(name: String, did: String, result: String) -> Json {
    let mut failed = result.starts_with("Not run: ") || result.starts_with("no result: ");
    let lines = result.split("\n");
    let mut i: usize = 0;
    while name == "bash" && i < lines.len() {
        if lines[i].starts_with("[exit ") { failed = lines[i] != "[exit 0]"; }
        i = i + 1;
    }
    let summary = if name == "bash" { tui::summarize_shell_cmd(did,80) } else { did };
    shown_call("",name,summary,true,!failed,0,if failed { step_failure(result,120) } else { String::new() })
}

// A claude-code or agy run keeps its calls as text, see agy::work_line: "- name: what", "  => result", further lines indented.
fn logged_calls(log: String) -> Json {
    let out = j::arr();
    let lines = log.split("\n");
    let mut name = String::new();
    let mut did = String::new();
    let mut result = String::new();
    let mut in_result = false;
    let mut i: usize = 0;
    while i < lines.len() {
        let line = lines[i].clone();
        i = i + 1;
        let colon = line.find(": ");
        if line.starts_with("- ") && colon > 2 {
            if name != "" { out.push(logged_call(name,did,result)); }
            name = line.slice(2,colon as usize);
            did = line.slice((colon as usize) + 2,line.len());
            result = "";
            in_result = false;
        } else if name != "" && !in_result && line.starts_with("  => ") {
            result = line.slice(5,line.len());
            in_result = true;
        } else if name != "" && in_result { result.push_str(format!("\n{}",line.trim_c())); }
        else if name != "" { did.push_str(format!("\n{}",line.trim_c())); }
    }
    if name != "" { out.push(logged_call(name,did,result)); }
    out
}

fn typed_text(msg: &Json) -> String {
    let blocks = j::blocks(msg);
    let mut out = String::new();
    let mut i: usize = 0;
    while i < blocks.len() {
        let b = j::item(&blocks,i);
        if j::text(&b,"type") == "text" { out.push_str(j::text(&b,"text")); }
        i = i + 1;
    }
    out
}

// The rows of a conversation from one message on. What Gauss itself told the model, progress notes and thoughts were never on
// screen, so they are left out here too.
fn conversation_entries(msgs: &Json, from: usize) -> Json {
    let out = j::arr();
    let mut calls = j::arr();
    let mut said = String::new();
    let mut goes_on = false;
    let mut i = from;
    while i < msgs.len() {
        let msg = j::item(msgs,i);
        i = i + 1;
        let role = j::text(&msg,"role");
        if role == "tool" { calls = with_result(&calls,&msg); continue; }
        if role != "user" && role != "assistant" { continue; }
        let text = typed_text(&msg);
        let mut ran = j::arr();
        if role == "user" {
            if text.starts_with("[output limit]") { goes_on = true; continue; }
            if store::reminder(text.clone()) { continue; }
            if j::truth(&msg,"interrupted") {
                if !text.starts_with("[interrupted turn]") { continue; }
                ran = logged_calls(text.clone());
            }
        } else { ran = logged_calls(j::text(&msg,"steps")); }
        if role == "assistant" && goes_on && calls.len() == 0 && ran.len() == 0 { said.push_str(text); }
        else if role == "user" || ran.len() > 0 || text.trim_c() != "" {
            push_said(&out,said);
            push_burst(&out,&calls);
            push_burst(&out,&ran);
            said = "";
            calls = j::arr();
            if role == "assistant" { said = text; }
            else if !j::truth(&msg,"interrupted") {
                let entry = j::obj();
                j::put(&entry,"kind","user");
                j::put(&entry,"text",images::labelled(text.trim_c()));
                out.push(entry);
            }
        }
        goes_on = false;
        let blocks = j::blocks(&msg);
        let mut n: usize = 0;
        while role == "assistant" && n < blocks.len() {
            let b = j::item(&blocks,n);
            n = n + 1;
            if j::text(&b,"type") != "tool_use" { continue; }
            push_said(&out,said);
            said = "";
            let name = j::text(&b,"name");
            let args = j::field(&b,"input");
            let row = shown_call(j::text(&b,"id"),name.clone(),tools::tool_summary(name,&args),false,false,0,"");
            identify_command(&row,&args);
            calls.push(row);
        }
    }
    push_said(&out,said);
    push_burst(&out,&calls);
    out
}

/// Starts the screen with the saved conversation on it, instead of `start_screen`. It is printed below what the terminal shows;
/// with "redraw" set in cfg the next frame clears the screen first and draws it there.
pub fn restore_screen(cfg: &Json, root: &Json) {
    let redraw = j::truth(cfg,"redraw");
    cfg.set("redraw",j::flag(false));
    let msgs = j::field(root,"messages");
    let snap = read_screen(screen_file(j::text(cfg,"session")));
    let shown = messages_shown(&snap,&msgs);
    let all = if shown > 0 { j::field(&snap,"entries") } else { j::arr() };
    let later = conversation_entries(&msgs,shown);
    let mut i: usize = 0;
    while i < later.len() { all.push(j::item(&later,i)); i = i + 1; }
    let kept = newest_entries(&all);
    let mut log = j::field(&kept,"entries");
    if j::truth(&kept,"cut") || (shown > 0 && j::truth(&snap,"cut")) {
        let note = j::parse_json("{\"kind\":\"note\",\"tone\":\"muted\",\"text\":\"Earlier messages are not shown.\"}");
        let rest = log;
        log = j::single(note);
        i = 0;
        while i < rest.len() { log.push(j::item(&rest,i)); i = i + 1; }
    }
    let rev = j::int(cfg,"log_rev");
    start_screen(cfg,redraw);
    cfg.set("display_log",log.clone());
    cfg.set("log_rev",j::num(rev + 1));
    cfg.remove("hit_cache");
    cfg.set("ui",store::saved_usage(root));
    cfg.set("live_todos",j::field(root,"todos"));
    cfg.set("todo_expanded",j::flag(shown > 0 && j::truth(&snap,"todo_expanded")));
    cfg.set("usap_expanded",j::flag(shown > 0 && j::truth(&snap,"usap_expanded")));
    cfg.set("elapsed",j::num(0));
    let phase = j::text(&snap,"phase");
    if shown > 0 && shown == msgs.len() && (phase == "complete" || phase == "stopped" || phase == "error") {
        j::put(cfg,"phase",phase);
        cfg.set("elapsed",j::num(j::int(&snap,"elapsed")));
    }
    if redraw || log.len() == 0 { return; }
    let cols = tui::term_width();
    let color = tui::use_color();
    let mut rows = String::new();
    i = 0;
    while i < log.len() {
        if i > 0 { rows.push_str("\n"); }
        rows.push_str(entry_rows(&j::item(&log,i),cols,color));
        i = i + 1;
    }
    queue_rows(cfg,rows);
    present_rows(cfg);
}

// Takes up a saved conversation in this Gauss. The model gets its messages with the next turn; nothing is sent now.
fn open_session(cfg: &Json, root: &Json, target: String) {
    if !saved_messages(target.clone()).is_array() {
        render_note(cfg,format!("Cannot read {}",target),"warning");
        return;
    }
    let persist = !j::truth(cfg, "no-persist");
    let loaded = if persist {
        save_screen(cfg);
        if !config::export_session(target.clone(),true) {
            render_note(cfg,format!("Cannot lock {}",target),"warning");
            return;
        }
        j::put(cfg, "session", target.clone());
        cfg.remove("readonly_session");
        store::note_saved(cfg);
        let doc = store::load(target.clone());
        usap::use_session(cfg);
        doc
    } else {
        j::put(cfg, "session", "");
        j::put(cfg, "readonly_session", target.clone());
        let _ = config::export_session("",false);
        store::load_readonly(target)
    };
    root.set("messages", j::field(&loaded, "messages"));
    root.set("todos", j::field(&loaded, "todos"));
    root.set("turn", j::num(j::int(&loaded, "turn")));
    root.set("usage",j::field(&loaded,"usage"));
    root.set("sessionUsage",j::field(&loaded,"sessionUsage"));
    root.set("codexCacheKey",j::field(&loaded,"codexCacheKey"));
    let kept = if persist { agent::recover(cfg, root) } else { -1 };
    ui_transcript::start_over(cfg, &j::field(root, "messages"));
    cfg.set("redraw",j::flag(true));
    restore_screen(cfg,root);
    if persist { store::write_meta(cfg, root, "idle"); }
    if j::field(cfg,"display_log").len() == 0 { render_note(cfg,"This conversation has no messages yet.","muted"); }
    if kept >= 0 { render_note(cfg, agent::recovered_note(kept), "warning"); }
}

// The newest saved conversation other than this one, or "".
fn previous_session(cfg: &Json) -> String {
    let ids = if j::truth(cfg, "no-persist") { config::list_session_ids_readonly(200) } else { config::list_session_ids(200) };
    let current = if j::text(cfg, "session") != "" { config::canon_path(j::text(cfg, "session")) }
        else if j::text(cfg, "readonly_session") != "" { config::canon_path(j::text(cfg, "readonly_session")) }
        else { String::new() };
    let mut i: usize = 0;
    while i < ids.len() {
        let path = config::resolve_session_path(ids[i].clone());
        i = i + 1;
        if path == "" || (current != "" && config::canon_path(path.clone()) == current) { continue; }
        let msgs = saved_messages(path.clone());
        if msgs.is_array() && msgs.len() > 0 { return path; }
    }
    ""
}

pub fn end_screen(cfg: &Json) {
    if !j::truth(cfg,"tui") { return; }
    hold_frame(cfg);
    finish_burst(cfg);
    if stream_pending(cfg) {
        flush_stream_partial(cfg, true);
    }
    clear_working_banner(cfg);
    release_frame(cfg);
    emit(cfg,tui_mode_exit());
}

pub fn render_user(cfg: &Json, text: String) {
    finish_burst(cfg);
    render_user_band(cfg, images::labelled(text));
}

fn commit_raw_row(cfg: &Json, rendered: String) {
    if j::truth(cfg,"tui") { queue_rows(cfg,rendered); }
}

fn append_stream_log_line(cfg: &Json, line: String) {
    let log = j::field(cfg,"display_log");
    let idx = j::int(cfg,"stream_log_idx");
    if idx >= 0 && (idx as usize) < log.len() {
        let entry = j::item(&log, idx as usize);
        let mut t = j::text(&entry, "text");
        if t != "" { t.push_str("\n"); }
        t.push_str(line);
        j::put(&entry, "text", t);
        let next = j::arr();
        let mut i: usize = 0;
        while i < log.len() {
            if (i as i64) == idx { next.push(entry.clone()); } else { next.push(j::item(&log, i)); }
            i = i + 1;
        }
        cfg.set("display_log", next);
        cfg.set("log_rev", j::num(j::int(cfg, "log_rev") + 1));
    } else {
        let entry = j::obj();
        j::put(&entry, "kind", "assistant");
        j::put(&entry, "text", line);
        let new_idx = log.len() as i64;
        log.push(entry);
        cfg.set("display_log", log);
        cfg.set("stream_log_idx", j::num(new_idx));
        cfg.set("log_rev", j::num(j::int(cfg, "log_rev") + 1));
    }
}

fn has_running_burst_call(calls: &Json) -> bool {
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(calls, i);
        if !j::truth(&c, "done") { return true; }
        i = i + 1;
    }
    false
}

pub fn finish_burst(cfg: &Json) {
    if !j::truth(cfg,"tui") { return; }
    if !cfg.get("burst_calls").is_array() { return; }
    let calls = j::field(cfg,"burst_calls");
    if calls.len() == 0 { return; }
    let done_calls = j::arr();
    let running_calls = j::arr();
    let mut i: usize = 0;
    while i < calls.len() {
        let c = j::item(&calls, i);
        if j::truth(&c, "done") { done_calls.push(c); } else { running_calls.push(c); }
        i = i + 1;
    }
    let was_expanded = j::truth(cfg, "live_burst_expanded");
    let no_running = running_calls.len() == 0;
    cfg.set("burst_calls", running_calls);
    if no_running { cfg.set("live_burst_expanded", j::flag(false)); }
    if done_calls.len() == 0 { return; }
    let entry = j::obj();
    j::put(&entry, "kind", "burst");
    entry.set("calls", done_calls);
    entry.set("expanded", j::flag(was_expanded));
    commit(cfg, entry);
}

fn finish_burst_if_idle(cfg: &Json) {
    if !j::truth(cfg,"tui") || !cfg.get("burst_calls").is_array() { return; }
    let calls = j::field(cfg,"burst_calls");
    if calls.len() == 0 || has_running_burst_call(&calls) { return; }
    finish_burst(cfg);
}

fn flush_stream_table(cfg: &Json, cols: i64, color: bool, fence: bool) {
    if !cfg.get("stream_table").is_array() { return; }
    let tbl = j::field(cfg, "stream_table");
    if tbl.len() == 0 { return; }
    if tui::is_valid_table(&tbl) {
        let rendered = markdown_themed_table(&tbl, cols, color);
        let rlines = rendered.split("\n");
        let mut ri: usize = 0;
        while ri < rlines.len() {
            commit_raw_row(cfg, rlines[ri].clone());
            ri = ri + 1;
        }
        let mut ti: usize = 0;
        while ti < tbl.len() {
            append_stream_log_line(cfg, j::item(&tbl, ti).as_str());
            ti = ti + 1;
        }
    } else {
        let mut ti: usize = 0;
        while ti < tbl.len() {
            let raw_line = j::item(&tbl, ti).as_str();
            let rendered = markdown_themed_line(raw_line.clone(), cols, fence, color);
            commit_raw_row(cfg, rendered);
            append_stream_log_line(cfg, raw_line);
            ti = ti + 1;
        }
    }
    cfg.set("stream_table", j::arr());
}

fn drain_stream_lines(cfg: &Json, raw: String) -> String {
    let mut pending = raw;
    let cols = tui::term_width();
    let color = tui::use_color();
    let mut fence = j::truth(cfg,"stream_fence");
    while pending.contains("\n") {
        let nl = pending.find("\n");
        if nl < 0 { break; }
        let idx = nl as usize;
        let line = pending.slice(0, idx);
        pending = pending.slice(idx + 1, pending.len());

        let tbl = if cfg.get("stream_table").is_array() { j::field(cfg, "stream_table") } else { j::arr() };
        if !fence && tui::is_table_candidate(line.clone()) {
            if tbl.len() == 0 {
                let next_tbl = j::arr();
                next_tbl.push(j::strval(line));
                cfg.set("stream_table", next_tbl);
            } else if tbl.len() == 1 {
                if tui::parse_table_aligns(line.clone()).len() >= 2 {
                    tbl.push(j::strval(line));
                    cfg.set("stream_table", tbl);
                } else {
                    flush_stream_table(cfg, cols, color, fence);
                    let next_tbl = j::arr();
                    next_tbl.push(j::strval(line));
                    cfg.set("stream_table", next_tbl);
                }
            } else {
                tbl.push(j::strval(line));
                cfg.set("stream_table", tbl);
            }
        } else {
            if tbl.len() > 0 { flush_stream_table(cfg, cols, color, fence); }
            let cur_idx = if cfg.has("stream_log_idx") { j::int(cfg,"stream_log_idx") } else { -1 };
            if !fence && cur_idx < 0 && line.trim_c() == "" { continue; }
            let rendered = markdown_themed_line(line.clone(), cols, fence, color);
            if tui::is_fence_line(line.clone()) { fence = !fence; }
            commit_raw_row(cfg, rendered);
            append_stream_log_line(cfg, line);
        }
    }
    cfg.set("stream_fence", j::flag(fence));
    pending
}

const STREAM_FRAME_MS: i64 = 25;

pub fn stream_chunk(cfg: &Json, chunk: String) {
    if !j::truth(cfg,"tui") || chunk == "" { return; }
    hold_frame(cfg);
    finish_burst_if_idle(cfg);
    let mut pending = j::text(cfg,"live_stream");
    pending.push_str(chunk.replace("\r\n","\n").replace("\r","\n"));
    let rem = drain_stream_lines(cfg, pending);
    j::put(cfg,"live_stream",rem);
    cfg.set("streamed_any",j::flag(true));
    j::put(cfg,"phase","responding");
    cfg.set("dirty",j::flag(true));
    poll_steering(cfg);
    let steer = j::field(cfg,"steer");
    if j::truth(&steer,"raw") && j::int(cfg,"live_rows") > 0 {
        // Coalesced frames stay held in pending_rows/dirty until the next pace window or turn boundary.
        cfg.set("frame_hold",j::num(j::int(cfg,"frame_hold") - 1));
    } else {
        release_frame(cfg);
    }
}

fn stream_pending(cfg: &Json) -> bool {
    (cfg.has("stream_log_idx") && j::int(cfg,"stream_log_idx") >= 0)
        || j::text(cfg,"live_stream") != "" || j::field(cfg,"stream_table").len() > 0
}

pub fn clear_live_stream(cfg: &Json) {
    j::put(cfg,"live_stream","");
    cfg.set("stream_fence",j::flag(false));
    cfg.set("stream_log_idx",j::num(-1));
    cfg.set("stream_table",j::arr());
}

pub fn tool_start(cfg: &Json, id: String, name: String, summary: String, args: &Json) {
    if !j::truth(cfg,"tui") { return; }
    hold_frame(cfg);
    if stream_pending(cfg) {
        flush_stream_partial(cfg, false);
    }
    let calls = if cfg.get("burst_calls").is_array() { j::field(cfg,"burst_calls") } else { j::arr() };
    let item = j::obj();
    j::put(&item,"id",id);
    j::put(&item,"name",name);
    identify_command(&item,args);
    j::put(&item,"summary",clean_single(summary));
    item.set("started",j::num(std::time::unix_ms()));
    item.set("done",j::flag(false));
    item.set("ok",j::flag(true));
    item.set("ms",j::num(0));
    j::put(&item,"err","");
    calls.push(item);
    cfg.set("burst_calls",calls);
    j::put(cfg,"phase","running");
    cfg.set("dirty",j::flag(true));
    poll_steering(cfg);
    release_frame(cfg);
}

pub fn tool_end(cfg: &Json, id: String, name: String, summary: String, ok: bool, elapsed_ms: i64, err_line: String) {
    if !j::truth(cfg,"tui") { return; }
    let calls = if cfg.get("burst_calls").is_array() { j::field(cfg,"burst_calls") } else { j::arr() };
    let next = j::arr();
    let mut found = false;
    let mut running: i64 = 0;
    let mut i: usize = 0;
    while i < calls.len() {
        let item = j::item(&calls,i);
        if !found && !j::truth(&item,"done") && (j::text(&item,"id") == id || id == "") {
            item.set("done",j::flag(true));
            item.set("ok",j::flag(ok));
            item.set("ms",j::num(elapsed_ms));
            j::put(&item,"err",clean_single(err_line.clone()));
            if summary != "" { j::put(&item,"summary",clean_single(summary.clone())); }
            found = true;
        }
        if !j::truth(&item,"done") { running = running + 1; }
        next.push(item);
        i = i + 1;
    }
    if !found {
        let item = j::obj();
        j::put(&item,"id",id);
        j::put(&item,"name",name);
        j::put(&item,"summary",clean_single(summary));
        item.set("started",j::num(std::time::unix_ms()));
        item.set("done",j::flag(true));
        item.set("ok",j::flag(ok));
        item.set("ms",j::num(elapsed_ms));
        j::put(&item,"err",clean_single(err_line));
        next.push(item);
    }
    cfg.set("burst_calls",next);
    if running == 0 { j::put(cfg,"phase","thinking"); }
    cfg.set("dirty",j::flag(true));
    poll_steering(cfg);
}

pub fn clear_active_tools(cfg: &Json) {
    hold_frame(cfg);
    finish_burst(cfg);
    cfg.set("active_tools",j::arr());
    cfg.set("burst_calls",j::arr());
    release_frame(cfg);
}

pub fn sync_live_usage(cfg: &Json, base_ui: &Json, step: &Json) {
    if !j::truth(cfg,"tui") { return; }
    let ui = j::copy(base_ui);
    let inp = j::int(&ui,"input") + j::int(step,"input");
    let out_tok = j::int(&ui,"output") + j::int(step,"output");
    let cr = j::int(&ui,"cacheRead") + j::int(step,"cacheRead");
    let cw = j::int(&ui,"cacheWrite") + j::int(step,"cacheWrite");
    ui.set("input",j::num(inp));
    ui.set("output",j::num(out_tok));
    ui.set("cacheRead",j::num(cr));
    ui.set("cacheWrite",j::num(cw));
    let ctx = j::int(step,"contextTokens");
    if ctx > 0 { ui.set("contextTokens",j::num(ctx)); }
    let win = j::int(step,"contextWindow");
    if win > 0 { ui.set("contextWindow",j::num(win)); }
    let step_usd = j::decimal(step,"costUsd");
    if step_usd > 0.0 {
        ui.set("costUsd",std::Json::float(j::decimal(&ui,"costUsd") + step_usd));
    }
    cfg.set("ui",ui);
    cfg.set("dirty",j::flag(true));
}

fn commit(cfg: &Json, entry: Json) {
    if !j::truth(cfg,"tui") { return; }
    queue_rows(cfg,entry_rows(&entry,tui::term_width(),tui::use_color()));
    let log = j::field(cfg,"display_log");
    log.push(entry);
    cfg.set("display_log",log);
    cfg.set("log_rev", j::num(j::int(cfg, "log_rev") + 1));
    present_rows(cfg);
}

fn flush_stream_partial(cfg: &Json, add_gap: bool) {
    if !j::truth(cfg,"tui") { return; }
    hold_frame(cfg);
    let raw = j::text(cfg,"live_stream").replace("\r\n","\n").replace("\r","\n");
    let pending = drain_stream_lines(cfg, raw);
    let cols = tui::term_width();
    let color = tui::use_color();
    let fence = j::truth(cfg,"stream_fence");
    if pending != "" {
        let tbl = if cfg.get("stream_table").is_array() { j::field(cfg, "stream_table") } else { j::arr() };
        if !fence && ((tbl.len() >= 2 && tui::is_table_candidate(pending.clone())) || (tbl.len() == 1 && tui::parse_table_aligns(pending.clone()).len() >= 2)) {
            tbl.push(j::strval(pending));
            cfg.set("stream_table", tbl);
            flush_stream_table(cfg, cols, color, fence);
        } else {
            flush_stream_table(cfg, cols, color, fence);
            let rendered = markdown_themed_line(pending.clone(), cols, fence, color);
            commit_raw_row(cfg, rendered);
            append_stream_log_line(cfg, pending);
        }
        j::put(cfg,"live_stream","");
    } else {
        flush_stream_table(cfg, cols, color, fence);
    }
    if add_gap && cfg.has("stream_log_idx") && j::int(cfg,"stream_log_idx") >= 0 {
        commit_raw_row(cfg, String::new());
    }
    cfg.set("stream_fence",j::flag(false));
    cfg.set("stream_log_idx",j::num(-1));
    release_frame(cfg);
}

pub fn render_assistant(cfg: &Json, text: String) {
    if !j::truth(cfg,"tui") { return; }
    hold_frame(cfg);
    finish_burst(cfg);
    if j::truth(cfg,"streamed_any") || stream_pending(cfg) {
        flush_stream_partial(cfg, true);
        cfg.set("streamed_any",j::flag(false));
        release_frame(cfg);
        return;
    }
    j::put(cfg,"live_stream","");
    let entry = j::obj();
    j::put(&entry,"kind","assistant");
    j::put(&entry,"text",text);
    commit(cfg,entry);
    release_frame(cfg);
}

fn usage_metrics(cfg: &Json) -> Json {
    let m = j::obj();
    let ui = j::field(cfg,"ui");
    let mut win = j::int(&ui,"contextWindow");
    if win <= 0 { win = j::int(cfg,"context"); }
    let cr = j::int(&ui,"cacheRead");
    let cw = j::int(&ui,"cacheWrite");
    let prompt = j::int(&ui,"input") + cr + cw;
    let mut total = prompt + j::int(&ui,"output");
    if total == 0 { total = j::int(&ui,"occupancyFallback"); }
    let cached = if cr + cw > 0 { clamp_pct(cr,prompt) } else { -1 };
    m.set("ctx_tokens",j::num(j::int(&ui,"contextTokens")));
    m.set("ctx_window",j::num(win));
    m.set("total_tokens",j::num(total));
    m.set("cache_pct",j::num(cached));
    m.set("costUsd",j::field(&ui,"costUsd"));
    m
}

pub fn set_context(cfg: &Json, tokens: i64) {
    let ui = j::field(cfg,"ui");
    ui.set("contextTokens",j::num(tokens));
    cfg.set("ui",ui);
}

fn live_stream_rows(cfg: &Json, cols: i64, color: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if cfg.get("stream_table").is_array() {
        let tbl = j::field(cfg, "stream_table");
        if tui::is_valid_table(&tbl) {
            let rendered = markdown_themed_table(&tbl, cols, color);
            let lines = rendered.split("\n");
            let mut start: usize = 0;
            if lines.len() > 8 { start = lines.len() - 8; }
            let mut ti = start;
            while ti < lines.len() {
                out.push(lines[ti].clone());
                ti = ti + 1;
            }
        } else if tbl.len() == 1 {
            // A possible header waits for its separator before we commit it.
            let header = markdown_themed_line(j::item(&tbl,0).as_str(),cols,false,color);
            let lines = header.split("\n");
            let mut hi: usize = 0;
            while hi < lines.len() && hi < 3 { out.push(lines[hi].clone()); hi = hi + 1; }
        }
    }
    let raw = j::text(cfg,"live_stream");
    if raw == "" { return out; }
    let rendered = markdown_themed_line(raw, cols, j::truth(cfg,"stream_fence"), color);
    let lines = rendered.split("\n");
    let mut i: usize = 0;
    while i < lines.len() && i < 3 {
        out.push(lines[i].clone());
        i = i + 1;
    }
    out
}

fn active_tool_rows(cfg: &Json, cols: i64, height: i64, color: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if !cfg.get("burst_calls").is_array() { return out; }
    let calls = j::field(cfg,"burst_calls");
    if calls.len() == 0 { return out; }
    let now_ms = std::time::unix_ms();
    let w = if cols < 16 { 16 } else { cols };
    let live_expanded = j::truth(cfg, "live_burst_expanded");
    if live_expanded {
        let cnt = burst_counts(&calls);
        let running = j::int(&cnt, "running");
        let head_lbl = if running > 0 { "Working" } else { "Thinking" };
        let sum = burst_summary_parts(&cnt);
        let hint: String = if mouse_enabled() && w >= 60 { " · click or Ctrl+O to collapse" } else if w >= 50 { " · Ctrl+O to collapse" } else { "" };
        let used = 16 + tui::width_of(hint.clone());
        let room = if w > used + 4 { w - used } else { 4 };
        out.push(format!(
            " {} {} {}{} {}{}",
            p_style("▾", "accent", false, color),
            p_style("◆", "accent", true, color),
            p_style(head_lbl, "text", true, color),
            p_style(" ·", "dim", false, color),
            p_style(tui::truncate(sum, room), "muted", false, color),
            p_style(hint, "dim", false, color)
        ));
        let mut cap: usize = 12;
        if height > 12 {
            let hcap = (height - 10) as usize;
            if hcap < cap { cap = hcap; }
        } else {
            cap = 4;
        }
        let start_i = if calls.len() > cap { calls.len() - cap } else { 0 };
        if start_i > 0 {
            out.push(format!(
                "   {} {}",
                p_style("…", "dim", false, color),
                p_style(format!("{} earlier steps", start_i), "dim", false, color)
            ));
        }
        let mut i = start_i;
        while i < calls.len() {
            let item = j::item(&calls, i);
            if !j::truth(&item, "done") {
                let started = j::int(&item, "started");
                let dur = if started > 0 && now_ms >= started {
                    format!(" {}", fmt_elapsed_short(now_ms - started))
                } else { String::new() };
                let r_room = w - 16 - tui::width_of(dur.clone());
                let fit = tui::truncate(burst_call_label(&item), if r_room > 4 { r_room } else { 4 });
                out.push(format!(
                    "   {} {} {}{}{}",
                    p_style("└", "dim", false, color),
                    p_style("◆", "accent", true, color),
                    p_style("Running ", "text", false, color),
                    p_style(fit, "muted", false, color),
                    p_style(dur, "dim", false, color)
                ));
            } else {
                out.push(burst_expanded_call_row(&item, w, color));
            }
            i = i + 1;
        }
        return out;
    }
    if calls.len() == 1 {
        let item = j::item(&calls, 0);
        let lbl = burst_call_label(&item);
        if !j::truth(&item, "done") {
            let started = j::int(&item, "started");
            let dur = if started > 0 && now_ms >= started {
                format!(" {}", fmt_elapsed_short(now_ms - started))
            } else { String::new() };
            let room = w - 12 - tui::width_of(dur.clone());
            let fit = tui::truncate(lbl, if room > 4 { room } else { 4 });
            out.push(format!(
                " {} {}{}{}",
                p_style("◆", "accent", true, color),
                p_style("Running ", "text", false, color),
                p_style(fit, "muted", false, color),
                p_style(dur, "dim", false, color)
            ));
        } else if !j::truth(&item, "ok") {
            let room = w - 23;
            let fit = tui::truncate(lbl, if room > 4 { room } else { 4 });
            out.push(format!(
                " {} {}{} {} {}",
                p_style("◆", "accent", true, color),
                p_style("Thinking", "text", true, color),
                p_style(" ·", "dim", false, color),
                p_style("!", "error", true, color),
                p_style(format!("{} failed", fit), "muted", false, color)
            ));
            let err = clean_single(j::text(&item, "err"));
            if err != "" {
                out.push(format!("   {} {}", p_style("└", "dim", false, color), p_style(tui::truncate(err, if w > 10 { w - 7 } else { 6 }), "muted", false, color)));
            }
        } else {
            let room = w - 18;
            let fit = tui::truncate(lbl, if room > 4 { room } else { 4 });
            out.push(format!(
                " {} {}{} {}",
                p_style("◆", "accent", true, color),
                p_style("Thinking", "text", true, color),
                p_style(" ·", "dim", false, color),
                p_style(format!("Ran {}", fit), "muted", false, color)
            ));
        }
        return out;
    }
    let cnt = burst_counts(&calls);
    let running = j::int(&cnt, "running");
    let head_lbl = if running > 0 { "Working" } else { "Thinking" };
    let sum = burst_summary_parts(&cnt);
    let room = w - 16;
    let sum_fit = tui::truncate(sum, if room > 4 { room } else { 4 });
    out.push(format!(
        " {} {}{} {}",
        p_style("◆", "accent", true, color),
        p_style(head_lbl, "text", true, color),
        p_style(" ·", "dim", false, color),
        p_style(sum_fit, "muted", false, color)
    ));
    let running_idxs = j::arr();
    let mut i: usize = 0;
    while i < calls.len() {
        let item = j::item(&calls, i);
        if !j::truth(&item, "done") { running_idxs.push(j::num(i as i64)); }
        i = i + 1;
    }
    let r_start = if running_idxs.len() > 2 { running_idxs.len() - 2 } else { 0 };
    let mut ri = r_start;
    while ri < running_idxs.len() {
        let idx = j::item(&running_idxs, ri).as_i64() as usize;
        let item = j::item(&calls, idx);
        let started = j::int(&item, "started");
        let dur = if started > 0 && now_ms >= started {
            format!(" {}", fmt_elapsed_short(now_ms - started))
        } else { String::new() };
        let r_room = w - 16 - tui::width_of(dur.clone());
        let fit = tui::truncate(burst_call_label(&item), if r_room > 4 { r_room } else { 4 });
        out.push(format!(
            "   {} {} {}{}{}",
            p_style("└", "dim", false, color),
            p_style("◆", "accent", true, color),
            p_style("Running ", "text", false, color),
            p_style(fit, "muted", false, color),
            p_style(dur, "dim", false, color)
        ));
        ri = ri + 1;
    }
    let fails = burst_unrecovered_fail_indices(&calls);
    let f_start = if fails.len() > 2 { fails.len() - 2 } else { 0 };
    let mut fi = f_start;
    while fi < fails.len() {
        let idx = j::item(&fails, fi).as_i64() as usize;
        let item = j::item(&calls, idx);
        out.push(burst_fail_tree_row(&item, w, color));
        fi = fi + 1;
    }
    out
}

pub fn empty_composer_line(color: bool) -> String {
    // Hardware cursor rests on col 3 right after `╰─ `, followed by a blank gap cell and dim `Message`
    // (exact match to Node Gauss src/tui/app.js & ut-coordinator cleanup_input_clear {1,2} spaces).
    format!("{}  {}", p_style("╰─ ","accent",false,color), p_style("Message","dim",false,color))
}

fn box_rows(box_txt: String) -> i64 { if box_txt == "" { 0 } else { box_txt.split("\n").len() as i64 } }

fn append_panel_box(out: &Json, box_txt: String) {
    if box_txt == "" { return; }
    let mut body = j::text(out,"body");
    body.push_str(box_txt.replace("\n","\r\n"));
    body.push_str("\r\n");
    j::put(out,"body",body);
    out.set("rows",j::num(j::int(out,"rows") + box_rows(box_txt)));
}

// The two boxes in the rows they may use. Their size follows only from what they list and from the pane, never from the tool
// rows above them, which come and go many times a minute: a box that does not fit shows fewer rows, and stays that size.
// An opened box gets the rows before a closed one does. With both open the workers come first: the to-do list still shows the
// tasks around the current step when it is cut, and a worker that is cut is not seen at all.
fn fit_panels(runs: &Json, todos: &Json, cols: i64, color: bool, workers_open: bool, todo_open: bool, room: i64) -> Json {
    if room <= 0 { return j::parse_json("{\"usap\":\"\",\"todo\":\"\"}"); }
    let mut workers: i64 = if workers_open { usap_worker_total(runs) } else { USAP_PREVIEW };
    let mut goal = true;
    let mut tasks: i64 = TODO_PREVIEW;
    if todo_open && todos.is_array() {
        tasks = todos.len() as i64;
        if tasks > room { tasks = if room > 0 { room } else { 0 }; }
    }
    let mut ubox = usap_box_fit(runs,cols,color,workers_open,workers,goal);
    let mut tbox = todo_box_fit(todos,cols,color,todo_open,tasks);
    while true {
        let u = box_rows(ubox.clone());
        let t = box_rows(tbox.clone());
        let need = u + t + (if u > 0 { 1 } else { 0 }) + (if t > 0 { 1 } else { 0 });
        if need <= room { break; }
        let shrink_tasks = if workers_open && u > 0 { t > 0 && tasks > 0 } else if todo_open { workers <= 3 && tasks > 0 } else { tasks > 3 || (workers <= 3 && tasks > 0) };
        if shrink_tasks { tasks = tasks - 1; tbox = todo_box_fit(todos,cols,color,todo_open,tasks); }
        else if workers_open && u > 0 && goal { goal = false; ubox = usap_box_fit(runs,cols,color,workers_open,workers,goal); }
        else if workers_open && u > 0 && t > 0 { tbox = ""; }
        else if workers > 0 { workers = workers - 1; ubox = usap_box_fit(runs,cols,color,workers_open,workers,goal); }
        else if t > 0 && u > 0 { ubox = ""; }
        else { ubox = ""; tbox = ""; }
    }
    let out = j::obj();
    j::put(&out,"usap",ubox);
    j::put(&out,"todo",tbox);
    out
}

fn append_live_lines(out: &Json, lines: Vec<String>, band_count: i64, height: i64) {
    let mut above = j::int(out,"rows");
    let mut body = j::text(out,"body");
    let mut i: usize = 0;
    while i < lines.len() && above + band_count + 2 < height {
        body.push_str(lines[i].clone());
        body.push_str("\r\n");
        above = above + 1;
        i = i + 1;
    }
    j::put(out,"body",body);
    out.set("rows",j::num(above));
}

// The timer alone misses a replacement run (or a new worker) in the same second.
fn usap_panel_sig(runs: &Json, recent: String) -> String {
    let mut sig = recent;
    if runs.len() == 0 { return sig; }
    let mut r: usize = 0;
    while r < runs.len() {
        let run = j::item(runs,r);
        let workers = j::field(&run,"workers");
        sig.push_str(format!("|{}:{}",j::text(&run,"runId"),j::text(&run,"goal")));
        let mut i: usize = 0;
        while i < workers.len() {
            let w = j::item(&workers,i);
            sig.push_str(format!("|{}:{}:{}:{}",j::text(&w,"label"),j::text(&w,"model"),j::text(&w,"status"),j::int(&w,"startedAt")));
            i = i + 1;
        }
        r = r + 1;
    }
    format!("{}:{}",sig,std::time::unix_ms() / 1000)
}

fn append_blank_row(out: &Json, band_count: i64, height: i64) {
    let above = j::int(out,"rows");
    if above + band_count + 2 < height {
        let mut body = j::text(out,"body");
        body.push_str("\r\n");
        j::put(out,"body",body);
        out.set("rows",j::num(above + 1));
    }
}

// Most blank rows left above the boxes after live rows go away.
const HELD_SLACK: i64 = 2;

fn composer_above(cfg: &Json, cols: i64, height: i64, band: String, band_count: i64, color: bool) -> Json {
    let out = j::obj();
    j::put(&out,"body","");
    out.set("rows",j::num(0));
    out.set("live_burst_start",j::num(-1));
    out.set("live_burst_len",j::num(0));
    out.set("usap_start",j::num(-1));
    out.set("usap_len",j::num(0));
    out.set("todo_start",j::num(-1));
    out.set("todo_len",j::num(0));
    // The band takes a second row in some phases, so the boxes leave room for it in all of them.
    let usable = height - (if band_count > 2 { band_count } else { 2 }) - 2;
    let usap_runs = usap::active_runs_snapshot(cfg);
    let most: i64 = if j::truth(cfg,"todo_expanded") || (usap_runs.len() > 0 && j::truth(cfg,"usap_expanded")) { 3 } else { 7 };
    let kept: i64 = if usable / 3 < most { usable / 3 } else { most };
    let recent = usap::recent_outcome(cfg);
    j::put(cfg,"usap_sig",usap_panel_sig(&usap_runs,recent.clone()));
    let todos = j::field(cfg,"live_todos");
    let panels = fit_panels(&usap_runs,&todos,cols,color,j::truth(cfg,"usap_expanded"),j::truth(cfg,"todo_expanded"),usable - kept);
    let mut ubox = j::text(&panels,"usap");
    let tbox = j::text(&panels,"todo");
    if recent != "" && box_rows(ubox.clone()) + box_rows(tbox.clone()) + 3 <= usable - kept {
        if ubox != "" { ubox.push_str("\n"); }
        ubox.push_str(p_style(tui::truncate(format!("Subagents · {}",clean_single(recent)),cols),"muted",false,color));
    }
    let u_len = box_rows(ubox.clone());
    let t_len = box_rows(tbox.clone());
    let live_height = height - u_len - t_len - (if u_len > 0 { 1 } else { 0 }) - (if t_len > 0 { 1 } else { 0 });
    let phase = j::text(cfg,"phase");
    if phase == "thinking" || phase == "running" || phase == "responding" {
        let srows = live_stream_rows(cfg,cols,color);
        let trows = active_tool_rows(cfg,cols,live_height,color);
        let has_s = srows.len() > 0;
        let has_t = trows.len() > 0;
        if has_s { append_live_lines(&out,srows,band_count,live_height); }
        if has_s && has_t { append_blank_row(&out,band_count,live_height); }
        if has_t {
            let lb_start = j::int(&out,"rows");
            append_live_lines(&out,trows,band_count,live_height);
            let lb_len = j::int(&out,"rows") - lb_start;
            if lb_len > 0 {
                out.set("live_burst_start",j::num(lb_start));
                out.set("live_burst_len",j::num(lb_len));
            }
        }
        if j::int(&out,"rows") > 0 { append_blank_row(&out,band_count,live_height); }
        // The boxes keep their place while a step starts or ends, but only by a couple of rows: a long turn that
        // once showed a table or an opened step list must not leave a tall blank gap above them until the log moves.
        // Without a panel the status and input rows need the same anchor:
        // committing a newline must not pull them up and push them down again.
        if u_len + t_len > 0 || phase == "responding" {
            let rev = j::int(cfg,"log_rev");
            let mut held = j::int(cfg,"held_rows");
            if j::int(cfg,"held_rev") != rev {
                let pending = j::text(cfg,"pending_rows");
                if pending != "" {
                    let committed = pending_phys_rows(pending, cols);
                    held = if held > committed { held - committed } else { 0 };
                } else {
                    held = 0;
                }
            }
            let most_held = j::int(&out,"rows") + HELD_SLACK;
            if held > most_held { held = most_held; }
            while j::int(&out,"rows") < held && j::int(&out,"rows") + band_count + 2 < live_height { append_blank_row(&out,band_count,live_height); }
            cfg.set("held_rows",j::num(j::int(&out,"rows")));
            cfg.set("held_rev",j::num(rev));
        }
    } else {
        cfg.set("held_rows",j::num(0));
    }
    if u_len > 0 {
        out.set("usap_start",j::num(j::int(&out,"rows")));
        out.set("usap_len",j::num(u_len));
        append_panel_box(&out,ubox);
        append_blank_row(&out,band_count,height);
    }
    if t_len > 0 {
        out.set("todo_start",j::num(j::int(&out,"rows")));
        out.set("todo_len",j::num(t_len));
        append_panel_box(&out,tbox);
        append_blank_row(&out,band_count,height);
    }
    let above = j::int(&out,"rows");
    if above + band_count < height {
        let mut body = j::text(&out,"body");
        body.push_str(band.replace("\n","\r\n"));
        body.push_str("\r\n");
        j::put(&out,"body",body);
        out.set("rows",j::num(above + band_count));
    }
    out
}

fn phys_lines_of(rendered: String, cols: i64) -> i64 {
    let w = if cols < 1 { 1 } else { cols };
    let parts = rendered.split("\n");
    let mut total: i64 = 0;
    let mut i: usize = 0;
    while i < parts.len() {
        let pw = tui::width_of(parts[i].clone());
        let p = if pw <= w { 1 } else { (pw + w - 1) / w };
        total = total + p;
        i = i + 1;
    }
    total
}

fn make_span(start: i64, end: i64) -> Json {
    let s = j::obj();
    s.set("start", j::num(start));
    s.set("end", j::num(end));
    s
}

fn update_hit_spans(cfg: &Json, top: &Json, cols: i64, height: i64, live_phys: i64, color: bool) {
    let rev = j::int(cfg, "log_rev");
    let mut committed_phys: i64 = 2; // header row + blank line
    let mut burst_offsets = j::arr();
    let cache = j::field(cfg, "hit_cache");
    if cache.is_object() && j::int(&cache, "cols") == cols && j::int(&cache, "rev") == rev {
        committed_phys = j::int(&cache, "committed_phys");
        burst_offsets = j::field(&cache, "bursts");
    } else {
        let log = j::field(cfg, "display_log");
        let mut i: usize = 0;
        while i < log.len() {
            let entry = j::item(&log, i);
            let rendered = entry_rows(&entry, cols, color);
            let lines = phys_lines_of(rendered.clone(), cols);
            if j::text(&entry, "kind") == "burst" {
                let vis = if rendered.ends_with("\n") && lines > 1 { lines - 1 } else { lines };
                if vis > 0 {
                    let b = j::obj();
                    b.set("idx", j::num(i as i64));
                    b.set("offset", j::num(committed_phys));
                    b.set("len", j::num(vis));
                    burst_offsets.push(b);
                }
            }
            committed_phys = committed_phys + lines;
            i = i + 1;
        }
        let next_cache = j::obj();
        next_cache.set("cols", j::num(cols));
        next_cache.set("rev", j::num(rev));
        next_cache.set("committed_phys", j::num(committed_phys));
        next_cache.set("bursts", burst_offsets.clone());
        cfg.set("hit_cache", next_cache);
    }
    let prev_scroll = j::int(cfg, "viewport_scroll_top");
    let need_scroll = committed_phys + live_phys - height;
    let scroll_top = if need_scroll > prev_scroll { need_scroll } else { prev_scroll };
    cfg.set("viewport_scroll_top", j::num(scroll_top));
    let live_top_row = if committed_phys - scroll_top + 1 > 1 { committed_phys - scroll_top + 1 } else { 1 };

    let hits = j::obj();
    let lb_len = j::int(top, "live_burst_len");
    if lb_len > 0 {
        let s = live_top_row + j::int(top, "live_burst_start");
        hits.set("live_burst", make_span(s, s + lb_len - 1));
    }
    let u_len = j::int(top, "usap_len");
    if u_len > 0 {
        let s = live_top_row + j::int(top, "usap_start");
        hits.set("usap", make_span(s, s + u_len - 1));
    }
    let t_len = j::int(top, "todo_len");
    if t_len > 0 {
        let s = live_top_row + j::int(top, "todo_start");
        hits.set("todo", make_span(s, s + t_len - 1));
    }
    let visible_bursts = j::arr();
    let mut bi: usize = burst_offsets.len();
    while bi > 0 {
        bi = bi - 1;
        let b = j::item(&burst_offsets, bi);
        let off = j::int(&b, "offset");
        let blen = j::int(&b, "len");
        let s_row = off - scroll_top + 1;
        let e_row = off + blen - scroll_top;
        if e_row < 1 { break; }
        if s_row >= live_top_row { continue; }
        let sp = make_span(if s_row < 1 { 1 } else { s_row }, if e_row >= live_top_row { live_top_row - 1 } else { e_row });
        sp.set("idx", j::field(&b, "idx"));
        visible_bursts.push(sp);
    }
    hits.set("bursts", visible_bursts);
    cfg.set("hit_spans", hits);
}

fn composer_style_slice(buf: String, win_start: usize, win_end: usize, spans: &Json, color: bool) -> String {
    let mut out = String::new();
    let mut pos = win_start;
    let mut i: usize = 0;
    while i < spans.len() && pos < win_end {
        let sp = j::item(spans, i);
        let s = j::int(&sp, "start") as usize;
        let e = j::int(&sp, "end") as usize;
        if e <= win_start { i = i + 1; continue; }
        if s >= win_end { break; }
        let cs = if s > pos { s } else { pos };
        let ce = if e < win_end { e } else { win_end };
        if cs > pos {
            out.push_str(p_style(tui::sanitize(buf.slice(pos, cs)), "bright", false, color));
        }
        if ce > cs {
            out.push_str(p_style(tui::sanitize(buf.slice(cs, ce)), "accent", false, color));
        }
        pos = ce;
        i = i + 1;
    }
    if pos < win_end {
        out.push_str(p_style(tui::sanitize(buf.slice(pos, win_end)), "bright", false, color));
    }
    out
}

fn composer_gutter(row_idx: i64, gutter_w: i64, color: bool) -> String {
    if gutter_w == 0 { return String::new(); }
    if row_idx == 0 { p_style("╰─ ", "accent", false, color) } else { "   " }
}

fn composer_window_result(rows: Vec<String>, cur_row: i64, cur_col: i64, max_rows: i64) -> Json {
    let limit = if max_rows < 1 { 1 } else { max_rows };
    let total = rows.len() as i64;
    let mut start_r: i64 = 0;
    if total > limit {
        start_r = cur_row - limit + 1;
        if start_r < 0 { start_r = 0; }
        if start_r + limit > total { start_r = total - limit; }
    }
    let end_r = if start_r + limit < total { start_r + limit } else { total };
    let mut body = String::new();
    let mut ri = start_r;
    while ri < end_r {
        if ri > start_r { body.push_str("\r\n"); }
        body.push_str(rows[ri as usize].clone());
        ri = ri + 1;
    }
    let res = j::obj();
    j::put(&res, "body", body);
    res.set("rows", j::num(end_r - start_r));
    res.set("cur_row", j::num(cur_row - start_r));
    res.set("cur_col", j::num(cur_col));
    res
}

/// Multi-line wrapped composer rows matching Node Gauss `composerRows()` (with accent-colored paste chips).
fn composer_wrap_rows(buf: String, cur_in: usize, pastes: &Json, cols: i64, max_rows: i64, color: bool) -> Json {
    let w = if cols < 16 { 16 } else { cols };
    let gutter_w: i64 = if w >= 6 { 3 } else { 0 };
    let avail: i64 = if w > gutter_w + 1 { w - gutter_w } else { 1 };
    let spans = tui::active_paste_spans(buf.clone(), pastes);
    let n = buf.len();
    let cur = if cur_in > n { n } else { cur_in };
    let mut rows: Vec<String> = Vec::new();
    let mut cur_row: i64 = 0;
    let mut cur_col: i64 = gutter_w;
    let mut found_cur = false;
    let mut p: usize = 0;
    while p < n {
        let piece = tui::head_fit(buf.slice(p, n), avail);
        let plen = if piece.len() > 0 { piece.len() } else { 1 };
        let row_end = p + plen;
        let r_idx = rows.len() as i64;
        if !found_cur && cur >= p && (cur < row_end || (cur == row_end && row_end == n && tui::width_of(piece.clone()) < avail)) {
            cur_row = r_idx;
            cur_col = gutter_w + tui::width_of(buf.slice(p, cur));
            if cur_col >= w { cur_col = w - 1; }
            found_cur = true;
        }
        rows.push(format!("{}{}", composer_gutter(r_idx, gutter_w, color), composer_style_slice(buf.clone(), p, row_end, &spans, color)));
        p = row_end;
    }
    if !found_cur {
        let r_idx = rows.len() as i64;
        rows.push(composer_gutter(r_idx, gutter_w, color));
        cur_row = r_idx;
        cur_col = gutter_w;
    }
    composer_window_result(rows, cur_row, cur_col, max_rows)
}

// A multiplexer may not forward synchronized output. For a fixed layout,
// move directly between the changed rows; never scroll across the bottom.
fn move_rows(delta: i64) -> String {
    if delta < 0 { return format!("\x1b[{}A",-delta); }
    if delta > 0 { return format!("\x1b[{}B",delta); }
    ""
}

fn patch_live_rows(before: String, after: String, cols: i64, old_cursor: i64, cursor: i64) -> String {
    let old = before.replace("\r\n","\n").split("\n");
    let next = after.replace("\r\n","\n").split("\n");
    let mut pos = old_cursor;
    let mut out = String::new();
    let mut i: usize = 0;
    while i < next.len() {
        if old[i] != next[i] {
            out.push_str(move_rows(i as i64 - pos));
            out.push_str(overwrite_rows(next[i].clone(),1,cols));
            pos = i as i64;
        }
        i = i + 1;
    }
    out.push_str(move_rows(cursor - pos));
    out
}

fn render_composer_block(cfg: &Json, st: &Json, hint: String) {
    let color = tui::use_color();
    let cols = tui::term_width();
    let height = terminal_height();
    let buf = j::text(st,"buf");
    let cur = j::int(st,"cur") as usize;
    // Only a new terminal size replays the log; wrapped log rows overwrite in place.
    let redraw = j::int(cfg,"draw_cols") != cols || j::int(cfg,"draw_rows") != height;
    let mut frame = if redraw { frame_start(cfg,cols,height) } else { String::from("\x1b[?2026h\x1b[?25l") };
    let old_rows = j::int(cfg,"live_rows");
    let old_cursor = j::int(cfg,"cursor_row");
    let mut live = String::new();
    let metrics = usage_metrics(cfg);
    let band = status_band_text(j::text(cfg,"model"),j::text(cfg,"effort"),j::text(cfg,"phase"),j::int(cfg,"elapsed"),&metrics,cols,color);
    let band_count: i64 = if band.contains("\n") { 2 } else { 1 };
    let top = composer_above(cfg,cols,height,band,band_count,color);
    live.push_str(tui::fit_rows(j::text(&top,"body"),cols));
    let above = j::int(&top,"rows");
    let mut comp_rows: i64 = 1;
    let mut cur_row: i64 = 0;
    let mut x: i64 = 3;
    if buf == "" {
        live.push_str(empty_composer_line(color));
    } else {
        let pastes = j::field(st, "pastes");
        let max_comp = if height - above > 1 { height - above } else { 1 };
        let wrapped = composer_wrap_rows(buf.clone(), cur, &pastes, cols, max_comp, color);
        live.push_str(j::text(&wrapped, "body"));
        comp_rows = j::int(&wrapped, "rows");
        cur_row = j::int(&wrapped, "cur_row");
        x = j::int(&wrapped, "cur_col");
    }
    let hint = if j::truth(cfg,"reload_pending") { String::from("Reload queued · waiting for a safe pause") } else { hint };
    let menu_models = if buf.starts_with("/model ") { cached_menu_models(cfg) } else { j::arr() };
    let suggestions = slash_menu_rows_with_models(buf,j::text(cfg,"effort"),hint,cols,color,&menu_models);
    let mut below: i64 = 0;
    while below < (suggestions.len() as i64) && above + comp_rows + below < height {
        live.push_str(format!("\r\n{}",tui::fit_rows(suggestions[below as usize].clone(),cols)));
        below = below + 1;
    }
    let live_phys = above + comp_rows + below;
    update_hit_spans(cfg, &top, cols, height, live_phys, color);
    let up_from_bottom = (comp_rows - 1 - cur_row) + below;
    let show_cur = if j::truth(cfg, "unfocused") { "\x1b[?25l" } else { "\x1b[?25h" };
    let rows = j::text(cfg,"pending_rows");
    let previous = j::text(cfg,"live_frame");
    let cursor = above + cur_row;
    let stationary = old_rows > 0 && rows == "" && old_rows == live_phys;
    let only_cursor = stationary && previous == live;
    let moved = cursor != old_cursor || x != j::int(cfg,"cursor_col");
    let focus_changed = j::truth(cfg,"unfocused") != j::truth(cfg,"drawn_unfocused");
    if only_cursor {
        if !moved && !focus_changed { return; }
        // An arrow key should not make the hardware cursor blink off and on.
        frame = String::from("\x1b[?2026h");
        frame.push_str(move_rows(cursor - old_cursor));
    } else if stationary {
        frame.push_str(patch_live_rows(previous,live.clone(),cols,old_cursor,cursor));
    } else if old_rows > 0 {
        if old_cursor > 0 { frame.push_str(format!("\x1b[{}A",old_cursor)); }
        frame.push_str(overwrite_rows(format!("{}{}",rows,live),old_rows,cols));
    } else if redraw {
        frame.push_str(overwrite_rows(format!("{}{}",rows,live),0,cols));
        let rphys = j::int(cfg,"replay_phys");
        if rphys >= 0 && rphys + live_phys < height { frame.push_str("\r\n\x1b[0J\x1b[1A"); }
        cfg.set("replay_phys", j::num(-1));
    } else {
        frame.push_str(rows.replace("\n","\r\n"));
        frame.push_str(live.clone());
    }
    if !stationary { frame.push_str(move_rows(-up_from_bottom)); }
    if !only_cursor || moved {
        frame.push_str("\r");
        if x > 0 { frame.push_str(format!("\x1b[{}C",x)); }
    }
    if !only_cursor || focus_changed { frame.push_str(show_cur); }
    frame.push_str("\x1b[?2026l");
    emit(cfg,frame);
    j::put(cfg,"pending_rows","");
    j::put(cfg,"live_frame",live);
    cfg.set("cursor_col",j::num(x));
    cfg.set("drawn_unfocused",j::flag(j::truth(cfg,"unfocused")));
    cfg.set("last_draw_ms", j::num(std::time::monotonic_ns() / 1000000));
    j::put(cfg,"drawn_phase", j::text(cfg,"phase"));
    cfg.set("cursor_row",j::num(if above + cur_row < height { above + cur_row } else { height - 1 }));
    cfg.set("live_rows",j::num(if live_phys <= height { live_phys } else { height }));
}

pub fn clear_working_banner(cfg: &Json) {
    if !j::truth(cfg,"tui") || (j::int(cfg,"live_rows") == 0 && j::text(cfg,"pending_rows") == "") { return; }
    flush_rows(cfg);
}

fn elapsed(cfg: &Json) -> i64 { std::time::monotonic_ns() / 1000000 - j::int(cfg,"started") }

pub fn set_phase(cfg: &Json, name: String) {
    if !j::truth(cfg,"tui") || j::text(cfg,"phase") == name { return; }
    j::put(cfg,"phase",name);
    cfg.set("dirty",j::flag(true));
    poll_steering(cfg);
}

pub fn working(cfg: &Json, root: &Json, status: String) {
    if !j::truth(cfg,"tui") { return; }
    cfg.set("live_todos",j::field(root,"todos"));
    j::put(cfg,"phase",status);
    cfg.set("dirty",j::flag(true));
    poll_steering(cfg);
}

// ---- Mid-turn steering queue (never skip messages typed while Gauss is working) ----

pub fn begin_turn_steering(cfg: &Json) {
    if !j::truth(cfg, "tui") || !tui::is_interactive() { return; }
    cfg.set("started",j::num(std::time::monotonic_ns() / 1000000));
    cfg.set("active_tools",j::arr());
    cfg.set("burst_calls",j::arr());
    cfg.set("live_burst_expanded",j::flag(false));
    j::put(cfg,"live_stream","");
    cfg.set("stream_fence",j::flag(false));
    cfg.set("stream_log_idx",j::num(-1));
    cfg.set("streamed_any",j::flag(false));
    let prev_queue = j::arr();
    if cfg.has("steer") {
        let old = j::field(cfg,"steer");
        let oq = j::field(&old,"queue");
        if oq.is_array() {
            let mut qi: usize = 0;
            while qi < oq.len() {
                let s = j::item(&oq, qi).as_str();
                if s.trim_c() != "" { prev_queue.push(j::strval(s)); }
                qi = qi + 1;
            }
        }
    }
    let empty_hist = j::arr();
    let steer = tui::editor_state(&empty_hist);
    steer.set("queue", prev_queue);
    steer.set("cancel", j::flag(false));
    // A message waiting in the queue starts this turn at once; what was being typed meanwhile must not be lost.
    restore_pending_draft(cfg, &steer);
    cfg.set("reply_due", j::flag(false));
    let pending_in = j::text(cfg, "pending_input");
    if pending_in != "" {
        steer.set("carry", j::strval(pending_in));
        steer.set("has_unread", j::num(1));
        j::put(cfg, "pending_input", "");
    }
    let raw_ok = if j::truth(cfg, "session_raw") { true } else { std::term::raw_enter() };
    steer.set("raw", j::flag(raw_ok));
    cfg.set("steer", steer);
    if j::int(&j::field(cfg, "steer"), "has_unread") != 0 { poll_steering(cfg); }
}

fn toggle_burst_at(cfg: &Json, target: i64) -> bool {
    let log = j::field(cfg, "display_log");
    if target < 0 || (target as usize) >= log.len() { return false; }
    let cur = j::item(&log, target as usize);
    if j::text(&cur, "kind") != "burst" { return false; }
    let next = j::arr();
    let mut k: usize = 0;
    while k < log.len() {
        let e = j::item(&log, k);
        if (k as i64) == target {
            e.set("expanded", j::flag(!j::truth(&e, "expanded")));
        }
        next.push(e);
        k = k + 1;
    }
    cfg.set("display_log", next);
    cfg.set("log_rev", j::num(j::int(cfg, "log_rev") + 1));
    true
}

fn span_contains(sp: &Json, row: i64) -> bool {
    sp.is_object() && sp.has("start") && row >= j::int(sp, "start") && row <= j::int(sp, "end")
}

pub fn handle_mouse_click(cfg: &Json, _col: i64, row: i64) -> bool {
    if row < 1 { return false; }
    let hits = j::field(cfg, "hit_spans");
    if !hits.is_object() { return false; }
    let usap_sp = j::field(&hits, "usap");
    if span_contains(&usap_sp, row) {
        cfg.set("usap_expanded", j::flag(!j::truth(cfg, "usap_expanded")));
        cfg.set("dirty", j::flag(true));
        return true;
    }
    let todo_sp = j::field(&hits, "todo");
    if span_contains(&todo_sp, row) {
        cfg.set("todo_expanded", j::flag(!j::truth(cfg, "todo_expanded")));
        cfg.set("dirty", j::flag(true));
        return true;
    }
    let live_sp = j::field(&hits, "live_burst");
    if span_contains(&live_sp, row) {
        cfg.set("live_burst_expanded", j::flag(!j::truth(cfg, "live_burst_expanded")));
        cfg.set("dirty", j::flag(true));
        return true;
    }
    let bursts = j::field(&hits, "bursts");
    if bursts.is_array() {
        let mut i: usize = 0;
        while i < bursts.len() {
            let sp = j::item(&bursts, i);
            if span_contains(&sp, row) {
                if toggle_burst_at(cfg, j::int(&sp, "idx")) {
                    cfg.set("draw_cols", j::num(0));
                    cfg.set("dirty", j::flag(true));
                    return true;
                }
            }
            i = i + 1;
        }
    }
    false
}

fn dispatch_sgr_mouse(cfg: &Json, params: String, fin: i64) -> bool {
    if !params.starts_with("<") { return false; }
    let parts = params.slice(1, params.len()).split(";");
    if parts.len() != 3 { return false; }
    let btn = parts[0].parse_i64().unwrap_or(-1);
    let col = parts[1].parse_i64().unwrap_or(0);
    let row = parts[2].parse_i64().unwrap_or(0);
    // Left button press (btn == 0, final 'M' = 77)
    if btn == 0 && fin == 77 {
        if j::truth(cfg, "unfocused") {
            cfg.set("unfocused", j::flag(false));
            cfg.set("dirty", j::flag(true));
        }
        return handle_mouse_click(cfg, col, row);
    }
    false
}

/// Filter terminal mouse reports (SGR/X10/URXVT), focus events (CSI I / CSI O), and private CSI
/// replies before they reach the composer editor. Dispatches click & focus state changes on `cfg`
/// and returns remaining keyboard/paste input bytes. Preserves partial escape tails in `st.ctrl_carry`.
pub fn process_input_controls(cfg: &Json, st: &Json, raw: String) -> String {
    // Ctrl-L also works while a tool runs. Keep the editor and pending drafts intact.
    if raw == "\x0c" && j::int(st,"pasting") == 0 && j::text(st,"ctrl_carry") == "" {
        cfg.set("draw_cols",j::num(0));
        cfg.set("dirty",j::flag(true));
        return "";
    }
    let mut chunk = j::text(st, "ctrl_carry");
    j::put(st, "ctrl_carry", "");
    st.set("ctrl_carry_ts", j::num(0));
    chunk.push_str(raw);
    let b = chunk.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let mut i: usize = 0;
    while i < n {
        if (b[i] as i64) != 27 {
            let start = i;
            while i < n && (b[i] as i64) != 27 { i = i + 1; }
            out.push_str(chunk.slice(start, i));
            continue;
        }
        if i + 1 >= n {
            j::put(st, "ctrl_carry", chunk.slice(i, n));
            break;
        }
        if (b[i + 1] as i64) != 91 {
            out.push_str(chunk.slice(i, i + 2));
            i = i + 2;
            continue;
        }
        if i + 2 >= n {
            j::put(st, "ctrl_carry", chunk.slice(i, n));
            break;
        }
        let pfx = b[i + 2] as i64;
        // FocusIn: ESC [ I (73), FocusOut: ESC [ O (79)
        if pfx == 73 || pfx == 79 {
            let now_unfocused = pfx == 79;
            if j::truth(cfg, "unfocused") != now_unfocused {
                cfg.set("unfocused", j::flag(now_unfocused));
                // The next frame hides or shows the cursor.
                cfg.set("dirty", j::flag(true));
            }
            i = i + 3;
            continue;
        }
        // Legacy X10 mouse: ESC [ M <cb> <cx> <cy>
        if pfx == 77 {
            if i + 6 > n {
                j::put(st, "ctrl_carry", chunk.slice(i, n));
                break;
            }
            let cb = (b[i + 3] as i64) - 32;
            let cx = (b[i + 4] as i64) - 32;
            let cy = (b[i + 5] as i64) - 32;
            if cb == 0 && cx >= 1 && cy >= 1 && j::int(st, "pasting") == 0 {
                let _ = handle_mouse_click(cfg, cx, cy);
            }
            i = i + 6;
            continue;
        }
        // Private CSI (SGR mouse ESC [ < ... M/m, DA/DEC replies ESC [ ? / > / = ...)
        if pfx == 60 || pfx == 61 || pfx == 62 || pfx == 63 {
            let mut k = i + 3;
            while k < n && (((b[k] as i64) >= 48 && (b[k] as i64) <= 57) || (b[k] as i64) == 59) {
                k = k + 1;
            }
            if k >= n {
                if n - i < 64 { j::put(st, "ctrl_carry", chunk.slice(i, n)); }
                break;
            }
            let fin = b[k] as i64;
            if fin >= 64 && fin <= 126 {
                if pfx == 60 && j::int(st, "pasting") == 0 {
                    let _ = dispatch_sgr_mouse(cfg, chunk.slice(i + 2, k), fin);
                }
                i = k + 1;
                continue;
            }
            i = k;
            continue;
        }
        // URXVT mouse: ESC [ <digits>;<digits>;<digits> M
        if pfx >= 48 && pfx <= 57 {
            let mut k = i + 2;
            let mut semis: i64 = 0;
            while k < n && (((b[k] as i64) >= 48 && (b[k] as i64) <= 57) || (b[k] as i64) == 59) {
                if (b[k] as i64) == 59 { semis = semis + 1; }
                k = k + 1;
            }
            if k < n && (b[k] as i64) == 77 && semis == 2 {
                if j::int(st, "pasting") == 0 {
                    let parts = chunk.slice(i + 2, k).split(";");
                    if parts.len() == 3 {
                        let cb = parts[0].parse_i64().unwrap_or(-1) - 32;
                        let cx = parts[1].parse_i64().unwrap_or(0);
                        let cy = parts[2].parse_i64().unwrap_or(0);
                        if cb == 0 && cx >= 1 && cy >= 1 { let _ = handle_mouse_click(cfg, cx, cy); }
                    }
                }
                i = k + 1;
                continue;
            }
        }
        out.push_str(chunk.slice(i, i + 2));
        i = i + 2;
    }
    if j::text(st, "ctrl_carry") != "" {
        st.set("ctrl_carry_ts", j::num(std::time::unix_ms()));
    }
    if out.len() > 0 && j::truth(cfg, "unfocused") {
        cfg.set("unfocused", j::flag(false));
        cfg.set("dirty", j::flag(true));
    }
    out
}

fn request_reload(cfg: &Json) {
    cfg.set("reload_pending",j::flag(true));
    cfg.set("dirty",j::flag(true));
}

fn handle_midturn_shortcut(cfg: &Json, key: String) -> bool {
    let kb = key.as_bytes();
    if kb.len() != 1 { return false; }
    let code = kb[0] as i64;
    if code == 18 { request_reload(cfg); return true; }
    if code == 15 {
        if cfg.get("burst_calls").is_array() && j::field(cfg, "burst_calls").len() >= 1 {
            cfg.set("live_burst_expanded", j::flag(!j::truth(cfg, "live_burst_expanded")));
            cfg.set("dirty", j::flag(true));
            return true;
        }
        if toggle_last_burst(cfg) { cfg.set("draw_cols", j::num(0)); cfg.set("dirty", j::flag(true)); }
        return true;
    }
    if code == 20 {
        cfg.set("todo_expanded", j::flag(!j::truth(cfg, "todo_expanded")));
        cfg.set("dirty", j::flag(true));
        return true;
    }
    if code == 21 {
        let runs = usap::active_runs_snapshot(cfg);
        if runs.len() == 0 { return false; }
        cfg.set("usap_expanded", j::flag(!j::truth(cfg, "usap_expanded")));
        cfg.set("dirty", j::flag(true));
        return true;
    }
    false
}

fn is_command(line: String) -> bool {
    let word = line.split(" ")[0].to_lower();
    if word == "/exit" || word == "/q" || word == "/?" { return true; }
    let known = slash_catalog();
    let mut i: usize = 0;
    while i < known.len() { if j::item(&j::item(&known,i),0).as_str() == word { return true; } i = i + 1; }
    false
}

// A message sent while Gauss works looks like any other message. A command waits for the end of the turn.
fn submit_midturn(cfg: &Json, steer: &Json) {
    let msg = tui::editor_submit_text(steer).trim_c();
    tui::editor_clear_input(steer);
    steer.set("done", j::num(0));
    if msg == "" { return; }
    if msg.to_lower() == "/reload" { request_reload(cfg); return; }
    let q = j::field(steer, "queue");
    q.push(j::strval(msg.clone()));
    steer.set("queue", q);
    if is_command(msg.clone()) { render_note(cfg,format!("{} runs when this turn ends.",msg),"muted"); return; }
    // Finished lines of a streaming reply stay above the message; the rest follows it as a new entry.
    if j::int(cfg,"stream_log_idx") >= 0 && !j::truth(cfg,"stream_fence") && j::field(cfg,"stream_table").len() == 0 {
        commit_raw_row(cfg, String::new());
        cfg.set("stream_log_idx",j::num(-1));
    }
    render_user(cfg,msg);
}

// Give back messages the model never took, ahead of anything typed since.
pub fn requeue(cfg: &Json, texts: &Json) {
    if texts.len() == 0 || !cfg.has("steer") { return; }
    let steer = j::field(cfg, "steer");
    let old = j::field(&steer, "queue");
    let q = j::arr();
    let mut i: usize = 0;
    while i < texts.len() { q.push(j::item(texts,i)); i = i + 1; }
    i = 0;
    while old.is_array() && i < old.len() { q.push(j::item(&old,i)); i = i + 1; }
    steer.set("queue", q);
    cfg.set("steer", steer);
}

pub fn poll_steering(cfg: &Json) {
    if !j::truth(cfg, "tui") || !cfg.has("steer") { return; }
    let steer = j::field(cfg, "steer");
    if !j::truth(&steer, "raw") { return; }
    let empty_hist = j::arr();
    let ours = tui::hold_terminal(cfg);
    let mut reads: i64 = 0;
    hold_frame(cfg);
    while ours && reads < 64 {
        let mut key = String::new();
        if j::int(&steer, "has_unread") != 0 {
            steer.set("has_unread", j::num(0));
            reads = reads + 1;
        } else {
            key = std::term::read_key(0);
            if key.len() == 0 { break; }
            key = drain_input_burst(key);
            reads = reads + 1;
        }
        let key = process_input_controls(cfg, &steer, key);
        if key.len() == 0 { continue; }
        if j::int(&steer, "pasting") == 0 && handle_midturn_shortcut(cfg, key.clone()) { continue; }
        tui::editor_feed(&steer, &empty_hist, key);
        let done = j::int(&steer, "done");
        if done == 1 {
            submit_midturn(cfg,&steer);
        } else if done == 2 {
            tui::editor_clear_input(&steer);
            steer.set("done", j::num(0));
            steer.set("cancel", j::flag(true));
            render_note(cfg,"Interrupt requested — stopping after current step.","warning");
        } else if done == 3 {
            steer.set("done", j::num(0));
        }
    }
    if j::text(&steer, "ctrl_carry") != "" {
        let more = std::term::read_key(60);
        if more.len() > 0 {
            reads = reads + 1;
            let more = drain_input_burst(more);
            let cleaned = process_input_controls(cfg, &steer, more);
            if cleaned.len() > 0 {
                if !(j::int(&steer, "pasting") == 0 && handle_midturn_shortcut(cfg, cleaned.clone())) {
                    tui::editor_feed(&steer, &empty_hist, cleaned);
                    let done = j::int(&steer, "done");
                    if done == 1 {
                        submit_midturn(cfg,&steer);
                    } else if done == 2 {
                        tui::editor_clear_input(&steer);
                        steer.set("done", j::num(0));
                        steer.set("cancel", j::flag(true));
                        render_note(cfg,"Interrupt requested — stopping after current step.","warning");
                    } else if done == 3 {
                        steer.set("done", j::num(0));
                    }
                }
            }
        } else {
            let pending_ctrl = j::text(&steer, "ctrl_carry");
            j::put(&steer, "ctrl_carry", "");
            if pending_ctrl == "\x1b" {
                steer.set("carry", j::strval(""));
                steer.set("buf", j::strval(""));
                steer.set("cur", j::num(0));
                steer.set("done", j::num(0));
                steer.set("cancel", j::flag(true));
                reads = reads + 1;
                render_note(cfg,"Interrupt requested — stopping after current step.","warning");
            }
        }
    }
    if j::text(&steer, "carry") == "\x1b" {
        let more = std::term::read_key(60);
        if more.len() > 0 {
            reads = reads + 1;
            let more = drain_input_burst(more);
            let combined = format!("\x1b{}", more);
            steer.set("carry", j::strval(""));
            let cleaned = process_input_controls(cfg, &steer, combined);
            if cleaned.len() > 0 { tui::editor_feed(&steer, &empty_hist, cleaned); }
            if j::int(&steer, "done") == 2 {
                steer.set("buf", j::strval(""));
                steer.set("cur", j::num(0));
                steer.set("done", j::num(0));
                steer.set("cancel", j::flag(true));
                render_note(cfg,"Interrupt requested — stopping after current step.","warning");
            }
        } else {
            steer.set("carry", j::strval(""));
            steer.set("buf", j::strval(""));
            steer.set("cur", j::num(0));
            steer.set("done", j::num(0));
            steer.set("cancel", j::flag(true));
            reads = reads + 1;
            render_note(cfg,"Interrupt requested — stopping after current step.","warning");
        }
    }
    cfg.set("frame_hold",j::num(j::int(cfg,"frame_hold") - 1));
    let now = elapsed(cfg);
    let now_ms = std::time::monotonic_ns() / 1000000;
    let sec_tick = j::int(cfg,"elapsed") / 1000 != now / 1000;
    let phase_changed = j::text(cfg,"phase") != j::text(cfg,"drawn_phase");
    if reads > 0 || j::text(cfg,"pending_rows") != "" || j::truth(cfg,"dirty") || sec_tick || resized(cfg) {
        let immediate = reads > 0
            || resized(cfg)
            || sec_tick
            || phase_changed
            || j::int(cfg,"live_rows") == 0
            || j::field(cfg,"frame_sink").is_array()
            || now_ms - j::int(cfg,"last_draw_ms") >= STREAM_FRAME_MS;
        if immediate {
            cfg.set("elapsed",j::num(now));
            cfg.set("dirty",j::flag(false));
            render_composer_block(cfg,&steer,"");
        } else {
            cfg.set("dirty",j::flag(true));
        }
    }
    cfg.set("steer", steer);
}

pub fn pop_steering(cfg: &Json) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if !cfg.has("steer") { return out; }
    poll_steering(cfg);
    let steer = j::field(cfg, "steer");
    let q = j::field(&steer, "queue");
    if q.is_array() && q.len() > 0 {
        let later = j::arr();
        let mut i: usize = 0;
        while i < q.len() {
            let s = j::item(&q, i).as_str();
            if is_command(s.clone()) { later.push(j::strval(s)); }
            else if s.trim_c() != "" { out.push(s); }
            i = i + 1;
        }
        steer.set("queue", later);
        cfg.set("steer", steer);
    }
    out
}

// A message in line that the model could take now. A command waits for the end of the turn.
pub fn has_message(cfg: &Json) -> bool {
    if !cfg.has("steer") { return false; }
    let q = j::field(&j::field(cfg,"steer"),"queue");
    let mut i: usize = 0;
    while q.is_array() && i < q.len() {
        let s = j::item(&q,i).as_str();
        if s.trim_c() != "" && !is_command(s) { return true; }
        i = i + 1;
    }
    false
}

pub fn steer_cancelled(cfg: &Json) -> bool {
    if signals::pending() { return true; }
    if !cfg.has("steer") { return false; }
    let steer = j::field(cfg, "steer");
    j::truth(&steer, "cancel")
}

pub fn end_turn_steering(cfg: &Json) {
    if !j::truth(cfg,"tui") { return; }
    hold_frame(cfg);
    clear_active_tools(cfg);
    if stream_pending(cfg) {
        flush_stream_partial(cfg, true);
    }
    if !cfg.has("steer") { release_frame(cfg); return; }
    let steer = j::field(cfg, "steer");
    let mut final_phase = "complete";
    if j::truth(&steer,"cancel") || j::truth(cfg,"turn_limit") { final_phase = "stopped"; }
    if j::text(cfg,"phase") == "error" { final_phase = "error"; }
    j::put(cfg,"phase",final_phase);
    cfg.set("turn_limit",j::flag(false));
    cfg.set("elapsed",j::num(elapsed(cfg)));
    // The interactive loop goes straight back to the same editor. Keep it on screen
    // while committing the last rows; the next idle frame overwrites it in place.
    if !j::truth(cfg,"session_raw") { clear_working_banner(cfg); }
    release_frame(cfg);
    let leftover = j::text(&steer, "buf");
    if leftover != "" {
        j::put(cfg, "pending_draft", leftover);
        cfg.set("pending_draft_pastes", j::copy(&j::field(&steer, "pastes")));
        cfg.set("pending_draft_paste_seq", j::num(j::int(&steer, "paste_seq")));
    }
    if j::truth(&steer, "raw") {
        if !j::truth(cfg, "session_raw") { std::term::raw_exit(); }
        steer.set("raw", j::flag(false));
    }
    cfg.set("steer", steer);
}

/// Interactive raw-mode bottom composer matching Node Gauss.
/// Returns Some(line) on Enter, Some("") if cancelled, None on EOF / double Ctrl-C.
fn take_queued_steer(cfg: &Json, history: &Json) -> String {
    if !cfg.has("steer") { return ""; }
    let steer = j::field(cfg, "steer");
    let q = j::field(&steer, "queue");
    if !q.is_array() || q.len() == 0 { return ""; }
    let first = j::item(&q, 0).as_str();
    let rest = j::arr();
    let mut qi: usize = 1;
    while qi < q.len() { rest.push(j::item(&q, qi)); qi = qi + 1; }
    steer.set("queue", rest);
    cfg.set("steer", steer);
    if first.trim_c() != "" {
        history.push(j::strval(first.clone()));
        return first;
    }
    ""
}

// Coalesce a multi-chunk paste burst queued in the PTY buffer (since read_key reads 16 bytes at a time).
// Zero added latency for normal typing / Backspace (< 16 bytes returns immediately).
fn drain_input_burst(first: String) -> String {
    if first.len() < 16 { return first; }
    let mut out = first;
    while out.len() < 131072 {
        let more = std::term::read_key(3);
        if more.len() == 0 { break; }
        out.push_str(more);
    }
    out
}

fn feed_composer_key(cfg: &Json, st: &Json, history: &Json, key: String) {
    let use_tab = key.contains("\t") && j::int(st, "pasting") == 0 && !key.contains("\x1b[200~") && j::text(st, "buf").starts_with("/");
    if !use_tab { tui::editor_feed(st, history, key); return; }
    let parts = key.split("\t");
    let mut pi: usize = 0;
    while pi < parts.len() && j::int(st, "done") == 0 {
        if parts[pi] != "" { tui::editor_feed(st, history, parts[pi].clone()); }
        if pi + 1 < parts.len() && j::int(st, "done") == 0 {
            let cur_buf = j::text(st, "buf");
            let list = if cur_buf.starts_with("/model ") { cached_menu_models(cfg) } else { j::arr() };
            let completed = slash_complete_with_models(cur_buf.clone(), &list);
            if completed != cur_buf {
                st.set("buf", j::strval(completed.clone()));
                st.set("cur", j::num(completed.len() as i64));
            }
        }
        pi = pi + 1;
    }
}

fn toggle_last_burst(cfg: &Json) -> bool {
    let log = j::field(cfg, "display_log");
    let mut target: i64 = -1;
    let mut i: usize = log.len();
    while i > 0 {
        i = i - 1;
        let e = j::item(&log, i);
        if j::text(&e, "kind") == "burst" {
            let calls = j::field(&e, "calls");
            if calls.is_array() && calls.len() >= 1 {
                target = i as i64;
                break;
            }
        }
    }
    toggle_burst_at(cfg, target)
}

fn handle_composer_shortcut(cfg: &Json, st: &Json, key: String, hint: String) -> bool {
    let kb = key.as_bytes();
    if kb.len() != 1 { return false; }
    let code = kb[0] as i64;
    if code == 15 {
        if toggle_last_burst(cfg) {
            cfg.set("draw_cols", j::num(0));
            render_composer_block(cfg, st, hint);
        }
        return true;
    }
    if code == 20 {
        cfg.set("todo_expanded", j::flag(!j::truth(cfg, "todo_expanded")));
        render_composer_block(cfg, st, hint);
        return true;
    }
    if code == 21 {
        let runs = usap::active_runs_snapshot(cfg);
        if runs.len() == 0 { return false; }
        cfg.set("usap_expanded", j::flag(!j::truth(cfg, "usap_expanded")));
        render_composer_block(cfg, st, hint);
        return true;
    }
    false
}

fn restore_pending_draft(cfg: &Json, st: &Json) {
    let carried = j::text(cfg, "pending_draft");
    if carried == "" { return; }
    st.set("buf", j::strval(carried.clone()));
    st.set("cur", j::num(carried.len() as i64));
    if cfg.has("pending_cursor") {
        st.set("cur",j::field(cfg,"pending_cursor"));
        cfg.remove("pending_cursor");
    }
    if cfg.get("pending_draft_pastes").is_object() {
        st.set("pastes", j::copy(&j::field(cfg, "pending_draft_pastes")));
        st.set("paste_seq", j::num(j::int(cfg, "pending_draft_paste_seq")));
        cfg.set("pending_draft_pastes", j::obj());
        cfg.set("pending_draft_paste_seq", j::num(0));
    }
    j::put(cfg, "pending_draft", "");
}

pub fn prompt_composer(cfg: &Json, root: &Json, history: &Json) -> Option<String> {
    if signals::pending() { return None; }
    let queued = take_queued_steer(cfg, history);
    cfg.set("reload_history", j::copy(history));
    if queued != "" { cfg.set("on_screen", j::flag(true)); return Some(queued); }
    if !std::io::is_tty() { return std::io::read_line(); }
    if !tui::is_interactive() { return std::io::read_line(); }
    if !j::truth(cfg, "session_raw") && !std::term::raw_enter() {
        return std::io::read_line();
    }
    let st = tui::editor_state(history);
    restore_pending_draft(cfg, &st);
    let pending_in = j::text(cfg, "pending_input");
    if pending_in != "" {
        j::put(cfg, "pending_input", "");
        feed_composer_key(cfg, &st, history, pending_in);
    }
    let mut hint = String::new();
    let mut ctrlc_empty: i64 = 0;
    cfg.set("live_todos",j::field(root,"todos"));
    render_composer_block(cfg,&st,hint.clone());
    let mut idle: i64 = 0;

    while j::int(&st, "done") == 0 {
        if signals::pending() { st.set("done", j::num(3)); break; }
        let began = std::time::monotonic_ns();
        if !tui::hold_terminal(cfg) { std::time::sleep_ms(100); continue; }
        let key = std::term::read_key(100);
        if key.len() == 0 {
            if j::text(&st, "carry") == "\x1b" { st.set("carry", j::strval("")); }
            if j::text(&st, "ctrl_carry") != "" && std::time::unix_ms() - j::int(&st, "ctrl_carry_ts") >= 250 { j::put(&st, "ctrl_carry", ""); st.set("ctrl_carry_ts", j::num(0)); }
            if std::time::monotonic_ns() - began < 20000000 { idle = idle + 1; } else { idle = 0; }
            if idle >= 25 { st.set("done", j::num(3)); }
            let usap_runs_idle = usap::active_runs_snapshot(cfg);
            if j::int(&st,"pasting") == 0 && j::text(&st,"carry") == "" && usap_runs_idle.len() == 0 && reload::requested(cfg) && !reload::busy(cfg) {
                if j::text(&st,"buf") != "" {
                    cfg.set("pending_draft",j::field(&st,"buf"));
                    cfg.set("pending_draft_pastes",j::field(&st,"pastes"));
                    cfg.set("pending_draft_paste_seq",j::field(&st,"paste_seq"));
                    cfg.set("pending_cursor",j::field(&st,"cur"));
                }
                return Some(String::new());
            }
            if resized(cfg) || usap_panel_sig(&usap_runs_idle,usap::recent_outcome(cfg)) != j::text(cfg, "usap_sig") { render_composer_block(cfg,&st,hint.clone()); }
        } else {
            idle = 0;
            let key = drain_input_burst(key);
            let key = process_input_controls(cfg, &st, key);
            if key.len() == 0 {
                if j::truth(cfg, "dirty") {
                    cfg.set("dirty", j::flag(false));
                    render_composer_block(cfg,&st,hint.clone());
                }
                continue;
            }
            if j::int(&st,"pasting") == 0 && key == "\x12" { request_reload(cfg); continue; }
            if j::int(&st, "pasting") == 0 && handle_composer_shortcut(cfg, &st, key.clone(), hint.clone()) { continue; }
            let kb = key.as_bytes();
            if j::int(&st, "pasting") == 0 && kb.len() == 1 && (kb[0] as i64) == 3 && j::text(&st, "buf") == "" {
                ctrlc_empty = ctrlc_empty + 1;
                if ctrlc_empty >= 2 {
                    st.set("done", j::num(3));
                    break;
                }
                hint = "press Ctrl+C again or /quit to exit";
                render_composer_block(cfg,&st,hint.clone());
                continue;
            }
            ctrlc_empty = 0;
            hint = String::new();
            feed_composer_key(cfg, &st, history, key);
            if j::int(&st, "done") == 2 {
                st.set("done", j::num(0));
                tui::editor_clear_input(&st);
            }
            if j::int(&st, "done") == 0 && j::int(&st, "pasting") == 0 {
                render_composer_block(cfg,&st,hint.clone());
            }
        }
    }

    if !j::truth(cfg, "session_raw") {
        clear_working_banner(cfg);
        std::term::raw_exit();
    }
    let done = j::int(&st, "done");
    if done == 3 { return None; }
    if j::int(&st, "has_unread") != 0 {
        let tail = j::text(&st, "carry");
        if tail != "" { j::put(cfg, "pending_input", tail); }
    }
    let expanded = tui::editor_submit_text(&st);
    tui::editor_push_history(history, &st);
    cfg.set("reload_history", j::copy(history));
    Some(expanded)
}

// ---- 10. Interactive slash command handlers ----

fn last_assistant_text(root: &Json) -> String {
    let msgs = j::field(root, "messages");
    let mut i = msgs.len();
    while i > 0 {
        i = i - 1;
        let m = j::item(&msgs, i);
        if j::text(&m, "role") == "assistant" {
            let blocks = j::blocks(&m);
            let txt = j::plain(&blocks);
            if txt.trim_c() != "" { return txt; }
        }
    }
    String::new()
}

fn copy_to_clipboard(text: String) -> bool {
    let tmp = std::path::join(std::env::temp_dir(), format!("gauss-copy-{}.txt", std::time::monotonic_ns()));
    if std::fs::write_atomic(tmp.clone(), text).is_err() { return false; }
    let cmd = format!("if command -v pbcopy >/dev/null 2>&1; then pbcopy < '{}'; elif command -v wl-copy >/dev/null 2>&1; then wl-copy < '{}'; elif command -v xclip >/dev/null 2>&1; then xclip -selection clipboard < '{}'; else exit 1; fi; rm -f '{}'", tmp, tmp, tmp, tmp);
    let jobs = j::arr();
    let job = j::obj();
    j::put(&job, "cmd", cmd);
    j::put(&job, "cwd", std::env::temp_dir());
    job.set("timeout_ms", j::num(5000));
    jobs.push(job);
    let batch = std::process::run_batch(j::dump(&jobs), 1);
    let parsed = std::json::parse(batch);
    if parsed.is_err() { return false; }
    let arr: Json = parsed.unwrap();
    if arr.len() == 0 { return false; }
    let r = j::item(&arr, 0);
    j::truth(&r, "ok")
}

/// Returns: 0 = normal prompt (not slash), 1 = handled slash command, 2 = quit.
// ---- 10. Interactive TUI model selector (/model) ----

fn split_ws(raw: String) -> Vec<String> {
    let parts = raw.split(" ");
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < parts.len() {
        let t = parts[i].trim_c();
        if t != "" { out.push(t); }
        i = i + 1;
    }
    out
}

fn pop_last_utf8_char(s: String) -> String {
    let b = s.as_bytes();
    if b.len() == 0 { return String::new(); }
    let mut i = b.len() - 1;
    while i > 0 && ((b[i] as i64) & 192) == 128 { i = i - 1; }
    s.slice(0, i)
}

fn pop_last_word(s: String) -> String {
    let mut cur = s;
    while cur.ends_with(" ") { cur = cur.slice(0, cur.len() - 1); }
    let b = cur.as_bytes();
    let mut i = b.len();
    while i > 0 && (b[i - 1] as i64) != 32 { i = i - 1; }
    cur.slice(0, i)
}

fn apply_model_choice(cfg: &Json, next_provider: String, next_model: String, next_effort: String, set_effort: bool, extra_base: String, extra_cdir: String) -> bool {
    let was_provider = j::text(cfg, "provider");
    let was_model = j::text(cfg, "model");
    let was_effort = j::text(cfg, "effort");
    let was_cdir = j::text(cfg, "config-dir");
    if next_provider != "" { j::put(cfg, "provider", next_provider); }
    if next_model != "" { j::put(cfg, "model", next_model); }
    if set_effort { j::put(cfg, "effort", next_effort); }
    let refusal = config::route_refusal(j::text(cfg, "provider"), j::text(cfg, "model"));
    if refusal != "" {
        j::put(cfg, "provider", was_provider);
        j::put(cfg, "model", was_model);
        j::put(cfg, "effort", was_effort);
        j::put(cfg, "config-dir", was_cdir);
        render_note(cfg, refusal, "warning");
        return false;
    }
    if j::text(cfg, "first-provider") == "" { j::put(cfg, "first-provider", j::text(cfg, "provider")); }
    config::find_address(cfg);
    if extra_base != "" && j::text(cfg, "base-url") == "" {
        j::put(cfg, "base-url", extra_base);
    }
    if !cfg.has("initial-config-dir") { j::put(cfg,"initial-config-dir",was_cdir); }
    let original = j::text(cfg,"initial-config-dir");
    if original == "" && j::text(cfg,"provider") == "claude-code" { j::put(cfg,"config-dir",extra_cdir); }
    let missing = config::sign_in(cfg);
    if missing != "" { j::put(cfg, "route-error", missing.clone()); }
    else { cfg.remove("route-error"); config::remember_route(cfg); }
    usap::refresh_kinds(cfg);
    invalidate_menu_models(cfg);
    if j::env("GAUSS_CONTEXT_WINDOW") == "" {
        cfg.set("context", j::num(config::default_context_window(j::text(cfg, "model"))));
    }
    let ui = j::field(cfg, "ui");
    ui.set("contextWindow", j::num(0));
    cfg.set("ui", ui);
    render_note(
        cfg,
        format!(
            "Switched to {} / {}{}",
            j::text(cfg, "provider"),
            j::text(cfg, "model"),
            if j::text(cfg, "effort") != "" { format!(" · {}", j::text(cfg, "effort")) } else { String::new() }
        ),
        "accent"
    );
    if missing != "" { render_note(cfg, missing, "warning"); }
    true
}

fn apply_model_direct(cfg: &Json, arg: String) -> bool {
    let clean_parts = split_ws(arg);
    if clean_parts.len() == 0 { return false; }
    let spaced = clean_parts.len() >= 2 && config::known_provider(clean_parts[0].clone());
    let index: usize = if spaced { 1 } else { 0 };
    let parsed = models::parse_route_spec(clean_parts[index].clone(), if spaced { clean_parts[0].clone() } else { String::new() });
    let mut next_p = j::text(&parsed,"provider");
    let mut next_m = j::text(&parsed,"model");
    let mut next_e = if clean_parts.len() > index + 1 { clean_parts[index + 1].clone() } else { j::text(&parsed,"effort") };
    let mut extra_base = String::new();
    let mut extra_cdir = String::new();
    if next_p != "" || !next_m.contains("/") {
        let catalog = models::discover(cfg);
        let preferred = if next_p != "" { next_p.clone() } else { j::text(cfg,"provider") };
        let exact = models::find_exact_model(&catalog,next_m.clone(),preferred);
        // find_exact_model can fall back to a different provider for an unqualified name.
        if exact.has("model") && (next_p == "" || (next_p == j::text(&exact,"provider") && next_m == j::text(&exact,"model"))) {
            next_p = j::text(&exact,"provider");
            next_m = j::text(&exact,"model");
            extra_base = j::text(&exact,"baseUrl");
            extra_cdir = j::text(&exact,"configDir");
            if next_e == "" { next_e = j::text(&exact,"effort"); }
        }
    }
    let set_e = next_e != "";
    apply_model_choice(cfg, next_p, next_m, next_e, set_e, extra_base, extra_cdir)
}

pub fn model_picker_init(all: Json, initial_filter: String) -> Json {
    let p = j::obj();
    let filtered = models::filter_models(&all, initial_filter.clone());
    let mut sel: i64 = 0;
    if initial_filter.trim_c() == "" {
        let mut i: usize = 0;
        while i < filtered.len() {
            if j::truth(&j::item(&filtered, i), "current") { sel = i as i64; break; }
            i = i + 1;
        }
    }
    p.set("all", all);
    p.set("filtered", filtered);
    j::put(&p, "query", initial_filter);
    p.set("sel", j::num(sel));
    p.set("scroll", j::num(0));
    p.set("efforts", j::obj());
    p.set("refreshing", j::flag(false));
    j::put(&p, "status", "");
    p.set("action", j::num(0));
    p
}

fn picker_selected_effort(picker: &Json, item: &Json) -> String {
    let key = models::route_key(j::text(item, "provider"), j::text(item, "model"));
    let overrides = j::field(picker, "efforts");
    if overrides.is_object() && overrides.has(key.clone()) {
        return j::text(&overrides, key);
    }
    j::text(item, "effort")
}

fn picker_refilter(picker: &Json, keep_key: String) {
    let all = j::field(picker, "all");
    let query = j::text(picker, "query");
    let filtered = models::filter_models(&all, query);
    let mut sel: i64 = 0;
    if keep_key != "" {
        let mut i: usize = 0;
        while i < filtered.len() {
            let it = j::item(&filtered, i);
            if models::route_key(j::text(&it, "provider"), j::text(&it, "model")) == keep_key {
                sel = i as i64;
                break;
            }
            i = i + 1;
        }
    }
    picker.set("filtered", filtered);
    picker.set("sel", j::num(sel));
    picker.set("scroll", j::num(0));
}

fn picker_move(picker: &Json, delta: i64) {
    let filtered = j::field(picker, "filtered");
    let n = filtered.len() as i64;
    if n <= 0 { picker.set("sel", j::num(0)); return; }
    let cur = j::int(picker, "sel");
    let next = ((cur + delta) % n + n) % n;
    picker.set("sel", j::num(next));
}

fn picker_jump(picker: &Json, delta: i64) {
    let filtered = j::field(picker, "filtered");
    let n = filtered.len() as i64;
    if n <= 0 { picker.set("sel", j::num(0)); return; }
    let mut next = j::int(picker, "sel") + delta;
    if next < 0 { next = 0; }
    if next >= n { next = n - 1; }
    picker.set("sel", j::num(next));
}

fn picker_cycle_effort(picker: &Json, delta: i64) {
    let filtered = j::field(picker, "filtered");
    let sel = j::int(picker, "sel");
    if sel < 0 || (sel as usize) >= filtered.len() { return; }
    let item = j::item(&filtered, sel as usize);
    let cur = picker_selected_effort(picker, &item);
    let next = models::cycle_effort(&item, cur, delta);
    let key = models::route_key(j::text(&item, "provider"), j::text(&item, "model"));
    let overrides = j::field(picker, "efforts");
    j::put(&overrides, key, next);
    picker.set("efforts", overrides);
    j::put(picker, "status", "");
}

/// Processes a terminal key chunk for the interactive model picker.
/// Sets `action`: 0 = stay open, 1 = confirm, 2 = cancel, 3 = request refresh.
pub fn picker_apply_key(picker: &Json, raw: String, page_size: i64) {
    let b = raw.as_bytes();
    let n = b.len();
    let page = if page_size > 1 { page_size } else { 6 };
    let mut i: usize = 0;
    while i < n && j::int(picker, "action") == 0 {
        let c = b[i] as i64;
        if c == 3 {
            picker.set("action", j::num(2));
            return;
        }
        if c == 13 || c == 10 {
            picker.set("action", j::num(1));
            return;
        }
        if c == 18 {
            picker.set("action", j::num(3));
            return;
        }
        if c == 9 {
            picker_cycle_effort(picker, 1);
            i = i + 1;
            continue;
        }
        if c == 16 {
            picker_move(picker, -1);
            i = i + 1;
            continue;
        }
        if c == 14 {
            picker_move(picker, 1);
            i = i + 1;
            continue;
        }
        if c == 127 || c == 8 {
            let next_q = pop_last_utf8_char(j::text(picker, "query"));
            j::put(picker, "query", next_q);
            j::put(picker, "status", "");
            picker_refilter(picker, String::new());
            i = i + 1;
            continue;
        }
        if c == 21 {
            j::put(picker, "query", "");
            j::put(picker, "status", "");
            picker_refilter(picker, String::new());
            i = i + 1;
            continue;
        }
        if c == 23 {
            let next_q = pop_last_word(j::text(picker, "query"));
            j::put(picker, "query", next_q);
            j::put(picker, "status", "");
            picker_refilter(picker, String::new());
            i = i + 1;
            continue;
        }
        if c == 27 {
            if i + 1 >= n {
                picker.set("action", j::num(2));
                return;
            }
            let c1 = b[i + 1] as i64;
            if c1 == 27 {
                picker.set("action", j::num(2));
                return;
            }
            if (c1 == 91 || c1 == 79) && i + 2 < n {
                let c2 = b[i + 2] as i64;
                if c2 == 65 { picker_move(picker, -1); i = i + 3; continue; }
                if c2 == 66 { picker_move(picker, 1); i = i + 3; continue; }
                if c2 == 67 { picker_cycle_effort(picker, 1); i = i + 3; continue; }
                if c2 == 68 { picker_cycle_effort(picker, -1); i = i + 3; continue; }
                if c2 == 90 { picker_cycle_effort(picker, -1); i = i + 3; continue; }
                if c2 == 72 { picker.set("sel", j::num(0)); i = i + 3; continue; }
                if c2 == 70 {
                    let fl = j::field(picker, "filtered").len() as i64;
                    picker.set("sel", j::num(if fl > 0 { fl - 1 } else { 0 }));
                    i = i + 3;
                    continue;
                }
                if c1 == 91 {
                    let mut k = i + 2;
                    while k < n && ((b[k] as i64) < 64 || (b[k] as i64) > 126) { k = k + 1; }
                    if k < n {
                        let seq = raw.slice(i + 2, k + 1);
                        if seq == "5~" { picker_jump(picker, -page); }
                        else if seq == "6~" { picker_jump(picker, page); }
                        else if seq == "1~" || seq == "7~" { picker.set("sel", j::num(0)); }
                        else if seq == "4~" || seq == "8~" {
                            let fl = j::field(picker, "filtered").len() as i64;
                            picker.set("sel", j::num(if fl > 0 { fl - 1 } else { 0 }));
                        }
                        i = k + 1;
                        continue;
                    }
                    i = n;
                    continue;
                }
            }
            i = i + 2;
            continue;
        }
        if c >= 32 && c != 127 {
            let start = i;
            while i < n && (b[i] as i64) >= 32 && (b[i] as i64) != 127 { i = i + 1; }
            let mut q = j::text(picker, "query");
            q.push_str(raw.slice(start, i));
            j::put(picker, "query", q);
            j::put(picker, "status", "");
            picker_refilter(picker, String::new());
            continue;
        }
        i = i + 1;
    }
}

fn picker_visible_cap(height: i64) -> i64 {
    let mut cap = height - 8;
    if cap > 12 { cap = 12; }
    if cap < 3 { cap = 3; }
    cap
}

pub fn model_picker_render(cfg: &Json, picker: &Json, cols: i64, height: i64, color: bool) -> Json {
    let out = j::obj();
    let w = clamp_cols(if cols < 28 { 28 } else { cols });
    let inner = if w > 4 { w - 4 } else { 20 };
    let horiz = rep("─", w - 2);
    let all = j::field(picker, "all");
    let filtered = j::field(picker, "filtered");
    let total = all.len() as i64;
    let count = filtered.len() as i64;
    let query = j::text(picker, "query");
    let refreshing = j::truth(picker, "refreshing");
    let status = j::text(picker, "status");
    let mut sel = j::int(picker, "sel");
    if count <= 0 { sel = 0; }
    else if sel >= count { sel = count - 1; }
    else if sel < 0 { sel = 0; }
    picker.set("sel", j::num(sel));

    let vis_cap = picker_visible_cap(height);
    let mut scroll = j::int(picker, "scroll");
    if sel < scroll { scroll = sel; }
    if sel >= scroll + vis_cap { scroll = sel - vis_cap + 1; }
    if scroll < 0 { scroll = 0; }
    if count > vis_cap && scroll > count - vis_cap { scroll = count - vis_cap; }
    if count <= vis_cap { scroll = 0; }
    picker.set("scroll", j::num(scroll));

    let mut head_left = format!("{}", p_style("Select model", "bright", true, color));
    let mut count_str = if query.trim_c() != "" {
        format!(" · {}/{}", count, total)
    } else if total > 0 {
        format!(" · {} available", total)
    } else {
        String::new()
    };
    if count > vis_cap {
        count_str.push_str(format!(" ({}/{})", sel + 1, count));
    }
    if count_str != "" { head_left.push_str(p_style(count_str, "muted", false, color)); }
    if refreshing { head_left.push_str(p_style(" · refreshing…", "accent", false, color)); }

    let cur_p = j::text(cfg, "provider");
    let cur_m = j::text(cfg, "model");
    let cur_e = j::text(cfg, "effort");
    let cur_desc = if cur_p != "" && cur_m != "" {
        if cur_e != "" { format!("{} / {} (effort: {})", cur_p, cur_m, cur_e) }
        else { format!("{} / {}", cur_p, cur_m) }
    } else { String::new() };
    let head_line = if cur_desc != "" {
        let lw = tui::visible_width_ansi(head_left.clone());
        let room = inner - lw - 2;
        if room >= 12 {
            let r_txt = tui::truncate(cur_desc, room);
            let rw = tui::width_of(r_txt.clone());
            let gap = if inner > lw + rw { inner - lw - rw } else { 1 };
            format!("{}{}{}", head_left, rep(" ", gap), p_style(r_txt, "dim", false, color))
        } else { head_left }
    } else { head_left };

    let filter_room = if inner > 2 { inner - 2 } else { 8 };
    let mut shown_q = query.clone();
    if tui::width_of(shown_q.clone()) > filter_room {
        while shown_q.len() > 0 && tui::width_of(shown_q.clone()) > filter_room {
            let b = shown_q.as_bytes();
            let mut step: usize = 1;
            while step < b.len() && ((b[step] as i64) & 192) == 128 { step = step + 1; }
            shown_q = shown_q.slice(step, shown_q.len());
        }
    }
    let filter_row = if query == "" {
        format!("{}{}", p_style("> ", "accent", true, color), p_style(tui::truncate("Type to filter…", filter_room), "dim", false, color))
    } else {
        format!("{}{}", p_style("> ", "accent", true, color), p_style(shown_q.clone(), "bright", false, color))
    };
    let cursor_col = 4 + (if query == "" { 0 } else { tui::width_of(shown_q) });

    let mut lines: Vec<String> = Vec::new();
    lines.push(p_style(format!("╭{}╮", horiz), "dim", false, color));
    lines.push(box_frame_row(head_line, inner, color));
    lines.push(box_frame_row(filter_row, inner, color));
    lines.push(p_style(format!("├{}┤", horiz), "dim", false, color));

    if count == 0 {
        if total == 0 {
            lines.push(box_frame_row(p_style(tui::truncate("  No models discovered yet.", inner), "muted", false, color), inner, color));
            lines.push(box_frame_row(p_style(tui::truncate("  Type <provider>/<model>[@effort] + Enter, or add models/workers in config.json.", inner), "dim", false, color), inner, color));
        } else {
            lines.push(box_frame_row(p_style(tui::truncate(format!("  No models matching \"{}\".", query), inner), "muted", false, color), inner, color));
            lines.push(box_frame_row(p_style(tui::truncate("  Backspace to broaden, or type <provider>/<model> and press Enter.", inner), "dim", false, color), inner, color));
        }
    } else {
        let end = if scroll + vis_cap < count { scroll + vis_cap } else { count };
        let mut idx = scroll;
        while idx < end {
            let item = j::item(&filtered, idx as usize);
            let is_sel = idx == sel;
            let is_cur = j::truth(&item, "current");
            let prov = j::text(&item, "provider");
            let model = j::text(&item, "model");
            let lbl = j::text(&item, "label");
            let src = j::text(&item, "source");
            let eff = picker_selected_effort(picker, &item);

            let marker = if is_sel {
                p_style("▸ ", "accent", true, color)
            } else if is_cur {
                p_style("● ", "accent", false, color)
            } else {
                String::from("  ")
            };

            let tag_txt = if is_cur { String::from("current") } else { src };
            let eff_txt = if is_sel {
                format!("← {} →", if eff != "" { eff } else { String::from("default") })
            } else { eff };

            let mut right_plain_w: i64 = 0;
            let mut right_styled = String::new();
            if eff_txt != "" {
                right_plain_w = tui::width_of(eff_txt.clone());
                right_styled = p_style(eff_txt.clone(), if is_sel { "accent" } else { "muted" }, false, color);
            }
            if tag_txt != "" {
                if right_plain_w > 0 {
                    right_plain_w = right_plain_w + 2;
                    right_styled.push_str("  ");
                }
                right_plain_w = right_plain_w + tui::width_of(tag_txt.clone());
                right_styled.push_str(p_style(tag_txt, if is_cur { "accent" } else { "dim" }, false, color));
            }

            let route_raw = format!("{} / {}", prov, model);
            let left_budget = if inner > 2 + right_plain_w + 2 { inner - 2 - right_plain_w - 2 } else { inner - 2 };
            let route_shown = tui::truncate(route_raw, left_budget);
            let rw = tui::width_of(route_shown.clone());
            let mut left_styled = format!(
                "{}{}",
                marker,
                p_style(route_shown, if is_sel { "bright" } else { "text" }, is_sel, color)
            );
            let mut left_w = 2 + rw;

            if lbl != "" && left_budget > rw + 6 {
                let lbl_room = left_budget - rw - 2;
                let lbl_shown = tui::truncate(lbl, lbl_room);
                let lw2 = tui::width_of(lbl_shown.clone());
                if lw2 > 0 {
                    left_styled.push_str("  ");
                    left_styled.push_str(p_style(lbl_shown, if is_sel { "muted" } else { "dim" }, false, color));
                    left_w = left_w + 2 + lw2;
                }
            }

            let row_content = if right_plain_w > 0 && inner > left_w + right_plain_w {
                format!("{}{}{}", left_styled, rep(" ", inner - left_w - right_plain_w), right_styled)
            } else {
                left_styled
            };
            lines.push(box_frame_row(row_content, inner, color));
            idx = idx + 1;
        }
    }

    let footer = if status != "" {
        p_style(tui::truncate(status, inner), "warning", false, color)
    } else {
        let mut foot_txt = String::from("↑↓ select · ←→ effort · type to filter · Enter apply · ^R refresh · Esc");
        if count > vis_cap {
            let above = scroll;
            let below = count - (scroll + vis_cap);
            if above > 0 && below > 0 { foot_txt = format!("↑{} ↓{} · {}", above, below, foot_txt); }
            else if below > 0 { foot_txt = format!("↓{} more · {}", below, foot_txt); }
            else if above > 0 { foot_txt = format!("↑{} above · {}", above, foot_txt); }
        }
        p_style(tui::truncate(foot_txt, inner), "dim", false, color)
    };
    lines.push(box_frame_row(footer, inner, color));
    lines.push(p_style(format!("╰{}╯", horiz), "dim", false, color));

    let body = lines.join("\r\n");
    j::put(&out, "body", body);
    out.set("rows", j::num(lines.len() as i64));
    out.set("cursor_row", j::num(2));
    out.set("cursor_col", j::num(cursor_col));
    out
}

fn draw_model_picker_frame(cfg: &Json, picker: &Json) {
    let color = tui::use_color();
    let cols = tui::term_width();
    let height = terminal_height();
    let redraw = j::int(cfg, "draw_cols") != cols || j::int(cfg, "draw_rows") != height;
    let mut frame = if redraw { frame_start(cfg, cols, height) } else { String::from("\x1b[?2026h\x1b[?25l") };
    let old_rows = j::int(cfg, "live_rows");
    let old_cursor = j::int(cfg, "cursor_row");
    let rendered = model_picker_render(cfg, picker, cols, height, color);
    let live = j::text(&rendered, "body");
    let live_phys = j::int(&rendered, "rows");
    let cur_row = j::int(&rendered, "cursor_row");
    let x = j::int(&rendered, "cursor_col");
    let up_from_bottom = live_phys - 1 - cur_row;
    let show_cur = if j::truth(cfg, "unfocused") { "\x1b[?25l" } else { "\x1b[?25h" };
    let rows = j::text(cfg, "pending_rows");
    let previous = j::text(cfg, "live_frame");
    let stationary = old_rows > 0 && rows == "" && old_rows == live_phys;
    if stationary && previous == live && cur_row == old_cursor && x == j::int(cfg, "cursor_col") && j::truth(cfg, "unfocused") == j::truth(cfg, "drawn_unfocused") {
        return;
    }
    if stationary {
        frame.push_str(patch_live_rows(previous, live.clone(), cols, old_cursor, cur_row));
    } else if old_rows > 0 {
        if old_cursor > 0 { frame.push_str(format!("\x1b[{}A", old_cursor)); }
        frame.push_str(overwrite_rows(format!("{}{}", rows, live), old_rows, cols));
    } else if redraw {
        frame.push_str(overwrite_rows(format!("{}{}", rows, live), 0, cols));
        let rphys = j::int(cfg, "replay_phys");
        if rphys >= 0 && rphys + live_phys < height { frame.push_str("\r\n\x1b[0J\x1b[1A"); }
        cfg.set("replay_phys", j::num(-1));
    } else {
        frame.push_str(rows.replace("\n", "\r\n"));
        frame.push_str(live.clone());
    }
    if !stationary { frame.push_str(move_rows(-up_from_bottom)); }
    frame.push_str("\r");
    if x > 0 { frame.push_str(format!("\x1b[{}C", x)); }
    frame.push_str(show_cur);
    frame.push_str("\x1b[?2026l");
    emit(cfg, frame);
    j::put(cfg, "pending_rows", "");
    j::put(cfg, "live_frame", live);
    cfg.set("cursor_col", j::num(x));
    cfg.set("drawn_unfocused", j::flag(j::truth(cfg, "unfocused")));
    cfg.set("last_draw_ms", j::num(std::time::monotonic_ns() / 1000000));
    cfg.set("cursor_row", j::num(if cur_row < height { cur_row } else { height - 1 }));
    cfg.set("live_rows", j::num(if live_phys <= height { live_phys } else { height }));
}

fn translate_picker_wheel(raw: String) -> String {
    let mut out = String::new();
    let mut rest = raw;
    while rest.contains("\x1b[<64;") {
        out.push_str("\x1b[A");
        rest = rest.replacen("\x1b[<64;", "\x1b[<99;", 1);
    }
    while rest.contains("\x1b[<65;") {
        out.push_str("\x1b[B");
        rest = rest.replacen("\x1b[<65;", "\x1b[<99;", 1);
    }
    out
}

pub fn run_model_picker(cfg: &Json, initial_filter: String) {
    let entered_raw = !j::truth(cfg, "session_raw") && std::term::raw_enter();
    let picker = model_picker_init(models::discover(cfg), initial_filter);
    let mut probe_ch: i64 = 0;
    let mut manual_refresh = false;
    if models::should_probe_agy(false) {
        probe_ch = models::start_agy_probe_async(cfg);
        if probe_ch > 0 { picker.set("refreshing", j::flag(true)); }
    }
    let pst = j::obj();
    pst.set("pasting", j::num(0));
    j::put(&pst, "ctrl_carry", "");
    pst.set("ctrl_carry_ts", j::num(0));
    draw_model_picker_frame(cfg, &picker);
    let mut idle: i64 = 0;

    while j::int(&picker, "action") == 0 {
        if signals::pending() { picker.set("action", j::num(2)); break; }
        if probe_ch > 0 {
            match std::sync::channel_try_recv(probe_ch) {
                Some(raw_res) => {
                    std::sync::channel_drop(probe_ch);
                    probe_ch = 0;
                    picker.set("refreshing", j::flag(false));
                    let res = j::parse_json(raw_res);
                    let filtered = j::field(&picker, "filtered");
                    let cur_sel = j::int(&picker, "sel");
                    let keep_key = if cur_sel >= 0 && (cur_sel as usize) < filtered.len() {
                        let it = j::item(&filtered, cur_sel as usize);
                        models::route_key(j::text(&it, "provider"), j::text(&it, "model"))
                    } else { String::new() };
                    invalidate_menu_models(cfg);
                    picker.set("all", models::discover(cfg));
                    picker_refilter(&picker, keep_key);
                    if manual_refresh && !j::truth(&res, "ok") {
                        let err = j::text(&res, "error");
                        if err != "" { j::put(&picker, "status", format!("Refresh: {}", err)); }
                    }
                    manual_refresh = false;
                    draw_model_picker_frame(cfg, &picker);
                }
                None => {}
            }
        }
        let began = std::time::monotonic_ns();
        if !tui::hold_terminal(cfg) { std::time::sleep_ms(100); continue; }
        let key = std::term::read_key(100);
        if key.len() == 0 {
            if j::text(&pst, "ctrl_carry") != "" && std::time::unix_ms() - j::int(&pst, "ctrl_carry_ts") >= 250 {
                j::put(&pst, "ctrl_carry", "");
                pst.set("ctrl_carry_ts", j::num(0));
            }
            if std::time::monotonic_ns() - began < 20000000 { idle = idle + 1; } else { idle = 0; }
            if idle >= 25 { picker.set("action", j::num(2)); break; }
            if resized(cfg) { draw_model_picker_frame(cfg, &picker); }
            continue;
        }
        idle = 0;
        let mut burst = drain_input_burst(key);
        if burst == "\x1b" && j::text(&pst, "ctrl_carry") == "" {
            let follow = std::term::read_key(15);
            if follow.len() == 0 {
                picker.set("action", j::num(2));
                break;
            }
            burst.push_str(drain_input_burst(follow));
        }
        let wheel = translate_picker_wheel(burst.clone());
        let clean_key = process_input_controls(cfg, &pst, burst);
        let mut combined = wheel;
        combined.push_str(clean_key);
        if combined.len() == 0 {
            if j::truth(cfg, "dirty") {
                cfg.set("dirty", j::flag(false));
                draw_model_picker_frame(cfg, &picker);
            }
            continue;
        }
        let page = picker_visible_cap(terminal_height());
        picker_apply_key(&picker, combined, page);
        let act = j::int(&picker, "action");
        if act == 3 {
            picker.set("action", j::num(0));
            invalidate_menu_models(cfg);
            let filtered = j::field(&picker, "filtered");
            let cur_sel = j::int(&picker, "sel");
            let keep_key = if cur_sel >= 0 && (cur_sel as usize) < filtered.len() {
                let it = j::item(&filtered, cur_sel as usize);
                models::route_key(j::text(&it, "provider"), j::text(&it, "model"))
            } else { String::new() };
            picker.set("all", models::discover(cfg));
            picker_refilter(&picker, keep_key);
            if probe_ch == 0 {
                probe_ch = models::start_agy_probe_async(cfg);
                if probe_ch > 0 {
                    picker.set("refreshing", j::flag(true));
                    manual_refresh = true;
                }
            }
            draw_model_picker_frame(cfg, &picker);
            continue;
        }
        if act == 1 {
            let filtered = j::field(&picker, "filtered");
            let sel = j::int(&picker, "sel");
            if sel >= 0 && (sel as usize) < filtered.len() {
                let chosen = j::item(&filtered, sel as usize);
                let eff = picker_selected_effort(&picker, &chosen);
                let ok = apply_model_choice(
                    cfg,
                    j::text(&chosen, "provider"),
                    j::text(&chosen, "model"),
                    eff,
                    true,
                    j::text(&chosen, "baseUrl"),
                    j::text(&chosen, "configDir")
                );
                if !ok { picker.set("action", j::num(0)); draw_model_picker_frame(cfg, &picker); continue; }
                break;
            }
            let q = j::text(&picker, "query").trim_c();
            let q_parts = split_ws(q.clone());
            let looks_like_route = q.contains("/") || (q_parts.len() >= 2 && config::known_provider(q_parts[0].clone()));
            if looks_like_route {
                let ok = apply_model_direct(cfg, q);
                if !ok { picker.set("action", j::num(0)); draw_model_picker_frame(cfg, &picker); continue; }
                break;
            }
            picker.set("action", j::num(0));
            j::put(&picker, "status", "No matching model · press Esc to cancel or type <provider>/<model>");
            draw_model_picker_frame(cfg, &picker);
            continue;
        }
        if act == 0 {
            draw_model_picker_frame(cfg, &picker);
        }
    }

    if entered_raw {
        clear_working_banner(cfg);
        std::term::raw_exit();
    }
}

pub fn handle_slash(cfg: &Json, root: &Json, raw_line: String) -> i64 {
    let line = raw_line.trim_c();
    if !line.starts_with("/") { return 0; }
    if images::extract_image_paths(line.clone()).len() > 0 { return 0; }
    let mut cmd = line.clone();
    let mut arg = String::new();
    let sp: i64 = line.find(" ");
    if sp > 0 {
        cmd = line.slice(0, sp as usize);
        arg = line.slice((sp as usize) + 1, line.len()).trim_c();
    }
    let low = cmd.to_lower();

    if low == "/quit" || low == "/exit" || low == "/q" {
        return 2;
    }

    if low == "/help" || low == "/?" {
        let mut msg = String::new();
        let cmds = slash_catalog();
        let mut i: usize = 0;
        while i < cmds.len() {
            let pair = j::item(&cmds, i);
            let c = j::item(&pair, 0).as_str();
            let d = j::item(&pair, 1).as_str();
            if i > 0 { msg.push_str("\n"); }
            msg.push_str(format!("{}{}  {}", c, rep(" ", if 10 > (c.len() as i64) { 10 - (c.len() as i64) } else { 1 }), d));
            i = i + 1;
        }
        msg.push_str("\nKeys: Tab complete · ↑/↓ history · Ctrl-R reload · Ctrl-C clear/exit · Ctrl-D exit");
        render_note(cfg, msg, "muted");
        return 1;
    }

    if low == "/clear" {
        let persist = !j::truth(cfg, "no-persist") && j::text(cfg, "session") != "";
        if persist && !store::acquire_turn_lock(cfg) {
            render_note(cfg, "session is already running in another Gauss process", "error");
            return 1;
        }
        cfg.remove("readonly_session");
        root.set("messages", j::arr());
        root.set("todos", j::arr());
        root.set("turn", j::num(0));
        root.remove("codexCacheKey");
        root.set("sessionUsage",j::obj());
        root.set("usage",j::obj());
        cfg.set("live_todos", j::arr());
        start_screen(cfg,true);
        if persist {
            store::discard_steps(cfg);
            store::save(j::text(cfg, "session"), root);
            store::note_saved(cfg);
            cfg.set("meta_force", j::flag(true));
            store::write_meta(cfg, root, "idle");
            cfg.remove("meta_force");
            save_screen(cfg);
            store::release_turn_lock(cfg);
        }
        ui_transcript::start_over(cfg, &j::arr());
        render_note(cfg, "Conversation cleared.", "muted");
        return 1;
    }

    if low == "/new" {
        let persist = !j::truth(cfg, "no-persist");
        cfg.remove("readonly_session");
        if persist {
            let sroot = config::sessions_root();
            if sroot == "" { render_note(cfg, "Cannot start a new saved session: invalid sessions directory.", "error"); return 1; }
            let new_path = config::abs_path(format!("{}/{}-{}/transcript.json", sroot, std::time::unix_ms(), std::time::monotonic_ns()));
            if new_path == "" { render_note(cfg, "Cannot start a new saved session: invalid sessions path.", "error"); return 1; }
            save_screen(cfg);
            if !config::export_session(new_path.clone(),false) { render_note(cfg,"Cannot lock the new session.","error"); return 1; }
            j::put(cfg, "session", new_path);
            usap::use_session(cfg);
        } else {
            j::put(cfg, "session", "");
            let _ = config::export_session("",false);
        }
        root.set("messages", j::arr());
        root.set("todos", j::arr());
        root.set("turn", j::num(0));
        root.remove("codexCacheKey");
        root.set("sessionUsage",j::obj());
        root.set("usage",j::obj());
        cfg.set("live_todos", j::arr());
        start_screen(cfg,true);
        if persist {
            store::save(j::text(cfg, "session"), root);
            store::note_saved(cfg);
            store::write_meta(cfg, root, "idle");
        }
        ui_transcript::start_over(cfg, &j::arr());
        render_note(cfg, "Started a new session.", "muted");
        return 1;
    }

    if low == "/resume" {
        if arg == "" {
            let ids = if j::truth(cfg, "no-persist") { config::list_session_ids_readonly(10) } else { config::list_session_ids(10) };
            if ids.len() == 0 {
                render_note(cfg, "No saved sessions found.", "muted");
                return 1;
            }
            let mut list = String::new();
            list.push_str("Recent sessions (use /resume <id>):");
            let mut i: usize = 0;
            while i < ids.len() {
                list.push_str(format!("\n  {}", ids[i]));
                i = i + 1;
            }
            render_note(cfg, list, "muted");
            return 1;
        }
        let target = config::resolve_session_path(arg.clone());
        if target == "" {
            render_note(cfg, format!("Session not found: {}", arg), "warning");
            return 1;
        }
        open_session(cfg,root,target);
        return 1;
    }

    if low == "/continue" {
        let target = previous_session(cfg);
        if target == "" { render_note(cfg, "No other saved conversation found.", "muted"); }
        else { open_session(cfg,root,target); }
        return 1;
    }

    if low == "/model" {
        if arg == "" {
            if j::truth(cfg, "tui") && tui::is_interactive() && std::io::is_tty() {
                run_model_picker(cfg, String::new());
            } else {
                let list = models::discover(cfg);
                render_note(cfg, models::format_plain_list(cfg, &list), "muted");
            }
            return 1;
        }
        let parts = split_ws(arg.clone());
        if parts.len() == 1 && !parts[0].contains("/") && !parts[0].contains("@") && j::truth(cfg, "tui") && tui::is_interactive() && std::io::is_tty() {
            let catalog = models::discover(cfg);
            let exact = models::find_exact_model(&catalog, parts[0].clone(), j::text(cfg, "provider"));
            if !exact.has("model") {
                let matched = models::filter_models(&catalog, parts[0].clone());
                if matched.len() > 0 {
                    run_model_picker(cfg, parts[0].clone());
                    return 1;
                }
            }
        }
        apply_model_direct(cfg, arg);
        return 1;
    }

    if low == "/thinking" || low == "/effort" {
        if arg == "" {
            let cur = j::text(cfg, "effort");
            render_note(cfg, format!("Thinking effort: {} (options: off, minimal, low, medium, high, xhigh, max)", if cur == "" { "default" } else { cur }), "muted");
            return 1;
        }
        let lvl = arg.to_lower();
        if lvl == "off" || lvl == "minimal" || lvl == "low" || lvl == "medium" || lvl == "high" || lvl == "xhigh" || lvl == "max" {
            j::put(cfg, "effort", if lvl == "off" { "" } else { lvl.clone() });
            config::remember_route(cfg);
            render_note(cfg, format!("Thinking effort set to {}.", lvl), "accent");
        } else {
            render_note(cfg, format!("Unknown effort '{}' (use off|minimal|low|medium|high|xhigh|max).", arg), "warning");
        }
        return 1;
    }

    if low == "/session" || low == "/context" {
        let m = usage_metrics(cfg);
        let msgs = j::field(root, "messages");
        let st = store::stats(&msgs);
        let ctx_p = clamp_pct(j::int(&m, "ctx_tokens"), j::int(&m, "ctx_window"));
        let cache_p = j::int(&m, "cache_pct");
        let cache_str = if cache_p >= 0 { format!("{}%", cache_p) } else { "n/a" };
        let info = format!(
            "Route: {} / {} {}\nContext: {}% ({} / {}) · {} messages · turn {}\nUsage: {} tok total · cache hit {}\nWorkspace: {}\nTranscript: {}",
            j::text(cfg, "provider"),
            j::text(cfg, "model"),
            if j::text(cfg, "effort") != "" { format!("({})", j::text(cfg, "effort")) } else { String::new() },
            ctx_p,
            fmt_tokens(j::int(&m, "ctx_tokens")),
            fmt_tokens(j::int(&m, "ctx_window")),
            j::int(&st, "messages"),
            j::int(root, "turn"),
            fmt_tokens(j::int(&m, "total_tokens")),
            cache_str,
            j::text(cfg, "cwd"),
            if j::text(cfg, "session") != "" { j::text(cfg, "session") } else { "(ephemeral)" }
        );
        render_note(cfg, info, "muted");
        return 1;
    }

    if low == "/compact" {
        let res = compress::compact_session(cfg, root);
        let err = j::text(&res, "error");
        if err != "" {
            render_note(cfg, err, "error");
            return 1;
        }
        let before = j::field(&res, "before");
        let after = j::field(&res, "after");
        if j::truth(&res, "changed") {
            let caught_msgs = if res.get("caught_up").is_array() { j::field(&res, "caught_up") } else { j::arr() };
            let caught = conversation_entries(&caught_msgs, 0);
            if j::truth(&res, "rebuilt") { cfg.set("display_log", j::arr()); }
            let mut ei: usize = 0;
            while ei < caught.len() {
                let entry = j::item(&caught, ei);
                if j::truth(cfg, "tui") { commit(cfg, entry); }
                else {
                    let log = if cfg.get("display_log").is_array() { j::field(cfg, "display_log") } else { j::arr() };
                    log.push(entry);
                    cfg.set("display_log", log);
                }
                ei = ei + 1;
            }
            let kept = j::int(&res, "kept");
            render_note(cfg, if kept >= 0 { agent::recovered_note(kept) } else { format!("Another Gauss went on with this conversation. It has {} messages now.", j::int(&before, "messages")) }, "warning");
        }
        render_note(cfg, format!(
            "Compacted context: ~{} → ~{} tok ({} messages).",
            fmt_tokens(j::int(&before, "tokens")),
            fmt_tokens(j::int(&after, "tokens")),
            j::int(&after, "messages")
        ), "accent");
        return 1;
    }

    if low == "/copy" {
        let reply = last_assistant_text(root);
        if reply == "" {
            render_note(cfg, "No assistant reply to copy yet.", "muted");
        } else if copy_to_clipboard(reply) {
            render_note(cfg, "Copied last assistant reply to clipboard.", "success");
        } else {
            render_note(cfg, "Clipboard copy failed (pbcopy/wl-copy/xclip not available).", "warning");
        }
        return 1;
    }

    if low == "/export" {
        let dest = if arg != "" { arg } else { std::path::join(j::text(cfg, "cwd"), format!("gauss-export-{}.md", std::time::unix_ms())) };
        let msgs = j::field(root, "messages");
        let mut md = format!("# Gauss Conversation\n\n- Provider: `{}`\n- Model: `{}`\n\n", j::text(cfg, "provider"), j::text(cfg, "model"));
        let mut i: usize = 0;
        while i < msgs.len() {
            let m = j::item(&msgs, i);
            let role = j::text(&m, "role");
            if role == "user" || role == "assistant" {
                let blocks = j::blocks(&m);
                let txt = j::plain(&blocks);
                if txt.trim_c() != "" {
                    md.push_str(format!("## {}\n\n{}\n\n", if role == "user" { "User" } else { "Assistant" }, txt));
                }
            }
            i = i + 1;
        }
        if std::fs::write_atomic(dest.clone(), md).is_ok() {
            render_note(cfg, format!("Exported conversation to {}", dest), "success");
        } else {
            render_note(cfg, format!("Could not write {}", dest), "error");
        }
        return 1;
    }

    if low == "/login" {
        let res = login::run(cfg, arg);
        render_note(cfg, j::text(&res, "note"), j::text(&res, "tone"));
        return 1;
    }

    if low == "/update" {
        render_note(cfg, update::check_note(), "muted");
        return 1;
    }

    render_note(cfg, format!("Unknown command '{}' — type /help for commands.", cmd), "warning");
    1
}

// ---- unit tests ----

#[test]
fn chrome_header_and_user_band() {
    let h80 = header_row(80, false);
    assert!(h80.starts_with("GAUSS"));
    assert!(!h80.contains("◆"));
    assert!(h80.ends_with("PARETO CYBERNETICS"));
    assert_eq!(tui::width_of(h80), 80);

    let h45 = header_row(45, false);
    assert!(h45.ends_with("PARETO CYBERNETICS"));
    assert_eq!(header_row(24, false), "GAUSS");
    assert_eq!(header_row(25, false), "GAUSS  PARETO CYBERNETICS");
    assert_eq!(tui::visible_width_ansi(header_row(65, true)), 65);
    assert_eq!(fg_code("brand", false, true), "38;2;255;59;40");
    assert_eq!(fg_code("brand", true, false), "38;5;196");
    assert_eq!(tui::width_of(h45), 45);

    let ub = user_band_text("hello world", 40, false);
    assert_eq!(tui::width_of(ub.clone()), 40);
    assert!(ub.starts_with(" hello world"));
}

#[test]
fn chrome_status_band_and_meter() {
    let m = j::parse_json("{\"ctx_tokens\":30000,\"ctx_window\":1000000,\"total_tokens\":12300,\"cache_pct\":95,\"costUsd\":2.712}");
    let b = status_band_text("claude-sonnet-5-5", "high", "complete", 2000, &m, 100, false);
    assert!(b.contains("✓ complete 2s"));
    assert!(b.contains("$2.712"));
    assert!(b.starts_with("claude-sonnet-5-5 · high"));
    assert!(!b.contains("◆"));
    assert!(b.contains("━"));
    assert!(b.contains("─"));
    assert!(b.contains("◫ 3%/1M"));
    assert!(b.contains("12.3k tok"));
    assert!(b.contains("95% cache"));
    assert_eq!(tui::width_of(b), 100);

    let mut cols: i64 = 20;
    while cols < 120 {
        let first = status_band_text("claude-opus-5-6", "high", "running", 0, &m, cols, false).split("\n").len();
        assert_eq!(status_band_text("claude-opus-5-6", "high", "thinking", 11000, &m, cols, false).split("\n").len(), first);
        assert_eq!(status_band_text("claude-opus-5-6", "high", "responding", 3599000, &m, cols, false).split("\n").len(), first);
        cols = cols + 1;
    }
    let narrow = status_band_text("very-long-model-identifier-v9", "high", "thinking", 4000, &m, 36, false);
    let rows = narrow.split("\n");
    assert!(rows[0].contains("thinking 4s"));
    assert!(!rows[0].contains("turn "));
    assert!(!rows[0].contains("◆"));
    assert!(tui::width_of(rows[0].clone()) <= 36);
    assert!(tui::width_of(rows[1].clone()) <= 36);
}

#[test]
fn chrome_todo_box_and_slash_menu() {
    let tasks = j::parse_json("[{\"task\":\"build binary\",\"status\":\"done\"},{\"task\":\"test PTY\",\"status\":\"in_progress\"},{\"task\":\"ship release\",\"status\":\"pending\"}]");
    let box_txt = todo_box_text(&tasks, 60, false);
    let rows = box_txt.split("\n");
    assert_eq!(rows.len(), 6);
    assert!(rows[0].starts_with("╭─") && rows[0].ends_with("╮"));
    assert!(rows[1].contains("TODO 1/3 done"));
    assert!(rows[2].contains("[x] build binary"));
    assert!(rows[3].contains("[>] test PTY"));
    assert!(rows[4].contains("[ ] ship release"));
    assert!(rows[5].starts_with("╰") && rows[5].ends_with("╯"));
    assert!(!box_txt.contains("Ctrl+T"));

    // Closed, a long list shows the tasks around the current one; expanded, all of them, or as many as the pane has rows for.
    let long = j::arr();
    let mut i: i64 = 1;
    while i <= 20 {
        let t = j::obj();
        j::put(&t, "task", format!("step {};", i));
        j::put(&t, "status", if i < 4 { "done" } else { "pending" });
        long.push(t);
        i = i + 1;
    }
    let closed = todo_box_text_opt(&long, 60, false, false);
    assert!(closed.contains("Ctrl+T to expand") && closed.contains("step 4;") && closed.contains("more tasks") && !closed.contains("step 20;"));
    let open = todo_box_text_opt(&long, 60, false, true);
    assert!(open.contains("Ctrl+T to collapse") && open.contains("step 1;") && open.contains("step 20;") && !open.contains("more tasks"));
    assert_eq!(open.split("\n").len(), 23);
    let none = j::arr();
    let tight = j::text(&fit_panels(&none, &long, 60, false, false, true, 15), "todo");
    assert!(box_rows(tight.clone()) <= 14 && box_rows(tight.clone()) >= 12 && tight.contains("more tasks"));

    assert_eq!(slash_complete("/mo"), "/model");
    assert_eq!(slash_complete("/thinking h"), "/thinking high");
    let sugg = slash_menu_rows("/", "high", "", 80, false);
    assert_eq!(sugg.len(), 7);
    assert!(sugg[0].contains("/help"));
}

#[test]
fn chrome_token_and_elapsed_formatters() {
    assert_eq!(fmt_tokens(0), "0");
    assert_eq!(fmt_tokens(950), "950");
    assert_eq!(fmt_tokens(12345), "12.3k");
    assert_eq!(fmt_tokens(200000), "200k");
    assert_eq!(fmt_tokens(1000000), "1M");
    assert_eq!(fmt_tokens(1250000), "1.25M");
    assert_eq!(fmt_tokens(1048576), "1.05M");
    assert_eq!(fmt_tokens(16200000), "16.2M");
    assert_eq!(fmt_tokens(42700), "42.7k");
    assert_eq!(fmt_tokens(7892), "7.89k");
    assert_eq!(fmt_cost(2.7122), "$2.712");
    assert_eq!(fmt_cost(0.0099), "$0.010");
    assert_eq!(fmt_elapsed_short(5000), "5s");
    assert_eq!(fmt_elapsed_short(65000), "1m 5s");
    assert_eq!(clamp_pct(30000, 1000000), 3);
    assert_eq!(clamp_pct(2000000, 1000000), 100);
}

#[test]
fn chrome_empty_composer_matches_coordinator_contract() {
    let plain = empty_composer_line(false);
    assert_eq!(plain, "╰─   Message");
    let runs = j::parse_json("[{\"state\":\"running\",\"workers\":[{\"label\":\"audit-home\",\"model\":\"gpt-6.3\",\"status\":\"running\",\"startedAt\":0},{\"label\":\"audit-blog\",\"model\":\"gpt-6.3\",\"status\":\"queued\",\"startedAt\":0}]}]");
    let ubox = usap_box_text(&runs, 72, false);
    assert!(ubox.contains("Subagents · 1 working · 1 queued · 0/2 done"));
    assert!(ubox.contains("audit-home"));
    assert!(ubox.contains("audit-blog"));
    let pair = j::parse_json(r#"[{"runId":"u1","goal":"first only","workers":[{"label":"a","status":"running"}]},{"runId":"u2","workers":[{"label":"b","status":"running"}]}]"#);
    let expanded = usap_box_text_opt(&pair,80,false,true);
    assert!(expanded.contains("◆ a ") && expanded.contains("◆ b ") && !expanded.contains("u1") && !expanded.contains("u2") && !expanded.contains("first only"));
    let changed = j::parse_json(j::dump(&pair).replace("u2","u3"));
    assert!(usap_panel_sig(&pair,"") != usap_panel_sig(&changed,""));
    assert!(usap_panel_sig(&j::arr(),"u1 cancelled").contains("cancelled"));
    let exp = tool_burst_row("bash", "git status -s", true, 120, 80, false);
    assert!(exp.contains("• Explored git status -s"));
    let cmd = tool_burst_row("bash", "npm run build", true, 1200, 80, false);
    assert!(cmd.contains("✓ Ran npm run build"));
    let fail = tool_burst_row("bash", "false", false, 50, 80, false);
    assert!(fail.contains("! false"));
}

#[test]
fn chrome_mouse_click_and_focus_controls() {
    let cfg = j::obj();
    cfg.set("tui", j::flag(false));
    cfg.set("todo_expanded", j::flag(false));
    cfg.set("usap_expanded", j::flag(false));
    cfg.set("live_burst_expanded", j::flag(false));
    cfg.set("unfocused", j::flag(false));
    let log = j::arr();
    let burst = j::parse_json("{\"kind\":\"burst\",\"expanded\":false,\"calls\":[{\"name\":\"bash\",\"summary\":\"ls\",\"ok\":true,\"ms\":10},{\"name\":\"bash\",\"summary\":\"pwd\",\"ok\":true,\"ms\":12}]}");
    log.push(burst);
    cfg.set("display_log", log);
    let hits = j::parse_json("{\"todo\":{\"start\":10,\"end\":14},\"usap\":{\"start\":7,\"end\":9},\"live_burst\":{\"start\":5,\"end\":6},\"bursts\":[{\"idx\":0,\"start\":3,\"end\":4}]}");
    cfg.set("hit_spans", hits);

    let hist = j::arr();
    let st = tui::editor_state(&hist);

    // Split SGR mouse click on TODO row toggles todo_expanded with ZERO leaked text
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;12;"), "");
    assert_eq!(process_input_controls(&cfg, &st, "11M\x1b[<0;12;11m"), "");
    assert!(j::truth(&cfg, "todo_expanded"));
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;12;10M"), "");
    assert!(!j::truth(&cfg, "todo_expanded"));

    // Click on live thinking burst toggles live_burst_expanded
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;5;5M"), "");
    assert!(j::truth(&cfg, "live_burst_expanded"));

    // Click on USAP panel toggles usap_expanded
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;8;8M"), "");
    assert!(j::truth(&cfg, "usap_expanded"));

    // Click on committed burst toggles display_log[0].expanded
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;4;3M"), "");
    assert!(j::truth(&j::item(&j::field(&cfg, "display_log"), 0), "expanded"));

    // FocusOut hides hardware cursor state; FocusIn restores it; neither leaks text
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[O"), "");
    assert!(j::truth(&cfg, "unfocused"));
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[I"), "");
    assert!(!j::truth(&cfg, "unfocused"));

    // Mouse wheel & X10 release never leak into text; normal typing passes through
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<64;10;5Mhi\x1b[M#!!"), "hi");

    // Split right after bare ESC: SGR click, FocusOut, and Arrow key all reassemble cleanly
    assert_eq!(process_input_controls(&cfg, &st, "\x1b"), "");
    assert_eq!(process_input_controls(&cfg, &st, "[<0;12;11M"), "");
    assert!(j::truth(&cfg, "todo_expanded"));
    assert_eq!(process_input_controls(&cfg, &st, "\x1b"), "");
    assert_eq!(process_input_controls(&cfg, &st, "[O"), "");
    assert!(j::truth(&cfg, "unfocused"));
    assert_eq!(process_input_controls(&cfg, &st, "\x1b"), "");
    assert_eq!(process_input_controls(&cfg, &st, "[A"), "\x1b[A");
    assert!(!j::truth(&cfg, "unfocused"));
    assert_eq!(first_error_snippet("=== HEADER ===\nline 2\nTraceback (most recent call last):\nSyntaxError: bad", 80), "SyntaxError: bad");
    assert_eq!(first_error_snippet("Traceback (most recent call last):\n  File \"x.py\", line 1\n    w=api()\nKeyError: 'parse'\n[exit 1]", 80), "KeyError: 'parse'");
    assert_eq!(step_failure("persian-letters 171 845003\nraw\n\n[exit 1]", 80), "exit 1");
    assert_eq!(step_failure("wc: AGENTS.md: open: No such file or directory\n\n[exit 1]", 80), "wc: AGENTS.md: open: No such file or directory");
    assert_eq!(step_failure("\n[exit 1]", 80), "");
    assert_eq!(step_failure("invalid arguments for todo", 80), "invalid arguments for todo");
    assert_eq!(first_error_snippet("cargo:rerun-if-changed=../src/errors.js\nwarning: unused\nprocess timeout exceeded\n[exit -1]", 80), "process timeout exceeded");

    assert_eq!(step_failure("45 passed; 0 failed\n0 errors\n[exit 2]",80),"exit 2");
    assert_eq!(step_failure("0 errors\npanic: check failed\n[exit 1]",80),"panic: check failed");
    assert_eq!(step_failure("0 failed\n10 errors\n[exit 1]",80),"10 errors");
    assert_eq!(step_failure("error: retry\n[timeout 2s · killed]\n[exit -1]",80),"[timeout 2s · killed]");
    assert_eq!(step_failure("some output\ncancelled\n[exit -1]",120),"cancelled");
    assert_eq!(step_failure("the job was cancelled\n[exit 3]",120),"exit 3");
    // A title of a test and the frames of Node.js are not the reason.
    let tap = "TAP version 13\n# Subtest: a counter error keeps its place\nok 1 - a counter error keeps its place\n# Subtest: adds\nnot ok 2 - adds\n  error: 'Expected values to be strictly equal'\n[exit 1]";
    assert_eq!(step_failure(tap,120),"not ok 2 - adds");
    let node = "node:internal/modules/run_main:123\n    triggerUncaughtException(\n    ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'\n    at node:internal/modules/esm:1\n[exit 1]";
    assert_eq!(step_failure(node,120),"Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'");
    assert_eq!(step_failure("2 checks failed earlier\n  TypeError: x is not a function\n[exit 1]",120),"TypeError: x is not a function");
    assert_eq!(step_failure("PASS claude_code::claude_auth_error_detection (7469000 ns)\n130 passed; 0 failed\ntest_subagents_panel.py: error: unrecognized arguments: --bin\n[exit 2]",120),"test_subagents_panel.py: error: unrecognized arguments: --bin");
    assert_eq!(step_failure("PASS rpc (36 ms) — --rpc: ping, prompt, todos, error codes -32601, shutdown exit 0\n[exit 1]",120),"exit 1");
    assert_eq!(step_failure("PASS [page-wiping-error-handler-disarmed]\n[exit 1]",120),"exit 1");
    let rg_to = shown_call("g","bash","timeout 120 rg -n \"foo\" src/",true,false,10,"");
    assert!(is_grep_no_match_call(&rg_to));
    assert_eq!(step_failure("\n[exit 124]", 80), "exit 124");
    assert_eq!(step_failure("\n[exit 2]", 80), "exit 2");
    let rg_timeout = shown_call("g2","bash","timeout 120 rg -n \"foo\" src/",true,false,120000,"exit 124");
    assert!(!is_grep_no_match_call(&rg_timeout));
    let hint_rows = slash_menu_rows("", "high", "Reload queued · waiting for a safe pause", 50, false);
    assert_eq!(hint_rows.len(), 1);
    assert!(hint_rows[0].trim_c().starts_with("◆ Reload queued"));
    // The path of a compiled snippet fills the line on its own.
    let deep = format!("/srv/users/.cache/clack/cas/eval/e-{}.clack:1: panic: index out of bounds: index 6 >= length 1\n[exit 1]","0a".repeat(32));
    assert_eq!(step_failure(deep,120),"panic: index out of bounds: index 6 >= length 1");
    assert_eq!(step_failure("src/a.cl:12: panic: no value\n[exit 1]",120),"src/a.cl:12: panic: no value");
    let far = format!("Error: cannot open '/srv/users/{}/notes.txt': no such file\n[exit 1]","deep/".repeat(24));
    assert_eq!(step_failure(far,120),"Error: cannot open 'notes.txt': no such file");
    let fail = shown_call("a","bash","clack -e (+41 lines)",true,false,10,"SyntaxError: bad");
    let pass = shown_call("b","bash","clack -e (+41 lines)",true,true,15,"");
    let ambiguous = j::single(fail.clone());
    ambiguous.push(pass.clone());
    assert_eq!(burst_unrecovered_fail_indices(&ambiguous).len(),1);
    let args = j::parse_json(r#"{"command":"clack -e\ncheck A"}"#);
    identify_command(&fail,&args);
    identify_command(&pass,&j::parse_json(r#"{"command":"clack -e\ncheck B"}"#));
    let distinct = j::single(fail.clone());
    distinct.push(pass.clone());
    assert_eq!(burst_unrecovered_fail_indices(&distinct).len(),1);
    identify_command(&pass,&args);
    let rec_calls = j::single(fail);
    rec_calls.push(pass);
    let rec_rows = burst_entry_rows(&rec_calls, false, 100, false);
    assert!(rec_rows.contains("✓ 2 steps · 1 recovered · 2 commands"));
    assert!(!rec_rows.contains("SyntaxError"));

    // >3 unrecovered failures show the LATEST 3 plus "+N more failed"
    let many_fails = j::parse_json("[{\"name\":\"bash\",\"summary\":\"cmd1\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"err1\"},{\"name\":\"bash\",\"summary\":\"cmd2\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"err2\"},{\"name\":\"bash\",\"summary\":\"cmd3\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"err3\"},{\"name\":\"bash\",\"summary\":\"cmd4\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"err4\"},{\"name\":\"bash\",\"summary\":\"cmd5\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"err5\"}]");
    let mf_rows = burst_entry_rows(&many_fails, false, 100, false);
    assert!(mf_rows.contains("5 steps · 5 failed"));
    assert!(!mf_rows.contains("err1") && !mf_rows.contains("err2"));
    assert!(mf_rows.contains("err3") && mf_rows.contains("err4") && mf_rows.contains("err5"));
    assert!(mf_rows.contains("+2 more failed"));

    // Narrow pane preserves the error reason instead of letting a long command swallow it
    let long_fail = j::parse_json("{\"name\":\"bash\",\"summary\":\"very-long-command-name-with-many-arguments-and-flags-that-would-fill-the-pane\",\"done\":true,\"ok\":false,\"ms\":5,\"err\":\"SyntaxError: bad\"}");
    let narrow_row = burst_fail_tree_row(&long_fail, 50, false);
    assert!(narrow_row.contains("SyntaxError: bad"));
}

// The cut in `fit_rows` is the safety net; the rows must fit by themselves, or their last words are lost.
#[test]
fn chrome_live_steps_fit_every_pane() {
    let long = "ls -la ~/.cache/a-folder-with-a-very-long-name ~/Library/another-folder-with-a-very-long-name /tmp/and-one-more-of-them ~/and/a/last/one/that/goes/past/any/pane";
    let fail = format!("{{\"name\":\"bash\",\"summary\":\"{}\",\"done\":true,\"ok\":false,\"ms\":61000,\"err\":\"{}\"}}",long,long);
    let ok = format!("{{\"name\":\"bash\",\"summary\":\"{}\",\"done\":true,\"ok\":true,\"ms\":61000,\"err\":\"\"}}",long);
    let live = format!("{{\"name\":\"bash\",\"summary\":\"{}\",\"done\":false,\"started\":1,\"ms\":0,\"err\":\"\"}}",long);
    let mut sets: Vec<String> = Vec::new();
    sets.push(format!("[{}]",fail));
    sets.push(format!("[{}]",ok));
    sets.push(format!("[{}]",live));
    sets.push(format!("[{},{},{},{},{}]",fail,ok,fail,live,live));
    let mut i: usize = 0;
    while i < sets.len() {
        let cfg = j::obj();
        cfg.set("burst_calls",j::parse_json(sets[i].clone()));
        let mut cols: i64 = 40;
        while cols <= 140 {
            let mut open = 0;
            while open < 2 {
                cfg.set("live_burst_expanded",j::flag(open == 1));
                let rows = active_tool_rows(&cfg,cols,40,true);
                assert!(rows.len() > 0);
                let mut r: usize = 0;
                while r < rows.len() {
                    if tui::visible_width_ansi(rows[r].clone()) > cols { println!("{} columns: {}",cols,rows[r]); }
                    assert!(tui::visible_width_ansi(rows[r].clone()) <= cols);
                    r = r + 1;
                }
                open = open + 1;
            }
            cols = cols + 1;
        }
        i = i + 1;
    }
    let cfg = j::obj();
    cfg.set("burst_calls",j::parse_json(sets[0].clone()));
    assert!(active_tool_rows(&cfg,66,40,false)[0].ends_with("… failed"));
}

fn frame_test_cfg() -> Json {
    let cfg = j::obj();
    cfg.set("tui",j::flag(true));
    start_screen(&cfg,true);
    cfg.set("draw_cols",j::num(tui::term_width()));
    cfg.set("draw_rows",j::num(terminal_height()));
    cfg.set("started",j::num(std::time::monotonic_ns() / 1000000));
    j::put(&cfg,"model","m");
    j::put(&cfg,"phase","responding");
    let steer = tui::editor_state(&j::arr());
    steer.set("raw",j::flag(true));
    cfg.set("steer",steer);
    cfg.set("frame_sink",j::arr());
    cfg
}

#[test]
fn switching_model_refreshes_the_review_offer() {
    let prev = j::env("GAUSS_CONFIG_DIR");
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-review-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    std::env::set_var("GAUSS_CONFIG_DIR",dir.clone());
    assert!(std::fs::write_atomic(config::config_path(),r#"{"workers":{"review":["openai-chat/alpha","openai-chat/beta"]}}"#).is_ok());
    let cfg = frame_test_cfg();
    cfg.set("no-persist",j::flag(true));
    j::put(&cfg,"api-key","local");
    j::put(&cfg,"provider","openai-chat");
    usap::refresh_kinds(&cfg);
    assert_eq!(j::text(&j::field(&cfg,"kinds"),"text"),"review openai-chat/alpha");
    assert_eq!(handle_slash(&cfg,&j::obj(),"/model vendor/alpha"),1);
    assert_eq!(j::text(&j::field(&cfg,"kinds"),"text"),"review openai-chat/beta");
    std::env::set_var("GAUSS_CONFIG_DIR",prev);
    let _ = std::fs::remove_dir_all(dir);
}

fn sent_frames(cfg: &Json) -> Vec<String> {
    let sink = j::field(cfg,"frame_sink");
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < sink.len() { out.push(j::item(&sink,i).as_str()); i = i + 1; }
    cfg.set("frame_sink",j::arr());
    out
}

fn assert_one_frame(frames: &Vec<String>) {
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].split("\x1b[?2026h").len(), 2);
    assert_eq!(frames[0].split("\x1b[?2026l").len(), 2);
    assert!(frames[0].starts_with("\x1b[?2026h\x1b[?25l") && frames[0].ends_with("\x1b[?2026l"));
}

#[test]
fn chrome_shrunk_live_steps_leave_no_tall_gap() {
    let cfg = frame_test_cfg();
    j::put(&cfg,"phase","thinking");
    cfg.set("live_todos",j::parse_json("[{\"content\":\"one\",\"status\":\"pending\"}]"));
    let done = "{\"name\":\"bash\",\"summary\":\"ls\",\"done\":true,\"ok\":true,\"ms\":1,\"err\":\"\"}";
    let mut many = String::from("[");
    let mut i = 0;
    while i < 11 { many.push_str(format!("{},",done)); i = i + 1; }
    many.push_str(format!("{}]",done));
    cfg.set("burst_calls",j::parse_json(many));
    cfg.set("live_burst_expanded",j::flag(true));
    let tall = composer_above(&cfg,80,40,"band",1,false);
    cfg.set("live_burst_expanded",j::flag(false));
    let short = composer_above(&cfg,80,40,"band",1,false);
    assert!(j::int(&tall,"todo_start") > 10);
    // One step row, one separator and the slack.
    assert_eq!(j::int(&short,"todo_start"),2 + HELD_SLACK);
    assert_eq!(j::int(&composer_above(&cfg,80,40,"band",1,false),"todo_start"),2 + HELD_SLACK);
}

#[test]
fn chrome_same_frame_is_not_sent_again() {
    let cfg = frame_test_cfg();
    let st = j::field(&cfg,"steer");
    render_composer_block(&cfg,&st,"");
    assert_one_frame(&sent_frames(&cfg));
    render_composer_block(&cfg,&st,"");
    assert_eq!(sent_frames(&cfg).len(), 0);
    // Only the cursor changes: out of focus, and back.
    let _ = process_input_controls(&cfg,&st,"\x1b[O");
    assert_eq!(sent_frames(&cfg).len(), 0);
    assert!(j::truth(&cfg,"dirty"));
    render_composer_block(&cfg,&st,"");
    let blur = sent_frames(&cfg);
    assert_eq!(blur.len(),1);
    assert_eq!(blur[0],"\x1b[?2026h\x1b[?25l\x1b[?2026l");
    assert!(!blur[0].contains("\x1b[?25h"));
    let _ = process_input_controls(&cfg,&st,"\x1b[I");
    render_composer_block(&cfg,&st,"");
    assert!(sent_frames(&cfg)[0].ends_with("\x1b[?25h\x1b[?2026l"));
    // A cleared composer is drawn again.
    clear_working_banner(&cfg);
    render_composer_block(&cfg,&st,"");
    assert_eq!(sent_frames(&cfg).len(), 2);
}

#[test]
fn chrome_live_rows_are_drawn_over_in_place() {
    let cfg = frame_test_cfg();
    let st = j::field(&cfg,"steer");
    render_composer_block(&cfg,&st,"");
    let _ = sent_frames(&cfg);
    render_composer_block(&cfg,&st,"a hint");
    let grown = sent_frames(&cfg);
    assert_one_frame(&grown);
    assert!(grown[0].contains("a hint") && grown[0].contains("\x1b[K"));
    assert!(!grown[0].contains("\x1b[2K") && !grown[0].contains("\x1b[0J"));
    render_composer_block(&cfg,&st,"");
    let shrunk = sent_frames(&cfg);
    assert_one_frame(&shrunk);
    assert!(!shrunk[0].contains("\x1b[2K") && shrunk[0].contains("\r\n\x1b[0J\x1b[1A"));
    // A full row keeps its last cell; a tab leaves no old text under it.
    assert_eq!(overwrite_rows("abcd\r\nab",2,4), "\rabcd\r\nab\x1b[K");
    assert_eq!(overwrite_rows("a\tb",1,20), "\r\x1b[2Ka\tb");
}

#[test]
fn chrome_session_keeps_the_composer_between_turns() {
    let cfg = frame_test_cfg();
    cfg.set("session_raw",j::flag(true));
    stream_chunk(&cfg,"final line");
    let _ = sent_frames(&cfg);
    end_turn_steering(&cfg);
    let end = sent_frames(&cfg);
    assert_one_frame(&end);
    assert!(end[0].contains("final line") && end[0].contains("Message"));
    assert!(j::int(&cfg,"live_rows") > 0);
    render_user(&cfg,"next request");
    let next = sent_frames(&cfg);
    assert_one_frame(&next);
    assert!(next[0].contains("next request") && next[0].contains("Message"));
    end_screen(&cfg);
    assert_eq!(j::int(&cfg,"live_rows"),0);
}

#[test]
fn chrome_stream_chunk_is_one_frame() {
    let cfg = frame_test_cfg();
    poll_steering(&cfg);
    cfg.set("dirty",j::flag(true));
    let _ = sent_frames(&cfg);
    stream_chunk(&cfg,"one\ntwo\n| a | b |\n|---|---|\n| 1 | 2 |\nthree\npart");
    let mut frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    assert!(frames[0].contains("one") && frames[0].contains("two") && frames[0].contains("three") && frames[0].contains("part") && frames[0].contains("Message"));
    assert_eq!(j::text(&cfg,"pending_rows"), "");
    // A burst, the rest of the reply and its gap leave together, with the composer.
    cfg.set("burst_calls",j::parse_json("[{\"name\":\"bash\",\"summary\":\"ls\",\"done\":true,\"ok\":true,\"ms\":5,\"err\":\"\"}]"));
    render_assistant(&cfg,"part");
    frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    assert!(frames[0].contains("part") && frames[0].contains("Message"));
    render_note(&cfg,"a note","muted");
    frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    assert!(frames[0].contains("a note") && frames[0].contains("Message"));
    // A row that wraps is not drawn over row by row.
    stream_chunk(&cfg,format!("{}\n",rep("w",tui::term_width() + 5)));
    frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    // A standalone turn still clears the composer when returning terminal control.
    stream_chunk(&cfg,"last");
    let _ = sent_frames(&cfg);
    end_turn_steering(&cfg);
    frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    assert!(frames[0].contains("last") && !frames[0].contains("Message"));
    assert_eq!(j::int(&cfg,"frame_hold"), 0);
}

fn screen_test_cfg(name: String) -> Json {
    let cfg = frame_test_cfg();
    j::put(&cfg,"session",std::path::join(std::env::temp_dir(),format!("gauss-screen-{}-{}.json",name,std::time::monotonic_ns())));
    cfg
}

fn drop_screen_test(cfg: &Json) {
    let _ = std::fs::remove_file(j::text(cfg,"session"));
    let _ = std::fs::remove_file(screen_file(j::text(cfg,"session")));
}

#[test]
fn screen_is_rebuilt_from_an_old_transcript() {
    let msgs = j::parse_json(r#"[
        {"role":"system","content":"SECRETRULES"},
        {"role":"user","content":[{"type":"text","text":"first question"}]},
        {"role":"assistant","content":[{"type":"thinking","text":"HIDDENTHOUGHT"},{"type":"text","text":"Looking."},{"type":"tool_use","id":"c","name":"bash","input":{"command":"ls"}},{"type":"tool_use","id":"d","name":"bash","input":{"command":"false"}}]},
        {"role":"tool","tool_use_id":"c","name":"bash","content":"RAWOUTPUT\n[exit 0]","is_error":false},
        {"role":"tool","tool_use_id":"d","name":"bash","content":"boom: No such file or directory\n[exit 1]","is_error":true},
        {"role":"user","content":"[finish guard] You have open todos."},
        {"role":"assistant","content":"half an ans"},
        {"role":"user","content":"[output limit] Your reply was cut off there."},
        {"role":"assistant","content":"wer"},
        {"role":"user","content":"[workers] w1 still runs.","interrupted":true},
        {"role":"user","content":"second question"},
        {"role":"assistant","content":"Done.","notes":"HIDDENNOTE","steps":"\n- bash: make\n  all\n  => built\n     [exit 0]\n- bash: rm x\n  => rm: x: No such file or directory\n     [exit 1]"},
        {"role":"user","content":"third question"},
        {"role":"assistant","content":[{"type":"tool_use","id":"c","name":"todo","input":{"action":"init"}}]}
    ]"#);
    let log = conversation_entries(&msgs,0);
    let mut kinds = String::new();
    let mut i: usize = 0;
    while i < log.len() { kinds.push_str(format!("{} ",j::text(&j::item(&log,i),"kind"))); i = i + 1; }
    assert_eq!(kinds,"user assistant burst assistant user burst assistant user burst ");
    let first = j::field(&j::item(&log,2),"calls");
    assert!(first.len() == 2 && j::truth(&j::item(&first,0),"ok") && !j::truth(&j::item(&first,1),"ok"));
    assert_eq!(j::text(&j::item(&first,1),"err"),"boom: No such file or directory");
    assert_eq!(j::text(&j::item(&log,3),"text"),"half an answer");
    let ran = j::field(&j::item(&log,5),"calls");
    assert!(ran.len() == 2 && j::truth(&j::item(&ran,0),"ok") && !j::truth(&j::item(&ran,1),"ok"));
    // A call that never got its result is not shown as done well.
    assert_eq!(j::text(&j::item(&j::field(&j::item(&log,8),"calls"),0),"err"),"no result");
    let all = j::dump(&log);
    assert!(!all.contains("SECRETRULES") && !all.contains("HIDDEN") && !all.contains("RAWOUTPUT") && !all.contains("finish guard"));
}

#[test]
fn screen_copy_comes_back_once_and_later_messages_follow() {
    let cfg = screen_test_cfg("copy");
    let root = j::parse_json(r#"{"version":1,"turn":1,"todos":[{"id":1,"text":"ship","status":"pending"}],"sessionUsage":{"input":1200,"contextTokens":900},"messages":[{"role":"user","content":"ask one"},{"role":"assistant","content":"answer one"}]}"#);
    store::save(j::text(&cfg,"session"),&root);
    store::note_saved(&cfg);
    render_user(&cfg,"ask one");
    render_note(&cfg,"a hint","muted");
    cfg.set("burst_calls",j::parse_json(r#"[{"id":"x","name":"bash","summary":"ls","done":true,"ok":true,"ms":70,"err":""}]"#));
    render_assistant(&cfg,"answer one");
    render_note(&cfg,"a hint","muted");
    j::put(&cfg,"phase","complete");
    cfg.set("elapsed",j::num(4000));
    let before = j::dump(&root);
    save_screen(&cfg);
    // The transcript is what the model reads; it stays as it was.
    assert_eq!(j::dump(&store::load(j::text(&cfg,"session"))),before);

    let next = frame_test_cfg();
    j::put(&next,"session",j::text(&cfg,"session"));
    restore_screen(&next,&root);
    let shown = sent_frames(&next);
    let all = shown.join("");
    assert_eq!(all.split("ask one").len(),2);
    assert_eq!(all.split("answer one").len(),2);
    assert_eq!(all.split("a hint").len(),2);
    assert!(!all.contains("Resumed") && !all.contains("\x1b[3J"));
    let log = j::field(&next,"display_log");
    assert_eq!(log.len(),4);
    assert_eq!(j::int(&j::item(&j::field(&j::item(&log,1),"calls"),0),"ms"),70);
    assert_eq!(j::text(&next,"phase"),"complete");
    assert_eq!(j::int(&next,"elapsed"),4000);
    assert_eq!(j::int(&j::field(&next,"ui"),"contextTokens"),900);
    assert_eq!(j::field(&next,"live_todos").len(),1);
    // The next frame draws the composer and not the conversation again.
    render_composer_block(&next,&j::obj(),"");
    assert!(!sent_frames(&next).join("").contains("ask one"));

    // Messages from after the copy, also when compaction took earlier ones out.
    root.set("messages",j::parse_json(r#"[{"role":"assistant","content":"answer one"},{"role":"user","content":"ask two"}]"#));
    next.set("redraw",j::flag(true));
    restore_screen(&next,&root);
    assert_eq!(sent_frames(&next).len(),0);
    assert_eq!(j::field(&next,"display_log").len(),5);
    assert_eq!(j::text(&next,"phase"),"ready");
    render_composer_block(&next,&j::obj(),"");
    let again = sent_frames(&next);
    assert_one_frame(&again);
    assert_eq!(again[0].split("ask one").len(),2);
    assert_eq!(again[0].split("ask two").len(),2);
    drop_screen_test(&cfg);
}

#[test]
fn screen_copy_is_bounded_and_leaves_other_files_alone() {
    let cfg = screen_test_cfg("bound");
    let log = j::arr();
    let mut i: usize = 0;
    while i < SCREEN_ENTRIES + 50 { log.push(j::parse_json(format!("{{\"kind\":\"user\",\"text\":\"m{}\",\"secret\":\"PRIVATE\"}}",i))); i = i + 1; }
    let kept = newest_entries(&log);
    assert_eq!(j::field(&kept,"entries").len(),SCREEN_ENTRIES);
    assert!(j::truth(&kept,"cut") && j::dump(&kept).contains("\"m649\"") && !j::dump(&kept).contains("PRIVATE"));
    cfg.set("display_log",log);
    let root = j::parse_json(r#"{"version":1,"todos":[],"messages":[{"role":"user","content":"m"}]}"#);
    let session = j::text(&cfg,"session");
    let path = screen_file(session.clone());
    store::save(session.clone(),&root);
    store::note_saved(&cfg);
    assert!(std::fs::write_atomic(path.clone(),"{\"mine\":true}").is_ok());
    save_screen(&cfg);
    assert_eq!(std::fs::read_to_string(path.clone()).unwrap(),"{\"mine\":true}");
    let _ = std::fs::remove_file(path.clone());
    save_screen(&cfg);
    restore_screen(&cfg,&root);
    let back = j::field(&cfg,"display_log");
    assert_eq!(back.len(),SCREEN_ENTRIES + 1);
    assert_eq!(j::text(&j::item(&back,0),"text"),"Earlier messages are not shown.");
    // Another Gauss went on: its conversation is not this screen.
    root.set("turn",j::num(9));
    store::save(session.clone(),&root);
    let _ = std::fs::remove_file(path.clone());
    save_screen(&cfg);
    assert!(!std::fs::exists(path.clone()));
    store::note_saved(&cfg);
    save_screen(&cfg);
    assert!(std::fs::exists(path.clone()));
    // A cleared conversation leaves no copy.
    root.set("messages",j::arr());
    store::save(session,&root);
    store::note_saved(&cfg);
    save_screen(&cfg);
    assert!(!std::fs::exists(path));
    drop_screen_test(&cfg);
}


#[test]
fn chrome_wrapping_rows_and_replay_do_not_blank_screen() {
    let cfg = frame_test_cfg();
    let st = j::field(&cfg,"steer");
    render_composer_block(&cfg,&st,"");
    let _ = sent_frames(&cfg);
    // Wrapped log row overwrites in place with zero \x1b[2K or \x1b[0J pre-blanking.
    let long_line = format!("{}\n", rep("w", tui::term_width() + 7));
    stream_chunk(&cfg, long_line);
    let frames = sent_frames(&cfg);
    assert_one_frame(&frames);
    assert!(!frames[0].contains("\x1b[2K"));
    assert!(!frames[0].contains("\x1b[0J"));

    // Resize replay overwrites from home with zero row-by-row \x1b[2K pre-blanking loop.
    cfg.set("draw_cols", j::num(0));
    render_composer_block(&cfg, &st, "");
    let replayed = sent_frames(&cfg);
    assert_one_frame(&replayed);
    assert!(replayed[0].contains("\x1b[3J\x1b[1;1H"));
    assert!(!replayed[0].contains("\x1b[2K"));

    // overwrite_rows counts wrapped physical lines accurately.
    assert_eq!(overwrite_rows("abcdef", 2, 4), "\rabcdef\x1b[K");
    assert_eq!(overwrite_rows("abcdef", 3, 4), "\rabcdef\x1b[K\r\n\x1b[0J\x1b[1A");
    assert_eq!(overwrite_rows("abcdefgh", 2, 4), "\rabcdefgh");
}

#[test]
fn chrome_streaming_newlines_keep_todo_box_anchored() {
    let cfg = frame_test_cfg();
    j::put(&cfg,"phase","responding");
    cfg.set("live_todos",j::parse_json("[{\"content\":\"one\",\"status\":\"pending\"}]"));
    // Partial streamed line adds 1 stream row + 1 blank separator = 2 rows above TODO box.
    j::put(&cfg,"live_stream","partial line");
    let before = composer_above(&cfg,80,40,"band",1,false);
    assert_eq!(j::int(&before,"todo_start"), 2);
    // Committing that 1 line increments log_rev and clears live_stream; pending_rows holds 1 row.
    // Smooth held_rows keeps 1 blank row so the box stays at the exact same screen row (1 + 1 == 2).
    j::put(&cfg,"live_stream","");
    j::put(&cfg,"pending_rows","partial line\n");
    cfg.set("log_rev",j::num(j::int(&cfg,"log_rev") + 1));
    let after = composer_above(&cfg,80,40,"band",1,false);
    assert_eq!(j::int(&after,"todo_start"), 1);
}

#[test]
fn wheel_reports_are_eaten_and_left_clicks_still_toggle() {
    let cfg = j::parse_json("{\"hit_spans\":{\"todo\":{\"start\":10,\"end\":12}}}");
    let hist = j::arr();
    let st = tui::editor_state(&hist);
    // SGR wheel up, wheel down and release, between typed letters and on top of the TODO rows
    assert_eq!(process_input_controls(&cfg, &st, "a\x1b[<64;10;11Mb\x1b[<65;10;11Mc\x1b[<64;10;11md"), "abcd");
    // X10 wheel: the button byte is 32 + 64 or 32 + 65
    assert_eq!(process_input_controls(&cfg, &st, "e\x1b[M`*+f\x1b[Ma*+g"), "efg");
    // Reports cut in two
    assert_eq!(process_input_controls(&cfg, &st, "h\x1b[<6"), "h");
    assert_eq!(process_input_controls(&cfg, &st, "4;10;11Mi\x1b[M`"), "i");
    assert_eq!(process_input_controls(&cfg, &st, "*+j"), "j");
    assert!(!j::truth(&cfg, "todo_expanded"));
    assert_eq!(process_input_controls(&cfg, &st, "\x1b[<0;10;11M\x1b[<0;10;11m"), "");
    assert!(j::truth(&cfg, "todo_expanded"));
}

#[test]
fn chrome_stationary_rows_are_not_repainted() {
    let cfg = frame_test_cfg();
    let st = j::field(&cfg,"steer");
    cfg.set("live_todos",j::parse_json(r#"[{"content":"one","status":"pending"}]"#));
    stream_chunk(&cfg,"first");
    let initial = sent_frames(&cfg);
    assert!(initial[0].contains("TODO") && initial[0].contains("Message"));
    stream_chunk(&cfg," more");
    let delta = sent_frames(&cfg);
    assert_one_frame(&delta);
    assert!(delta[0].contains("first more"));
    assert!(!delta[0].contains("TODO") && !delta[0].contains("Message") && !delta[0].contains("responding"));
    assert!(!delta[0].contains("\n"));
    j::put(&st,"buf","draft");
    st.set("cur",j::num(5));
    render_composer_block(&cfg,&st,"");
    let typed = sent_frames(&cfg);
    assert_one_frame(&typed);
    assert!(typed[0].contains("draft") && !typed[0].contains("first") && !typed[0].contains("TODO"));
    st.set("cur",j::num(3));
    render_composer_block(&cfg,&st,"");
    let moved = sent_frames(&cfg);
    assert_eq!(moved.len(),1);
    assert!(!moved[0].contains("draft") && !moved[0].contains("\x1b[K") && moved[0].contains("\x1b[6C"));
    assert_eq!(process_input_controls(&cfg,&st,"\x0c"),"");
    assert!(resized(&cfg));
    render_composer_block(&cfg,&st,"");
    let replayed = sent_frames(&cfg);
    assert!(replayed[0].contains("TODO") && replayed[0].contains("draft"));
}

#[test]
fn chrome_streaming_newlines_keep_bare_status_anchored() {
    let cfg = frame_test_cfg();
    stream_chunk(&cfg,"partial");
    let before = j::int(&cfg,"cursor_row");
    stream_chunk(&cfg,"\n");
    assert_eq!(j::int(&cfg,"cursor_row") + 1,before);
    stream_chunk(&cfg,"next");
    assert_eq!(j::int(&cfg,"cursor_row"),before);
}

#[test]
fn chrome_table_header_does_not_disappear_or_leak_between_turns() {
    let cfg = frame_test_cfg();
    stream_chunk(&cfg,"| Name | Count |\n");
    assert!(sent_frames(&cfg).join("").contains("Count"));
    stream_chunk(&cfg,"| --- | --- |\n| alpha | 1 |\n");
    let _ = sent_frames(&cfg);
    tool_start(&cfg,"one","bash","ls",&j::obj());
    assert!(j::field(&cfg,"stream_table").len() == 0);
    assert!(j::dump(&j::field(&cfg,"display_log")).contains("alpha"));
}


#[test]
fn chrome_streaming_table_shows_trailing_partial_row() {
    let cfg = frame_test_cfg();
    stream_chunk(&cfg, "| Name | Count |\n| --- | --- |\n| alpha | 1 |\n");
    let _ = sent_frames(&cfg);
    stream_chunk(&cfg, "| beta | 2 |");
    let rows = live_stream_rows(&cfg, 80, false);
    let joined = rows.join("\n");
    assert!(joined.contains("alpha"));
    assert!(joined.contains("beta"));
}

#[test]
fn chrome_no_persist_resume_and_new_never_clobber_saved_session() {
    let prev = j::env("GAUSS_SESSIONS_DIR");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-nopersist-test-{}", std::time::monotonic_ns()));
    let sdir = std::path::join(dir.clone(), "old");
    let tpath = std::path::join(sdir.clone(), "transcript.json");
    let orig = "{\"version\":1,\"turn\":1,\"todos\":[],\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"KEEP_ME\"}]}]}";
    assert!(std::fs::create_dir_all(sdir).is_ok());
    assert!(std::fs::write_atomic(tpath.clone(), orig).is_ok());
    std::env::set_var("GAUSS_SESSIONS_DIR", dir.clone());
    let cfg = j::parse_json("{\"tui\":false,\"no-persist\":true,\"session\":\"\",\"cwd\":\"/tmp\"}");
    let root = j::parse_json("{\"version\":1,\"turn\":0,\"todos\":[],\"messages\":[]}");
    assert_eq!(handle_slash(&cfg, &root, "/resume old"), 1);
    assert_eq!(j::text(&cfg, "session"), "");
    assert_eq!(j::field(&root, "messages").len(), 1);
    assert_eq!(handle_slash(&cfg, &root, "/new"), 1);
    assert_eq!(j::text(&cfg, "session"), "");
    assert_eq!(j::field(&root, "messages").len(), 0);
    assert_eq!(handle_slash(&cfg, &root, "/clear"), 1);
    assert_eq!(std::fs::read_to_string(tpath).unwrap(), orig);
    std::env::set_var("GAUSS_SESSIONS_DIR", prev);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn model_picker_navigation_filtering_and_effort_cycling() {
    let all = j::parse_json(r#"[
        {"provider":"agy","model":"model-alpha","effort":"high","label":"Alpha High","source":"current","current":true,"efforts":[]},
        {"provider":"openai-codex","model":"model-beta","effort":"medium","label":"Beta Pro","source":"codex","current":false,"efforts":["low","medium","xhigh"]},
        {"provider":"claude-code","model":"model-gamma","effort":"high","label":"","source":"config","current":false,"efforts":[]}
    ]"#);
    let picker = model_picker_init(all, String::new());
    assert_eq!(j::int(&picker, "sel"), 0);

    picker_apply_key(&picker, String::from("\x1b[B\x1b[C"), 6);
    assert_eq!(j::int(&picker, "sel"), 1);
    let beta = j::item(&j::field(&picker, "filtered"), 1);
    assert_eq!(picker_selected_effort(&picker, &beta), "xhigh");

    picker_apply_key(&picker, String::from("gamma"), 6);
    assert_eq!(j::field(&picker, "filtered").len(), 1);
    assert_eq!(j::text(&j::item(&j::field(&picker, "filtered"), 0), "model"), "model-gamma");
    assert_eq!(j::int(&picker, "sel"), 0);

    picker_apply_key(&picker, String::from("\x15"), 6);
    assert_eq!(j::field(&picker, "filtered").len(), 3);

    let cfg = j::parse_json(r#"{"provider":"agy","model":"model-alpha","effort":"high"}"#);
    let rendered = model_picker_render(&cfg, &picker, 90, 24, false);
    let body = j::text(&rendered, "body");
    assert!(body.contains("Select model"));
    assert!(body.contains("agy / model-alpha"));
    assert!(body.contains("openai-codex / model-beta"));
    assert!(body.contains("claude-code / model-gamma"));
    assert_eq!(j::int(&rendered, "cursor_row"), 2);

    picker_apply_key(&picker, String::from("\r"), 6);
    assert_eq!(j::int(&picker, "action"), 1);
    picker.set("action", j::num(0));
    picker_apply_key(&picker, String::from("\x1b"), 6);
    assert_eq!(j::int(&picker, "action"), 2);
}

#[test]
fn slash_model_menu_and_direct_parsing() {
    let list = j::parse_json(r#"[
        {"provider":"agy","model":"m-neon","effort":"","label":"Neon","source":"agy","current":true,"efforts":[]},
        {"provider":"openai-codex","model":"m-astra","effort":"xhigh","label":"Astra","source":"codex","current":false,"efforts":["low","high","xhigh"]}
    ]"#);
    let rows = slash_menu_rows_with_models(String::from("/model agy/"), String::new(), String::new(), 80, false, &list);
    assert_eq!(rows.len(), 1);
    assert!(rows[0].contains("agy / m-neon"));
    assert_eq!(slash_complete_with_models(String::from("/model astra"), &list), "/model openai-codex/m-astra");

    let cfg = frame_test_cfg();
    cfg.set("no-persist", j::flag(true));
    assert_eq!(handle_slash(&cfg, &j::obj(), "/model agy/m-neon@high"), 1);
    assert_eq!(j::text(&cfg, "provider"), "agy");
    assert_eq!(j::text(&cfg, "model"), "m-neon");
    assert_eq!(j::text(&cfg, "effort"), "high");

    assert_eq!(handle_slash(&cfg, &j::obj(), "/model antigravity/m-other medium"), 1);
    assert_eq!(j::text(&cfg, "provider"), "agy");
    assert_eq!(j::text(&cfg, "model"), "m-other");
    assert_eq!(j::text(&cfg, "effort"), "medium");
}

fn panel_row(txt: String, needle: String) -> String {
    for row in txt.split("\n").iter() { if row.contains(needle.clone()) { return row.clone(); } }
    ""
}

fn panel_runs(count: i64) -> Json {
    let a = j::arr();
    let b = j::arr();
    let now = std::time::unix_ms();
    let mut i: i64 = 1;
    while i <= count {
        let wk = j::obj();
        j::put(&wk, "label", format!("audit-page-{:02}", i));
        j::put(&wk, "model", if i % 2 == 0 { "vendor/model-large-6-1" } else { "model-small-5" });
        j::put(&wk, "status", if i == 2 { "completed" } else if i == 3 { "failed" } else if i == 4 { "queued" } else { "running" });
        wk.set("startedAt", j::num(now - 3206000));
        if i <= 6 { a.push(wk); } else { b.push(wk); }
        i = i + 1;
    }
    let one = j::obj();
    j::put(&one, "runId", "usap-1798476498664");
    j::put(&one, "goal", "Audit every page");
    one.set("workers", a);
    let two = j::obj();
    j::put(&two, "runId", "usap-1798478623770");
    j::put(&two, "goal", "Review the fixes");
    two.set("workers", b);
    let runs = j::arr();
    runs.push(one);
    runs.push(two);
    runs
}

#[test]
fn subagents_panel_opens_to_every_worker_with_title_and_model() {
    let runs = panel_runs(11);
    for cols in "46 50 54 90 120".split(" ").iter() {
        let w = j::parse_json(cols.clone()).as_i64();
        let open = usap_box_text_opt(&runs, w, false, true);
        let mut i: i64 = 1;
        while i <= 11 {
            let row = panel_row(open.clone(), format!("audit-page-{:02}", i));
            assert!(row.contains(if i % 2 == 0 { "model-large-6-1" } else { "model-small-5" }));
            assert_eq!(row.contains("53m 26s"), i == 1 || i > 4);
            i = i + 1;
        }
        assert_eq!(open.split("\n").len(), 14);
        assert!(open.contains(if w < 60 { " · 1 failed · Ctrl+U" } else { "Ctrl+U to collapse" }) && !open.contains("vendor/"));
        assert!(!open.contains("more") && !open.contains("usap-") && !open.contains("running") && !open.contains("completed"));
        assert!(panel_row(open.clone(), "page-02").starts_with("│ ✓ audit-page-02 "));
        assert!(panel_row(open.clone(), "page-03").starts_with("│ ! ") && panel_row(open.clone(), "page-03").contains("· failed │"));
        assert!(panel_row(open.clone(), "page-04").starts_with("│ ○ ") && panel_row(open.clone(), "page-04").contains("· queued │"));
        let shut = usap_box_text_opt(&runs, w, false, false);
        assert!(shut.contains(if w < 70 { "+6 more · Ctrl+U to expand" } else { "+3 more · Ctrl+U to expand" }));
        assert!(!shut.contains("usap-") && !shut.contains("running") && !shut.contains("audit-page-02"));
        for row in format!("{}\n{}", open, shut).split("\n").iter() { assert_eq!(tui::width_of(row.clone()), w); }
    }

    // One run: its goal, never its number. A long title gives way before the model and the time do.
    let long = j::parse_json(r#"[{"runId":"usap-1798476498664","goal":"Ship the release","workers":[{"label":"fix-the-subagents-panel-and-release-it","model":"model-small-5","status":"running","startedAt":1},{"label":"b","model":"model-small-5","status":"timed_out"}]}]"#);
    let narrow = usap_box_text_opt(&long, 46, false, true);
    assert!(narrow.contains("│ Ship the release ") && !narrow.contains("usap-") && narrow.contains("◆ fix-the-sub") && narrow.contains("model-"));
    assert!(panel_row(narrow.clone(), "! b").contains("model-small-5 · timed out │"));

    // No label: the task, or else the goal.
    let bare = j::parse_json(r#"[{"runId":"usap-1","goal":"Check links","workers":[{"label":"worker-1","title":"Read the guide","status":"running"},{"label":"worker-2","status":"running"},{"label":"usap-1798476498664","status":"running"}]}]"#);
    let named = usap_box_text_opt(&bare, 60, false, false);
    assert!(named.contains("◆ Read the guide ") && named.contains("◆ worker-2 · Check links ") && named.contains("◆ Check links ") && !named.contains("usap-"));
    let single = j::parse_json(r#"[{"runId":"usap-1","goal":"Check links","workers":[{"label":"worker-1","status":"running"}]}]"#);
    assert_eq!(usap_box_text_opt(&single, 60, false, true).split("Check links").len(), 2);
}

#[test]
fn an_open_subagents_panel_gets_its_rows_before_the_todo_list() {
    let runs = panel_runs(11);
    let todos = j::arr();
    let mut i: i64 = 1;
    while i <= 12 {
        let t = j::obj();
        j::put(&t, "task", format!("step {};", i));
        j::put(&t, "status", if i == 5 { "in_progress" } else { "pending" });
        todos.push(t);
        i = i + 1;
    }
    let tall = fit_panels(&runs, &todos, 50, false, true, false, 26);
    assert!(!j::text(&tall, "usap").contains("more workers") && j::text(&tall, "todo").contains("step 5;"));
    let both = fit_panels(&runs, &todos, 50, false, true, true, 24);
    assert!(!j::text(&both, "usap").contains("more workers") && j::text(&both, "todo").contains("step 5;"));
    assert_eq!(j::text(&fit_panels(&runs, &todos, 50, false, true, false, 15), "todo"), "");
    assert!(!j::text(&fit_panels(&runs, &todos, 50, false, true, false, 15), "usap").contains("more workers"));
    // A pane with fewer rows than workers says how many are left out, and keeps the working ones.
    let low = j::text(&fit_panels(&runs, &todos, 50, false, true, false, 13), "usap");
    assert!(box_rows(low.clone()) <= 12 && low.contains("+3 more workers") && !low.contains("audit-page-02") && low.contains("audit-page-08"));
    let shut = fit_panels(&runs, &todos, 50, false, false, true, 40);
    assert!(j::text(&shut, "usap").contains("+6 more · Ctrl+U") && j::text(&shut, "todo").contains("step 12;"));
}

#[test]
fn subagents_panel_groups_running_first_and_completed_at_bottom() {
    let mixed = j::parse_json(r#"[{"runId":"usap-1","goal":"Mixed batch","workers":[
        {"label":"done-1","model":"m","status":"completed"},
        {"label":"wait-1","model":"m","status":"queued"},
        {"label":"work-1","model":"m","status":"running","startedAt":1},
        {"label":"fail-1","model":"m","status":"failed"},
        {"label":"done-2","model":"m","status":"done"},
        {"label":"work-2","model":"m","status":"running","startedAt":1},
        {"label":"wait-2","model":"m","status":"waiting"},
        {"label":"done-3","model":"m","status":"completed"}
    ]}]"#);
    let open = usap_box_text_opt(&mixed, 70, false, true);
    let labels = j::arr();
    for line in open.split("\n").iter() {
        if line.contains("done-") || line.contains("wait-") || line.contains("work-") || line.contains("fail-") {
            if line.contains("work-1") { labels.push(j::strval("work-1")); }
            else if line.contains("work-2") { labels.push(j::strval("work-2")); }
            else if line.contains("wait-1") { labels.push(j::strval("wait-1")); }
            else if line.contains("wait-2") { labels.push(j::strval("wait-2")); }
            else if line.contains("fail-1") { labels.push(j::strval("fail-1")); }
            else if line.contains("done-1") { labels.push(j::strval("done-1")); }
            else if line.contains("done-2") { labels.push(j::strval("done-2")); }
            else if line.contains("done-3") { labels.push(j::strval("done-3")); }
        }
    }
    assert_eq!(j::dump(&labels), r#"["work-1","work-2","wait-1","wait-2","fail-1","done-1","done-2","done-3"]"#);

    // Collapsed view also puts in-progress workers before queued/waiting workers.
    let shut = usap_box_text_opt(&mixed, 70, false, false);
    let active = j::arr();
    for line in shut.split("\n").iter() {
        if line.contains("work-1") { active.push(j::strval("work-1")); }
        else if line.contains("work-2") { active.push(j::strval("work-2")); }
        else if line.contains("wait-1") { active.push(j::strval("wait-1")); }
        else if line.contains("wait-2") { active.push(j::strval("wait-2")); }
    }
    assert_eq!(j::dump(&active), r#"["work-1","work-2","wait-1","wait-2"]"#);
    assert!(!shut.contains("done-") && !shut.contains("fail-"));
}
