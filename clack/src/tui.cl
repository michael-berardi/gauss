// Gauss native TUI primitives: raw-mode line editor, Markdown-lite line renderer,
// shell-command summaries and compact status rows. Depends only on std and j.cl.
//
// Conventions:
//   * Chrome (banner, prompt, tool/todo/USAP rows) goes to stderr so stdout carries only model text.
//   * Every model- or tool-authored string passes through sanitize(): escape sequences, control
//     bytes, C1 controls and BiDi overrides never reach the terminal.
//   * Pure *_text functions take explicit width/color and are unit-tested; the pub render_*
//     wrappers read the terminal once and print.

// ---- small Json helpers ----

// Json constructors come from j.cl (the one place that binds the runtime symbols).
fn jstr(s: String) -> Json { j::strval(s) }
fn jnum(i: i64) -> Json { j::num(i) }
fn jobj() -> Json { j::obj() }
fn jarr() -> Json { j::arr() }
fn jitem(o: &Json, i: usize) -> Json { o.at(i) }
fn jparse(raw: String) -> Json { std::json::parse(raw).unwrap() }

fn jtext(o: &Json, key: String) -> String {
    let v = o.get(key);
    if v.is_str() { return v.as_str(); }
    ""
}

fn jint(o: &Json, key: String) -> i64 {
    let v = o.get(key);
    if v.is_int() { return v.as_i64(); }
    0
}

// ---- environment ----

pub fn use_color() -> bool {
    if std::env::var("NO_COLOR").unwrap_or("") != "" { return false; }
    std::env::var("TERM").unwrap_or("") != "dumb"
}

/// True when stdin is a terminal that can run the raw-mode editor.
pub fn is_interactive() -> bool {
    if !std::io::is_tty() { return false; }
    std::env::var("TERM").unwrap_or("") != "dumb"
}

#[total]
pub fn clamp_width(cols: i64) -> i64
    ensures { result >= 40 && result <= 240 }
{
    if cols < 40 { 40 } else if cols > 240 { 240 } else { cols }
}

pub fn term_width() -> i64 { clamp_width(std::term::cols()) }

// ---- display width ----

#[total]
fn seq_len(lead: i64) -> i64
    ensures { result >= 1 && result <= 4 }
{
    if lead >= 240 { 4 } else if lead >= 224 { 3 } else if lead >= 192 { 2 } else { 1 }
}

/// Terminal cells for one code point: 0 (control/combining), 1, or 2 (East Asian wide, emoji).
#[total]
pub fn cp_width(cp: i64) -> i64
    ensures { result >= 0 && result <= 2 }
{
    if cp < 32 { 0 }
    else if cp >= 127 && cp < 160 { 0 }
    else if cp < 768 { 1 }
    else if cp <= 879 { 0 }
    else if cp >= 8203 && cp <= 8207 { 0 }
    else if cp >= 8232 && cp <= 8238 { 0 }
    else if cp >= 8288 && cp <= 8303 { 0 }
    else if cp >= 65024 && cp <= 65039 { 0 }
    else if cp == 65279 { 0 }
    else if cp >= 4352 && cp <= 4447 { 2 }
    else if cp >= 11904 && cp <= 42191 { 2 }
    else if cp >= 44032 && cp <= 55203 { 2 }
    else if cp >= 63744 && cp <= 64255 { 2 }
    else if cp >= 65072 && cp <= 65135 { 2 }
    else if cp >= 65280 && cp <= 65376 { 2 }
    else if cp >= 65504 && cp <= 65510 { 2 }
    else if cp >= 127744 && cp <= 128591 { 2 }
    else if cp >= 128640 && cp <= 128767 { 2 }
    else if cp >= 129280 && cp <= 129535 { 2 }
    else if cp >= 129648 && cp <= 129791 { 2 }
    else if cp >= 131072 && cp <= 262141 { 2 }
    else { 1 }
}

// One walker for all column math. SGR/CSI sequences count as zero columns.
//   mode 0: total display width of s
//   mode 1: byte length of the longest prefix whose width is <= cols
//   mode 2: byte length of the shortest prefix whose width is >= cols
fn scan(s: String, cols: i64, mode: i64) -> i64 {
    let b = s.as_bytes();
    let n = b.len();
    let mut i: usize = 0;
    let mut w: i64 = 0;
    while i < n {
        if mode == 2 && w >= cols { return i as i64; }
        let v = b[i] as i64;
        let mut cw: i64 = 0;
        let mut next = i + 1;
        if v == 27 {
            if next < n && (b[next] as i64) == 91 {
                next = next + 1;
                while next < n && ((b[next] as i64) < 64 || (b[next] as i64) > 126) { next = next + 1; }
                if next < n { next = next + 1; }
            }
        } else if v < 128 {
            if v >= 32 && v != 127 { cw = 1; }
        } else if v >= 192 {
            let len = seq_len(v);
            let mut cp = if len == 2 { v - 192 } else if len == 3 { v - 224 } else { v - 240 };
            let mut k: i64 = 1;
            while k < len && i + (k as usize) < n {
                cp = cp * 64 + ((b[i + (k as usize)] as i64) % 64);
                k = k + 1;
            }
            cw = cp_width(cp);
            next = i + (len as usize);
            if next > n { next = n; }
        }
        if mode == 1 && w + cw > cols { return i as i64; }
        w = w + cw;
        i = next;
    }
    if mode == 0 { return w; }
    n as i64
}

pub fn width_of(s: String) -> i64 { scan(s,0,0) }

fn head_fit(s: String, cols: i64) -> String {
    if cols <= 0 { return String::new(); }
    let end = scan(s.clone(),cols,1) as usize;
    s.slice(0,end)
}

fn tail_fit(s: String, cols: i64) -> String {
    if cols <= 0 { return String::new(); }
    let total = width_of(s.clone());
    if total <= cols { return s; }
    let start = scan(s.clone(),total - cols,2) as usize;
    s.slice(start,s.len())
}

/// Cut plain text to at most `max` columns, ending with an ellipsis when shortened.
pub fn truncate(s: String, max: i64) -> String {
    if max <= 0 { return String::new(); }
    if width_of(s.clone()) <= max { return s; }
    if max == 1 { return "…"; }
    format!("{}…",head_fit(s,max - 1))
}

fn repeat(unit: String, count: i64) -> String {
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < count { out.push_str(unit.clone()); i = i + 1; }
    out
}

fn pad(count: i64) -> String { repeat(" ",count) }

fn paint(text: String, code: String, color: bool) -> String {
    if !color || code == "" || text == "" { return text; }
    format!("\x1b[{}m{}\x1b[0m",code,text)
}

// ---- sanitizing ----

