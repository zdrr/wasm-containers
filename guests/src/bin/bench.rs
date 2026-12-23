//! Measures what a syscall costs, because every one crosses to the kernel Worker and back.
use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::time::Instant;

fn main() -> io::Result<()> {
    fs::write("/bench", vec![7; 1 << 20])?;
    let mut file = File::open("/bench")?;

    const CALLS: u32 = 20_000;
    let start = Instant::now();
    for _ in 0..CALLS {
        file.stream_position()?;
    }
    println!(
        "syscall round trip: {:.1} us",
        start.elapsed().as_secs_f64() * 1e6 / f64::from(CALLS)
    );

    const ROUNDS: u32 = 200;
    let mut buffer = vec![0; 1 << 20];
    let start = Instant::now();
    for _ in 0..ROUNDS {
        file.rewind()?;
        file.read_exact(&mut buffer)?;
    }
    println!("sequential read: {:.0} MiB/s", f64::from(ROUNDS) / start.elapsed().as_secs_f64());

    let start = Instant::now();
    for n in 0..1000 {
        fs::write(format!("/bench-{n}"), b"small")?;
    }
    println!(
        "create and write a small file: {:.0} us",
        start.elapsed().as_secs_f64() * 1e6 / 1000.0
    );
    Ok(())
}
