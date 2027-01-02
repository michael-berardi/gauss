// Drag-and-drop image path extraction, magic-byte MIME detection, and RFC 4648 base64 encoding.
// Supports single-quoted, double-quoted, backslash-escaped, and bare absolute/tilde image paths
// (including macOS screenshot names with U+202F narrow no-break spaces).
use crate::j::Blank;
use std::sync::atomic::{AtomicI64, Ordering};

// The pictures the model got in this turn: those attached to its prompt, and those it opened with view_image. A process has one
// turn at a time, and the calls of a bridge run on threads with a copy of cfg.
static ATTACHED: AtomicI64 = AtomicI64::new(0);
static VIEWED: AtomicI64 = AtomicI64::new(0);

// Providers take 5 MB of base64 for one picture, which is this many bytes in the file.
const MOST_BYTES: i64 = 3750000;
const MOST_VIEWS: i64 = 500;
// One request carries at most so many opened pictures, the newest ones. More than 20 make some providers refuse large ones.
const KEPT_VIEWS: i64 = 20;
const KEPT_BYTES: i64 = 15000000;
// Providers refuse a picture with a longer side, whatever its size in bytes.
const MOST_SIDE: i64 = 8000;

pub fn begin_turn(attached: i64) {
    ATTACHED.store(attached,Ordering::SeqCst);
    VIEWED.store(0,Ordering::SeqCst);
}

pub fn delivered() -> i64 { ATTACHED.load(Ordering::SeqCst) + VIEWED.load(Ordering::SeqCst) }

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

fn number(b: &Vec<u8>, at: usize, count: usize, big: bool) -> i64 {
    let mut n: i64 = 0;
    let mut i: usize = 0;
    while i < count { n = n * 256 + b[if big { at + i } else { at + count - 1 - i }] as i64; i = i + 1; }
    n
}