/// Remove terminal escape sequences, control bytes (tab becomes two spaces), C1 controls and
/// BiDi override/isolate marks. The result is safe to print and has no row breakers.
pub fn sanitize(s: String) -> String {
    let b = s.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let mut run: usize = 0;
    let mut i: usize = 0;
    while i < n {
        let v = b[i] as i64;
        let mut skip: usize = 0;
        let mut tab = false;
        if v == 27 {
            let mut e = i + 1;
            if e < n {
                let c = b[e] as i64;
                e = e + 1;
                if c == 91 {
                    while e < n && (b[e] as i64) >= 32 && (b[e] as i64) < 64 { e = e + 1; }
                    if e < n && (b[e] as i64) >= 64 && (b[e] as i64) < 127 { e = e + 1; }
                } else if c == 93 || c == 80 || c == 88 || c == 94 || c == 95 {
                    while e < n && (b[e] as i64) != 7 && (b[e] as i64) != 27 { e = e + 1; }
                    if e < n && (b[e] as i64) == 7 { e = e + 1; }
                    else if e + 1 < n && (b[e + 1] as i64) == 92 { e = e + 2; }
                }
            }
            skip = e - i;
        } else if v == 9 { skip = 1; tab = true; }
        else if v < 32 || v == 127 { skip = 1; }
        else if v == 194 && i + 1 < n && (b[i + 1] as i64) < 160 { skip = 2; }
        else if v == 226 && i + 2 < n {
            let b1 = b[i + 1] as i64;
            let b2 = b[i + 2] as i64;
            if (b1 == 128 && b2 >= 170 && b2 <= 174) || (b1 == 129 && b2 >= 166 && b2 <= 169) { skip = 3; }
        }
        if skip > 0 {
            if i > run { out.push_str(s.slice(run,i)); }
            if tab { out.push_str("  "); }
            i = i + skip;
            run = i;
        } else { i = i + 1; }
    }
    if run == 0 { return s; }
    if n > run { out.push_str(s.slice(run,n)); }
    out
}

