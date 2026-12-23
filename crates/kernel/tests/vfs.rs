use kernel::errno::Errno;
use kernel::vfs::{OpenOptions, ROOT, Vfs};

const MIB: u64 = 1 << 20;

fn vfs() -> Vfs {
    Vfs::new(MIB)
}

fn names(vfs: &Vfs) -> Vec<String> {
    vfs.read_dir(ROOT, 0).unwrap().map(|entry| entry.name).collect()
}

#[test]
fn whole_files_round_trip_and_create_parents() {
    let mut vfs = vfs();
    vfs.write_file("/a/b/c.txt", b"hello").unwrap();
    assert_eq!(vfs.read_file("/a/b/c.txt").unwrap(), b"hello");
    vfs.write_file("a/b/c.txt", b"hi").unwrap();
    assert_eq!(vfs.read_file("a/b/c.txt").unwrap(), b"hi");
    assert_eq!(vfs.read_file("/"), Err(Errno::IsDir));
    assert_eq!(vfs.write_file("/", b""), Err(Errno::IsDir));
}

#[test]
fn paths_cannot_leave_their_base_directory() {
    let mut vfs = vfs();
    vfs.write_file("/secret", b"x").unwrap();
    let dir = vfs.mkdir(ROOT, "jail").unwrap();
    vfs.mkdir(dir, "sub").unwrap();
    for path in ["../secret", "sub/../../secret", "./../secret", "/secret", ".."] {
        assert_eq!(vfs.stat_path(dir, path).unwrap_err(), Errno::NotCapable, "{path}");
    }
    assert_eq!(vfs.stat_path(ROOT, "../secret").unwrap_err(), Errno::NotCapable);
    assert!(vfs.stat_path(ROOT, "jail/../secret").is_ok());
}

#[test]
fn quota_covers_sparse_writes_and_is_returned() {
    let mut vfs = vfs();
    let baseline = vfs.used();
    let options = OpenOptions { create: true, ..OpenOptions::default() };
    let (ino, _) = vfs.open(ROOT, "big", options).unwrap();
    assert_eq!(vfs.write_at(ino, 1 << 60, b"x").unwrap_err(), Errno::NoSpc);
    assert_eq!(vfs.write_at(ino, u64::MAX, b"x").unwrap_err(), Errno::FBig);
    assert_eq!(vfs.set_len(ino, MIB).unwrap_err(), Errno::NoSpc);
    vfs.set_len(ino, MIB / 2).unwrap();
    vfs.release(ino);
    vfs.unlink(ROOT, "big").unwrap();
    assert_eq!(vfs.used(), baseline);
}

#[test]
fn empty_files_count_towards_the_quota() {
    let mut vfs = vfs();
    let error = (0..).find_map(|n| vfs.write_file(&format!("f{n}"), b"").err()).unwrap();
    assert_eq!(error, Errno::NoSpc);
}

#[test]
fn open_files_survive_unlink() {
    let mut vfs = vfs();
    vfs.write_file("f", b"data").unwrap();
    let used = vfs.used();
    let (ino, _) = vfs.open(ROOT, "f", OpenOptions::default()).unwrap();
    vfs.unlink(ROOT, "f").unwrap();
    assert_eq!(vfs.read_at(ino, 0, 10).unwrap(), b"data");
    assert_eq!(vfs.used(), used);
    vfs.release(ino);
    assert!(vfs.used() < used);
}

#[test]
fn rename_follows_posix() {
    let mut vfs = vfs();
    vfs.write_file("file", b"1").unwrap();
    vfs.write_file("other", b"2").unwrap();
    vfs.mkdir_all("dir/sub").unwrap();
    vfs.mkdir_all("empty").unwrap();
    assert_eq!(vfs.rename(ROOT, "dir", ROOT, "dir/sub/x"), Err(Errno::Inval));
    assert_eq!(vfs.rename(ROOT, "file", ROOT, "dir"), Err(Errno::IsDir));
    assert_eq!(vfs.rename(ROOT, "dir", ROOT, "file"), Err(Errno::NotDir));
    assert_eq!(vfs.rename(ROOT, "empty", ROOT, "dir"), Err(Errno::NotEmpty));
    vfs.rename(ROOT, "file", ROOT, "file").unwrap();
    vfs.rename(ROOT, "file", ROOT, "other").unwrap();
    assert_eq!(vfs.read_file("other").unwrap(), b"1");
    vfs.rename(ROOT, "dir", ROOT, "empty").unwrap();
    assert!(vfs.stat_path(ROOT, "empty/sub").is_ok());
    assert_eq!(names(&vfs), ["other", "empty"]);
}

#[test]
fn directory_listing_survives_removals() {
    let mut vfs = vfs();
    for n in 0..10 {
        vfs.write_file(&format!("f{n}"), b"").unwrap();
    }
    let cookie = vfs.read_dir(ROOT, 0).unwrap().nth(4).unwrap().cookie;
    for n in 0..5 {
        vfs.unlink(ROOT, &format!("f{n}")).unwrap();
    }
    let rest: Vec<_> = vfs.read_dir(ROOT, cookie).unwrap().map(|entry| entry.name).collect();
    assert_eq!(rest, ["f5", "f6", "f7", "f8", "f9"]);
}

#[test]
fn removed_directories_accept_no_new_files() {
    let mut vfs = vfs();
    vfs.mkdir(ROOT, "d").unwrap();
    let (dir, _) = vfs.open(ROOT, "d", OpenOptions::default()).unwrap();
    vfs.rmdir(ROOT, "d").unwrap();
    assert_eq!(vfs.mkdir(dir, "x"), Err(Errno::NoEnt));
    vfs.write_file("f", b"").unwrap();
    assert_eq!(vfs.rename(ROOT, "f", dir, "f"), Err(Errno::NoEnt));
}

#[test]
fn open_flags() {
    let mut vfs = vfs();
    vfs.write_file("f", b"data").unwrap();
    let mut open = |path, options| vfs.open(ROOT, path, options).map(|_| ());
    let create = OpenOptions { create: true, ..OpenOptions::default() };
    let none = OpenOptions::default();
    assert_eq!(open("f", OpenOptions { exclusive: true, ..create }), Err(Errno::Exist));
    assert_eq!(open("f", OpenOptions { directory: true, ..none }), Err(Errno::NotDir));
    assert_eq!(open("f/", none), Err(Errno::NotDir));
    assert_eq!(open("f/x", create), Err(Errno::NotDir));
    assert_eq!(open("missing", none), Err(Errno::NoEnt));
    assert_eq!(open("", none), Err(Errno::NoEnt));
    assert_eq!(open(&"n".repeat(256), create), Err(Errno::NameTooLong));
}
