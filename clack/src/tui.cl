// Gauss native TUI primitives: raw-mode line editor, Markdown-lite line renderer,
// shell-command summaries and compact status rows. Depends only on std and j.cl.
//
// Conventions:
//   * Chrome (banner, prompt, tool/todo/USAP rows) goes to stderr so stdout carries only model text.
//   * Every model- or tool-authored string passes through sanitize(): escape sequences, control
//     bytes, C1 controls and BiDi overrides never reach the terminal.
//   * Pure *_text functions take explicit width/color and are unit-tested; the pub render_*
//     wrappers read the terminal once and print.
use crate::j::Blank;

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
    ensures { result >= 20 && result <= 240 }
{
    // 0 is "size unknown". A real narrow pane gets its real width, or every row wraps and repaints leave copies behind.
    if cols < 1 { 40 } else if cols < 20 { 20 } else if cols > 240 { 240 } else { cols }
}

pub fn term_width() -> i64 { clamp_width(std::term::cols()) }

// ---- owning the terminal ----

extern "C" {
    #[axiom] fn tcgetpgrp(fd: i32) -> i32;
    #[axiom] fn tcsetpgrp(fd: i32, group: i32) -> i32;
    #[axiom] fn getpgrp() -> i32;
    #[axiom] fn getppid() -> i32;
    #[axiom] fn getpgid(pid: i32) -> i32;
    #[axiom] fn getsid(pid: i32) -> i32;
    #[axiom] fn sigprocmask(how: i32, next: &Words, last: &Words) -> i32;
    #[axiom] fn tcgetattr(fd: i32, mode: &Words) -> i32;
}

// Room for a signal mask (4 bytes on macOS, 128 on Linux) and for the mode of a terminal (72 and 60).
struct Words { a: i64, b: i64, c: i64, d: i64, e: i64, f: i64, g: i64, h: i64, i: i64, j: i64, k: i64, l: i64, m: i64, n: i64, o: i64, p: i64 }

fn words(first: i64) -> Words {
    Words { a:first, b:0, c:0, d:0, e:0, f:0, g:0, h:0, i:0, j:0, k:0, l:0, m:0, n:0, o:0, p:0 }
}

