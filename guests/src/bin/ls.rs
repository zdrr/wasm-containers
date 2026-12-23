//! Lists a directory, `/` by default.
use std::{env, fs, io};

fn main() -> io::Result<()> {
    let path = env::args().nth(1).unwrap_or_else(|| "/".into());
    let mut entries = fs::read_dir(path)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let meta = entry.metadata()?;
        let slash = if meta.is_dir() { "/" } else { "" };
        println!("{:>9}  {}{slash}", meta.len(), entry.file_name().to_string_lossy());
    }
    Ok(())
}
