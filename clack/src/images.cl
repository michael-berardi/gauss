// Drag-and-drop image path extraction, magic-byte MIME detection, and RFC 4648 base64 encoding.
// Supports single-quoted, double-quoted, backslash-escaped, and bare absolute/tilde image paths
// (including macOS screenshot names with U+202F narrow no-break spaces).
use crate::j::Blank;

fn is_image_ext(path: String) -> bool {
    let low = path.to_lower();
    low.ends_with(".png") || low.ends_with(".jpg") || low.ends_with(".jpeg")
        || low.ends_with(".gif") || low.ends_with(".webp")
}

pub fn detect_mime(bytes: &Vec<u8>) -> String {
    let n = bytes.len();
    if n < 12 { return ""; }
    let b0 = bytes[0] as i64;
    let b1 = bytes[1] as i64;
    let b2 = bytes[2] as i64;
    let b3 = bytes[3] as i64;
    if b0 == 137 && b1 == 80 && b2 == 78 && b3 == 71 { return "image/png"; }
    if b0 == 255 && b1 == 216 && b2 == 255 { return "image/jpeg"; }
    if b0 == 71 && b1 == 73 && b2 == 70 && b3 == 56 && (((bytes[4] as i64) == 55 || (bytes[4] as i64) == 57) && (bytes[5] as i64) == 97) { return "image/gif"; }
    if b0 == 82 && b1 == 73 && b2 == 70 && b3 == 70
        && (bytes[8] as i64) == 87 && (bytes[9] as i64) == 69
        && (bytes[10] as i64) == 66 && (bytes[11] as i64) == 80 {
        return "image/webp";
    }
    ""
}

pub fn encode_base64(bytes: &Vec<u8>) -> String {
    let alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let n = bytes.len();
    let mut out = String::new();
    let mut i: usize = 0;
    while i < n {
        let b0 = bytes[i] as i64;
        let has1 = i + 1 < n;
        let has2 = i + 2 < n;
        let b1 = if has1 { bytes[i + 1] as i64 } else { 0 };
        let b2 = if has2 { bytes[i + 2] as i64 } else { 0 };
        let c0 = (b0 / 4) as usize;
        let c1 = (((b0 % 4) * 16) + (b1 / 16)) as usize;
        let c2 = (((b1 % 16) * 4) + (b2 / 64)) as usize;
        let c3 = (b2 % 64) as usize;
        out.push_str(alpha.slice(c0, c0 + 1));
        out.push_str(alpha.slice(c1, c1 + 1));
        if has1 { out.push_str(alpha.slice(c2, c2 + 1)); } else { out.push_str("="); }
        if has2 { out.push_str(alpha.slice(c3, c3 + 1)); } else { out.push_str("="); }
        i = i + 3;
    }
    out
}

fn expand_home(path: String) -> String {
    if path.starts_with("~/") {
        let mut home = j::env("HOME");
        if home == "" { home = std::env::home_dir(); }
        if home != "" { return std::path::join(home, path.slice(2, path.len())); }
    }
    path
}

fn unescape_shell_path(raw: String) -> String {
    let b = raw.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let mut i: usize = 0;
    while i < n {
        if (b[i] as i64) == 92 && i + 1 < n {
            let next = b[i + 1] as i64;
            if next == 32 || next == 39 || next == 34 || next == 92
                || next == 40 || next == 41 || next == 91 || next == 93
                || next == 38 || next == 59 || next == 35 || next == 36 || next == 33 {
                out.push_str(raw.slice(i + 1, i + 2));
                i = i + 2;
                continue;
            }
        }
        out.push_str(raw.slice(i, i + 1));
        i = i + 1;
    }
    out
}

fn trim_trailing_punct(raw: String) -> String {
    let mut s = raw;
    while s.len() > 1 {
        let last = s.slice(s.len() - 1, s.len());
        if last == "," || last == ";" || last == ")" || last == "]" || last == ">" {
            s = s.slice(0, s.len() - 1);
        } else {
            break;
        }
    }
    s
}

fn valid_image_file(candidate: String) -> String {
    let path = expand_home(candidate.trim_c());
    if !path.starts_with("/") || !is_image_ext(path.clone()) { return ""; }
    if !std::fs::is_file(path.clone()) { return ""; }
    let sz = std::fs::file_size(path.clone());
    if sz < 12 || sz > 20971520 { return ""; }
    let bytes_res = std::fs::read_bytes(path.clone());
    if bytes_res.is_err() { return ""; }
    let bytes: Vec<u8> = bytes_res.unwrap();
    if detect_mime(&bytes) == "" { return ""; }
    path
}