/// Call before reading keys. The commands Gauss runs share its terminal, and an interactive shell among them (`zsh -ic`)
/// makes itself the owner. Killed, it never gives the terminal back: every read of Gauss then fails and no key arrives.
/// False when a shell put Gauss in the background: the shell keeps the terminal, and reading keys would look like their end.
pub fn hold_terminal() -> bool {
    let ours = unsafe { getpgrp() };
    let owner = unsafe { tcgetpgrp(0) };
    if owner < 0 || owner == ours { return true; }
    if owner == unsafe { getsid(0) } || owner == unsafe { getpgid(getppid()) } { return false; }
    // Taking it from the background raises SIGTTOU (22), which stops a program. It is blocked for this thread only:
    // an ignored signal would stay ignored in a command that starts meanwhile.
    let mac = std::env::os() == "macos";
    let block = words(2097152);
    let last = words(0);
    let _ = unsafe { sigprocmask(if mac { 1 } else { 0 },&block,&last) };
    let taken = unsafe { tcsetpgrp(0,ours) } == 0;
    if taken {
        // Entering raw mode drops the keys that wait, so only when the command left another mode (ICANON).
        let mode = words(0);
        let known = unsafe { tcgetattr(0,&mode) } == 0;
        let cooked = if mac { (mode.d / 256) % 2 } else { (mode.b / 8589934592) % 2 };
        if known && cooked != 0 { std::term::raw_exit(); let _ = std::term::raw_enter(); }
    }
    let _ = unsafe { sigprocmask(if mac { 3 } else { 2 },&last,&block) };
    taken
}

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
    else if cp >= 1155 && cp <= 1161 { 0 }
    else if cp >= 1425 && cp <= 1469 { 0 }
    else if cp >= 1552 && cp <= 1562 { 0 }
    else if cp >= 1611 && cp <= 1631 { 0 }
    else if cp >= 6832 && cp <= 6911 { 0 }
    else if cp >= 7616 && cp <= 7679 { 0 }
    else if cp >= 8400 && cp <= 8447 { 0 }
    else if cp >= 65024 && cp <= 65039 { 0 }
    else if cp >= 65056 && cp <= 65071 { 0 }
    else if cp == 65279 { 0 }
    else if cp >= 127995 && cp <= 127999 { 0 }
    else if cp >= 4352 && cp <= 4447 { 2 }
    else if cp >= 11904 && cp <= 42191 { 2 }
    else if cp >= 44032 && cp <= 55203 { 2 }
    else if cp >= 63744 && cp <= 64255 { 2 }
    else if cp >= 65072 && cp <= 65135 { 2 }
    else if cp >= 65280 && cp <= 65376 { 2 }
    else if cp >= 65504 && cp <= 65510 { 2 }
    else if cp >= 8986 && cp <= 8987 { 2 }
    else if cp >= 9193 && cp <= 9196 { 2 }
    else if cp == 9200 || cp == 9203 { 2 }
    else if cp >= 9725 && cp <= 9726 { 2 }
    else if cp >= 9748 && cp <= 9749 { 2 }
    else if cp >= 9800 && cp <= 9811 { 2 }
    else if cp == 9855 || cp == 9875 || cp == 9889 { 2 }
    else if cp >= 9898 && cp <= 9899 { 2 }
    else if cp >= 9917 && cp <= 9918 { 2 }
    else if cp >= 9924 && cp <= 9925 { 2 }
    else if cp == 9934 || cp == 9940 || cp == 9962 { 2 }
    else if cp >= 9970 && cp <= 9971 { 2 }
    else if cp == 9973 || cp == 9978 || cp == 9981 { 2 }
    else if cp == 9989 || (cp >= 9994 && cp <= 9995) || cp == 10024 { 2 }
    else if cp == 10060 || cp == 10062 || (cp >= 10067 && cp <= 10069) || cp == 10071 { 2 }
    else if cp >= 10133 && cp <= 10135 { 2 }
    else if cp == 10160 || cp == 10175 { 2 }
    else if cp >= 11035 && cp <= 11036 { 2 }
    else if cp == 11088 || cp == 11093 { 2 }
    else if cp == 126980 || cp == 127183 || cp == 127374 || (cp >= 127377 && cp <= 127386) { 2 }
    else if cp >= 127462 && cp <= 127487 { 2 }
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
    let mut after_zwj = false;
    let mut ri_odd = false;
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
            } else if next < n && (b[next] as i64) == 93 {
                next = next + 1;
                while next < n {
                    let ob = b[next] as i64;
                    if ob == 7 { next = next + 1; break; }
                    if ob == 27 && next + 1 < n && (b[next + 1] as i64) == 92 { next = next + 2; break; }
                    next = next + 1;
                }
            }
        } else if v < 128 {
            after_zwj = false;
            ri_odd = false;
            if v >= 32 && v != 127 { cw = 1; }
        } else if v >= 192 {
            let len = seq_len(v);
            let mut cp = if len == 2 { v - 192 } else if len == 3 { v - 224 } else { v - 240 };
            let mut k: i64 = 1;
            while k < len && i + (k as usize) < n {
                cp = cp * 64 + ((b[i + (k as usize)] as i64) % 64);
                k = k + 1;
            }
            if cp == 8205 {
                cw = 0;
                after_zwj = true;
                ri_odd = false;
            } else if after_zwj {
                cw = 0;
                after_zwj = false;
                ri_odd = false;
            } else if cp >= 127462 && cp <= 127487 {
                if ri_odd {
                    cw = 0;
                    ri_odd = false;
                } else {
                    cw = 2;
                    ri_odd = true;
                }
            } else {
                cw = cp_width(cp);
                if cw > 0 { ri_odd = false; }
            }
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

pub fn head_fit(s: String, cols: i64) -> String {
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
fn push_bold_with_code(segs: &Json, body: String) {
    let b = body.as_bytes();
    let n = body.len();
    let mut plain: usize = 0;
    let mut i: usize = 0;
    while i < n {
        if (b[i] as i64) == 96 && i + 1 < n {
            let k: i64 = body.slice(i + 1, n).find("`");
            if k > 0 {
                if i > plain { segs.push(seg(body.slice(plain, i), 2)); }
                segs.push(seg(body.slice(i + 1, i + 1 + (k as usize)), 1));
                i = i + 2 + (k as usize);
                plain = i;
            } else { i = i + 1; }
        } else { i = i + 1; }
    }
    if n > plain { segs.push(seg(body.slice(plain, n), 2)); }
}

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
            if style == 2 && extra == "" && body.contains("`") {
                push_bold_with_code(&segs, body);
            } else {
                segs.push(seg(body,style));
            }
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
pub fn is_fence_line(line: String) -> bool { line.trim_c().starts_with("```") }

/// Render one logical Markdown line into one or more rows (joined with "\n"), each at most
/// `width` columns. `in_fence` is the caller's code-fence state before this line.
pub fn markdown_line(line: String, width: i64, in_fence: bool, color: bool) -> String {
    let w = if width < 16 { 16 } else { width };
    let text = sanitize(line);
    let trimmed = text.trim_c();
    if trimmed.starts_with("```") { return format!(" {}",paint(truncate(trimmed,w - 1),"2",color)); }
    if in_fence {
        let code = jarr();
        code.push(seg(text,1));
        return wrap(&code,w,"   ",3,3,"",color);
    }
    if trimmed == "" { return String::new(); }
    let hashes = lead_count(text.clone(),35);
    if hashes >= 1 && hashes <= 6 && text.len() > hashes && text.slice(hashes,hashes + 1) == " " {
        return wrap(&inline_tokens(text.slice(hashes,text.len()).trim_c()),w," ",1,1,"1",color);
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
        return wrap(&inline_tokens(rest.slice(marker,rest.len()).trim_c()),w,prefix,pw,pw,"",color);
    }
    if text.starts_with(">") {
        let quote = format!(" {} ",paint("│","2",color));
        return wrap(&inline_tokens(text.slice(1,text.len()).trim_c()),w,quote,3,3,"2",color);
    }
    wrap(&inline_tokens(trimmed),w," ",1,1,"",color)
}

/// Palette-themed Markdown line renderer: matches Node Gauss `src/tui/markdown.js` exactly,
/// wrapping every line cleanly to `width` columns with zero fallback to garish ANSI 36m cyan.
pub fn markdown_line_styled(line: String, width: i64, in_fence: bool, color: bool, pal: &Json) -> String {
    let w = if width < 16 { 16 } else { width };
    let text = sanitize(line);
    let trimmed = text.trim_c();
    let c_text = jtext(pal, "text");
    let c_bright = jtext(pal, "bright");
    let c_muted = jtext(pal, "muted");
    let c_dim = jtext(pal, "dim");
    let c_rule = jtext(pal, "rule");
    if trimmed.starts_with("```") {
        let lang = trimmed.slice(3, trimmed.len()).trim_c();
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
        return wrap_pal(&inline_tokens(text.slice(hashes, text.len()).trim_c()), w, " ", 1, 1, h_base, color, pal);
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
        return wrap_pal(&inline_tokens(rest.slice(marker, rest.len()).trim_c()), w, prefix, pw, pw, c_text, color, pal);
    }
    if text.starts_with(">") {
        let quote = format!(" {} ", paint("│", c_rule, color));
        return wrap_pal(&inline_tokens(text.slice(1, text.len()).trim_c()), w, quote, 3, 3, c_muted, color, pal);
    }
    wrap_pal(&inline_tokens(trimmed), w, " ", 1, 1, c_text, color, pal)
}

/// Stateless form for text outside code fences (see markdown_line for fenced blocks).
pub fn render_markdown_line(line: String, width: i64) -> String {
    markdown_line(line,width,false,use_color())
}

// ---- GFM Markdown tables (rounded borders, proportional column wrapping, ANSI-exact alignment) ----

pub fn table_col_clamp(w: i64) -> i64
    ensures { result >= 1 && result <= 240 }
{
    if w < 1 { 1 } else if w > 240 { 240 } else { w }
}

/// Measure exact visible column width ignoring ANSI CSI and OSC escape sequences.
pub fn visible_width_ansi(s: String) -> i64 { scan(s, 0, 0) }

/// Cut every row of a styled block to `cols` columns and keep its styling. The live area always goes through this: a row
/// that wraps takes a line the next redraw does not know of, and every redraw then leaves a copy behind.
pub fn fit_rows(block: String, cols: i64) -> String {
    let lines = block.split("\n");
    let mut out = String::new();
    let mut i: usize = 0;
    while i < lines.len() {
        if i > 0 { out.push_str("\n"); }
        let line = lines[i].clone();
        out.push_str(if visible_width_ansi(line.clone()) <= cols { line } else { clip_ansi(line,cols) });
        i = i + 1;
    }
    out
}

fn clip_ansi(s: String, cols: i64) -> String {
    let b = s.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let mut room = cols;
    let mut i: usize = 0;
    let mut start: usize = 0;
    while i <= n {
        let esc = i + 1 < n && (b[i] as i64) == 27 && ((b[i + 1] as i64) == 91 || (b[i + 1] as i64) == 93);
        if i == n || esc {
            if i > start && room > 0 {
                let run = head_fit(s.slice(start,i),room);
                room = room - width_of(run.clone());
                // A wide character that did not fit ends the row; a later narrow one must not slip into its place.
                if run.len() < i - start { room = 0; }
                out.push_str(run);
            }
            if i == n { break; }
            let from = i;
            let kind = b[i + 1] as i64;
            i = i + 2;
            if kind == 91 {
                while i < n && ((b[i] as i64) < 64 || (b[i] as i64) > 126) { i = i + 1; }
                if i < n { i = i + 1; }
            } else {
                while i < n {
                    let ob = b[i] as i64;
                    if ob == 7 { i = i + 1; break; }
                    if ob == 27 && i + 1 < n && (b[i + 1] as i64) == 92 { i = i + 2; break; }
                    i = i + 1;
                }
            }
            out.push_str(s.slice(from,i));
            start = i;
        } else { i = i + 1; }
    }
    if s.ends_with("\r") { out.push_str("\r"); }
    out
}

/// Split a Markdown pipe-table row into trimmed cells. Handles optional leading/trailing `|`
/// and escaped `\|` inside cell text.
pub fn parse_table_cells(line: String) -> Vec<String> {
    let mut cells: Vec<String> = Vec::new();
    let clean = sanitize(line).trim_c();
    if clean == "" || !clean.contains("|") { return cells; }
    let b = clean.as_bytes();
    let n = b.len();
    let mut start: usize = 0;
    let mut end: usize = n;
    if start < end && (b[start] as i64) == 124 { start = start + 1; }
    // Strip trailing unescaped `|`
    if end > start && (b[end - 1] as i64) == 124 {
        let mut bs: usize = 0;
        let mut p = end - 1;
        while p > start && (b[p - 1] as i64) == 92 { bs = bs + 1; p = p - 1; }
        if bs % 2 == 0 { end = end - 1; }
    }
    let mut cur = String::new();
    let mut i = start;
    while i < end {
        let ch = b[i] as i64;
        if ch == 92 && i + 1 < end && (b[i + 1] as i64) == 124 {
            cur.push_str("|");
            i = i + 2;
        } else if ch == 124 {
            cells.push(cur.trim_c());
            cur = String::new();
            i = i + 1;
        } else {
            let mut nxt = i + 1;
            while nxt < end && ((b[nxt] as i64) & 192) == 128 { nxt = nxt + 1; }
            cur.push_str(clean.slice(i, nxt));
            i = nxt;
        }
    }
    cells.push(cur.trim_c());
    cells
}

/// Returns alignment code for one GFM separator cell (`---`, `:---`, `:---:`, `---:`):
/// 0 = invalid, 1 = left, 2 = center, 3 = right.
fn table_sep_align(cell: String) -> i64 {
    let s = cell.trim_c();
    let b = s.as_bytes();
    let n = b.len();
    if n == 0 { return 0; }
    let left_c = (b[0] as i64) == 58;
    let right_c = n > 1 && (b[n - 1] as i64) == 58;
    let lo: usize = if left_c { 1 } else { 0 };
    let hi: usize = if right_c { n - 1 } else { n };
    if hi <= lo { return 0; }
    let mut i = lo;
    let mut dashes: i64 = 0;
    while i < hi {
        if (b[i] as i64) != 45 { return 0; }
        dashes = dashes + 1;
        i = i + 1;
    }
    if dashes < 1 { return 0; }
    if left_c && right_c { return 2; }
    if right_c { return 3; }
    1
}

/// Parse GFM separator row alignments; empty vec if line is not a valid table separator.
pub fn parse_table_aligns(line: String) -> Vec<i64> {
    let mut aligns: Vec<i64> = Vec::new();
    let cells = parse_table_cells(line);
    if cells.len() < 2 { return aligns; }
    let mut i: usize = 0;
    while i < cells.len() {
        let a = table_sep_align(cells[i].clone());
        if a == 0 { return Vec::new(); }
        aligns.push(a);
        i = i + 1;
    }
    aligns
}

/// True if a line (outside code fences) could belong to a GFM Markdown table.
pub fn is_table_candidate(line: String) -> bool {
    let trimmed = sanitize(line).trim_c();
    if trimmed == "" || trimmed.starts_with("```") || !trimmed.contains("|") { return false; }
    if is_rule(trimmed.clone()) { return false; }
    parse_table_cells(trimmed).len() >= 2
}

/// True iff `rows` (Json array of raw lines) starts with a header + valid GFM separator row.
pub fn is_valid_table(rows: &Json) -> bool {
    if !rows.is_array() || rows.len() < 2 { return false; }
    let h = parse_table_cells(jitem(rows, 0).as_str());
    let a = parse_table_aligns(jitem(rows, 1).as_str());
    h.len() >= 2 && a.len() >= 2
}

fn inline_plain_width(raw: String) -> i64 {
    let segs = inline_tokens(raw);
    let mut w: i64 = 0;
    let mut i: usize = 0;
    while i < segs.len() {
        let sg = jitem(&segs, i);
        w = w + width_of(jtext(&sg, "t"));
        i = i + 1;
    }
    w
}

fn reconcile_width_drift(widths: &mut Vec<i64>, locked: &Vec<i64>, mins: &Vec<i64>, used: i64, rem_budget: i64, last_unlocked: usize) {
    let ncols = widths.len();
    let mut drift = used - rem_budget;
    while drift > 0 {
        let mut widest = last_unlocked;
        let mut max_w: i64 = 0;
        let mut i: usize = 0;
        while i < ncols {
            let fl = if i < mins.len() { mins[i] } else { 4 };
            if locked[i] == 0 && widths[i] > fl && widths[i] > max_w { max_w = widths[i]; widest = i; }
            i = i + 1;
        }
        if max_w == 0 {
            i = 0;
            while i < ncols {
                if locked[i] == 0 && widths[i] > max_w { max_w = widths[i]; widest = i; }
                i = i + 1;
            }
        }
        if max_w <= 4 { break; }
        widths[widest] = widths[widest] - 1;
        drift = drift - 1;
    }
    if drift < 0 && last_unlocked < ncols {
        widths[last_unlocked] = table_col_clamp(widths[last_unlocked] + (0 - drift));
    }
}

fn allocate_col_widths(nat: &Vec<i64>, mins: &Vec<i64>, avail: i64) -> Vec<i64> {
    let ncols = nat.len();
    let mut widths: Vec<i64> = Vec::new();
    let mut locked: Vec<i64> = Vec::new();
    let mut sum_nat: i64 = 0;
    let mut i: usize = 0;
    while i < ncols {
        let w0 = if nat[i] < 3 { 3 } else { nat[i] };
        widths.push(w0);
        locked.push(0);
        sum_nat = sum_nat + w0;
        i = i + 1;
    }
    if sum_nat <= avail { return widths; }

    let mut rem_budget = avail;
    let mut rem_cols = ncols as i64;
    let mut pass: usize = 0;
    while pass < ncols && rem_cols > 0 {
        let share = rem_budget / rem_cols;
        let mut newly_locked = false;
        i = 0;
        while i < ncols {
            if locked[i] == 0 && widths[i] <= share {
                locked[i] = 1;
                rem_budget = rem_budget - widths[i];
                rem_cols = rem_cols - 1;
                newly_locked = true;
            }
            i = i + 1;
        }
        if !newly_locked { break; }
        pass = pass + 1;
    }

    if rem_cols > 0 {
        let mut unlocked_sum: i64 = 0;
        i = 0;
        while i < ncols {
            if locked[i] == 0 { unlocked_sum = unlocked_sum + widths[i]; }
            i = i + 1;
        }
        let mut used: i64 = 0;
        let mut last_unlocked: usize = 0;
        i = 0;
        while i < ncols {
            if locked[i] == 0 {
                let mut cw = if unlocked_sum > 0 { (widths[i] * rem_budget) / unlocked_sum } else { rem_budget / rem_cols };
                let fl = if i < mins.len() { mins[i] } else { 6 };
                if cw < fl { cw = fl; }
                widths[i] = table_col_clamp(cw);
                used = used + widths[i];
                last_unlocked = i;
            }
            i = i + 1;
        }
        reconcile_width_drift(&mut widths, &locked, mins, used, rem_budget, last_unlocked);
    }
    widths
}

fn table_border_line(widths: &Vec<i64>, left: String, mid: String, right: String, rule_code: String, color: bool) -> String {
    let mut s = String::new();
    s.push_str(left);
    let mut i: usize = 0;
    while i < widths.len() {
        if i > 0 { s.push_str(mid.clone()); }
        s.push_str(repeat("─", widths[i] + 2));
        i = i + 1;
    }
    s.push_str(right);
    format!(" {}", paint(s, rule_code, color))
}

fn pad_aligned_cell(line: String, col_w: i64, align: i64) -> String {
    let vis = visible_width_ansi(line.clone());
    let gap = if col_w > vis { col_w - vis } else { 0 };
    if align == 3 { return format!("{}{}", pad(gap), line); }
    if align == 2 {
        let l = gap / 2;
        return format!("{}{}{}", pad(l), line, pad(gap - l));
    }
    format!("{}{}", line, pad(gap))
}

fn render_table_row_lines(cells: &Vec<String>, widths: &Vec<i64>, aligns: &Vec<i64>, base: String, rule_code: String, color: bool, pal: &Json) -> Vec<String> {
    let ncols = widths.len();
    let wrapped_cols = jarr();
    let mut max_h: usize = 1;
    let mut c: usize = 0;
    while c < ncols {
        let raw = if c < cells.len() { cells[c].clone() } else { String::new() };
        let cw = widths[c];
        let rendered = if raw == "" {
            String::new()
        } else {
            wrap_pal(&inline_tokens(raw), cw, "", 0, 0, base.clone(), color, pal)
        };
        let parts = rendered.split("
");
        let col_arr = jarr();
        let mut p: usize = 0;
        while p < parts.len() {
            col_arr.push(jstr(parts[p].clone()));
            p = p + 1;
        }
        if col_arr.len() > max_h { max_h = col_arr.len(); }
        wrapped_cols.push(col_arr);
        c = c + 1;
    }
    let vbar = paint("│", rule_code, color);
    let mut out: Vec<String> = Vec::new();
    let mut r: usize = 0;
    while r < max_h {
        let mut row = format!(" {}", vbar);
        c = 0;
        while c < ncols {
            let col_arr = jitem(&wrapped_cols, c);
            let piece = if r < col_arr.len() { jitem(&col_arr, r).as_str() } else { String::new() };
            let al = if c < aligns.len() { aligns[c] } else { 1 };
            row.push_str(format!(" {} {}", pad_aligned_cell(piece, widths[c], al), vbar));
            c = c + 1;
        }
        out.push(row);
        r = r + 1;
    }
    out
}

fn render_table_stacked(rows: &Json, header: &Vec<String>, ncols: usize, w: i64, c_rule: String, color: bool, pal: &Json) -> String {
    let mut stacked = String::new();
    let sep_w = if w > 24 { 20 } else { w - 2 };
    let mut r: usize = 2;
    while r < rows.len() {
        if r > 2 { stacked.push_str(format!("\n {}", paint(repeat("─", sep_w), c_rule.clone(), color))); }
        let cells = parse_table_cells(jitem(rows, r).as_str());
        let mut c: usize = 0;
        while c < ncols {
            let hk = if c < header.len() { header[c].clone() } else { format!("Col {}", c + 1) };
            let val = if c < cells.len() { cells[c].clone() } else { String::new() };
            if val != "" {
                if stacked != "" { stacked.push_str("\n"); }
                stacked.push_str(markdown_line_styled(format!("**{}**: {}", hk, val), w, false, color, pal));
            }
            c = c + 1;
        }
        r = r + 1;
    }
    stacked
}

fn measure_header_floors(header: &Vec<String>, ncols: usize, avail: i64) -> Vec<i64> {
    let mut mins: Vec<i64> = Vec::new();
    let mut sum_m: i64 = 0;
    let mut c: usize = 0;
    while c < ncols {
        let hw = if c < header.len() { inline_plain_width(header[c].clone()) } else { 4 };
        let fl = if hw < 6 { 6 } else if hw > 12 { 12 } else { hw };
        mins.push(fl);
        sum_m = sum_m + fl;
        c = c + 1;
    }
    if sum_m > avail {
        let mut small: Vec<i64> = Vec::new();
        c = 0;
        while c < ncols { small.push(4); c = c + 1; }
        return small;
    }
    mins
}

fn measure_table_widths(rows: &Json, header: &Vec<String>, ncols: usize) -> Vec<i64> {
    let mut nat: Vec<i64> = Vec::new();
    let mut c: usize = 0;
    while c < ncols {
        let hw = if c < header.len() { inline_plain_width(header[c].clone()) } else { 3 };
        nat.push(if hw < 3 { 3 } else { hw });
        c = c + 1;
    }
    let mut r: usize = 2;
    while r < rows.len() {
        let cells = parse_table_cells(jitem(rows, r).as_str());
        c = 0;
        while c < ncols && c < cells.len() {
            let cw = inline_plain_width(cells[c].clone());
            if cw > nat[c] { nat[c] = cw; }
            c = c + 1;
        }
        r = r + 1;
    }
    nat
}

fn append_table_body(lines_out: &mut Vec<String>, rows: &Json, widths: &Vec<i64>, aligns: &Vec<i64>, c_text: String, c_rule: String, color: bool, pal: &Json) {
    let body_groups = jarr();
    let mut any_multiline = false;
    let mut r: usize = 2;
    while r < rows.len() {
        let cells = parse_table_cells(jitem(rows, r).as_str());
        let b_rows = render_table_row_lines(&cells, widths, aligns, c_text.clone(), c_rule.clone(), color, pal);
        if b_rows.len() > 1 { any_multiline = true; }
        let grp = jarr();
        let mut k: usize = 0;
        while k < b_rows.len() { grp.push(jstr(b_rows[k].clone())); k = k + 1; }
        body_groups.push(grp);
        r = r + 1;
    }
    let mut g: usize = 0;
    while g < body_groups.len() {
        if g > 0 && any_multiline {
            lines_out.push(table_border_line(widths, "├", "┼", "┤", c_rule.clone(), color));
        }
        let grp = jitem(&body_groups, g);
        let mut k: usize = 0;
        while k < grp.len() { lines_out.push(jitem(&grp, k).as_str()); k = k + 1; }
        g = g + 1;
    }
}

fn join_vec_lines(lines_out: &Vec<String>) -> String {
    let mut out = String::new();
    let mut k: usize = 0;
    while k < lines_out.len() {
        if k > 0 { out.push_str("\n"); }
        out.push_str(lines_out[k].clone());
        k = k + 1;
    }
    out
}

/// Render a validated GFM Markdown table into rounded box-drawn rows, every row <= `width` cols.
pub fn render_table_styled(rows: &Json, width: i64, color: bool, pal: &Json) -> String {
    let w = if width < 16 { 16 } else { width };
    if !is_valid_table(rows) {
        let mut fallback = String::new();
        let mut i: usize = 0;
        while i < rows.len() {
            if i > 0 { fallback.push_str("\n"); }
            fallback.push_str(markdown_line_styled(jitem(rows, i).as_str(), w, false, color, pal));
            i = i + 1;
        }
        return fallback;
    }
    let header = parse_table_cells(jitem(rows, 0).as_str());
    let aligns = parse_table_aligns(jitem(rows, 1).as_str());
    let mut ncols = header.len();
    if aligns.len() > ncols { ncols = aligns.len(); }
    if ncols > 16 { ncols = 16; }

    let c_text = jtext(pal, "text");
    let c_bright = jtext(pal, "bright");
    let c_rule = jtext(pal, "rule");
    let h_base = if c_bright != "" { format!("1;{}", c_bright) } else { "1" };

    let overhead = (ncols as i64) * 3 + 2;
    let avail = w - overhead;
    if avail < (ncols as i64) * 8 {
        return render_table_stacked(rows, &header, ncols, w, c_rule, color, pal);
    }

    let nat = measure_table_widths(rows, &header, ncols);
    let mins = measure_header_floors(&header, ncols, avail);
    let widths = allocate_col_widths(&nat, &mins, avail);
    let mut lines_out: Vec<String> = Vec::new();
    lines_out.push(table_border_line(&widths, "╭", "┬", "╮", c_rule.clone(), color));
    let h_rows = render_table_row_lines(&header, &widths, &aligns, h_base, c_rule.clone(), color, pal);
    let mut k: usize = 0;
    while k < h_rows.len() { lines_out.push(h_rows[k].clone()); k = k + 1; }
    lines_out.push(table_border_line(&widths, "├", "┼", "┤", c_rule.clone(), color));
    append_table_body(&mut lines_out, rows, &widths, &aligns, c_text, c_rule.clone(), color, pal);
    lines_out.push(table_border_line(&widths, "╰", "┴", "╯", c_rule, color));
    join_vec_lines(&lines_out)
}

/// Render a full multi-line Markdown document (code fences, headings, lists, quotes, rules,
/// and GFM tables with proportional wrapping & rounded borders). Every row fits <= `width`.
pub fn markdown_doc_styled(text: String, width: i64, color: bool, pal: &Json) -> String {
    let lines = text.lines();
    let mut out = String::new();
    let mut fence = false;
    let mut i: usize = 0;
    while i < lines.len() {
        let line = lines[i].clone();
        if !fence && i + 1 < lines.len() && is_table_candidate(line.clone()) && parse_table_aligns(lines[i + 1].clone()).len() >= 2 {
            let tbl = jarr();
            tbl.push(jstr(line));
            tbl.push(jstr(lines[i + 1].clone()));
            i = i + 2;
            while i < lines.len() && is_table_candidate(lines[i].clone()) {
                tbl.push(jstr(lines[i].clone()));
                i = i + 1;
            }
            out.push_str(render_table_styled(&tbl, width, color, pal));
            out.push_str("
");
        } else {
            out.push_str(markdown_line_styled(line.clone(), width, fence, color, pal));
            out.push_str("
");
            if is_fence_line(line) { fence = !fence; }
            i = i + 1;
        }
    }
    out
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
    let head = l.slice(0,at as usize).trim_c();
    if !is_preamble(head) { return l; }
    let tail = l.slice((at as usize) + sep,l.len()).trim_c();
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
    let mut pass: i64 = 0;
    while pass < 4 {
        let next = strip_chain(line.clone());
        if next == line { pass = 4; } else { line = next; pass = pass + 1; }
    }
    while line == "\\" && first + 1 < lines.len() {
        first = first + 1;
        line = jitem(&lines,first).as_str();
        let mut p2: i64 = 0;
        while p2 < 4 {
            let next = strip_chain(line.clone());
            if next == line { p2 = 4; } else { line = next; p2 = p2 + 1; }
        }
    }
    let extra = (lines.len() - first - 1) as i64;
    let target = heredoc_target(line.clone());
    if target != "" {
        if extra > 2 { return truncate(format!("{} ({} lines)",target,extra - 1),max_len); }
        return truncate(target,max_len);
    }
    if extra > 0 {
        let mut head_line = line.trim_c();
        let mut sq: i64 = 0;
        let mut dq: i64 = 0;
        let hb = head_line.as_bytes();
        let mut hi: usize = 0;
        while hi < hb.len() {
            if hb[hi] == 39 { sq = sq + 1; }
            else if hb[hi] == 34 { dq = dq + 1; }
            hi = hi + 1;
        }
        if head_line.ends_with("'") && (sq % 2) == 1 && head_line.len() > 1 {
            head_line = head_line.slice(0, head_line.len() - 1).trim_c();
        } else if head_line.ends_with("\"") && (dq % 2) == 1 && head_line.len() > 1 {
            head_line = head_line.slice(0, head_line.len() - 1).trim_c();
        }
        let more = format!(" (+{} {})",extra,if extra == 1 { "line" } else { "lines" });
        let room = max_len - width_of(more.clone());
        if room >= 8 { return format!("{}{}",truncate(head_line,room),more); }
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

// ---- Condensed paste chips & 1.3s hold-delete (Node Gauss src/tui/app.js parity) ----

/// Hold Backspace/Delete continuously for >1.3s (repeat gap <= 200ms) to clear whole input.
#[total]
pub fn hold_delete_clear_ms() -> i64
    ensures { result == 1300 }
{
    1300
}

#[total]
fn hold_delete_gap_ms() -> i64
    ensures { result == 280 }
{
    280
}

#[total]
fn hold_delete_initial_gap_ms() -> i64
    ensures { result == 550 }
{
    550
}

#[total]
fn paste_large_chars() -> i64
    ensures { result == 400 }
{
    400
}

fn jfield(o: &Json, key: String) -> Json { o.get(key) }

fn jcopy_str(raw: String) -> Json {
    match std::json::parse(raw) {
        Ok(c) => c,
        Err(_) => jobj()
    }
}

fn paste_char_count(s: String) -> i64 {
    let b = s.as_bytes();
    let n = b.len();
    let mut c: i64 = 0;
    let mut i: usize = 0;
    while i < n {
        let v = b[i] as i64;
        if v < 128 || v >= 192 { c = c + 1; }
        i = i + 1;
    }
    c
}

// Normalize CRLF/CR to LF and strip ASCII/C1 control chars except LF (10) and TAB (9).
fn clean_paste_text(raw: String) -> String {
    let norm = raw.replace("\r\n", "\n").replace("\r", "\n");
    let b = norm.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let mut run: usize = 0;
    let mut i: usize = 0;
    while i < n {
        let v = b[i] as i64;
        let mut skip: usize = 0;
        if v == 10 || v == 9 { skip = 0; }
        else if v < 32 || v == 127 { skip = 1; }
        else if v == 194 && i + 1 < n && (b[i + 1] as i64) >= 128 && (b[i + 1] as i64) < 160 { skip = 2; }
        if skip > 0 {
            if i > run { out.push_str(norm.slice(run, i)); }
            i = i + skip;
            run = i;
        } else {
            i = i + 1;
        }
    }
    if n > run { out.push_str(norm.slice(run, n)); }
    out
}

fn is_ascii_digit(v: i64) -> bool { v >= 48 && v <= 57 }

// Match `[paste #<id> +<n> lines]` or `[paste #<id> <n> chars]` starting at byte `at`.
fn parse_paste_chip_at(buf: String, at: usize) -> Json {
    let empty = jobj();
    let b = buf.as_bytes();
    let n = b.len();
    if at + 15 > n { return empty; }
    if buf.slice(at, at + 8) != "[paste #" { return empty; }
    let mut i = at + 8;
    let id_start = i;
    while i < n && is_ascii_digit(b[i] as i64) { i = i + 1; }
    if i == id_start || i >= n || (b[i] as i64) != 32 { return empty; }
    let id = buf.slice(id_start, i);
    i = i + 1;
    if i >= n { return empty; }
    let mut is_lines = false;
    if (b[i] as i64) == 43 {
        is_lines = true;
        i = i + 1;
    }
    let num_start = i;
    while i < n && is_ascii_digit(b[i] as i64) { i = i + 1; }
    if i == num_start { return empty; }
    let suffix = if is_lines { " lines]" } else { " chars]" };
    let slen = suffix.len();
    if i + slen > n || buf.slice(i, i + slen) != suffix { return empty; }
    let res = jobj();
    res.set("end", jnum((i + slen) as i64));
    res.set("id", jstr(id));
    res
}

/// Active paste chip byte spans [{start, end, id}] backed by `pastes`.
pub fn active_paste_spans(buf: String, pastes: &Json) -> Json {
    let spans = jarr();
    if !pastes.is_object() || !buf.contains("[paste #") { return spans; }
    let n = buf.len();
    let mut i: usize = 0;
    while i < n {
        let rel: i64 = buf.slice(i, n).find("[paste #");
        if rel < 0 { break; }
        let at = i + (rel as usize);
        let hit = parse_paste_chip_at(buf.clone(), at);
        if hit.has("id") {
            let id = jtext(&hit, "id");
            let end = jint(&hit, "end") as usize;
            if pastes.has(id.clone()) && pastes.get(id.clone()).is_str() {
                let sp = jobj();
                sp.set("start", jnum(at as i64));
                sp.set("end", jnum(end as i64));
                sp.set("id", jstr(id));
                spans.push(sp);
                i = end;
                continue;
            }
        }
        i = at + 8;
    }
    spans
}

// mode: 1 = end (pos > start && pos <= end), 2 = start (pos >= start && pos < end),
// 3 = inside (pos > start && pos < end).
fn paste_span_touching(st: &Json, pos: usize, mode: i64) -> Json {
    let pastes = jfield(st, "pastes");
    let spans = active_paste_spans(jtext(st, "buf"), &pastes);
    let mut i: usize = 0;
    while i < spans.len() {
        let sp = jitem(&spans, i);
        let s = jint(&sp, "start") as usize;
        let e = jint(&sp, "end") as usize;
        if (mode == 1 && pos > s && pos <= e) || (mode == 2 && pos >= s && pos < e) || (mode == 3 && pos > s && pos < e) {
            let hit = jobj();
            hit.set("start", jnum(s as i64));
            hit.set("end", jnum(e as i64));
            hit.set("id", jstr(jtext(&sp, "id")));
            return hit;
        }
        i = i + 1;
    }
    jobj()
}

fn prune_unused_pastes(st: &Json) {
    let buf = jtext(st, "buf");
    if buf == "" {
        st.set("pastes", jobj());
        st.set("paste_seq", jnum(0));
        return;
    }
    let pastes = jfield(st, "pastes");
    if !pastes.is_object() { return; }
    let spans = active_paste_spans(buf, &pastes);
    let kept = jobj();
    let mut i: usize = 0;
    while i < spans.len() {
        let sp = jitem(&spans, i);
        let id = jtext(&sp, "id");
        kept.set(id.clone(), jstr(jtext(&pastes, id)));
        i = i + 1;
    }
    st.set("pastes", kept);
}

fn max_paste_seq(buf: String, pastes: &Json) -> i64 {
    let spans = active_paste_spans(buf, pastes);
    let mut mx: i64 = 0;
    let mut i: usize = 0;
    while i < spans.len() {
        let sp = jitem(&spans, i);
        let id_str = jtext(&sp, "id");
        let parsed = std::json::parse(id_str);
        if parsed.is_ok() {
            let v = parsed.unwrap().as_i64();
            if v > mx { mx = v; }
        }
        i = i + 1;
    }
    mx
}

/// Expand all active `[paste #N ...]` chips backed by `pastes`; literal unbacked text stays unchanged.
pub fn editor_expand_pastes(buf: String, pastes: &Json) -> String {
    if !pastes.is_object() || !buf.contains("[paste #") { return buf; }
    let spans = active_paste_spans(buf.clone(), pastes);
    if spans.len() == 0 { return buf; }
    let mut out = String::new();
    let mut pos: usize = 0;
    let mut i: usize = 0;
    while i < spans.len() {
        let sp = jitem(&spans, i);
        let s = jint(&sp, "start") as usize;
        let e = jint(&sp, "end") as usize;
        let id = jtext(&sp, "id");
        if s > pos { out.push_str(buf.slice(pos, s)); }
        out.push_str(jtext(pastes, id));
        pos = e;
        i = i + 1;
    }
    if pos < buf.len() { out.push_str(buf.slice(pos, buf.len())); }
    out
}

/// Return the expanded text ready for submission (preserving full pasted content).
pub fn editor_submit_text(st: &Json) -> String {
    let pastes = jfield(st, "pastes");
    editor_expand_pastes(jtext(st, "buf"), &pastes)
}

fn reset_hold_delete(st: &Json) {
    st.set("hold_del_key", jnum(0));
    st.set("hold_del_start", jnum(-1));
    st.set("hold_del_last", jnum(-1));
    st.set("hold_del_count", jnum(0));
    st.set("hold_del_cleared", jnum(0));
}

/// Clear the entire composer buffer, pastes, and hold-delete tracking.
pub fn editor_clear_input(st: &Json) {
    st.set("buf", jstr(""));
    st.set("cur", jnum(0));
    st.set("pastes", jobj());
    st.set("paste_seq", jnum(0));
    st.set("paste_buf", jstr(""));
    st.set("pasting", jnum(0));
    reset_hold_delete(st);
}

// Track continuous Backspace/Delete presses; returns true when whole input was cleared
// (or remains suppressed while key is still held down).
fn track_hold_delete(st: &Json, which: i64, now_ms: i64) -> bool {
    let prev_key = jint(st, "hold_del_key");
    let start = jint(st, "hold_del_start");
    let last = jint(st, "hold_del_last");
    let count = jint(st, "hold_del_count");
    let max_gap = if count == 1 { hold_delete_initial_gap_ms() } else { hold_delete_gap_ms() };
    if prev_key != which || start < 0 || last < 0 || now_ms - last > max_gap {
        st.set("hold_del_key", jnum(which));
        st.set("hold_del_start", jnum(now_ms));
        st.set("hold_del_count", jnum(1));
        st.set("hold_del_cleared", jnum(0));
    } else {
        st.set("hold_del_count", jnum(count + 1));
    }
    st.set("hold_del_last", jnum(now_ms));
    if jint(st, "hold_del_cleared") != 0 { return true; }
    if now_ms - jint(st, "hold_del_start") > hold_delete_clear_ms() {
        st.set("hold_del_cleared", jnum(1));
        st.set("buf", jstr(""));
        st.set("cur", jnum(0));
        st.set("pastes", jobj());
        st.set("paste_seq", jnum(0));
        return true;
    }
    false
}

/// Push the submitted editor entry onto `history` (preserving paste maps for Up-arrow recall).
pub fn editor_push_history(history: &Json, st: &Json) {
    if !history.is_array() { return; }
    let buf = jtext(st, "buf");
    if buf.trim_c() == "" { return; }
    let pastes = jfield(st, "pastes");
    let spans = active_paste_spans(buf.clone(), &pastes);
    if spans.len() > 0 {
        let entry = jobj();
        entry.set("buf", jstr(buf));
        entry.set("pastes", jcopy_str(std::json::stringify(&pastes)));
        history.push(entry);
        return;
    }
    let n = history.len();
    if n == 0 {
        history.push(jstr(buf));
    } else {
        let prev = jitem(history, n - 1);
        let prev_buf = if prev.is_object() { jtext(&prev, "buf") } else { prev.as_str() };
        if prev_buf != buf { history.push(jstr(buf)); }
    }
}

// Start of the word before `cur` (for Ctrl-W / Alt-Backspace), paste-chip aware.
fn word_start(st: &Json, cur: usize) -> usize {
    let s = jtext(st, "buf");
    let b = s.as_bytes();
    let mut i = cur;
    while i > 0 && ((b[i - 1] as i64) == 32 || (b[i - 1] as i64) == 9) { i = i - 1; }
    let sp = paste_span_touching(st, i, 1);
    if sp.has("start") { return jint(&sp, "start") as usize; }
    while i > 0 && (b[i - 1] as i64) != 32 && (b[i - 1] as i64) != 9 { i = i - 1; }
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
    if fin == 117 {
        if params == "127" || params == "127;1" { return 8; }
    }
    if fin == 126 {
        if params == "3" || params == "3;1" { return 7; }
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
    if hist == hlen {
        st.set("draft",jstr(jtext(st,"buf")));
        st.set("draft_pastes", jcopy_str(std::json::stringify(&jfield(st, "pastes"))));
    }
    let mut line = String::new();
    let mut pastes = jobj();
    if target == hlen {
        line = jtext(st,"draft");
        let dp = jfield(st, "draft_pastes");
        if dp.is_object() { pastes = jcopy_str(std::json::stringify(&dp)); }
    } else {
        let item = jitem(history,target as usize);
        if item.is_object() {
            line = jtext(&item, "buf");
            let ip = jfield(&item, "pastes");
            if ip.is_object() { pastes = jcopy_str(std::json::stringify(&ip)); }
        } else {
            line = item.as_str();
        }
    }
    st.set("cur",jnum(line.len() as i64));
    st.set("buf",jstr(line.clone()));
    st.set("pastes", jcopy_str(std::json::stringify(&pastes)));
    st.set("paste_seq", jnum(max_paste_seq(line, &pastes)));
    st.set("hist",jnum(target));
}

fn editor_apply(st: &Json, history: &Json, act: i64, now_ms: i64) {
    if act != 7 && act != 8 { reset_hold_delete(st); }
    if act == 0 { return; }
    if act == 1 { editor_history(st,history,-1); return; }
    if act == 2 { editor_history(st,history,1); return; }
    if act == 8 {
        if track_hold_delete(st, 8, now_ms) { return; }
    } else if act == 7 {
        if track_hold_delete(st, 7, now_ms) { return; }
    }
    let buf = jtext(st,"buf");
    let n = buf.len();
    let mut cur = jint(st,"cur") as usize;
    if cur > n { cur = n; }
    if act == 12 { st.set("done",jnum(1)); return; }
    if act == 13 { st.set("done",jnum(2)); return; }
    if act == 14 && n == 0 { st.set("done",jnum(3)); return; }
    let mut from = cur;
    let mut to = cur;
    if act == 3 {
        let sp = paste_span_touching(st, cur, 2);
        cur = if sp.has("end") { jint(&sp, "end") as usize } else { next_boundary(buf.clone(), cur) };
    } else if act == 4 {
        let sp = paste_span_touching(st, cur, 1);
        cur = if sp.has("start") { jint(&sp, "start") as usize } else { prev_boundary(buf.clone(), cur) };
    } else if act == 5 { cur = 0; }
    else if act == 6 { cur = n; }
    else if act == 7 || act == 14 {
        let sp = paste_span_touching(st, cur, 2);
        if sp.has("start") {
            from = jint(&sp, "start") as usize;
            to = jint(&sp, "end") as usize;
        } else {
            to = next_boundary(buf.clone(), cur);
        }
    } else if act == 8 {
        let sp = paste_span_touching(st, cur, 1);
        if sp.has("start") {
            from = jint(&sp, "start") as usize;
            to = jint(&sp, "end") as usize;
        } else {
            from = prev_boundary(buf.clone(), cur);
        }
    } else if act == 9 { from = 0; }
    else if act == 10 { to = n; }
    else if act == 11 { from = word_start(st, cur); }
    if to > from {
        st.set("buf",jstr(format!("{}{}",buf.slice(0,from),buf.slice(to,n))));
        cur = from;
        prune_unused_pastes(st);
    }
    st.set("cur",jnum(cur as i64));
}

fn editor_insert(st: &Json, text: String) {
    let buf = jtext(st,"buf");
    let mut cur = jint(st,"cur") as usize;
    if cur > buf.len() { cur = buf.len(); }
    // Never splice typed characters into the middle of an active paste chip.
    let inside = paste_span_touching(st, cur, 3);
    if inside.has("end") { cur = jint(&inside, "end") as usize; }
    st.set("buf",jstr(format!("{}{}{}",buf.slice(0,cur),text,buf.slice(cur,buf.len()))));
    st.set("cur",jnum((cur + text.len()) as i64));
}

/// Insert pasted text: multi-line (>=2 lines) or large (>400 chars) compresses to a compact
/// `[paste #N +L lines]` / `[paste #N C chars]` chip; small single-line pastes stay inline.
pub fn editor_insert_paste(st: &Json, raw: String) {
    let clean = clean_paste_text(raw);
    if clean == "" { return; }
    let trimmed = if clean.ends_with("\n") { clean.slice(0, clean.len() - 1) } else { clean.clone() };
    if trimmed == "" { return; }
    let lines = trimmed.split("\n");
    let nchars = paste_char_count(trimmed.clone());
    if lines.len() >= 2 || nchars > paste_large_chars() {
        let id = jint(st, "paste_seq") + 1;
        st.set("paste_seq", jnum(id));
        let pastes = if st.get("pastes").is_object() { st.get("pastes") } else { jobj() };
        pastes.set(format!("{}", id), jstr(clean));
        st.set("pastes", pastes);
        let chip = if lines.len() >= 2 {
            format!("[paste #{} +{} lines]", id, lines.len())
        } else {
            format!("[paste #{} {} chars]", id, nchars)
        };
        editor_insert(st, chip);
        return;
    }
    editor_insert(st, trimmed.replace("\t", " "));
}

// Handle the escape sequence starting at byte `at` of `chunk`; returns the next byte offset.
// An unfinished sequence is saved in `carry` for the next read.
fn editor_escape(st: &Json, history: &Json, chunk: String, at: usize, now_ms: i64) -> usize {
    let b = chunk.as_bytes();
    let n = b.len();
    let lead = at + 1;
    if lead >= n { st.set("carry",jstr("\x1b")); return n; }
    let kind = b[lead] as i64;
    if kind != 91 && kind != 79 {
        if jint(st, "pasting") == 0 {
            if kind == 127 || kind == 8 { editor_apply(st, history, 11, now_ms); }
            else { reset_hold_delete(st); }
        }
        return lead + 1;
    }
    let mut k = lead + 1;
    while k < n && (b[k] as i64) >= 48 && (b[k] as i64) < 64 { k = k + 1; }
    if k >= n { st.set("carry",jstr(chunk.slice(at,n))); return n; }
    let fin = b[k] as i64;
    let params = chunk.slice(lead + 1,k);
    // Legacy X10 mouse report: ESC [ M <cb> <cx> <cy> (3 raw coordinate bytes).
    if kind == 91 && fin == 77 && params == "" {
        if k + 4 > n { st.set("carry",jstr(chunk.slice(at,n))); return n; }
        return k + 4;
    }
    if fin == 126 && params == "200" {
        reset_hold_delete(st);
        st.set("pasting",jnum(1));
        st.set("paste_buf",jstr(""));
        return k + 1;
    }
    if fin == 126 && params == "201" {
        st.set("pasting",jnum(0));
        let raw = jtext(st, "paste_buf");
        st.set("paste_buf",jstr(""));
        editor_insert_paste(st, raw);
        return k + 1;
    }
    if jint(st,"pasting") == 0 {
        editor_apply(st,history,csi_action(fin,params),now_ms);
    }
    k + 1
}

/// Apply one chunk of raw input to the editor state `st` at explicit timestamp `now_ms`.
/// Pure state transition: no terminal I/O, so every key, paste, and hold-delete path is unit-testable.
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

// Trailing incomplete UTF-8 sequence length at the end of chunk[start..end] (0 if complete).
fn incomplete_utf8_tail(s: String, start: usize, end: usize) -> usize {
    let b = s.as_bytes();
    if end <= start { return 0; }
    let mut p = end;
    let limit = if end > start + 3 { end - 3 } else { start };
    while p > limit {
        p = p - 1;
        let v = b[p] as i64;
        if v < 128 { return 0; }
        if v >= 192 {
            let need = seq_len(v) as usize;
            if p + need > end { return end - p; }
            return 0;
        }
    }
    0
}

/// Detect an unbracketed paste burst (no ESC sequences, >=2 lines or >400 chars),
/// matching Node Gauss `src/tui/app.js` unbracketed paste fallback.
pub fn is_unbracketed_paste_burst(chunk: String) -> bool {
    if chunk.len() < 2 || chunk.contains("\x1b") { return false; }
    let clean = clean_paste_text(chunk);
    if clean == "" { return false; }
    let trimmed = if clean.ends_with("\n") { clean.slice(0, clean.len() - 1) } else { clean };
    if trimmed == "" { return false; }
    let lines = trimmed.split("\n");
    if lines.len() >= 2 { return true; }
    paste_char_count(trimmed) > paste_large_chars()
}

pub fn editor_feed_at(st: &Json, history: &Json, input: String, now_ms: i64) {
    if jint(st, "pasting") == 0 && jtext(st, "carry") == "" && is_unbracketed_paste_burst(input.clone()) {
        reset_hold_delete(st);
        editor_insert_paste(st, input);
        st.set("has_unread", jnum(0));
        return;
    }
    let chunk = format!("{}{}",jtext(st,"carry"),input);
    st.set("carry",jstr(""));
    let b = chunk.as_bytes();
    let n = chunk.len();
    let mut i: usize = 0;
    while i < n && jint(st,"done") == 0 {
        let v = b[i] as i64;
        let mut next = i + 1;
        if v == 27 { next = editor_escape(st,history,chunk.clone(),i,now_ms); }
        else if jint(st,"pasting") != 0 {
            // Fast O(N) scan up to next ESC or end of chunk.
            let start = i;
            let mut end = i;
            while end < n && (b[end] as i64) != 27 { end = end + 1; }
            let mut cut = end;
            if end == n {
                let tail = incomplete_utf8_tail(chunk.clone(), start, end);
                if tail > 0 {
                    cut = end - tail;
                    st.set("carry", jstr(chunk.slice(cut, n)));
                }
            }
            if cut > start {
                st.set("paste_buf", jstr(format!("{}{}", jtext(st, "paste_buf"), chunk.slice(start, cut))));
            }
            next = end;
        } else if v < 32 || v == 127 { editor_apply(st,history,ctrl_action(v),now_ms); }
        else if v < 128 || v >= 192 {
            let len = seq_len(v) as usize;
            if len > 1 && !valid_utf8_prefix(chunk.clone(),i,len) { next = i + 1; }
            else if i + len > n { st.set("carry",jstr(chunk.slice(i,n))); next = n; }
            else {
                reset_hold_delete(st);
                editor_insert(st,chunk.slice(i,i + len));
                next = i + len;
            }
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

pub fn editor_feed(st: &Json, history: &Json, input: String) {
    editor_feed_at(st, history, input, std::time::monotonic_ns() / 1000000);
}

pub fn editor_state(history: &Json) -> Json {
    let st = jobj();
    st.set("buf",jstr(""));
    st.set("cur",jnum(0));
    st.set("hist",jnum(if history.is_array() { history.len() as i64 } else { 0 }));
    st.set("draft",jstr(""));
    st.set("draft_pastes",jobj());
    st.set("carry",jstr(""));
    st.set("done",jnum(0));
    st.set("pasting",jnum(0));
    st.set("paste_buf",jstr(""));
    st.set("pastes",jobj());
    st.set("paste_seq",jnum(0));
    st.set("has_unread",jnum(0));
    st.set("hold_del_key",jnum(0));
    st.set("hold_del_start",jnum(-1));
    st.set("hold_del_last",jnum(-1));
    st.set("hold_del_count",jnum(0));
    st.set("hold_del_cleared",jnum(0));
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
        if !hold_terminal() { std::time::sleep_ms(100); continue; }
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
    let expanded = editor_submit_text(&st);
    editor_push_history(history, &st);
    Some(expanded)
}

// ---- tests ----

#[test]
fn emoji_table_width_and_alignment() {
    assert_eq!(cp_width(9989), 2);  // ✅
    assert_eq!(cp_width(10060), 2); // ❌
    assert_eq!(cp_width(9889), 2);  // ⚡
    assert_eq!(cp_width(11088), 2); // ⭐
    assert_eq!(width_of("│ ✅ OK │"), width_of("│ Ready │"));
    let tbl = jarr();
    tbl.push(jstr("| Feature | Status | Label |"));
    tbl.push(jstr("|---|---|---|"));
    tbl.push(jstr("| Tables | ✅ OK | 日本語 |"));
    tbl.push(jstr("| Paste | Ready | Chips |"));
    let pal = jobj();
    let rendered = render_table_styled(&tbl, 60, false, &pal);
    let lines = rendered.split("\n");
    assert!(lines.len() >= 5);
    let w0 = width_of(lines[0].clone());
    let mut i: usize = 1;
    while i < lines.len() {
        assert_eq!(width_of(lines[i].clone()), w0);
        i = i + 1;
    }
}

#[test]
fn widths_and_truncation() {
    assert_eq!(clamp_width(0), 40);
    assert_eq!(clamp_width(24), 24);
    assert_eq!(clamp_width(3), 20);
    assert_eq!(fit_rows("\x1b[2mabcdef\x1b[0mgh\r\nab",5), "\x1b[2mabcde\x1b[0m\r\nab");
    assert_eq!(fit_rows("abcdefgh",60), "abcdefgh");
    assert_eq!(fit_rows(format!("{}\r\nab",repeat("x",90)),80), format!("{}\r\nab",repeat("x",80)));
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
    assert_eq!(summarize_shell_cmd("cd ~/.cache/foo && \\\npython3 -B ./test.py", 60), "python3 -B ./test.py");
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
    assert_eq!(summarize_shell_cmd("python3 -c '\nimport sys\nprint(1)\n'", 40), "python3 -c (+3 lines)");
    assert_eq!(summarize_shell_cmd("bash -c \"\necho hi\n\"", 40), "bash -c (+2 lines)");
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
fn bracketed_paste_condenses_multiline_and_expands_on_submit() {
    let hist = jarr();
    let st = editor_state(&hist);

    // 1. Small single-line paste (even with trailing newline) stays inline
    editor_feed(&st, &hist, "\x1b[200~check this:\n\x1b[201~");
    assert_eq!(jint(&st, "done"), 0);
    assert_eq!(jint(&st, "pasting"), 0);
    assert_eq!(jtext(&st, "buf"), "check this:");
    assert_eq!(jint(&st, "paste_seq"), 0);

    // 2. Multi-line paste (including split chunks & CRLF) compresses to [paste #1 +3 lines]
    editor_feed(&st, &hist, " \x1b[200~line one\r\nline ");
    assert_eq!(jint(&st, "pasting"), 1);
    editor_feed(&st, &hist, "two\nline three\x1b[201~");
    assert_eq!(jint(&st, "pasting"), 0);
    assert_eq!(jtext(&st, "buf"), "check this: [paste #1 +3 lines]");

    // 3. Second multi-line paste gets #2; Left jumps atomically; Backspace deletes whole chip #2
    editor_feed(&st, &hist, " \x1b[200~alpha\nbeta\x1b[201~!");
    assert_eq!(jtext(&st, "buf"), "check this: [paste #1 +3 lines] [paste #2 +2 lines]!");
    editor_feed(&st, &hist, "\x1b[D"); // before "!"
    editor_feed(&st, &hist, "\x7f");  // deletes entire [paste #2 +2 lines]
    assert_eq!(jtext(&st, "buf"), "check this: [paste #1 +3 lines] !");
    assert!(!st.get("pastes").has("2"));

    // 4. Left across space + chip #1 jumps to before chip #1; typing inserts cleanly before it
    editor_feed(&st, &hist, "\x1b[D\x1b[D");
    editor_feed(&st, &hist, "X");
    assert_eq!(jtext(&st, "buf"), "check this: X[paste #1 +3 lines] !");

    // 5. Submit expands chip #1 to full multi-line text while history preserves compact chip
    editor_feed(&st, &hist, "\r");
    assert_eq!(jint(&st, "done"), 1);
    assert_eq!(editor_submit_text(&st), "check this: Xline one\nline two\nline three !");
    editor_push_history(&hist, &st);

    // 6. Up arrow recalls compact chip AND expands cleanly on re-submit
    let st2 = editor_state(&hist);
    editor_feed(&st2, &hist, "\x1b[A");
    assert_eq!(jtext(&st2, "buf"), "check this: X[paste #1 +3 lines] !");
    assert_eq!(editor_submit_text(&st2), "check this: Xline one\nline two\nline three !");

    // 7. Large single-line paste (>400 chars) compresses to [paste #1 520 chars]
    let st3 = editor_state(&hist);
    let long_line = repeat("a", 520);
    editor_feed(&st3, &hist, format!("\x1b[200~{}\x1b[201~", long_line));
    assert_eq!(jtext(&st3, "buf"), "[paste #1 520 chars]");
    assert_eq!(editor_submit_text(&st3), long_line);

    // 8. Literal unbacked marker typed by user is never falsely expanded
    let st4 = editor_state(&hist);
    editor_feed(&st4, &hist, "literal [paste #1 +3 lines] stays");
    assert_eq!(editor_submit_text(&st4), "literal [paste #1 +3 lines] stays");

    // 9. Unbracketed multi-line & >400-char paste bursts also condense cleanly; single-line + Enter still submits
    let st5 = editor_state(&hist);
    editor_feed(&st5, &hist, "first line\rsecond line\rthird line");
    assert_eq!(jint(&st5, "done"), 0);
    assert_eq!(jtext(&st5, "buf"), "[paste #1 +3 lines]");
    assert_eq!(editor_submit_text(&st5), "first line\nsecond line\nthird line");

    let st6 = editor_state(&hist);
    let unb_big = repeat("b", 450);
    editor_feed(&st6, &hist, unb_big.clone());
    assert_eq!(jtext(&st6, "buf"), "[paste #1 450 chars]");
    assert_eq!(editor_submit_text(&st6), unb_big);

    let st7 = editor_state(&hist);
    editor_feed(&st7, &hist, "normal submit\r");
    assert_eq!(jint(&st7, "done"), 1);
    assert_eq!(jtext(&st7, "buf"), "normal submit");
}

#[test]
fn hold_delete_clears_input_after_1300ms() {
    assert_eq!(hold_delete_clear_ms(), 1300);
    let hist = jarr();
    let st = editor_state(&hist);
    editor_feed_at(&st, &hist, format!("hello {}", repeat("x", 80)), 0);

    // Continuous Backspace every 100ms up to 1300ms must NOT clear the whole buffer yet
    let mut t: i64 = 0;
    while t <= 1300 {
        editor_feed_at(&st, &hist, "\x7f", t);
        t = t + 100;
    }
    assert!(jtext(&st, "buf").len() > 0);

    // Next tick past 1300ms clears entire buffer & pastes
    editor_feed_at(&st, &hist, "\x7f", 1400);
    assert_eq!(jtext(&st, "buf"), "");
    assert_eq!(jint(&st, "cur"), 0);

    // Separated taps (>200ms apart) delete single chars and never wipe the buffer
    editor_feed_at(&st, &hist, "abcdef", 2000);
    editor_feed_at(&st, &hist, "\x7f", 2400);
    editor_feed_at(&st, &hist, "\x7f", 2800);
    editor_feed_at(&st, &hist, "\x7f", 3200);
    assert_eq!(jtext(&st, "buf"), "abc");

    // Typing another key resets hold timer
    editor_clear_input(&st);
    editor_feed_at(&st, &hist, format!("keep {}", repeat("y", 40)), 4000);
    let mut k: i64 = 0;
    while k < 12 {
        editor_feed_at(&st, &hist, "\x7f", 4100 + k * 100);
        k = k + 1;
    }
    editor_feed_at(&st, &hist, "z", 5300);
    k = 0;
    while k < 8 {
        editor_feed_at(&st, &hist, "\x7f", 5400 + k * 100);
        k = k + 1;
    }
    assert!(jtext(&st, "buf").starts_with("keep "));

    // Forward Delete (ESC[3~) held >1300ms also clears entire buffer + pastes
    editor_clear_input(&st);
    editor_feed_at(&st, &hist, format!("{}\x1b[200~a\nb\nc\x1b[201~\x01", repeat("w", 40)), 7000);
    assert!(jtext(&st, "buf").contains("[paste #1 +3 lines]"));
    k = 0;
    while k <= 14 {
        editor_feed_at(&st, &hist, "\x1b[3~", 7100 + k * 100);
        k = k + 1;
    }
    assert_eq!(jtext(&st, "buf"), "");
    assert_eq!(jint(&st, "paste_seq"), 0);
}


#[test]
fn markdown_tables_render_and_wrap_inside_width() {
    let pal = jobj();
    pal.set("text", jstr(""));
    pal.set("bright", jstr(""));
    pal.set("muted", jstr(""));
    pal.set("dim", jstr(""));
    pal.set("code", jstr(""));
    pal.set("rule", jstr(""));

    // 1. Compact table keeps tight natural column widths & right-aligns numbers
    let compact = "| Tool | Ver | Count |\n| :--- | :---: | ---: |\n| **UltraPlan** | `1.0.1` | 42 |\n| Gauss | `2.1.8` | 7 |";
    let r1 = markdown_doc_styled(compact, 80, false, &pal);
    assert!(r1.contains("╭───────────┬───────┬───────╮"));
    assert!(r1.contains("│ UltraPlan │ 1.0.1 │    42 │"));
    assert!(r1.contains("╰───────────┴───────┴───────╯"));

    // 2. Wide 5-column release table wraps cleanly inside 100 columns with razor-straight borders
    let wide = "| Project | Version | Installed Binary | Verification | GitHub Release |\n| :--- | :--- | :--- | :--- | :--- |\n| **UltraPlan (`ut-todo`)** | `v1.0.1` | `~/.local/bin/ut-todo` (Developer ID signed) | `clack verify --strict` (22 proved / 0 unproved), 157/157 Vitest | https://github.com/michael-berardi/ultraplan/releases/tag/v1.0.1 |\n| **Gauss** | `v2.1.8` | `~/.local/bin/gauss` (Developer ID signed) | GPT-6.3 Astra VERDICT: PASS, 260 proved / 0 unproved | https://github.com/michael-berardi/gauss/releases/tag/v2.1.8 |";
    let r2 = markdown_doc_styled(wide, 100, true, &pal);
    let rows = r2.lines();
    assert!(rows.len() >= 8);
    let mut i: usize = 0;
    while i < rows.len() {
        let row = rows[i].clone();
        if row != "" {
            assert!(visible_width_ansi(row) <= 100);
        }
        i = i + 1;
    }

    // 3. Pipe in prose (no separator row) is NOT mangled as a table
    let prose = "run `cat a | grep b` now";
    let r3 = markdown_doc_styled(prose, 60, false, &pal);
    assert!(!r3.contains("╭"));
    assert!(r3.contains("cat a | grep b"));

    // 4. Escaped pipe inside cell does not split column
    let cells = parse_table_cells("| a \\| b | c |");
    assert_eq!(cells.len(), 2);
    assert_eq!(cells[0], "a | b");
    assert_eq!(cells[1], "c");
}


#[test]
fn width_handles_emoji_clusters_and_ansi_osc() {
    assert_eq!(width_of("👨‍👩‍👧"), 2);
    assert_eq!(width_of("🇺🇸"), 2);
    assert_eq!(width_of("👍🏽"), 2);
    assert_eq!(visible_width_ansi("\x1b[38;2;100;120;140mhi\x1b[0m"), 2);
    assert_eq!(visible_width_ansi("\x1b[1Khello\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 9);
    assert_eq!(fit_rows("abcdef\r\nghi", 4), "abcd\r\nghi");
}
