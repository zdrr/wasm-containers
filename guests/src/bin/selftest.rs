//! Drives the ordinary Rust standard library against the container and checks the results.
use std::fs::{self, File, FileTimes, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::time::{Duration, Instant, SystemTime};

fn main() -> io::Result<()> {
    files()?;
    directories()?;
    time_and_random()?;
    println!("selftest ok");
    Ok(())
}

fn files() -> io::Result<()> {
    fs::create_dir_all("/t/files")?;
    let path = "/t/files/a.bin";
    // Larger than one syscall can carry, so it has to be split and reassembled.
    let big: Vec<u8> = (0..300_000u32).flat_map(|n| n.to_le_bytes()).collect();
    fs::write(path, &big)?;
    assert_eq!(fs::read(path)?, big);

    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    file.seek(SeekFrom::End(-4))?;
    let mut last = [0; 4];
    file.read_exact(&mut last)?;
    assert_eq!(last, 299_999u32.to_le_bytes());
    file.set_len(8)?;
    file.rewind()?;
    file.write_all(b"HELLO")?;
    file.sync_all()?;
    assert_eq!(&fs::read(path)?[..5], b"HELLO");
    assert_eq!(file.metadata()?.len(), 8);

    OpenOptions::new().append(true).open(path)?.write_all(b"!!")?;
    assert_eq!(fs::metadata(path)?.len(), 10);
    assert_eq!(File::create_new(path).unwrap_err().kind(), ErrorKind::AlreadyExists);
    assert_eq!(File::open("/t/none").unwrap_err().kind(), ErrorKind::NotFound);

    let stamp = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    file.set_times(FileTimes::new().set_modified(stamp))?;
    assert_eq!(fs::metadata(path)?.modified()?, stamp);

    fs::rename(path, "/t/files/b.bin")?;
    fs::copy("/t/files/b.bin", "/t/files/c.bin")?;
    fs::remove_file("/t/files/b.bin")?;
    assert_eq!(fs::metadata("/t/files/c.bin")?.len(), 10);
    Ok(())
}

fn directories() -> io::Result<()> {
    // Enough entries to need several readdir calls, and nested so removal has to recurse.
    for n in 0..500 {
        fs::create_dir_all(format!("/t/tree/dir-{n}"))?;
        fs::write(format!("/t/tree/dir-{n}/a-rather-long-file-name-{n}.txt"), n.to_string())?;
    }
    assert_eq!(fs::read_dir("/t/tree")?.count(), 500);
    // std has no ErrorKind for this one on WASI, so compare the raw ENOTEMPTY.
    assert_eq!(fs::remove_dir("/t/tree").unwrap_err().raw_os_error(), Some(55));
    fs::remove_dir_all("/t")?;
    assert!(!fs::exists("/t")?);
    Ok(())
}

fn time_and_random() -> io::Result<()> {
    let start = Instant::now();
    std::thread::sleep(Duration::from_millis(50));
    let slept = start.elapsed();
    assert!(slept >= Duration::from_millis(49) && slept < Duration::from_secs(5), "{slept:?}");
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap();
    assert!(now > Duration::from_secs(1_700_000_000));
    // HashMap seeds itself from random_get.
    let map: std::collections::HashMap<_, _> = (0..100).map(|n| (n, n * n)).collect();
    assert_eq!(map[&9], 81);
    Ok(())
}
