//! Prints a given number of bytes, to exercise backpressure: `fill 5000000`
use std::io::{self, Write};

fn main() -> io::Result<()> {
    let total: usize = std::env::args().nth(1).and_then(|n| n.parse().ok()).unwrap_or(1 << 20);
    let bytes: Vec<u8> = (0..total).map(|n| (n % 251) as u8).collect();
    io::stdout().lock().write_all(&bytes)
}
