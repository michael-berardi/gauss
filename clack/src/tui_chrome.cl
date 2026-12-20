// Node-Gauss-identical TUI chrome: muted neutral truecolor/256 palette, `◆ GAUSS` header,
// raised user message band, `◆ model · effort ━━━━──── ◫ pct%/ctx · tok · cache` status band,
// rounded TODO box, synchronized `╰─  Message` composer, slash-command suggestions & handlers.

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
            if role == "dim" { return "38;5;242"; }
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
            if role == "dim" { return "38;5;242"; }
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

fn clean_single(s: String) -> String {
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

#[total]
pub fn fmt_tokens(n: i64) -> String {
    if n <= 0 { return "0"; }
    if n >= 1000000000 {
        return format!("{}B", n / 1000000000);
    }
    if n >= 1000000 {
        let tenths = (n + 50000) / 100000;
        if tenths % 10 == 0 || tenths >= 100 { return format!("{}M", tenths / 10); }
        return format!("{}.{}M", tenths / 10, tenths % 10);
    }
    if n >= 1000 {
        let tenths = (n + 50) / 100;
        if tenths >= 1000 { return format!("{}k", (n + 500) / 1000); }
        if tenths % 10 == 0 { return format!("{}k", tenths / 10); }
        return format!("{}.{}k", tenths / 10, tenths % 10);
    }
    format!("{}", n)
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

// ---- 1. Header row (exact match to src/tui/app.js headerRows) ----

pub fn header_row(width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let left_plain = "◆ GAUSS";
    let left_styled = format!("{}{}", p_style("◆ ", "accent", false, color), p_style("GAUSS", "bright", true, color));
    let mut hints = "";
    if w >= 64 { hints = "/ commands · /model · /context"; }
    else if w >= 40 { hints = "/ · /model · /context"; }
    else if w >= 24 { hints = "/ · /model"; }
    let lw = tui::width_of(left_plain);
    let hw = tui::width_of(hints);
    if hints != "" && w - lw - hw >= 2 {
        return format!("{}{}{}", left_styled, rep(" ", w - lw - hw), p_style(hints, "dim", false, color));
    }
    left_styled
}

pub fn render_header() {
    std::io::flush();
    std::io::eprintln(header_row(tui::term_width(), tui::use_color()));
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
            let chunk = tui::head_fit(rem.clone(), inner);
            let taken = chunk.len();
            let row_text = if w >= 3 { format!(" {}", chunk) } else { chunk };
            let rw = tui::width_of(row_text.clone());
            let fill = if w > rw { rep(" ", w - rw) } else { String::new() };
            if out.len() > 0 { out.push_str("\n"); }
            out.push_str(p_raised(format!("{}{}", row_text, fill), "bright", color));
            if taken == 0 || taken >= rem.len() { break; }
            rem = rem.slice(taken, rem.len());
        }
        li = li + 1;
    }
    out
}

pub fn render_user_band(text: String) {
    std::io::flush();
    std::io::eprintln("");
    std::io::eprintln(user_band_text(text, tui::term_width(), tui::use_color()));
    std::io::eprintln("");
}

// ---- 3. Muted note rows (exact match to src/tui/app.js note()) ----

