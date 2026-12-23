//! Copies files, or stdin when none are given, to stdout.
use std::{env, fs::File, io};

fn main() -> io::Result<()> {
    let mut paths = env::args().skip(1).peekable();
    if paths.peek().is_none() {
        copy(io::stdin().lock())?;
    }
    for path in paths {
        copy(File::open(path)?)?;
    }
    Ok(())
}

/// Passes input on as it arrives. `io::copy` would hold back text without a newline.
fn copy(mut input: impl io::Read) -> io::Result<()> {
    let mut out = io::stdout().lock();
    let mut buffer = [0; 16 * 1024];
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            return Ok(());
        }
        io::Write::write_all(&mut out, &buffer[..n])?;
        io::Write::flush(&mut out)?;
    }
}
