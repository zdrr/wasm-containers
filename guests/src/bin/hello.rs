//! Greets whoever is named in a file: `hello /etc/name`
use std::{env, fs, io};

fn main() -> io::Result<()> {
    let name = match env::args().nth(1) {
        Some(path) => fs::read_to_string(path)?,
        None => "world".into(),
    };
    println!("hello {}", name.trim_end());
    Ok(())
}