pub fn note_text(text: String, tone: String, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let lines = text.split("\n");
    let mut out = String::new();
    let mut idx: usize = 0;
    let mut printed = false;
    while idx < lines.len() {
        let clean = tui::sanitize(lines[idx].clone());
        if clean.trim() != "" {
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

pub fn render_note(text: String, tone: String) {
    let rendered = note_text(text, tone, tui::term_width(), tui::use_color());
    if rendered != "" {
        std::io::flush();
        std::io::eprintln("");
        std::io::eprintln(rendered);
    }
}

// ---- 4. Muted neutral Markdown line renderer ----

fn style_inline_md(text: String, base_role: String, base_bold: bool, color: bool) -> String {
    if !color { return text; }
    let b = text.as_bytes();
    let n = text.len();
    let mut out = String::new();
    let mut plain: usize = 0;
    let mut i: usize = 0;
    while i < n {
        let v = b[i] as i64;
        if v == 96 && i + 1 < n {
            let k: i64 = text.slice(i + 1, n).find("`");
            if k > 0 {
                if i > plain { out.push_str(p_style(text.slice(plain, i), base_role.clone(), base_bold, color)); }
                out.push_str(p_style(text.slice(i + 1, i + 1 + (k as usize)), "code", false, color));
                i = i + 2 + (k as usize);
                plain = i;
                continue;
            }
        } else if v == 42 && i + 2 < n && (b[i + 1] as i64) == 42 {
            let k: i64 = text.slice(i + 2, n).find("**");
            if k > 0 {
                if i > plain { out.push_str(p_style(text.slice(plain, i), base_role.clone(), base_bold, color)); }
                out.push_str(p_style(text.slice(i + 2, i + 2 + (k as usize)), "bright", true, color));
                i = i + 4 + (k as usize);
                plain = i;
                continue;
            }
        }
        i = i + 1;
    }
    if n > plain { out.push_str(p_style(text.slice(plain, n), base_role, base_bold, color)); }
    out
}

fn md_is_rule(t: String) -> bool {
    let b = t.as_bytes();
    if b.len() < 3 { return false; }
    let mark = b[0] as i64;
    if mark != 45 && mark != 42 && mark != 95 { return false; }
    let mut count: i64 = 0;
    let mut i: usize = 0;
    while i < b.len() {
        let v = b[i] as i64;
        if v == mark { count = count + 1; }
        else if v != 32 { return false; }
        i = i + 1;
    }
    count >= 3
}

fn md_hashes(t: String) -> usize {
    let b = t.as_bytes();
    let mut i: usize = 0;
    while i < b.len() && (b[i] as i64) == 35 { i = i + 1; }
    i
}

pub fn markdown_themed_line(line: String, width: i64, in_fence: bool, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let text = tui::sanitize(line);
    let trimmed = text.trim();
    if trimmed.starts_with("```") {
        let lang = trimmed.slice(3, trimmed.len()).trim();
        let label = if lang != "" { format!("─── {} ───", lang) } else { "──────────" };
        return format!(" {}", p_style(tui::truncate(label, w - 2), "rule", false, color));
    }
    if in_fence {
        return format!("   {}", p_style(tui::truncate(text, w - 4), "code", false, color));
    }
    if trimmed == "" { return String::new(); }
    let h = md_hashes(text.clone());
    if h >= 1 && h <= 6 && text.len() > h && text.slice(h, h + 1) == " " {
        let heading = text.slice(h + 1, text.len()).trim();
        return format!(" {}", style_inline_md(tui::truncate(heading, w - 2), "bright", true, color));
    }
    if md_is_rule(trimmed.clone()) {
        let rw = if w - 2 > 48 { 48 } else { w - 2 };
        return format!(" {}", p_style(rep("─", rw), "rule", false, color));
    }
    if trimmed.starts_with("> ") {
        let q = trimmed.slice(2, trimmed.len());
        return format!(" {} {}", p_style("│", "rule", false, color), style_inline_md(tui::truncate(q, w - 4), "muted", false, color));
    }
    if trimmed.starts_with("- ") || trimmed.starts_with("* ") || trimmed.starts_with("+ ") {
        let item = trimmed.slice(2, trimmed.len());
        return format!(" {} {}", p_style("•", "dim", false, color), style_inline_md(item, "text", false, color));
    }
    format!(" {}", style_inline_md(text, "text", false, color))
}

// ---- 5. Tool burst row (muted neutral style) ----

pub fn tool_burst_row(name: String, summary: String, ok: bool, elapsed_ms: i64, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let mark = if ok { p_style("✓", "success", false, color) } else { p_style("✗", "error", false, color) };
    let time = fmt_elapsed_short(elapsed_ms);
    let label = clean_single(name);
    let sum = clean_single(summary);
    let detail = if label == "bash" && sum != "" { sum } else if sum != "" { format!("{} {}", label, sum) } else { label };
    let time_part = format!(" · {}", time);
    let room = w - 5 - tui::width_of(time_part.clone());
    let shown = tui::truncate(detail, if room < 4 { 4 } else { room });
    format!("   {} {}{}", mark, p_style(shown, if ok { "muted" } else { "error" }, false, color), p_style(time_part, "dim", false, color))
}

pub fn render_tool_burst(name: String, summary: String, ok: bool, elapsed_ms: i64) {
    std::io::flush();
    std::io::eprintln(tool_burst_row(name, summary, ok, elapsed_ms, tui::term_width(), tui::use_color()));
}

// ---- 6. Rounded TODO panel box (exact match to src/tui/todo-panel.js) ----

fn todo_phase_of(task: &Json) -> i64 {
    let s = j::text(task, "status");
    if s == "done" || s == "completed" { return 2; }
    if s == "in_progress" || s == "active" { return 1; }
    if s == "blocked" { return 3; }
    if s == "dropped" || s == "cancelled" { return 4; }
    0
}

fn todo_title_of(task: &Json) -> String {
    let mut t = j::text(task, "task");
    if t == "" { t = j::text(task, "content"); }
    if t == "" { t = j::text(task, "title"); }
    if t == "" { t = j::text(task, "text"); }
    let c = clean_single(t);
    if c == "" { return "Untitled task"; }
    c
}

pub fn todo_box_text(tasks: &Json, width: i64, color: bool) -> String {
    if !tasks.is_array() || tasks.len() == 0 { return String::new(); }
    let w = if width < 24 { 24 } else { width };
    let n = tasks.len() as i64;
    let mut done: i64 = 0;
    let mut total: i64 = 0;
    let mut anchor: i64 = n;
    let mut i: usize = 0;
    while i < tasks.len() {
        let t = j::item(tasks, i);
        let p = todo_phase_of(&t);
        if p != 4 { total = total + 1; }
        if p == 2 { done = done + 1; }
        if p != 2 && p != 4 && anchor == n { anchor = i as i64; }
        i = i + 1;
    }
    if total == 0 { return String::new(); }

    if done == total {
        let head_plain = format!(" TODO ({}/{} done) ", done, total);
        let head_w = tui::width_of(head_plain.clone());
        let right_dashes = if w - 3 - head_w > 0 { w - 3 - head_w } else { 0 };
        return format!(
            "{}{}{}{}{}",
            p_style("╭─", "rule", false, color),
            p_style(" TODO", "success", true, color),
            p_style(format!(" ({}/{} done) ", done, total), "dim", false, color),
            p_style(rep("─", right_dashes), "rule", false, color),
            p_style("╮", "rule", false, color)
        );
    }

    let inner = w - 4;
    let head_plain = format!(" TODO ({}/{}) ", done, total);
    let head_w = tui::width_of(head_plain.clone());
    let right_dashes = if w - 3 - head_w > 0 { w - 3 - head_w } else { 0 };
    let mut out = format!(
        "{}{}{}{}{}",
        p_style("╭─", "rule", false, color),
        p_style(" TODO", "accent", true, color),
        p_style(format!(" ({}/{}) ", done, total), "muted", false, color),
        p_style(rep("─", right_dashes), "rule", false, color),
        p_style("╮", "rule", false, color)
    );

    let cap: i64 = 6;
    let mut from: i64 = 0;
    if n > cap && anchor > 1 {
        from = anchor - 1;
        if from > n - cap { from = n - cap; }
    }
    let to = if n - from > cap { from + cap } else { n };

    let mut row_i = from;
    while row_i < to {
        let task = j::item(tasks, row_i as usize);
        let p = todo_phase_of(&task);
        let title = tui::truncate(todo_title_of(&task), inner - 2);
        let mut glyph = "○";
        let mut g_role = "muted";
        let mut t_role = "text";
        let mut t_bold = false;
        if p == 2 { glyph = "✓"; g_role = "success"; t_role = "dim"; }
        else if p == 1 { glyph = "▶"; g_role = "accent"; t_role = "bright"; t_bold = true; }
        else if p == 3 { glyph = "✕"; g_role = "error"; t_role = "warning"; }
        else if p == 4 { glyph = "–"; g_role = "dim"; t_role = "dim"; }
        let content_w = 2 + tui::width_of(title.clone());
        let pad_w = if inner > content_w { inner - content_w } else { 0 };
        out.push_str(format!(
            "\n{} {} {}{} {}",
            p_style("│", "rule", false, color),
            p_style(glyph, g_role, false, color),
            p_style(title, t_role, t_bold, color),
            rep(" ", pad_w),
            p_style("│", "rule", false, color)
        ));
        row_i = row_i + 1;
    }

    if to < n {
        let more_txt = tui::truncate(format!("… {} more", n - to), inner);
        let pad_w = if inner > tui::width_of(more_txt.clone()) { inner - tui::width_of(more_txt.clone()) } else { 0 };
        out.push_str(format!(
            "\n{} {}{} {}",
            p_style("│", "rule", false, color),
            p_style(more_txt, "dim", false, color),
            rep(" ", pad_w),
            p_style("│", "rule", false, color)
        ));
    }

    out.push_str(format!(
        "\n{}{}{}",
        p_style("╰", "rule", false, color),
        p_style(rep("─", w - 2), "rule", false, color),
        p_style("╯", "rule", false, color)
    ));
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
    if spare >= 8 && has_window {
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
    if spare == 3 { return p_style(" · ", "dim", false, color); }
    rep(" ", spare)
}

fn clamp_cols(n: i64) -> i64 {
    if n < 0 { 0 } else if n > 1000 { 1000 } else { n }
}

fn band_left(mname: String, eff: String, st: String, tone: String, el: String, color: bool) -> Json {
    let mut plain = format!("◆ {}", mname);
    let mut styled = format!("{}{}", p_style("◆ ", "accent", true, color), p_style(mname, "text", true, color));
    if eff != "" {
        plain.push_str(format!(" · {}", eff));
        styled.push_str(format!("{}{}", p_style(" · ", "dim", true, color), p_style(eff, "text", true, color)));
    }
    if st != "" {
        plain.push_str(format!(" · {}", st));
        styled.push_str(format!("{}{}", p_style(" · ", "dim", true, color), p_style(st, tone, true, color)));
        if el != "" {
            plain.push_str(format!(" {}", el));
            styled.push_str(p_style(format!(" {}", el), "dim", false, color));
        }
    }
    let out = j::obj();
    j::put(&out, "plain", plain.clone());
    j::put(&out, "styled", styled);
    out.set("w", j::num(clamp_cols(tui::width_of(plain))));
    out
}

pub fn status_band_text(
    model: String,
    effort: String,
    status: String,
    tone: String,
    elapsed_ms: i64,
    ctx_tokens: i64,
    ctx_window: i64,
    total_tokens: i64,
    cache_pct: i64,
    width: i64,
    color: bool
) -> String {
    let w = if width < 24 { 24 } else if width > 1000 { 1000 } else { width };
    let mname = clean_single(model);
    let eff = clean_single(effort);
    let st = clean_single(status);
    let el = if st != "" && elapsed_ms >= 0 { fmt_elapsed_short(elapsed_ms) } else { String::new() };

    let left = band_left(mname.clone(), eff, st, tone, el, color);
    let mut left_plain = j::text(&left, "plain");
    let mut left_styled = j::text(&left, "styled");
    let mut lw = clamp_cols(j::int(&left, "w"));

    let pct = if ctx_window > 0 { clamp_pct(ctx_tokens, ctx_window) } else { 0 };
    let ctx_role = if pct >= 90 { "error" } else if pct >= 70 { "warning" } else { "muted" };
    let ctx_str = if ctx_window > 0 { format!("◫ {}%/{}", pct, fmt_tokens(ctx_window)) } else { "◫ —" };
    let mut right_styled = p_style(ctx_str.clone(), ctx_role, false, color);
    let mut rw = clamp_cols(tui::width_of(ctx_str));

    if total_tokens > 0 {
        let tok_txt = format!("{} tok", fmt_tokens(total_tokens));
        let tok_w = clamp_cols(tui::width_of(format!(" · {}", tok_txt)));
        if lw + rw + tok_w + 4 <= w {
            right_styled.push_str(format!("{}{}", p_style(" · ", "dim", false, color), p_style(tok_txt, "muted", false, color)));
            rw = clamp_cols(rw + tok_w);
        }
    }
    if cache_pct >= 0 && total_tokens > 0 {
        let c_txt = format!("{}% cache", cache_pct);
        let cache_w = clamp_cols(tui::width_of(format!(" · {}", c_txt)));
        if lw + rw + cache_w + 4 <= w {
            let c_role = if cache_pct >= 60 { "success" } else { "muted" };
            right_styled.push_str(format!("{}{}", p_style(" · ", "dim", false, color), p_style(c_txt, c_role, false, color)));
            rw = clamp_cols(rw + cache_w);
        }
    }

    if lw + rw + 1 > w {
        let avail_left = w - rw - 2;
        if avail_left < 8 {
            return p_style(tui::truncate(left_plain, w), "text", true, color);
        }
        let short_m = tui::truncate(mname, avail_left - 2);
        left_plain = format!("◆ {}", short_m);
        left_styled = format!("{}{}", p_style("◆ ", "accent", true, color), p_style(short_m, "text", true, color));
        lw = clamp_cols(tui::width_of(left_plain));
    }

    let spare = w - lw - rw;
    let mid = meter_fill_text(spare, pct, ctx_window > 0, color);
    format!("{}{}{}", left_styled, mid, right_styled)
}

// ---- 8. Slash command catalog, live menu & Tab completion ----

fn slash_catalog() -> Json {
    j::parse_json("[[\"/help\",\"show commands and keys\"],[\"/new\",\"start a new session\"],[\"/resume\",\"resume a saved session: /resume [id]\"],[\"/model\",\"show or switch: /model [<provider>] <model> [effort]\"],[\"/thinking\",\"set thinking effort: /thinking [off|minimal|low|medium|high|xhigh|max]\"],[\"/session\",\"show session info, usage and transcript path\"],[\"/context\",\"context, cache, account and transcript path\"],[\"/compact\",\"deterministic compaction now (no model call)\"],[\"/copy\",\"copy the last assistant reply to the clipboard\"],[\"/export\",\"export the conversation to Markdown\"],[\"/update\",\"check for or install a Gauss update\"],[\"/clear\",\"clear the current conversation\"],[\"/quit\",\"exit\"]]")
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

pub fn slash_complete(buf: String) -> String {
    if !buf.starts_with("/") { return buf; }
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
    let mut rows: Vec<String> = Vec::new();
    let w = if width < 24 { 24 } else { width };
    let pad_s = if w >= 6 { "   " } else { " " };
    let pad_w = tui::width_of(pad_s);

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
            rows.push(format!("{}{}", pad_s, p_style(tui::truncate(hint, w - pad_w), "dim", false, color)));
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

pub fn usage_metrics(cfg: &Json, root: &Json, ui: &Json) -> Json {
    let m = j::obj();
    let msgs = j::field(root, "messages");
    let st = store::stats(&msgs);
    let mut ctx_tok = j::int(ui, "ctx_tokens");
    let est = j::int(&st, "tokens");
    if est > ctx_tok { ctx_tok = est; }
    let mut win = j::int(cfg, "context");
    if win <= 0 { win = config::default_context_window(j::text(cfg, "model")); }
    let in_t = j::int(ui, "total_input");
    let out_t = j::int(ui, "total_output");
    let cr_t = j::int(ui, "total_cache_read");
    let cw_t = j::int(ui, "total_cache_write");
    let total_tok = in_t + out_t + cr_t + cw_t;
    let cache_den = in_t + cr_t + cw_t;
    let cache_pct = if cache_den > 0 { clamp_pct(cr_t, cache_den) } else { -1 };
    m.set("ctx_tokens", j::num(ctx_tok));
    m.set("ctx_window", j::num(win));
    m.set("total_tokens", j::num(total_tok));
    m.set("cache_pct", j::num(cache_pct));
    m
}

pub fn record_turn_usage(ui: &Json, usage: &Json) {
    let in_t = j::int(usage, "input");
    let out_t = j::int(usage, "output");
    let cr_t = j::int(usage, "cacheRead");
    let cw_t = j::int(usage, "cacheWrite");
    ui.set("total_input", j::num(j::int(ui, "total_input") + in_t));
    ui.set("total_output", j::num(j::int(ui, "total_output") + out_t));
    ui.set("total_cache_read", j::num(j::int(ui, "total_cache_read") + cr_t));
    ui.set("total_cache_write", j::num(j::int(ui, "total_cache_write") + cw_t));
    let ctx = in_t + cr_t + cw_t;
    if ctx > 0 { ui.set("ctx_tokens", j::num(ctx)); }
}

#[total]
fn phys_rows_for(row_w: i64, cols: i64) -> i64
    ensures { result >= 1 }
{
    if cols <= 0 || row_w <= 0 { return 1; }
    if row_w > 100000 || cols > 100000 { return 1; }
    let r = (row_w + cols - 1) / cols;
    if r < 1 { 1 } else { r }
}

fn phys_rows_above(prev_widths: &Json, cursor_row: i64, cols: i64) -> i64 {
    if !prev_widths.is_array() || cursor_row <= 0 { return 0; }
    let mut total: i64 = 0;
    let mut i: i64 = 0;
    let n = prev_widths.len() as i64;
    let lim = if cursor_row < n { cursor_row } else { n };
    while i < lim && i < 200 {
        let rw = j::item(prev_widths, i as usize).as_i64();
        total = total + phys_rows_for(rw, cols);
        i = i + 1;
    }
    total
}

fn render_composer_block(
    cfg: &Json,
    root: &Json,
    ui: &Json,
    buf: String,
    cur: usize,
    hint: String,
    cols: i64,
    layout: &Json,
    full_clear: bool,
    color: bool
) {
    let mut rows: Vec<String> = Vec::new();
    let row_widths = j::arr();
    let todos = j::field(root, "todos");
    let tbox = todo_box_text(&todos, cols, color);
    if tbox != "" {
        let tlines = tbox.split("\n");
        let mut ti: usize = 0;
        while ti < tlines.len() {
            let line = tlines[ti].clone();
            row_widths.push(j::num(tui::width_of(line.clone())));
            rows.push(line);
            ti = ti + 1;
        }
    }

    let metrics = usage_metrics(cfg, root, ui);
    let band = status_band_text(
        j::text(cfg, "model"),
        j::text(cfg, "effort"),
        "",
        "accent",
        0,
        j::int(&metrics, "ctx_tokens"),
        j::int(&metrics, "ctx_window"),
        j::int(&metrics, "total_tokens"),
        j::int(&metrics, "cache_pct"),
        cols,
        color
    );
    row_widths.push(j::num(tui::width_of(band.clone())));
    rows.push(band);

    let composer_row = rows.len() as i64;
    let gutter_w: i64 = 4; // "╰─  "
    let mut room = cols - gutter_w - 1;
    if room < 4 { room = 4; }
    let mut comp_line = p_style("╰─  ", "rule", false, color);
    let mut cursor_col = gutter_w;
    if buf == "" {
        comp_line.push_str(p_style("Message", "dim", false, color));
    } else {
        let before = tui::tail_fit(buf.slice(0, cur), room - 1);
        let bw = tui::width_of(before.clone());
        let after = tui::head_fit(buf.slice(cur, buf.len()), room - bw);
        comp_line.push_str(p_style(format!("{}{}", before, after), "bright", false, color));
        cursor_col = gutter_w + bw;
    }
    row_widths.push(j::num(tui::width_of(comp_line.clone())));
    rows.push(comp_line);

    let suggs = slash_menu_rows(buf, j::text(cfg, "effort"), hint, cols, color);
    let mut si: usize = 0;
    while si < suggs.len() {
        let line = suggs[si].clone();
        row_widths.push(j::num(tui::width_of(line.clone())));
        rows.push(line);
        si = si + 1;
    }

    let mut frame = String::new();
    frame.push_str("\x1b[?2026h");
    if full_clear {
        frame.push_str("\x1b[2J\x1b[H");
        frame.push_str(header_row(cols, color));
        frame.push_str("\r\n\r\n");
    } else {
        let prev_cursor_row = j::int(layout, "cursor_row");
        let prev_widths = j::field(layout, "widths");
        let up = if prev_widths.is_array() && prev_widths.len() > 0 {
            phys_rows_above(&prev_widths, prev_cursor_row, cols)
        } else {
            prev_cursor_row
        };
        if up > 0 { frame.push_str(format!("\x1b[{}A", up)); }
        frame.push_str("\r\x1b[J");
    }
    let mut ri: usize = 0;
    while ri < rows.len() {
        if ri > 0 { frame.push_str("\r\n"); }
        frame.push_str(rows[ri].clone());
        ri = ri + 1;
    }
    let below = (rows.len() as i64) - 1 - composer_row;
    if below > 0 { frame.push_str(format!("\x1b[{}A", below)); }
    frame.push_str("\r");
    if cursor_col > 0 { frame.push_str(format!("\x1b[{}C", cursor_col)); }
    frame.push_str("\x1b[?2026l");
    std::io::eprint(frame);

    layout.set("cursor_row", j::num(composer_row));
    layout.set("total_rows", j::num(rows.len() as i64));
    layout.set("widths", row_widths);
}

fn erase_composer_block(layout: &Json, cols: i64) {
    let prev_cursor_row = j::int(layout, "cursor_row");
    let prev_widths = j::field(layout, "widths");
    let up = if prev_widths.is_array() && prev_widths.len() > 0 {
        phys_rows_above(&prev_widths, prev_cursor_row, cols)
    } else {
        prev_cursor_row
    };
    let mut seq = String::new();
    seq.push_str("\x1b[?2026h");
    if up > 0 { seq.push_str(format!("\x1b[{}A", up)); }
    seq.push_str("\r\x1b[J\x1b[?2026l");
    std::io::eprint(seq);
}

pub fn render_working_banner(cfg: &Json, root: &Json, ui: &Json, status: String, elapsed_ms: i64) {
    if !j::truth(cfg, "tui") { return; }
    let cols = tui::term_width();
    let color = tui::use_color();
    let metrics = usage_metrics(cfg, root, ui);
    let band = status_band_text(
        j::text(cfg, "model"),
        j::text(cfg, "effort"),
        status,
        "accent",
        elapsed_ms,
        j::int(&metrics, "ctx_tokens"),
        j::int(&metrics, "ctx_window"),
        j::int(&metrics, "total_tokens"),
        j::int(&metrics, "cache_pct"),
        cols,
        color
    );
    std::io::flush();
    std::io::eprint(format!("\r{}\x1b[K", band));
}

pub fn clear_working_banner(cfg: &Json) {
    if !j::truth(cfg, "tui") { return; }
    std::io::eprint("\r\x1b[K");
}

// ---- Mid-turn steering queue (never skip messages typed while Gauss is working) ----

pub fn begin_turn_steering(cfg: &Json) {
    if !j::truth(cfg, "tui") || !tui::is_interactive() { return; }
    let steer = j::obj();
    steer.set("buf", j::strval(""));
    steer.set("cur", j::num(0));
    steer.set("hist", j::num(0));
    steer.set("draft", j::strval(""));
    steer.set("carry", j::strval(""));
    steer.set("done", j::num(0));
    steer.set("queue", j::arr());
    steer.set("cancel", j::flag(false));
    let raw_ok = if j::truth(cfg, "session_raw") { true } else { std::term::raw_enter() };
    steer.set("raw", j::flag(raw_ok));
    cfg.set("steer", steer);
}

pub fn poll_steering(cfg: &Json) {
    if !j::truth(cfg, "tui") || !cfg.has("steer") { return; }
    let steer = j::field(cfg, "steer");
    if !j::truth(&steer, "raw") { return; }
    let empty_hist = j::arr();
    let mut reads: i64 = 0;
    while reads < 32 {
        let key = std::term::read_key(0);
        if key.len() == 0 { break; }
        reads = reads + 1;
        tui::editor_feed(&steer, &empty_hist, key);
        let done = j::int(&steer, "done");
        if done == 1 {
            let msg = j::text(&steer, "buf").trim();
            steer.set("buf", j::strval(""));
            steer.set("cur", j::num(0));
            steer.set("done", j::num(0));
            if msg != "" {
                let q = j::field(&steer, "queue");
                q.push(j::strval(msg.clone()));
                steer.set("queue", q);
                clear_working_banner(cfg);
                std::io::eprintln(note_text(format!("Steering queued: {}", msg), "accent", tui::term_width(), tui::use_color()));
            }
        } else if done == 2 {
            steer.set("buf", j::strval(""));
            steer.set("cur", j::num(0));
            steer.set("done", j::num(0));
            steer.set("cancel", j::flag(true));
            clear_working_banner(cfg);
            std::io::eprintln(note_text("Interrupt requested — stopping after current step.", "warning", tui::term_width(), tui::use_color()));
        } else if done == 3 {
            steer.set("done", j::num(0));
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
        let mut i: usize = 0;
        while i < q.len() {
            let s = j::item(&q, i).as_str();
            if s.trim() != "" { out.push(s); }
            i = i + 1;
        }
        steer.set("queue", j::arr());
        cfg.set("steer", steer);
    }
    out
}

pub fn steer_cancelled(cfg: &Json) -> bool {
    if !cfg.has("steer") { return false; }
    let steer = j::field(cfg, "steer");
    j::truth(&steer, "cancel")
}

pub fn end_turn_steering(cfg: &Json) {
    if !cfg.has("steer") { return; }
    let steer = j::field(cfg, "steer");
    let leftover = j::text(&steer, "buf");
    if leftover != "" {
        j::put(cfg, "pending_draft", leftover);
    }
    if j::truth(&steer, "raw") {
        if !j::truth(cfg, "session_raw") { std::term::raw_exit(); }
        steer.set("raw", j::flag(false));
    }
    cfg.set("steer", steer);
}

/// Interactive raw-mode bottom composer matching Node Gauss.
/// Returns Some(line) on Enter, Some("") if cancelled, None on EOF / double Ctrl-C.
pub fn prompt_composer(cfg: &Json, root: &Json, ui: &Json, history: &Json) -> Option<String> {
    if !std::io::is_tty() { return std::io::read_line(); }
    if !tui::is_interactive() { return std::io::read_line(); }
    if !j::truth(cfg, "session_raw") && !std::term::raw_enter() {
        return std::io::read_line();
    }
    let st = tui::editor_state(history);
    let carried_draft = j::text(cfg, "pending_draft");
    if carried_draft != "" {
        st.set("buf", j::strval(carried_draft.clone()));
        st.set("cur", j::num(carried_draft.len() as i64));
        j::put(cfg, "pending_draft", "");
    }
    let color = tui::use_color();
    let mut cols = tui::term_width();
    let mut hint = String::new();
    let mut ctrlc_empty: i64 = 0;
    let layout = j::obj();

    std::io::flush();
    render_composer_block(
        cfg, root, ui,
        j::text(&st, "buf"), j::int(&st, "cur") as usize,
        hint.clone(), cols, &layout, false, color
    );
    let mut idle: i64 = 0;

    while j::int(&st, "done") == 0 {
        let began = std::time::monotonic_ns();
        let key = std::term::read_key(100);
        if key.len() == 0 {
            if std::time::monotonic_ns() - began < 20000000 { idle = idle + 1; } else { idle = 0; }
            if idle >= 25 { st.set("done", j::num(3)); }
            let now = tui::term_width();
            if now != cols {
                cols = now;
                let idle_empty = j::field(root, "messages").len() == 0;
                render_composer_block(
                    cfg, root, ui,
                    j::text(&st, "buf"), j::int(&st, "cur") as usize,
                    hint.clone(), cols, &layout, idle_empty, color
                );
            }
        } else {
            idle = 0;
            let kb = key.as_bytes();
            if kb.len() == 1 && (kb[0] as i64) == 3 && j::text(&st, "buf") == "" {
                ctrlc_empty = ctrlc_empty + 1;
                if ctrlc_empty >= 2 {
                    st.set("done", j::num(3));
                    break;
                }
                hint = "press Ctrl+C again or /quit to exit";
                render_composer_block(
                    cfg, root, ui,
                    "", 0, hint.clone(), cols, &layout, false, color
                );
                continue;
            }
            ctrlc_empty = 0;
            hint = String::new();
            if key.contains("\t") {
                let parts = key.split("\t");
                let mut pi: usize = 0;
                while pi < parts.len() && j::int(&st, "done") == 0 {
                    if parts[pi] != "" { tui::editor_feed(&st, history, parts[pi].clone()); }
                    if pi + 1 < parts.len() && j::int(&st, "done") == 0 {
                        let cur_buf = j::text(&st, "buf");
                        let completed = slash_complete(cur_buf.clone());
                        if completed != cur_buf {
                            st.set("buf", j::strval(completed.clone()));
                            st.set("cur", j::num(completed.len() as i64));
                        }
                    }
                    pi = pi + 1;
                }
            } else {
                tui::editor_feed(&st, history, key);
            }
            if j::int(&st, "done") == 2 {
                st.set("done", j::num(0));
                st.set("buf", j::strval(""));
                st.set("cur", j::num(0));
            }
            if j::int(&st, "done") == 0 {
                render_composer_block(
                    cfg, root, ui,
                    j::text(&st, "buf"), j::int(&st, "cur") as usize,
                    hint.clone(), cols, &layout, false, color
                );
            }
        }
    }

    erase_composer_block(&layout, cols);
    if !j::truth(cfg, "session_raw") { std::term::raw_exit(); }
    let done = j::int(&st, "done");
    if done == 3 { return None; }
    Some(j::text(&st, "buf"))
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
            if txt.trim() != "" { return txt; }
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
pub fn handle_slash(cfg: &Json, root: &Json, ui: &Json, raw_line: String) -> i64 {
    let line = raw_line.trim();
    if !line.starts_with("/") { return 0; }
    let mut cmd = line.clone();
    let mut arg = String::new();
    let sp: i64 = line.find(" ");
    if sp > 0 {
        cmd = line.slice(0, sp as usize);
        arg = line.slice((sp as usize) + 1, line.len()).trim();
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
        msg.push_str("\nKeys: Tab complete · ↑/↓ history · Ctrl-C clear/exit · Ctrl-D exit");
        render_note(msg, "muted");
        return 1;
    }

    if low == "/clear" {
        root.set("messages", j::arr());
        root.set("todos", j::arr());
        root.set("turn", j::num(0));
        ui.set("ctx_tokens", j::num(0));
        store::save(j::text(cfg, "session"), root);
        render_note("Conversation cleared.", "muted");
        return 1;
    }

    if low == "/new" {
        let new_path = format!("{}/{}-{}/transcript.json", config::sessions_root(), std::time::unix_ms(), std::time::monotonic_ns());
        if !j::truth(cfg, "no-persist") {
            j::put(cfg, "session", new_path.clone());
            std::env::set_var("GAUSS_TRANSCRIPT", new_path);
        }
        root.set("messages", j::arr());
        root.set("todos", j::arr());
        root.set("turn", j::num(0));
        ui.set("ctx_tokens", j::num(0));
        ui.set("total_input", j::num(0));
        ui.set("total_output", j::num(0));
        ui.set("total_cache_read", j::num(0));
        ui.set("total_cache_write", j::num(0));
        std::io::eprintln("");
        render_header();
        render_note("Started a new session.", "muted");
        return 1;
    }

    if low == "/resume" {
        if arg == "" {
            let ids = config::list_session_ids(10);
            if ids.len() == 0 {
                render_note("No saved sessions found.", "muted");
                return 1;
            }
            let mut list = String::new();
            list.push_str("Recent sessions (use /resume <id>):");
            let mut i: usize = 0;
            while i < ids.len() {
                list.push_str(format!("\n  {}", ids[i]));
                i = i + 1;
            }
            render_note(list, "muted");
            return 1;
        }
        let target = config::resolve_session_path(arg.clone());
        if target == "" {
            render_note(format!("Session not found: {}", arg), "warning");
            return 1;
        }
        let loaded = store::load(target.clone());
        j::put(cfg, "session", target.clone());
        std::env::set_var("GAUSS_TRANSCRIPT", target);
        root.set("messages", j::field(&loaded, "messages"));
        root.set("todos", j::field(&loaded, "todos"));
        root.set("turn", j::num(j::int(&loaded, "turn")));
        let st = store::stats(&j::field(root, "messages"));
        ui.set("ctx_tokens", j::num(j::int(&st, "tokens")));
        render_note(format!("Resumed {} ({} messages, ~{} tok).", arg, j::int(&st, "messages"), fmt_tokens(j::int(&st, "tokens"))), "accent");
        return 1;
    }

    if low == "/model" {
        if arg == "" {
            let eff = j::text(cfg, "effort");
            let route = if eff != "" {
                format!("{} / {} (effort: {})", j::text(cfg, "provider"), j::text(cfg, "model"), eff)
            } else {
                format!("{} / {}", j::text(cfg, "provider"), j::text(cfg, "model"))
            };
            render_note(format!("Current route: {}\nSwitch with: /model [<provider>] <model> [effort]", route), "muted");
            return 1;
        }
        let parts = arg.split(" ");
        let mut clean_parts: Vec<String> = Vec::new();
        let mut i: usize = 0;
        while i < parts.len() {
            if parts[i].trim() != "" { clean_parts.push(parts[i].trim()); }
            i = i + 1;
        }
        if clean_parts.len() == 1 {
            let pm = config::split_provider_model(clean_parts[0].clone());
            if pm[0] != "" { j::put(cfg, "provider", pm[0].clone()); }
            j::put(cfg, "model", pm[1].clone());
        } else if clean_parts.len() >= 2 {
            let p0 = clean_parts[0].clone();
            if p0 == "anthropic" || p0 == "openai" || p0 == "openai-chat" || p0 == "gemini" || p0 == "openai-codex" || p0 == "claude-code" || p0 == "agy" {
                j::put(cfg, "provider", p0);
                j::put(cfg, "model", clean_parts[1].clone());
                if clean_parts.len() >= 3 { j::put(cfg, "effort", clean_parts[2].clone()); }
            } else {
                j::put(cfg, "model", p0);
                j::put(cfg, "effort", clean_parts[1].clone());
            }
        }
        if j::env("GAUSS_CONTEXT_WINDOW") == "" {
            cfg.set("context", j::num(config::default_context_window(j::text(cfg, "model"))));
        }
        render_note(format!("Switched to {} / {}{}", j::text(cfg, "provider"), j::text(cfg, "model"), if j::text(cfg, "effort") != "" { format!(" · {}", j::text(cfg, "effort")) } else { String::new() }), "accent");
        return 1;
    }

    if low == "/thinking" || low == "/effort" {
        if arg == "" {
            let cur = j::text(cfg, "effort");
            render_note(format!("Thinking effort: {} (options: off, minimal, low, medium, high, xhigh, max)", if cur == "" { "default" } else { cur }), "muted");
            return 1;
        }
        let lvl = arg.to_lower();
        if lvl == "off" || lvl == "minimal" || lvl == "low" || lvl == "medium" || lvl == "high" || lvl == "xhigh" || lvl == "max" {
            j::put(cfg, "effort", if lvl == "off" { "" } else { lvl.clone() });
            render_note(format!("Thinking effort set to {}.", lvl), "accent");
        } else {
            render_note(format!("Unknown effort '{}' (use off|minimal|low|medium|high|xhigh|max).", arg), "warning");
        }
        return 1;
    }

    if low == "/session" || low == "/context" {
        let m = usage_metrics(cfg, root, ui);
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
        render_note(info, "muted");
        return 1;
    }

    if low == "/compact" {
        let msgs = j::field(root, "messages");
        let before = store::stats(&msgs);
        let pruned = store::prune(&msgs);
        root.set("messages", pruned.clone());
        store::save(j::text(cfg, "session"), root);
        let after = store::stats(&pruned);
        ui.set("ctx_tokens", j::num(j::int(&after, "tokens")));
        render_note(format!(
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
            render_note("No assistant reply to copy yet.", "muted");
        } else if copy_to_clipboard(reply) {
            render_note("Copied last assistant reply to clipboard.", "success");
        } else {
            render_note("Clipboard copy failed (pbcopy/wl-copy/xclip not available).", "warning");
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
                if txt.trim() != "" {
                    md.push_str(format!("## {}\n\n{}\n\n", if role == "user" { "User" } else { "Assistant" }, txt));
                }
            }
            i = i + 1;
        }
        if std::fs::write_atomic(dest.clone(), md).is_ok() {
            render_note(format!("Exported conversation to {}", dest), "success");
        } else {
            render_note(format!("Could not write {}", dest), "error");
        }
        return 1;
    }

    if low == "/update" {
        update::run(cfg, true);
        return 1;
    }

    render_note(format!("Unknown command '{}' — type /help for commands.", cmd), "warning");
    1
}

// ---- unit tests ----

#[test]
fn chrome_header_and_user_band() {
    let h80 = header_row(80, false);
    assert!(h80.starts_with("◆ GAUSS"));
    assert!(h80.ends_with("/ commands · /model · /context"));
    assert_eq!(tui::width_of(h80), 80);

    let h45 = header_row(45, false);
    assert!(h45.ends_with("/ · /model · /context"));
    assert_eq!(tui::width_of(h45), 45);

    let ub = user_band_text("hello world", 40, false);
    assert_eq!(tui::width_of(ub.clone()), 40);
    assert!(ub.starts_with(" hello world"));
}

#[test]
fn chrome_status_band_and_meter() {
    let b = status_band_text("claude-sonnet-5-5", "high", "", "accent", 0, 30000, 1000000, 12300, 95, 100, false);
    assert!(b.starts_with("◆ claude-sonnet-5-5 · high"));
    assert!(b.contains("━"));
    assert!(b.contains("─"));
    assert!(b.contains("◫ 3%/1M"));
    assert!(b.contains("12.3k tok"));
    assert!(b.contains("95% cache"));
    assert_eq!(tui::width_of(b), 100);

    let narrow = status_band_text("very-long-model-identifier-v9", "high", "Thinking", "accent", 4000, 50000, 200000, 0, -1, 36, false);
    assert!(tui::width_of(narrow) <= 36);
}

#[test]
fn chrome_todo_box_and_slash_menu() {
    let tasks = j::parse_json("[{\"task\":\"build binary\",\"status\":\"done\"},{\"task\":\"test PTY\",\"status\":\"in_progress\"},{\"task\":\"ship release\",\"status\":\"pending\"}]");
    let box_txt = todo_box_text(&tasks, 60, false);
    let rows = box_txt.split("\n");
    assert_eq!(rows.len(), 5);
    assert!(rows[0].starts_with("╭─ TODO (1/3) "));
    assert!(rows[0].ends_with("╮"));
    assert!(rows[1].contains("✓ build binary"));
    assert!(rows[2].contains("▶ test PTY"));
    assert!(rows[3].contains("○ ship release"));
    assert!(rows[4].starts_with("╰"));
    assert!(rows[4].ends_with("╯"));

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
    assert_eq!(fmt_tokens(1250000), "1.3M");
    assert_eq!(fmt_elapsed_short(5000), "5s");
    assert_eq!(fmt_elapsed_short(65000), "1m 5s");
    assert_eq!(clamp_pct(30000, 1000000), 3);
    assert_eq!(clamp_pct(2000000, 1000000), 100);
}