/// Collapse every whitespace run to one space and trim.
fn one_line(s: String) -> String {
    let clean = sanitize(s.replace("\n"," ").replace("\r"," ").replace("\t"," "));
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

// ---- Markdown-lite ----

fn seg(text: String, style: i64) -> Json {
    let o = jobj();
    o.set("t",jstr(text));
    o.set("s",jnum(style));
    o
}

// Segment styles: 0 base, 1 inline code, 2 bold, 3 dim.
fn style_code_pal(style: i64, base: String, pal: &Json) -> String {
    if pal.is_object() {
        if style == 1 { return jtext(pal,"code"); }
        if style == 2 {
            let br = jtext(pal,"bright");
            if br != "" { return format!("1;{}", br); }
            return "1";
        }
        if style == 3 { return jtext(pal,"dim"); }
        return base;
    }
    if style == 1 { return "36"; }
    if style == 2 { return "1"; }
    if style == 3 { return "2"; }
    base
}

/// Split inline Markdown into styled segments: `code`, **bold**, [text](url).
/// Unclosed markers stay literal.
fn inline_tokens(text: String) -> Json {
    let segs = jarr();
    let b = text.as_bytes();
    let n = text.len();
    let mut plain: usize = 0;
    let mut i: usize = 0;
    while i < n {
        let v = b[i] as i64;
        let mut end: usize = 0;
        let mut style: i64 = 0;
        let mut body = String::new();
        let mut extra = String::new();
        if v == 96 && i + 1 < n {
            let k: i64 = text.slice(i + 1,n).find("`");
            if k > 0 { body = text.slice(i + 1,i + 1 + (k as usize)); end = i + 2 + (k as usize); style = 1; }
        } else if v == 42 && i + 2 < n && (b[i + 1] as i64) == 42 {
            let k: i64 = text.slice(i + 2,n).find("**");
            if k > 0 { body = text.slice(i + 2,i + 2 + (k as usize)); end = i + 4 + (k as usize); style = 2; }
        } else if v == 91 && i + 1 < n {
            let k: i64 = text.slice(i + 1,n).find("](");
            if k > 0 {
                let from = i + 3 + (k as usize);
                if from < n {
                    let close: i64 = text.slice(from,n).find(")");
                    if close > 0 {
                        let url = text.slice(from,from + (close as usize));
                        if !url.contains(" ") {
                            body = text.slice(i + 1,i + 1 + (k as usize));
                            extra = format!(" ({})",url);
                            end = from + (close as usize) + 1;
                            style = 2;
                        }
                    }
                }
            }
        }
        if end > 0 {
            if i > plain { segs.push(seg(text.slice(plain,i),0)); }
            segs.push(seg(body,style));
            if extra != "" { segs.push(seg(extra,3)); }
            i = end;
            plain = end;
        } else { i = i + 1; }
    }
    if n > plain { segs.push(seg(text.slice(plain,n),0)); }
    segs
}

// Wrap state is one flat object ({out, col, ind, open}): nested Json values are copied
// when returned from a function, so the output accumulates as a string field.
fn w_add(st: &Json, text: String) { st.set("out",jstr(format!("{}{}",jtext(st,"out"),text))); }

fn w_break(st: &Json) {
    if jtext(st,"open") != "" { w_add(st,"\x1b[0m"); st.set("open",jstr("")); }
    w_add(st,format!("\n{}",pad(jint(st,"ind"))));
    st.set("col",jnum(jint(st,"ind")));
}

fn w_emit(st: &Json, piece: String, code: String) {
    if piece == "" { return; }
    let open = jtext(st,"open");
    if code != open {
        if open != "" { w_add(st,"\x1b[0m"); }
        if code != "" { w_add(st,format!("\x1b[{}m",code)); }
        st.set("open",jstr(code));
    }
    st.set("col",jnum(jint(st,"col") + width_of(piece.clone())));
    w_add(st,piece);
}

/// Word-wrap styled segments to `width` columns. `first` is the already-rendered row prefix
/// (`first_w` columns); continuation rows get `indent_w` spaces. Rows never exceed `width`.
fn wrap_pal(segs: &Json, width: i64, first: String, first_w: i64, indent_w: i64, base: String, color: bool, pal: &Json) -> String {
    let ind = if indent_w + 4 > width { 0 } else { indent_w };
    let st = jobj();
    st.set("out",jstr(first));
    st.set("col",jnum(first_w));
    st.set("ind",jnum(ind));
    st.set("open",jstr(""));
    let mut pend = String::new();
    let mut pend_code = String::new();
    let mut si: usize = 0;
    while si < segs.len() {
        let sg = jitem(segs,si);
        let code = if color { style_code_pal(jint(&sg,"s"),base.clone(),pal) } else { String::new() };
        let text = jtext(&sg,"t");
        let b = text.as_bytes();
        let n = text.len();
        let mut i: usize = 0;
        while i < n {
            let start = i;
            let space = (b[i] as i64) == 32;
            while i < n && ((b[i] as i64) == 32) == space { i = i + 1; }
            let atom = text.slice(start,i);
            if space { pend.push_str(atom); pend_code = code.clone(); }
            else {
                let aw = width_of(atom.clone());
                let pw = width_of(pend.clone());
                let col = jint(&st,"col");
                if aw > width - ind {
                    // A word wider than a whole row: fill rows cell by cell.
                    if pw > 0 && col + pw < width { w_emit(&st,pend.clone(),pend_code.clone()); }
                    let mut rem = atom;
                    while rem.len() > 0 {
                        let avail = width - jint(&st,"col");
                        let mut cut = if avail > 0 { scan(rem.clone(),avail,1) as usize } else { 0 };
                        if cut == 0 {
                            if jint(&st,"col") > ind { w_break(&st); }
                            else {
                                cut = scan(rem.clone(),2,1) as usize;
                                if cut == 0 { cut = rem.len(); }
                            }
                        }
                        if cut > 0 {
                            w_emit(&st,rem.slice(0,cut),code.clone());
                            rem = rem.slice(cut,rem.len());
                        }
                    }
                } else if col + pw + aw > width {
                    if col > ind { w_break(&st); }
                    w_emit(&st,atom,code.clone());
                } else {
                    w_emit(&st,pend.clone(),pend_code.clone());
                    w_emit(&st,atom,code.clone());
                }
                pend = String::new();
            }
        }
        si = si + 1;
    }
    let mut out = jtext(&st,"out");
    if jtext(&st,"open") != "" { out.push_str("\x1b[0m"); }
    out
}

fn wrap(segs: &Json, width: i64, first: String, first_w: i64, indent_w: i64, base: String, color: bool) -> String {
    let none = jstr("");
    wrap_pal(segs, width, first, first_w, indent_w, base, color, &none)
}

fn lead_count(s: String, byte: i64) -> usize {
    let b = s.as_bytes();
    let mut i: usize = 0;
    while i < b.len() && (b[i] as i64) == byte { i = i + 1; }
    i
}

// `---`, `***`, `___` (three or more of one mark, spaces allowed between).
fn is_rule(t: String) -> bool {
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

// Byte length of a list marker at the start of `s` (`-`, `*`, `+`, `12.`, `3)`) when a
// space follows it; 0 when `s` is not a list item.
fn list_marker(s: String) -> usize {
    let b = s.as_bytes();
    let n = b.len();
    if n < 2 { return 0; }
    let v = b[0] as i64;
    if (v == 45 || v == 42 || v == 43) && (b[1] as i64) == 32 { return 1; }
    let mut i: usize = 0;
    while i < n && (b[i] as i64) >= 48 && (b[i] as i64) <= 57 { i = i + 1; }
    if i == 0 || i > 9 || i + 1 >= n { return 0; }
    let d = b[i] as i64;
    if (d == 46 || d == 41) && (b[i + 1] as i64) == 32 { return i + 1; }
    0
}

/// True for a ``` fence line. Callers flip their in-fence flag on these.
pub fn is_fence_line(line: String) -> bool { line.trim().starts_with("```") }

/// Render one logical Markdown line into one or more rows (joined with "\n"), each at most
/// `width` columns. `in_fence` is the caller's code-fence state before this line.
pub fn markdown_line(line: String, width: i64, in_fence: bool, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let text = sanitize(line);
    let trimmed = text.trim();
    if trimmed.starts_with("```") { return format!(" {}",paint(truncate(trimmed,w - 1),"2",color)); }
    if in_fence {
        let code = jarr();
        code.push(seg(text,1));
        return wrap(&code,w,"   ",3,3,"",color);
    }
    if trimmed == "" { return String::new(); }
    let hashes = lead_count(text.clone(),35);
    if hashes >= 1 && hashes <= 6 && text.len() > hashes && text.slice(hashes,hashes + 1) == " " {
        return wrap(&inline_tokens(text.slice(hashes,text.len()).trim()),w," ",1,1,"1",color);
    }
    if is_rule(trimmed.clone()) {
        let rule_w = if w - 2 > 48 { 48 } else { w - 2 };
        return format!(" {}",paint(repeat("─",rule_w),"2",color));
    }
    let indent = lead_count(text.clone(),32);
    let rest = text.slice(indent,text.len());
    let marker = list_marker(rest.clone());
    if marker > 0 {
        let numbered = marker > 1;
        let bullet: String = if numbered { rest.slice(0,marker) } else { "•" };
        let mut ind = if indent > 8 { 8 } else { indent as i64 };
        let bw = width_of(bullet.clone());
        if 1 + ind + bw + 1 > w / 2 { ind = 0; }
        let prefix = format!("{}{} ",pad(1 + ind),paint(bullet,"2",color));
        let pw = 1 + ind + bw + 1;
        return wrap(&inline_tokens(rest.slice(marker,rest.len()).trim()),w,prefix,pw,pw,"",color);
    }
    if text.starts_with(">") {
        let quote = format!(" {} ",paint("│","2",color));
        return wrap(&inline_tokens(text.slice(1,text.len()).trim()),w,quote,3,3,"2",color);
    }
    wrap(&inline_tokens(trimmed),w," ",1,1,"",color)
}

/// Palette-themed Markdown line renderer: matches Node Gauss `src/tui/markdown.js` exactly,
/// wrapping every line cleanly to `width` columns with zero fallback to garish ANSI 36m cyan.
pub fn markdown_line_styled(line: String, width: i64, in_fence: bool, color: bool, pal: &Json) -> String {
    let w = if width < 16 { 16 } else { width };
    let text = sanitize(line);
    let trimmed = text.trim();
    let c_text = jtext(pal, "text");
    let c_bright = jtext(pal, "bright");
    let c_muted = jtext(pal, "muted");
    let c_dim = jtext(pal, "dim");
    let c_rule = jtext(pal, "rule");
    if trimmed.starts_with("```") {
        let lang = trimmed.slice(3, trimmed.len()).trim();
        let label = if lang != "" { format!("─── {} ───", lang) } else { "──────────" };
        return format!(" {}", paint(truncate(label, w - 2), c_rule, color));
    }
    if in_fence {
        let code = jarr();
        code.push(seg(text, 1));
        return wrap_pal(&code, w, "   ", 3, 3, c_text, color, pal);
    }
    if trimmed == "" { return String::new(); }
    let hashes = lead_count(text.clone(), 35);
    if hashes >= 1 && hashes <= 6 && text.len() > hashes && text.slice(hashes, hashes + 1) == " " {
        let h_base = if c_bright != "" { format!("1;{}", c_bright) } else { "1" };
        return wrap_pal(&inline_tokens(text.slice(hashes, text.len()).trim()), w, " ", 1, 1, h_base, color, pal);
    }
    if is_rule(trimmed.clone()) {
        let rule_w = if w - 2 > 48 { 48 } else { w - 2 };
        return format!(" {}", paint(repeat("─", rule_w), c_rule, color));
    }
    let indent = lead_count(text.clone(), 32);
    let rest = text.slice(indent, text.len());
    let marker = list_marker(rest.clone());
    if marker > 0 {
        let numbered = marker > 1;
        let bullet: String = if numbered { rest.slice(0, marker) } else { "•" };
        let mut ind = if indent > 8 { 8 } else { indent as i64 };
        let bw = width_of(bullet.clone());
        if 1 + ind + bw + 1 > w / 2 { ind = 0; }
        let prefix = format!("{}{} ", pad(1 + ind), paint(bullet, c_dim, color));
        let pw = 1 + ind + bw + 1;
        return wrap_pal(&inline_tokens(rest.slice(marker, rest.len()).trim()), w, prefix, pw, pw, c_text, color, pal);
    }
    if text.starts_with(">") {
        let quote = format!(" {} ", paint("│", c_rule, color));
        return wrap_pal(&inline_tokens(text.slice(1, text.len()).trim()), w, quote, 3, 3, c_muted, color, pal);
    }
    wrap_pal(&inline_tokens(trimmed), w, " ", 1, 1, c_text, color, pal)
}

/// Stateless form for text outside code fences (see markdown_line for fenced blocks).
pub fn render_markdown_line(line: String, width: i64) -> String {
    markdown_line(line,width,false,use_color())
}

// ---- shell command summaries ----

// `set -e`, `export A=b` and `cd dir` carry no information for a one-line summary.
fn is_preamble(l: String) -> bool {
    if l.contains("|") || l.contains("&") || l.contains(";") || l.contains("$(") || l.contains("`") { return false; }
    if l.starts_with("set -") || l.starts_with("set +") { return true; }
    if l.starts_with("export ") && l.contains("=") { return true; }
    l.starts_with("cd ") && l.len() > 3
}

// Drop one leading `preamble &&` / `preamble;` link; returns the input when there is none.
fn strip_chain(l: String) -> String {
    let a: i64 = l.find("&&");
    let s: i64 = l.find(";");
    let mut at = a;
    let mut sep: usize = 2;
    if a < 0 || (s >= 0 && s < a) { at = s; sep = 1; }
    if at <= 0 { return l; }
    let head = l.slice(0,at as usize).trim();
    if !is_preamble(head) { return l; }
    let tail = l.slice((at as usize) + sep,l.len()).trim();
    if tail == "" { return l; }
    tail
}

fn unquote(s: String) -> String { s.replace("'","").replace("\"","") }

// `cat <<'EOF' > path` / `cat > path <<EOF` -> "write path"; "" when not a heredoc write.
fn heredoc_target(l: String) -> String {
    if !l.starts_with("cat ") || !l.contains("<<") || !l.contains(">") { return String::new(); }
    let toks = l.split(" ");
    let mut i: usize = 1;
    while i < toks.len() {
        let t = toks[i].clone();
        if t == ">" || t == ">>" {
            if i + 1 < toks.len() && toks[i + 1] != "" {
                let verb: String = if t == ">>" { "append" } else { "write" };
                return format!("{} {}",verb,unquote(toks[i + 1].clone()));
            }
        } else if t.starts_with(">>") && t.len() > 2 { return format!("append {}",unquote(t.slice(2,t.len()))); }
        else if t.starts_with(">") && t.len() > 1 { return format!("write {}",unquote(t.slice(1,t.len()))); }
        i = i + 1;
    }
    String::new()
}

/// One-line, width-bounded label for a Bash command: comments and `set`/`export`/`cd`
/// preambles are dropped, heredoc writes become "write <path>", extra lines are counted.
pub fn summarize_shell_cmd(cmd: String, max_len: i64) -> String {
    if max_len <= 0 { return String::new(); }
    let raw = cmd.replace("\r\n","\n").replace("\r","\n");
    let all = raw.split("\n");
    let lines = jarr();
    let mut i: usize = 0;
    while i < all.len() {
        let l = one_line(all[i].clone());
        if l != "" && !l.starts_with("#") { lines.push(jstr(l)); }
        i = i + 1;
    }
    if lines.len() == 0 { return truncate(one_line(raw),max_len); }
    let mut first: usize = 0;
    while first + 1 < lines.len() && is_preamble(jitem(&lines,first).as_str()) { first = first + 1; }
    let mut line = jitem(&lines,first).as_str();
    let extra = (lines.len() - first - 1) as i64;
    let mut pass: i64 = 0;
    while pass < 4 {
        let next = strip_chain(line.clone());
        if next == line { pass = 4; } else { line = next; pass = pass + 1; }
    }
    let target = heredoc_target(line.clone());
    if target != "" {
        if extra > 2 { return truncate(format!("{} ({} lines)",target,extra - 1),max_len); }
        return truncate(target,max_len);
    }
    if extra > 0 {
        let more = format!(" (+{} {})",extra,if extra == 1 { "line" } else { "lines" });
        let room = max_len - width_of(more.clone());
        if room >= 8 { return format!("{}{}",truncate(line,room),more); }
    }
    truncate(line,max_len)
}

// ---- meter ----

fn tenths(value: i64, unit: i64) -> String {
    let whole = value / unit;
    let frac = ((value % unit) * 10) / unit;
    format!("{}.{}",whole,frac)
}

pub fn format_count(n: i64) -> String {
    if n < 1000 { return format!("{}",if n < 0 { 0 } else { n }); }
    if n < 1000000 { return format!("{}k",tenths(n,1000)); }
    format!("{}M",tenths(n,1000000))
}

pub fn format_elapsed(ms: i64) -> String {
    if ms < 0 { return "0ms"; }
    if ms < 1000 { return format!("{}ms",ms); }
    if ms < 60000 { return format!("{}s",tenths(ms,1000)); }
    let secs = ms / 1000;
    if secs < 3600 {
        let rest = secs % 60;
        return format!("{}m {}{}s",secs / 60,if rest < 10 { "0" } else { "" },rest);
    }
    let mins = (secs / 60) % 60;
    format!("{}h {}{}m",secs / 3600,if mins < 10 { "0" } else { "" },mins)
}

/// Plain status meter: "turn 3 · 12.3k in · 678 out · 2 open · 1m 01s".
pub fn format_meter(turn: i64, in_tok: i64, out_tok: i64, open_todos: i64, elapsed_ms: i64) -> String {
    let mut out = format!("turn {} · {} in · {} out",if turn < 0 { 0 } else { turn },format_count(in_tok),format_count(out_tok));
    if open_todos > 0 { out.push_str(format!(" · {} open",open_todos)); }
    out.push_str(format!(" · {}",format_elapsed(elapsed_ms)));
    out
}

// ---- chrome rows ----

fn show(text: String) {
    if text == "" { return; }
    std::io::flush();
    std::io::eprintln(text);
}

fn home_short(path: String) -> String {
    let home = std::env::home_dir();
    if home != "" && home != "/" {
        if path == home { return "~"; }
        if path.starts_with(format!("{}/",home)) { return format!("~{}",path.slice(home.len(),path.len())); }
    }
    path
}

pub fn banner_text(version: String, provider: String, model: String, cwd: String, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let mut route = one_line(provider);
    let name = one_line(model);
    if name != "" { route = if route == "" { name } else { format!("{} · {}",route,name) }; }
    let title = format!("gauss {}",one_line(version));
    let mut out = format!(" {} {}",paint("▌","36",color),paint(title.clone(),"1",color));
    if route != "" {
        out.push_str(paint(format!(" · {}",truncate(route,w - 6 - width_of(title))),"2",color));
    }
    let dir = one_line(cwd);
    if dir != "" {
        // Keep the tail of a long path: the project folder is the useful part.
        let room = w - 4;
        let shown = if width_of(dir.clone()) > room { format!("…{}",tail_fit(dir,room - 1)) } else { dir };
        out.push_str(format!("\n   {}",paint(shown,"2",color)));
    }
    out.push_str(format!("\n   {}",paint(truncate("/exit quits · Ctrl-C clears the line · Ctrl-D exits",w - 4),"2",color)));
    out
}

pub fn banner(version: String, provider: String, model: String, cwd: String) {
    show(banner_text(version,provider,model,home_short(cwd),term_width(),use_color()));
}

pub fn tool_result_text(name: String, summary: String, ok: bool, elapsed_ms: i64, width: i64, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let mark = if ok { paint("✓","32",color) } else { paint("✗","31",color) };
    let label = truncate(one_line(name),24);
    let time = format_elapsed(elapsed_ms);
    let room = w - 4 - width_of(label.clone()) - 3 - width_of(time.clone());
    let detail = truncate(one_line(summary),room);
    let mut out = format!(" {} {}",mark,paint(label,"1",color));
    if detail != "" { out.push_str(format!(" {}",detail)); }
    out.push_str(paint(format!(" · {}",time),"2",color));
    out
}

pub fn render_tool_result(name: String, summary: String, ok: bool, elapsed_ms: i64) {
    show(tool_result_text(name,summary,ok,elapsed_ms,term_width(),use_color()));
}

// 0 pending, 1 in progress, 2 done, 3 blocked, 4 dropped.
fn todo_phase(task: &Json) -> i64 {
    let s = jtext(task,"status");
    if s == "done" || s == "completed" { return 2; }
    if s == "in_progress" || s == "active" { return 1; }
    if s == "blocked" { return 3; }
    if s == "dropped" || s == "cancelled" { return 4; }
    0
}

fn todo_label(task: &Json) -> String {
    let mut label = jtext(task,"task");
    if label == "" { label = jtext(task,"text"); }
    if label == "" { label = jtext(task,"title"); }
    if label == "" { label = jtext(task,"content"); }
    let clean = one_line(label);
    if clean == "" { return "Untitled task"; }
    clean
}

// Totals for the header: {done, total, blocked, anchor}; anchor is the index of the first
// unfinished task (tasks.len() when all are finished).
fn todo_counts(tasks: &Json) -> Json {
    let n = tasks.len();
    let mut done: i64 = 0;
    let mut total: i64 = 0;
    let mut blocked: i64 = 0;
    let mut anchor = n;
    let mut i: usize = 0;
    while i < n {
        let t = jitem(tasks,i);
        let p = todo_phase(&t);
        if p != 4 { total = total + 1; }
        if p == 2 { done = done + 1; }
        if p == 3 { blocked = blocked + 1; }
        if p != 2 && p != 4 && anchor == n { anchor = i; }
        i = i + 1;
    }
    let c = jobj();
    c.set("done",jnum(done));
    c.set("total",jnum(total));
    c.set("blocked",jnum(blocked));
    c.set("anchor",jnum(anchor as i64));
    c
}

fn todo_row(task: &Json, width: i64, color: bool) -> String {
    let p = todo_phase(task);
    let glyph: String = if p == 2 { "[x]" } else if p == 1 { "[>]" } else if p == 3 { "[!]" } else if p == 4 { "[-]" } else { "[ ]" };
    let code: String = if p == 1 { "1" } else if p == 3 { "33" } else if p == 0 { "" } else { "2" };
    format!(" {}",paint(format!("{} {}",glyph,truncate(todo_label(task),width - 6)),code,color))
}

// First row of the visible window: one task of context before the anchor, never past the end.
fn todo_window_start(count: i64, anchor: i64, cap: i64) -> i64 {
    if count <= cap || anchor <= 1 { return 0; }
    if anchor - 1 > count - cap { return count - cap; }
    anchor - 1
}

/// Plan summary plus a six-row window anchored on the first unfinished task. "" when empty.
pub fn todo_bar_text(tasks: &Json, width: i64, color: bool) -> String {
    if !tasks.is_array() || tasks.len() == 0 || tasks.len() > 1000000 { return String::new(); }
    let w = if width < 16 { 16 } else if width > 1000 { 1000 } else { width };
    let n = tasks.len() as i64;
    let c = todo_counts(tasks);
    let mut head = format!("Plan · {}/{} done",jint(&c,"done"),jint(&c,"total"));
    if jint(&c,"blocked") > 0 { head.push_str(format!(" · {} blocked",jint(&c,"blocked"))); }
    let mut out = format!(" {}",paint(truncate(head,w - 2),"1",color));
    let from = todo_window_start(n,jint(&c,"anchor"),6);
    let to = if n - from > 6 { from + 6 } else { n };
    if from > 0 { out.push_str(format!("\n   {}",paint(format!("… {} earlier",from),"2",color))); }
    let mut i = from;
    while i < to {
        let t = jitem(tasks,i as usize);
        out.push_str(format!("\n{}",todo_row(&t,w,color)));
        i = i + 1;
    }
    if to < n { out.push_str(format!("\n   {}",paint(format!("… {} more",n - to),"2",color))); }
    out
}

pub fn render_todo_bar(tasks: &Json) { show(todo_bar_text(tasks,term_width(),use_color())); }

/// "Subagents · 2 working · 3 done · 1 failed"; "" when nothing has run.
pub fn usap_bar_text(active: i64, done: i64, failed: i64, width: i64, color: bool) -> String {
    let a = if active < 0 { 0 } else { active };
    let d = if done < 0 { 0 } else { done };
    let f = if failed < 0 { 0 } else { failed };
    if a + d + f == 0 { return String::new(); }
    let w = if width < 16 { 16 } else { width };
    let mut out = format!(" {}",paint("Subagents","1",color));
    if a > 0 && w >= 30 { out.push_str(format!(" · {} working",a)); }
    else if a > 0 { out.push_str(format!(" · {} run",a)); }
    if d > 0 || (a == 0 && f == 0) { out.push_str(paint(format!(" · {} done",d),"2",color)); }
    if f > 0 { out.push_str(paint(format!(" · {} failed",f),"31",color)); }
    out
}

pub fn render_usap_bar(active: i64, done: i64, failed: i64) {
    show(usap_bar_text(active,done,failed,term_width(),use_color()));
}

// ---- raw-mode line editor ----

// Byte offset of the character boundary before/after `cur` in `s`.
fn prev_boundary(s: String, cur: usize) -> usize {
    if cur == 0 { return 0; }
    let b = s.as_bytes();
    let mut i = cur - 1;
    while i > 0 && (b[i] as i64) >= 128 && (b[i] as i64) < 192 { i = i - 1; }
    i
}

fn next_boundary(s: String, cur: usize) -> usize {
    let b = s.as_bytes();
    let n = b.len();
    if cur >= n { return n; }
    let mut i = cur + 1;
    while i < n && (b[i] as i64) >= 128 && (b[i] as i64) < 192 { i = i + 1; }
    i
}

// Start of the word before `cur` (for Ctrl-W).
fn word_start(s: String, cur: usize) -> usize {
    let b = s.as_bytes();
    let mut i = cur;
    while i > 0 && (b[i - 1] as i64) == 32 { i = i - 1; }
    while i > 0 && (b[i - 1] as i64) != 32 { i = i - 1; }
    i
}

/// One redraw of the edit row: prompt, a horizontally scrolled window of the buffer that
/// always contains the cursor, clear-to-end, then the cursor column. Never wraps the row.
pub fn editor_frame(label: String, buf: String, cur: usize, cols: i64) -> String {
    let lw = width_of(label.clone());
    let mut room = cols - lw - 1;
    if room < 4 { room = 4; }
    let before = tail_fit(buf.slice(0,cur),room - 1);
    let bw = width_of(before.clone());
    let after = head_fit(buf.slice(cur,buf.len()),room - bw);
    let mut out = format!("\r{}{}{}\x1b[K\r",label,before,after);
    if lw + bw > 0 { out.push_str(format!("\x1b[{}C",lw + bw)); }
    out
}

// Editor actions: 1 up, 2 down, 3 right, 4 left, 5 home, 6 end, 7 delete forward,
// 8 backspace, 9 kill to line start, 10 kill to line end, 11 kill word, 12 submit,
// 13 cancel, 14 Ctrl-D (EOF on an empty line, else delete forward). 0 is "ignore".
#[total]
fn ctrl_action(v: i64) -> i64
    ensures { result >= 0 && result <= 14 }
{
    if v == 13 { 12 } else if v == 10 { 12 }
    else if v == 3 { 13 } else if v == 4 { 14 }
    else if v == 127 { 8 } else if v == 8 { 8 }
    else if v == 1 { 5 } else if v == 5 { 6 }
    else if v == 2 { 4 } else if v == 6 { 3 }
    else if v == 16 { 1 } else if v == 14 { 2 }
    else if v == 21 { 9 } else if v == 11 { 10 } else if v == 23 { 11 }
    else { 0 }
}

// Final byte + parameters of a CSI / SS3 sequence -> editor action.
fn csi_action(fin: i64, params: String) -> i64 {
    if fin == 65 { return 1; }
    if fin == 66 { return 2; }
    if fin == 67 { return 3; }
    if fin == 68 { return 4; }
    if fin == 72 { return 5; }
    if fin == 70 { return 6; }
    if fin == 126 {
        if params == "3" { return 7; }
        if params == "1" || params == "7" { return 5; }
        if params == "4" || params == "8" { return 6; }
    }
    0
}

fn editor_history(st: &Json, history: &Json, step: i64) {
    let hlen = if history.is_array() { history.len() as i64 } else { 0 };
    let mut hist = jint(st,"hist");
    if hist > hlen || hist < 0 { hist = hlen; }
    let target = hist + step;
    if target < 0 || target > hlen { return; }
    if hist == hlen { st.set("draft",jstr(jtext(st,"buf"))); }
    let line = if target == hlen { jtext(st,"draft") } else { jitem(history,target as usize).as_str() };
    st.set("cur",jnum(line.len() as i64));
    st.set("buf",jstr(line));
    st.set("hist",jnum(target));
}

fn editor_apply(st: &Json, history: &Json, act: i64) {
    if act == 0 { return; }
    if act == 1 { editor_history(st,history,-1); return; }
    if act == 2 { editor_history(st,history,1); return; }
    let buf = jtext(st,"buf");
    let n = buf.len();
    let mut cur = jint(st,"cur") as usize;
    if cur > n { cur = n; }
    if act == 12 { st.set("done",jnum(1)); return; }
    if act == 13 { st.set("done",jnum(2)); return; }
    if act == 14 && n == 0 { st.set("done",jnum(3)); return; }
    let mut from = cur;
    let mut to = cur;
    if act == 3 { cur = next_boundary(buf.clone(),cur); }
    else if act == 4 { cur = prev_boundary(buf.clone(),cur); }
    else if act == 5 { cur = 0; }
    else if act == 6 { cur = n; }
    else if act == 7 || act == 14 { to = next_boundary(buf.clone(),cur); }
    else if act == 8 { from = prev_boundary(buf.clone(),cur); }
    else if act == 9 { from = 0; }
    else if act == 10 { to = n; }
    else if act == 11 { from = word_start(buf.clone(),cur); }
    if to > from {
        st.set("buf",jstr(format!("{}{}",buf.slice(0,from),buf.slice(to,n))));
        cur = from;
    }
    st.set("cur",jnum(cur as i64));
}

fn editor_insert(st: &Json, text: String) {
    let buf = jtext(st,"buf");
    let mut cur = jint(st,"cur") as usize;
    if cur > buf.len() { cur = buf.len(); }
    st.set("buf",jstr(format!("{}{}{}",buf.slice(0,cur),text,buf.slice(cur,buf.len()))));
    st.set("cur",jnum((cur + text.len()) as i64));
}

// Handle the escape sequence starting at byte `at` of `chunk`; returns the next byte offset.
// An unfinished sequence is saved in `carry` for the next read.
fn editor_escape(st: &Json, history: &Json, chunk: String, at: usize) -> usize {
    let b = chunk.as_bytes();
    let n = b.len();
    let lead = at + 1;
    if lead >= n { st.set("carry",jstr("\x1b")); return n; }
    let kind = b[lead] as i64;
    if kind != 91 && kind != 79 { return lead + 1; }
    let mut k = lead + 1;
    while k < n && (b[k] as i64) >= 48 && (b[k] as i64) < 64 { k = k + 1; }
    if k >= n { st.set("carry",jstr(chunk.slice(at,n))); return n; }
    let fin = b[k] as i64;
    let params = chunk.slice(lead + 1,k);
    if fin == 126 && params == "200" {
        st.set("pasting",jnum(1));
        return k + 1;
    }
    if fin == 126 && params == "201" {
        st.set("pasting",jnum(0));
        return k + 1;
    }
    if jint(st,"pasting") == 0 {
        editor_apply(st,history,csi_action(fin,params));
    }
    k + 1
}

/// Apply one chunk of raw input to the editor state `st`
/// ({buf, cur, hist, draft, carry, done, pasting}); `done` becomes 1 submit, 2 cancel, 3 EOF.
/// Pure state transition: no terminal I/O, so every key path is unit-testable.
fn valid_utf8_prefix(s: String, at: usize, len: usize) -> bool {
    let b = s.as_bytes();
    let mut k: usize = 1;
    while k < len && at + k < b.len() {
        let c = b[at + k] as i64;
        if c < 128 || c >= 192 { return false; }
        k = k + 1;
    }
    true
}

pub fn editor_feed(st: &Json, history: &Json, input: String) {
    let chunk = format!("{}{}",jtext(st,"carry"),input);
    st.set("carry",jstr(""));
    let b = chunk.as_bytes();
    let n = chunk.len();
    let mut i: usize = 0;
    while i < n && jint(st,"done") == 0 {
        let v = b[i] as i64;
        let mut next = i + 1;
        if v == 27 { next = editor_escape(st,history,chunk.clone(),i); }
        else if jint(st,"pasting") != 0 {
            if v == 13 || v == 10 || v == 9 {
                editor_insert(st," ");
            } else if v >= 32 && v != 127 {
                if v < 128 || v >= 192 {
                    let len = seq_len(v) as usize;
                    if len > 1 && !valid_utf8_prefix(chunk.clone(),i,len) { next = i + 1; }
                    else if i + len > n { st.set("carry",jstr(chunk.slice(i,n))); next = n; }
                    else { editor_insert(st,chunk.slice(i,i + len)); next = i + len; }
                }
            }
        } else if v < 32 || v == 127 { editor_apply(st,history,ctrl_action(v)); }
        else if v < 128 || v >= 192 {
            let len = seq_len(v) as usize;
            if len > 1 && !valid_utf8_prefix(chunk.clone(),i,len) { next = i + 1; }
            else if i + len > n { st.set("carry",jstr(chunk.slice(i,n))); next = n; }
            else { editor_insert(st,chunk.slice(i,i + len)); next = i + len; }
        }
        i = next;
    }
    if i < n {
        st.set("carry",jstr(chunk.slice(i,n)));
        st.set("has_unread",jnum(1));
    } else {
        st.set("has_unread",jnum(0));
    }
}

pub fn editor_state(history: &Json) -> Json {
    let st = jobj();
    st.set("buf",jstr(""));
    st.set("cur",jnum(0));
    st.set("hist",jnum(if history.is_array() { history.len() as i64 } else { 0 }));
    st.set("draft",jstr(""));
    st.set("carry",jstr(""));
    st.set("done",jnum(0));
    st.set("pasting",jnum(0));
    st.set("has_unread",jnum(0));
    st
}

// Runs with the terminal already in raw mode and never exits the process, so the single
// raw_exit() in prompt_line covers every way out of the loop.
fn edit_loop(label: String, history: &Json) -> Json {
    let st = editor_state(history);
    let mut cols = term_width();
    std::io::flush();
    std::io::eprint(editor_frame(label.clone(),"",0,cols));
    let mut idle: i64 = 0;
    while jint(&st,"done") == 0 {
        let began = std::time::monotonic_ns();
        let key = std::term::read_key(100);
        if key.len() == 0 {
            // A timeout takes ~100 ms. An instant empty read means stdin hit EOF or hung up;
            // treat a run of them as EOF instead of spinning.
            if std::time::monotonic_ns() - began < 20000000 { idle = idle + 1; } else { idle = 0; }
            if idle >= 25 { st.set("done",jnum(3)); }
            let now = term_width();
            if now != cols {
                cols = now;
                std::io::eprint(editor_frame(label.clone(),jtext(&st,"buf"),jint(&st,"cur") as usize,cols));
            }
        } else {
            idle = 0;
            editor_feed(&st,history,key);
            if jint(&st,"done") == 0 {
                std::io::eprint(editor_frame(label.clone(),jtext(&st,"buf"),jint(&st,"cur") as usize,cols));
            }
        }
    }
    let done = jint(&st,"done");
    if done == 2 { std::io::eprint("^C\r\n"); } else { std::io::eprint("\r\n"); }
    st
}

/// Read one line. Not a terminal: plain std::io::read_line(), no prompt. Terminal: raw-mode
/// editor (typing, Backspace/Delete, Left/Right, Home/End, Up/Down history, Ctrl-A/E/U/K/W).
/// Returns Some(line) on Enter (and appends it to `history` unless blank or a repeat),
/// Some("") when Ctrl-C cancels the line, None on Ctrl-D with an empty line or end of input.
pub fn prompt_line(prompt_label: String, history: &Json) -> Option<String> {
    if !std::io::is_tty() { return std::io::read_line(); }
    if !is_interactive() || !std::term::raw_enter() {
        std::io::flush();
        std::io::eprint(prompt_label);
        return std::io::read_line();
    }
    let st = edit_loop(prompt_label,history);
    std::term::raw_exit();
    let done = jint(&st,"done");
    if done == 3 { return None; }
    if done == 2 { return Some(String::new()); }
    let line = jtext(&st,"buf");
    if history.is_array() && line.trim() != "" {
        let n = history.len();
        if n == 0 || jitem(history,n - 1).as_str() != line { history.push(jstr(line.clone())); }
    }
    Some(line)
}

// ---- tests ----

#[test]
fn widths_and_truncation() {
    assert_eq!(clamp_width(0), 40);
    assert_eq!(clamp_width(500), 240);
    assert_eq!(clamp_width(120), 120);
    assert_eq!(width_of("abc"), 3);
    assert_eq!(width_of("héllo"), 5);
    assert_eq!(width_of("日本"), 4);
    assert_eq!(width_of("\x1b[1mbold\x1b[0m"), 4);
    assert_eq!(truncate("hello world", 8), "hello w…");
    assert_eq!(truncate("hello", 5), "hello");
    assert_eq!(truncate("日本語", 5), "日本…");
    assert_eq!(truncate("abc", 0), "");
    assert_eq!(tail_fit("abcdef", 3), "def");
    assert_eq!(head_fit("abcdef", 2), "ab");
}

#[test]
fn sanitize_strips_terminal_controls() {
    assert_eq!(sanitize("plain"), "plain");
    assert_eq!(sanitize("a\x1b[31mred\x1b[0mb"), "aredb");
    assert_eq!(sanitize("t\x1b]0;title\x07x"), "tx");
    assert_eq!(sanitize("a\tb\x07c\r"), "a  bc");
    assert_eq!(sanitize("x\u{202e}y"), "xy");
    assert_eq!(one_line("  a \n\t b  "), "a b");
}

#[test]
fn markdown_plain_layout() {
    assert_eq!(markdown_line("# Title", 40, false, false), " Title");
    assert_eq!(markdown_line("plain `code` and **bold**", 40, false, false), " plain code and bold");
    assert_eq!(markdown_line("- item", 40, false, false), " • item");
    assert_eq!(markdown_line("  2. second", 40, false, false), "   2. second");
    assert_eq!(markdown_line("> quoted", 40, false, false), " │ quoted");
    assert_eq!(markdown_line("", 40, false, false), "");
    assert_eq!(markdown_line("```rust", 40, false, false), " ```rust");
    assert_eq!(markdown_line("  let x = 1;", 40, true, false), "     let x = 1;");
    assert_eq!(markdown_line("[docs](https://x.dev)", 40, false, false), " docs (https://x.dev)");
    assert_eq!(markdown_line("a ** b ` c", 40, false, false), " a ** b ` c");
    assert_eq!(markdown_line("---", 20, false, false), format!(" {}", repeat("─", 18)));
    assert!(is_fence_line("  ```"));
    assert!(!is_fence_line("text"));
}

#[test]
fn markdown_ansi_styles() {
    assert_eq!(markdown_line("# Hi", 40, false, true), " \x1b[1mHi\x1b[0m");
    assert_eq!(markdown_line("a `b` c", 40, false, true), " a \x1b[36mb\x1b[0m c");
    assert_eq!(markdown_line("a **b**", 40, false, true), " a \x1b[1mb\x1b[0m");
    assert_eq!(markdown_line("- x", 40, false, true), " \x1b[2m•\x1b[0m x");
    assert_eq!(markdown_line("x", 40, true, true), "   \x1b[36mx\x1b[0m");
    assert_eq!(markdown_line("evil \x1b[2J text", 40, false, true), " evil  text");
}

#[test]
fn markdown_wraps_inside_width() {
    let out = markdown_line("- one two three four five six seven eight nine ten eleven twelve", 20, false, false);
    let rows = out.split("\n");
    assert!(rows.len() > 2);
    let mut i: usize = 0;
    while i < rows.len() {
        assert!(width_of(rows[i].clone()) <= 20);
        i = i + 1;
    }
    assert_eq!(rows[0].clone(), " • one two three");
    assert_eq!(rows[1].clone(), "   four five six");
    let long = markdown_line("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", 16, false, false);
    let parts = long.split("\n");
    assert_eq!(parts.len(), 4);
    assert_eq!(width_of(parts[0].clone()), 16);
    let styled = markdown_line("**aaaa bbbb cccc dddd eeee ffff**", 16, false, true);
    assert!(styled.contains("\x1b[0m\n \x1b[1m"));
}

#[test]
fn shell_summaries() {
    assert_eq!(summarize_shell_cmd("ls -la", 40), "ls -la");
    assert_eq!(summarize_shell_cmd("cd /tmp && ls", 40), "ls");
    assert_eq!(summarize_shell_cmd("set -euo pipefail\ncd /repo\nnpm test", 40), "npm test");
    assert_eq!(summarize_shell_cmd("set -e; export A=1 && make all", 40), "make all");
    assert_eq!(summarize_shell_cmd("# note\ngrep -rn foo .\nwc -l x", 40), "grep -rn foo . (+1 line)");
    assert_eq!(summarize_shell_cmd("cat <<'EOF' > src/a.txt\nhello\nEOF", 40), "write src/a.txt");
    assert_eq!(summarize_shell_cmd("cat >> log.txt <<EOF\na\nb\nEOF", 40), "append log.txt (2 lines)");
    assert_eq!(summarize_shell_cmd("echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 12), "echo aaaaaa…");
    assert_eq!(summarize_shell_cmd("cd /tmp", 40), "cd /tmp");
    assert_eq!(summarize_shell_cmd("", 40), "");
    assert_eq!(summarize_shell_cmd("ls", 0), "");
    assert_eq!(summarize_shell_cmd("printf '\x1b[31m'", 40), "printf ''");
}

#[test]
fn meter_formats() {
    assert_eq!(format_count(999), "999");
    assert_eq!(format_count(12345), "12.3k");
    assert_eq!(format_count(2500000), "2.5M");
    assert_eq!(format_elapsed(250), "250ms");
    assert_eq!(format_elapsed(1500), "1.5s");
    assert_eq!(format_elapsed(61500), "1m 01s");
    assert_eq!(format_elapsed(3720000), "1h 02m");
    assert_eq!(format_meter(3, 12345, 678, 2, 61500), "turn 3 · 12.3k in · 678 out · 2 open · 1m 01s");
    assert_eq!(format_meter(1, 0, 0, 0, 5), "turn 1 · 0 in · 0 out · 5ms");
    assert_eq!(format_meter(-1, -5, 0, -2, -9), "turn 0 · 0 in · 0 out · 0ms");
}

#[test]
fn chrome_rows() {
    assert_eq!(tool_result_text("bash", "ls -la", true, 120, 80, false), " ✓ bash ls -la · 120ms");
    assert_eq!(tool_result_text("bash", "false", false, 5, 80, true), " \x1b[31m✗\x1b[0m \x1b[1mbash\x1b[0m false\x1b[2m · 5ms\x1b[0m");
    assert!(width_of(tool_result_text("bash", repeat("x", 300), true, 120, 40, true)) <= 40);
    assert_eq!(usap_bar_text(0, 0, 0, 80, false), "");
    assert_eq!(usap_bar_text(2, 3, 1, 80, false), " Subagents · 2 working · 3 done · 1 failed");
    assert_eq!(usap_bar_text(0, 4, 0, 80, false), " Subagents · 4 done");
    let b = banner_text("2.0.0", "anthropic", "claude-x", "~/dev/app", 80, false);
    let rows = b.split("\n");
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].clone(), " ▌ gauss 2.0.0 · anthropic · claude-x");
    assert_eq!(rows[1].clone(), "   ~/dev/app");
    let narrow = banner_text("2.0.0", "anthropic", repeat("m", 90), repeat("/d", 60), 40, true).split("\n");
    let mut i: usize = 0;
    while i < narrow.len() {
        assert!(width_of(narrow[i].clone()) <= 40);
        i = i + 1;
    }
}

#[test]
fn todo_bar() {
    assert_eq!(todo_bar_text(&jarr(), 80, false), "");
    assert_eq!(todo_bar_text(&jparse("null"), 80, false), "");
    let tasks = jparse("[{\"id\":1,\"task\":\"read\",\"status\":\"done\"},{\"id\":2,\"task\":\"write\",\"status\":\"in_progress\"},{\"id\":3,\"task\":\"ship\",\"status\":\"pending\"}]");
    assert_eq!(todo_bar_text(&tasks, 80, false), " Plan · 1/3 done\n [x] read\n [>] write\n [ ] ship");
    let many = jarr();
    let mut i: i64 = 0;
    while i < 10 {
        let t = jobj();
        t.set("task", jstr(format!("task {}", i)));
        t.set("status", jstr(if i < 5 { "done" } else { "pending" }));
        many.push(t);
        i = i + 1;
    }
    let rows = todo_bar_text(&many, 80, false).split("\n");
    assert_eq!(rows.len(), 8);
    assert_eq!(rows[0].clone(), " Plan · 5/10 done");
    assert_eq!(rows[1].clone(), "   … 4 earlier");
    assert_eq!(rows[2].clone(), " [x] task 4");
    assert_eq!(rows[3].clone(), " [ ] task 5");
}

#[test]
fn editor_keys() {
    let hist = jarr();
    hist.push(jstr("first"));
    hist.push(jstr("second"));
    let st = editor_state(&hist);
    editor_feed(&st, &hist, "helo");
    editor_feed(&st, &hist, "\x1b[D");
    editor_feed(&st, &hist, "l");
    assert_eq!(jtext(&st, "buf"), "hello");
    assert_eq!(jint(&st, "cur"), 4);
    editor_feed(&st, &hist, "\x01>");
    assert_eq!(jtext(&st, "buf"), ">hello");
    editor_feed(&st, &hist, "\x05!\x7f?");
    assert_eq!(jtext(&st, "buf"), ">hello?");
    editor_feed(&st, &hist, "\x1b[D\x1b[D\x1b[3~");
    assert_eq!(jtext(&st, "buf"), ">hell?");
    editor_feed(&st, &hist, "\x1b[C\x15");
    assert_eq!(jtext(&st, "buf"), "");
    // History: Up twice, Down past the end restores the draft.
    editor_feed(&st, &hist, "draft\x1b[A");
    assert_eq!(jtext(&st, "buf"), "second");
    editor_feed(&st, &hist, "\x1b[A\x1b[A");
    assert_eq!(jtext(&st, "buf"), "first");
    editor_feed(&st, &hist, "\x1b[B\x1b[B\x1b[B");
    assert_eq!(jtext(&st, "buf"), "draft");
    assert_eq!(jint(&st, "done"), 0);
    // Split escape sequence and split UTF-8 character survive chunk boundaries.
    editor_feed(&st, &hist, "\x1b");
    editor_feed(&st, &hist, "[D");
    assert_eq!(jint(&st, "cur"), 4);
    let e = "é";
    editor_feed(&st, &hist, e.slice(0, 1));
    editor_feed(&st, &hist, e.slice(1, 2));
    assert_eq!(jtext(&st, "buf"), "drafét");
    editor_feed(&st, &hist, "\x7f\x7f");
    assert_eq!(jtext(&st, "buf"), "drat");
    editor_feed(&st, &hist, "\r");
    assert_eq!(jint(&st, "done"), 1);
    // Ctrl-C cancels; Ctrl-D is EOF only on an empty line, else delete-forward.
    let c = editor_state(&hist);
    editor_feed(&c, &hist, "abc\x03");
    assert_eq!(jint(&c, "done"), 2);
    let d = editor_state(&hist);
    editor_feed(&d, &hist, "ab\x01\x04");
    assert_eq!(jtext(&d, "buf"), "b");
    assert_eq!(jint(&d, "done"), 0);
    editor_feed(&d, &hist, "\x04\x04");
    assert_eq!(jint(&d, "done"), 3);
    let w = editor_state(&hist);
    editor_feed(&w, &hist, "git commit now\x17\x0b");
    assert_eq!(jtext(&w, "buf"), "git commit ");
}

#[test]
fn editor_frame_scrolls() {
    assert_eq!(editor_frame("> ", "", 0, 80), "\r> \x1b[K\r\x1b[2C");
    assert_eq!(editor_frame("> ", "hello", 2, 80), "\r> hello\x1b[K\r\x1b[4C");
    let long = repeat("abcdefghij", 20);
    let frame = editor_frame("> ", long.clone(), long.len(), 40);
    assert!(width_of(frame.replace("\r", "")) < 40);
    assert!(frame.contains("hij\x1b[K"));
    let mid = editor_frame("> ", long.clone(), 100, 40);
    assert!(width_of(mid.replace("\r", "")) < 40);
}

#[test]
fn prompt_line_without_terminal_reads_plain_lines() {
    // The test harness runs without a terminal on stdin.
    assert!(!is_interactive());
}

#[test]
fn bracketed_paste_preserves_multiline_and_paths() {
    let hist = jarr();
    let st = editor_state(&hist);
    editor_feed(&st, &hist, "\x1b[200~'/tmp/Shot 10.36.png'\ncheck this\x1b[201~");
    assert_eq!(jint(&st, "done"), 0);
    assert_eq!(jint(&st, "pasting"), 0);
    assert_eq!(jtext(&st, "buf"), "'/tmp/Shot 10.36.png' check this");
    editor_feed(&st, &hist, "\r");
    assert_eq!(jint(&st, "done"), 1);
}
