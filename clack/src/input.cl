// Not std::io::read_line: C's stdio keeps stdin locked while it waits, and starting a worker flushes every stream, so no
// worker would start until the client's next message. The descriptor is read directly, eight bytes at a time.
struct Word { bytes: i64 }
extern "C" { #[axiom] fn read(fd: i32, into: &Word, most: usize) -> isize; }

pub struct Input { buf: Vec<u8>, at: usize }

pub fn open() -> Input { Input { buf: Vec::new(), at: 0 } }

// The next line of the client, or None when it has closed its end.
pub fn next_line(input: &mut Input) -> Option<String> {
    while true {
        while input.at < input.buf.len() {
            if input.buf[input.at] == 10 {
                let mut line: Vec<u8> = Vec::new();
                let mut i: usize = 0;
                while i < input.at { line.push(input.buf[i]); i = i + 1; }
                let mut rest: Vec<u8> = Vec::new();
                i = input.at + 1;
                while i < input.buf.len() { rest.push(input.buf[i]); i = i + 1; }
                input.buf = rest;
                input.at = 0;
                return Some(String::from_utf8_lossy(&line).to_string());
            }
            input.at = input.at + 1;
        }
        let word = Word { bytes: 0 };
        let got = unsafe { read(0,&word,8) };
        if got <= 0 { break; }
        let mut i: isize = 0;
        while i < got { input.buf.push(((word.bytes >> (8 * i)) & 255) as u8); i = i + 1; }
    }
    None
}