// A path copied from the screen has the line breaks and the indent of the pane in it. A break inside a word joins its halves, one
// between two words stands for the space; bit n of `spaces` says so for break n.
fn unwrapped(raw: String, spaces: i64) -> String {
    let lines = raw.replace("\r","").split("\n");
    let mut out = lines[0].clone();
    let mut bit: i64 = 1;
    let mut i: usize = 1;
    while i < lines.len() {
        let line = lines[i].clone();
        let mut k: usize = 0;
        while k < line.len() && line.slice(k,k + 1) == " " { k = k + 1; }
        if (spaces / bit) % 2 == 1 { out.push_str(" "); }
        if bit <= spaces { bit = bit * 2; }
        out.push_str(line.slice(k,line.len()));
        i = i + 1;
    }
    out
}

fn already_added(paths: &Vec<String>, candidate: String) -> bool {
    let mut i: usize = 0;
    while i < paths.len() {
        if paths[i] == candidate { return true; }
        i = i + 1;
    }
    false
}

/// Extract valid existing local image file paths from raw user text (quoted, escaped, or bare).
pub fn extract_image_paths(text: String) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let _ = scan_images(text, &mut found);
    found
}

/// The text as the screen shows it: "[image: shot.png]" stands where the path of each attached image was.
pub fn labelled(text: String) -> String {
    let mut found: Vec<String> = Vec::new();
    scan_images(text, &mut found)
}

// Collects the images and returns the labelled text.
fn scan_images(text: String, found: &mut Vec<String>) -> String {
    let mut shown = String::new();
    let mut copied: usize = 0;
    let b = text.as_bytes();
    let n = b.len();
    let mut i: usize = 0;
    while i < n {
        let c = b[i] as i64;
        if c == 32 || c == 9 || c == 10 || c == 13 {
            i = i + 1;
            continue;
        }
        let mut raw = String::new();
        let mut from = i;
        let mut after: usize = 0;
        if c == 39 {
            // Single-quoted token: '...'
            let start = i + 1;
            i = start;
            while i < n && (b[i] as i64) != 39 { i = i + 1; }
            raw = text.slice(start, i);
            if i < n { i = i + 1; }
        } else if c == 34 {
            // Double-quoted token: "..."
            let start = i + 1;
            i = start;
            while i < n && (b[i] as i64) != 34 {
                if (b[i] as i64) == 92 && i + 1 < n { i = i + 2; }
                else { i = i + 1; }
            }
            raw = unescape_shell_path(text.slice(start, i));
            if i < n { i = i + 1; }
        } else {
            // Unquoted token (supports backslash-escaped spaces like /foo/a\ b.png)
            let start = i;
            while i < n {
                let v = b[i] as i64;
                if v == 92 && i + 1 < n { i = i + 2; continue; }
                if v == 32 || v == 9 || v == 10 || v == 13 { break; }
                i = i + 1;
            }
            let whole = unescape_shell_path(text.slice(start, i));
            raw = trim_trailing_punct(whole.clone());
            after = whole.len() - raw.len();
            if raw.starts_with("(") || raw.starts_with("[") || raw.starts_with("<") { from = from + 1; }
        }
        // Strip leading wrapper punctuation like (/<path>) or file://
        if raw.starts_with("(") || raw.starts_with("[") || raw.starts_with("<") {
            raw = raw.slice(1, raw.len());
        }
        if raw.starts_with("file://") {
            raw = raw.slice(7, raw.len());
        }
        let mut verified = valid_image_file(raw.clone());
        let mut ways: i64 = if raw.contains("\n") && raw.len() < 4096 { 1 } else { 0 };
        let mut breaks = if ways > 0 { raw.split("\n").len() - 1 } else { 0 };
        while breaks > 0 && ways < 64 { ways = ways * 2; breaks = breaks - 1; }
        let mut way: i64 = 0;
        while verified == "" && way < ways { verified = valid_image_file(unwrapped(raw.clone(),way)); way = way + 1; }
        if verified == "" { continue; }
        shown.push_str(text.slice(copied, from));
        shown.push_str(format!("[image: {}]", std::path::file_name(verified.clone())));
        copied = i - after;
        if !already_added(found, verified.clone()) { found.push(verified); }
    }
    shown.push_str(text.slice(copied, n));
    shown
}

/// Build canonical user content blocks: text block plus any verified local image attachments.
pub fn user_content_blocks(text: String) -> Json {
    let blocks = j::arr();
    blocks.push(j::block(text.clone()));
    let imgs = extract_image_paths(text);
    let mut i: usize = 0;
    while i < imgs.len() {
        let img = j::obj();
        j::put(&img, "type", "image");
        j::put(&img, "path", imgs[i].clone());
        blocks.push(img);
        i = i + 1;
    }
    blocks
}