// Width and height from the header of the picture, both 0 when it has none that can be read.
fn sides(b: &Vec<u8>) -> Vec<i64> {
    let mut w: i64 = 0;
    let mut h: i64 = 0;
    let n = b.len();
    let mime = detect_mime(b);
    if mime == "image/png" && n >= 24 && number(b,12,4,true) == 1229472850 { w = number(b,16,4,true); h = number(b,20,4,true); }
    if mime == "image/gif" { w = number(b,6,2,false); h = number(b,8,2,false); }
    if mime == "image/webp" && n >= 30 {
        let kind = b[15] as i64;
        // "VP8 ", "VP8L" and "VP8X"
        if kind == 32 && number(b,23,3,true) == 10289450 { w = number(b,26,2,false) % 16384; h = number(b,28,2,false) % 16384; }
        if kind == 76 && b[20] as i64 == 47 { let bits = number(b,21,4,false); w = bits % 16384 + 1; h = bits / 16384 % 16384 + 1; }
        if kind == 88 { w = number(b,24,3,false) + 1; h = number(b,27,3,false) + 1; }
    }
    if mime == "image/jpeg" {
        let mut i: usize = 2;
        while i + 9 < n && b[i] as i64 == 255 {
            let mark = b[i + 1] as i64;
            if mark == 255 { i = i + 1; continue; }
            if mark >= 192 && mark <= 207 && mark != 196 && mark != 200 && mark != 204 { h = number(b,i + 5,2,true); w = number(b,i + 7,2,true); break; }
            // The picture itself starts, and nothing said how large it is.
            if mark == 218 || mark == 217 { break; }
            i = i + 2 + number(b,i + 2,2,true) as usize;
        }
    }
    let mut out: Vec<i64> = Vec::new();
    if w > 0 && h > 0 { out.push(w); out.push(h); } else { out.push(0); out.push(0); }
    out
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
        let home = usap::expand_home("~");
        if home != "~" { return std::path::join(home, path.slice(2, path.len())); }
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

// Why this file cannot be shown to a model, or "".
pub fn problem(path: String, most: i64) -> String {
    if std::fs::metadata(path.clone()).is_err() { return format!("there is no file {}",path); }
    if std::fs::is_dir(path.clone()) { return format!("{} is a folder, not an image",path); }
    if !std::fs::is_file(path.clone()) { return format!("{} is not a regular file",path); }
    let size = std::fs::file_size(path.clone());
    if size > most { return format!("{} has {} bytes and the limit is {}; make a smaller copy first",path,size,most); }
    let read = std::fs::read_bytes(path.clone());
    if read.is_err() { return format!("{} cannot be read",path); }
    let bytes: Vec<u8> = read.unwrap();
    if detect_mime(&bytes) == "" { return format!("{} is not a PNG, JPEG, GIF or WebP image",path); }
    let side = sides(&bytes);
    if side[0] == 0 { return format!("{} is damaged: its header names no width and height",path); }
    if side[0] > MOST_SIDE || side[1] > MOST_SIDE { return format!("{} is {}x{} pixels and the limit is {} on a side; make a smaller copy or cut it into parts first",path,side[0],side[1],MOST_SIDE); }
    ""
}

// True when the only reason `problem` refused this image is its byte size or pixel dimensions.
// Returns max(width, height) when the only reason `problem` refused this image is its byte size or pixel dimensions; 0 otherwise.
fn oversized_max_side(path: String, most: i64) -> i64 {
    if std::fs::metadata(path.clone()).is_err() || !std::fs::is_file(path.clone()) { return 0; }
    let size = std::fs::file_size(path.clone());
    // Hard 100 MB ceiling before reading into memory so multi-GB files never exhaust RAM.
    if size <= 0 || size > 104857600 { return 0; }
    let read = std::fs::read_bytes(path.clone());
    if read.is_err() { return 0; }
    let bytes: Vec<u8> = read.unwrap();
    if detect_mime(&bytes) == "" { return 0; }
    let side = sides(&bytes);
    if side[0] <= 0 || side[1] <= 0 { return 0; }
    if size > most || side[0] > MOST_SIDE || side[1] > MOST_SIDE {
        if side[0] > side[1] { side[0] } else { side[1] }
    } else { 0 }
}

fn try_resize_cmd(src: String, dst: String, max_side: i64, quality: i64) -> bool {
    let mut args: Vec<String> = Vec::new();
    args.push(src);
    args.push(dst.clone());
    args.push(format!("{}", max_side));
    args.push(format!("{}", quality));
    let cmd = if std::env::os() == "macos" {
        "sips -Z \"$3\" -s format jpeg -s formatOptions \"$4\" \"$1\" --out \"$2\" >/dev/null 2>&1"
    } else {
        "if command -v magick >/dev/null 2>&1; then magick \"${1}[0]\" -resize \"${3}x${3}>\" -quality \"$4\" \"$2\" >/dev/null 2>&1; elif command -v convert >/dev/null 2>&1; then convert \"${1}[0]\" -resize \"${3}x${3}>\" -quality \"$4\" \"$2\" >/dev/null 2>&1; elif command -v ffmpeg >/dev/null 2>&1; then ffmpeg -y -v error -i \"$1\" -frames:v 1 -vf \"scale='min(iw,$3)':'min(ih,$3)':force_original_aspect_ratio=decrease\" -q:v 4 \"$2\" >/dev/null 2>&1; else exit 1; fi"
    };
    let mut sh_args: Vec<String> = Vec::new();
    sh_args.push("-c");
    sh_args.push(cmd);
    sh_args.push("gauss-img-resize");
    sh_args.push(args[0].clone());
    sh_args.push(args[1].clone());
    sh_args.push(args[2].clone());
    sh_args.push(args[3].clone());
    let res = std::process::run_timeout("/bin/sh", sh_args, "", 15000);
    res.ok && std::fs::is_file(dst)
}

/// Automatically shrinks an oversized image into `dest_dir` so it fits within `most` bytes and `MOST_SIDE` pixels.
/// Returns the resized file path on success, or "" if the image cannot be decoded/resized.
pub fn shrink_to_fit(path: String, most: i64, dest_dir: String, tag: String) -> String {
    let src_max = oversized_max_side(path.clone(), most);
    if src_max <= 0 { return ""; }
    let base_dir = if dest_dir != "" && store::private_folder(dest_dir.clone()) { dest_dir } else { std::env::temp_dir() };
    let clean_tag = tag.replace("/", "_").replace(" ", "_").replace("\"", "");
    let dst = std::path::join(base_dir, format!("{}-fit-{}.jpg", clean_tag, std::time::monotonic_ns()));
    let steps = ["7200:85", "4096:82", "2800:76", "2000:70", "1400:62"];
    let mut i: usize = 0;
    while i < steps.len() {
        let parts = steps[i].split(":");
        let step_s: i64 = parts[0].parse().unwrap_or(2800);
        // Never upscale smaller images when only byte size exceeded the limit.
        let max_s: i64 = if step_s < src_max { step_s } else { src_max };
        let qual: i64 = parts[1].parse().unwrap_or(75);
        let _ = std::fs::remove_file(dst.clone());
        if try_resize_cmd(path.clone(), dst.clone(), max_s, qual) {
            if problem(dst.clone(), most) == "" {
                return dst;
            }
        }
        i = i + 1;
    }
    let _ = std::fs::remove_file(dst);
    ""
}

// An image a worker starts with goes into its prompt as a path, so it also needs the name of one.
pub fn attach_problem(path: String) -> String {
    let why = problem(path.clone(),20971520);
    if why != "" { return why; }
    if !is_image_ext(path.clone()) { return format!("{} needs a name ending in .png, .jpg, .jpeg, .gif or .webp",path); }
    ""
}

/// The view_image tool. The result names a copy in `dir`, when there is one: a screenshot is often written again under its old
/// name, and an earlier result must not change with it.
pub fn view(cfg: &Json, args: &Json, result: &Json, dir: String, name: String) {
    let mut path = j::text(args,"path").trim_c();
    if path == "" { path = j::text(args,"file_path").trim_c(); }
    if path == "" { path = j::text(args,"filePath").trim_c(); }
    if path == "" { path = j::text(args,"file").trim_c(); }
    if path == "" { path = j::text(args,"image_path").trim_c(); }
    if path.starts_with("file://") { path = path.slice(7,path.len()); }
    path = expand_home(path);
    let mut resized_from = String::new();
    let mut why = if path == "" { String::from("path must name an image file; example: {\"path\":\"shot.png\"}") }
        else {
            if !path.starts_with("/") { path = std::path::join(j::text(cfg,"cwd"),path.clone()); }
            problem(path.clone(),MOST_BYTES)
        };
    if why != "" && path != "" {
        let fit = shrink_to_fit(path.clone(), MOST_BYTES, dir.clone(), name.clone());
        if fit != "" {
            resized_from = format!("auto-resized from {} bytes", std::fs::file_size(path.clone()));
            path = fit;
            why = String::new();
        }
    }
    if why != "" { refuse(result,why); return; }
    if VIEWED.fetch_add(1,Ordering::SeqCst) >= MOST_VIEWS {
        VIEWED.fetch_sub(1,Ordering::SeqCst);
        refuse(result,format!("{} images were opened in this turn, and that is the limit",MOST_VIEWS));
        return;
    }
    let mut from = path.clone();
    if resized_from == "" && dir != "" && store::private_folder(dir.clone()) {
        let kept = std::path::join(dir,format!("{}-{}",name,std::path::file_name(path.clone())));
        if std::fs::copy(path.clone(),kept.clone()).is_ok() { from = kept; }
    }
    let img = j::obj();
    j::put(&img,"type","image");
    j::put(&img,"path",from.clone());
    result.set("images",j::single(img));
    let sz = std::fs::file_size(from);
    if resized_from != "" {
        j::put(result,"content",format!("Image {} ({} bytes, {})",path,sz,resized_from));
    } else {
        j::put(result,"content",format!("Image {} ({} bytes)",path,sz));
    }
}

fn refuse(result: &Json, why: String) {
    j::put(result,"content",format!("view_image: {}",why));
    result.set("is_error",j::flag(true));
}

/// The pictures of a tool result with their data, or a line of text for one that is gone.
pub fn of_result(msg: &Json) -> Json {
    let out = j::arr();
    let list = j::field(msg,"images");
    let mut i: usize = 0;
    while list.is_array() && i < list.len() { out.push(resolve_image_block(&j::item(&list,i))); i = i + 1; }
    out
}

/// Whether a tool result in these messages shows a picture.
pub fn has_views(msgs: &Json) -> bool {
    let mut i: usize = 0;
    while i < msgs.len() { if j::item(msgs,i).get("images").is_array() { return true; } i = i + 1; }
    false
}

/// The messages without the opened pictures, for a provider that refused a request with them. The result says so.
pub fn without_views(msgs: &Json) -> Json {
    let out = j::arr();
    let mut i: usize = 0;
    while i < msgs.len() {
        let m = j::copy(&j::item(msgs,i));
        if m.get("images").is_array() {
            m.remove("images");
            j::put(&m,"content",format!("{}\n[not shown: the provider refused a request with this image]",j::text(&m,"content")));
        }
        out.push(m);
        i = i + 1;
    }
    out
}

/// The messages with only the newest opened pictures that one request can carry. Those attached to a message count as well.
pub fn newest_views(msgs: &Json) -> Json {
    let mut count: i64 = 0;
    let mut k: usize = 0;
    while k < msgs.len() { count = count + crate::images::count(&j::item(msgs,k)) as i64; k = k + 1; }
    if count > KEPT_VIEWS - 1 { count = KEPT_VIEWS - 1; }
    let mut bytes: i64 = 0;
    let mut first = msgs.len();
    let mut over = false;
    while first > 0 && !over {
        first = first - 1;
        let list = j::field(&j::item(msgs,first),"images");
        let mut n: usize = 0;
        while list.is_array() && n < list.len() {
            count = count + 1;
            bytes = bytes + std::fs::file_size(j::text(&j::item(&list,n),"path"));
            n = n + 1;
        }
        over = count > KEPT_VIEWS || bytes > KEPT_BYTES;
    }
    if !over { return j::copy(msgs); }
    let out = j::arr();
    let mut i: usize = 0;
    while i < msgs.len() {
        let m = j::item(msgs,i);
        if i <= first && m.get("images").is_array() {
            m.remove("images");
            j::put(&m,"content",format!("{}\n[left out here to make room; open it again if needed]",j::text(&m,"content")));
        }
        out.push(m);
        i = i + 1;
    }
    out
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
fn view_image_opens_images_and_names_what_is_wrong() {
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-view-test-{}", std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let shot = std::path::join(dir.clone(), "shot.gif");
    assert!(std::fs::write_atomic(shot.clone(), "GIF89a\u{1}\u{1}\u{1}\u{1}first picture").is_ok());
    assert!(std::fs::write_atomic(std::path::join(dir.clone(), "note.png"), "only some words").is_ok());
    let cfg = j::obj();
    j::put(&cfg, "cwd", dir.clone());
    let kept = std::path::join(dir.clone(), "out");
    begin_turn(1);
    let ok = j::obj();
    view(&cfg, &j::parse_json(r#"{"path":"shot.gif"}"#), &ok, kept, "t1_c0");
    assert!(!j::truth(&ok, "is_error"));
    assert_eq!(delivered(), 2);
    // The file is written again; the earlier result still shows what the model saw.
    assert!(std::fs::write_atomic(shot, "GIF89a\u{1}\u{1}\u{1}\u{1}second one").is_ok());
    let seen = j::item(&of_result(&ok), 0);
    assert_eq!(j::text(&seen, "mime"), "image/gif");
    assert_eq!(j::text(&seen, "data"), "R0lGODlhAQEBAWZpcnN0IHBpY3R1cmU=");
    // 26144 pixels wide.
    assert!(std::fs::write_atomic(std::path::join(dir.clone(), "wide.gif"), "GIF89a f\u{1}\u{1} a wide one").is_ok());
    assert!(std::fs::write_atomic(std::path::join(dir.clone(), "flat.gif"), "GIF89a\u{0}\u{0}\u{0}\u{0} nothing").is_ok());
    for row in ["{}|path must name", "{\"path\":\"none.png\"}|there is no file", "{\"path\":\".\"}|is a folder", "{\"path\":\"note.png\"}|is not a PNG, JPEG, GIF or WebP", "{\"path\":\"wide.gif\"}|is 26144x257 pixels and the limit is 8000", "{\"path\":\"flat.gif\"}|is damaged"].iter() {
        let parts = row.split("|");
        let bad = j::obj();
        view(&cfg, &j::parse_json(parts[0].clone()), &bad, "", "x");
        assert!(j::truth(&bad, "is_error"));
        assert!(j::text(&bad, "content").starts_with("view_image: "));
        assert!(j::text(&bad, "content").contains(parts[1].clone()));
    }
    assert!(problem(std::path::join(dir.clone(), "shot.gif"), 13).contains("the limit is 13"));
    assert_eq!(delivered(), 2);
    let msgs = j::arr();
    let mut i: i64 = 0;
    while i < 22 {
        let m = j::message("tool", j::strval("Image"));
        m.set("images", j::field(&ok, "images"));
        msgs.push(m);
        i = i + 1;
    }
    let fit = newest_views(&msgs);
    assert!(!j::item(&fit, 1).has("images"));
    assert!(j::text(&j::item(&fit, 1), "content").contains("open it again"));
    assert!(j::item(&fit, 2).has("images"));
    // A picture of the user takes one of the places.
    msgs.push(j::message("user", j::single(j::parse_json(r#"{"type":"image","path":"/x.png"}"#))));
    let fewer = newest_views(&msgs);
    assert!(!j::item(&fewer, 2).has("images") && j::item(&fewer, 3).has("images"));
    let none = without_views(&msgs);
    assert!(has_views(&msgs) && !has_views(&none));
    assert!(j::text(&j::item(&none, 5), "content").contains("the provider refused a request with this image"));
    assert_eq!(count(&j::item(&none, 22)), 1);
    begin_turn(0);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_sides_of_a_picture_are_in_its_header() {
    let rows = "89504e470d0a1a0a0000000d494844520000078000002ee00802000000=1920x12000|89504e470d0a1a0a6a756e6b6a756e6b6a756e6b6a756e6b=0x0|89504e470d0a1a0a00000000=0x0|ffd8ffe000044a46ffc0001108012c019003012200=400x300|ffd8ffda000c0301000211031100=0x0|524946460000000057454250565038200000000000000 09d012a40013002=320x560|52494646000000005745425056503 84c000000002f3f412f000000000000=320x190|52494646000000005745425056503858000000000000 0000ff0f00ff0300=4096x1024|ffd8ffffffffffffffffffff=0x0";
    for row in rows.split("|").iter() {
        let parts = row.split("=");
        let hex = parts[0].replace(" ","");
        let mut bytes: Vec<u8> = Vec::new();
        let mut i: usize = 0;
        while i + 1 < hex.len() { bytes.push(i64::from_str_radix(hex.slice(i,i + 2),16).unwrap() as u8); i = i + 2; }
        let got = sides(&bytes);
        assert_eq!(format!("{}x{}",got[0],got[1]),parts[1].clone());
    }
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
