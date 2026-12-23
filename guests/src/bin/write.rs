//! Writes its arguments to a file: `write /tmp/note some text`
use std::{env, fs, io, path::Path};

fn main() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let path = args.next().ok_or_else(|| io::Error::other("usage: write <path> [text...]"))?;
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, args.collect::<Vec<_>>().join(" ") + "\n")
}