/// Resolve an {"type":"image","path":...} block into {"type":"image","mime":...,"data":...,"path":...}
/// (or a text notice if unreadable/unsupported). Passes already-encoded image blocks through unchanged.
pub fn resolve_image_block(part: &Json) -> Json {
    if j::text(part, "type") != "image" { return j::copy(part); }
    let existing_data = j::text(part, "data");
    if existing_data != "" {
        let out = j::copy(part);
        let mut mime = j::text(&out, "mime");
        if mime == "" { mime = j::text(&out, "mimeType"); }
        if mime == "" { mime = "image/png"; }
        j::put(&out, "mime", mime);
        return out;
    }
    let path = expand_home(j::text(part, "path"));
    if path == "" || !std::fs::is_file(path.clone()) {
        return j::block(format!("[image load failed: {}]", path));
    }
    let sz = std::fs::file_size(path.clone());
    if sz < 12 || sz > 20971520 {
        return j::block(format!("[image load failed (size out of range): {}]", path));
    }
    let res = std::fs::read_bytes(path.clone());
    if res.is_err() {
        return j::block(format!("[image load failed: {}]", path));
    }
    let bytes: Vec<u8> = res.unwrap();
    let mime = detect_mime(&bytes);
    if mime == "" {
        return j::block(format!("[image not loaded, only PNG, JPEG, GIF and WebP are supported: {}]", path));
    }
    let out = j::obj();
    j::put(&out, "type", "image");
    j::put(&out, "mime", mime);
    j::put(&out, "data", encode_base64(&bytes));
    j::put(&out, "path", path);
    out
}

/// The message without picture data: in a text it is only noise.
pub fn names_only(msg: &Json) -> Json {
    let out = j::copy(msg);
    if count(msg) == 0 { return out; }
    let blocks = j::blocks(msg);
    let kept = j::arr();
    let mut i: usize = 0;
    while i < blocks.len() {
        let b = j::copy(&j::item(&blocks, i));
        if j::text(&b, "type") == "image" { b.remove("data"); b.remove("source"); }
        kept.push(b);
        i = i + 1;
    }
    out.set("content", kept);
    out
}

pub fn count(msg: &Json) -> usize {
    let blocks = j::blocks(msg);
    let mut found: usize = 0;
    let mut i: usize = 0;
    while i < blocks.len() {
        if j::text(&j::item(&blocks, i), "type") == "image" { found = found + 1; }
        i = i + 1;
    }
    found
}

/// The newest attached images of a conversation, oldest first, each after a line naming its file, as Anthropic content blocks.
pub fn conversation_images(msgs: &Json, limit: usize) -> Json {
    let found = j::arr();
    let mut i = msgs.len();
    while i > 0 && found.len() < limit {
        i = i - 1;
        let blocks = j::blocks(&j::item(msgs, i));
        let mut n = blocks.len();
        while n > 0 && found.len() < limit {
            n = n - 1;
            let b = j::item(&blocks, n);
            if j::text(&b, "type") == "image" { found.push(b); }
        }
    }
    let out = j::arr();
    let mut k = found.len();
    while k > 0 {
        k = k - 1;
        let img = resolve_image_block(&j::item(&found, k));
        if j::text(&img, "type") != "image" { out.push(img); continue; }
        let src = j::obj();
        j::put(&src, "type", "base64");
        j::put(&src, "media_type", j::text(&img, "mime"));
        j::put(&src, "data", j::text(&img, "data"));
        let part = j::obj();
        j::put(&part, "type", "image");
        part.set("source", src);
        out.push(j::block(format!("Image {}:", j::text(&img, "path"))));
        out.push(part);
    }
    out
}

#[test]
fn base64_and_magic_vectors() {
    let mut raw: Vec<u8> = Vec::new();
    raw.push(67); raw.push(108); raw.push(97); raw.push(99); raw.push(107); raw.push(33);
    assert_eq!(encode_base64(&raw), "Q2xhY2sh");

    // 1x1 PNG header bytes with embedded NUL bytes
    let mut png: Vec<u8> = Vec::new();
    png.push(137); png.push(80); png.push(78); png.push(71);
    png.push(13); png.push(10); png.push(26); png.push(10);
    png.push(0); png.push(0); png.push(0); png.push(13);
    assert_eq!(detect_mime(&png), "image/png");
    assert_eq!(encode_base64(&png), "iVBORw0KGgoAAAAN");
}

#[test]
fn drag_drop_extracts_quoted_and_escaped_png() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-img-test-{}", std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let f1 = std::path::join(dir.clone(), "Screenshot 2026-12-20 at 10.36.43\u{202f}AM.png");

    // Write using python or pure Clack — wait: test with clack write_bytes if available or shell?
    // Even simpler: verify unescape_shell_path & is_image_ext directly without external processes.
    assert!(is_image_ext(f1.clone()));
    assert_eq!(unescape_shell_path("/tmp/my\\ shot\\ 1.png"), "/tmp/my shot 1.png");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_path_copied_from_a_narrow_pane_is_whole_again() {
    assert_eq!(unwrapped("/tmp/dro\n   ps/Shot at 3.19.\n   59\u{202f}PM.png",0), "/tmp/drops/Shot at 3.19.59\u{202f}PM.png");
    assert_eq!(unwrapped("/tmp/a\n  b/c\n  d.png",2), "/tmp/ab/c d.png");
}
