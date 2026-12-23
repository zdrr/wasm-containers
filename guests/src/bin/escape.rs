//! Calls WASI directly with hostile arguments. Exits 0 only if the container refuses them all.

#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    fn path_open(
        dir: u32,
        lookup: u32,
        path: *const u8,
        len: usize,
        oflags: u32,
        rights: u64,
        inheriting: u64,
        fdflags: u32,
        out: *mut u32,
    ) -> u32;
    fn fd_write(fd: u32, iovs: *const u8, count: usize, out: *mut u32) -> u32;
    fn fd_read(fd: u32, iovs: *const u8, count: usize, out: *mut u32) -> u32;
    fn random_get(buffer: *mut u8, len: usize) -> u32;
    fn args_get(argv: *mut u8, buffer: *mut u8) -> u32;
    fn fd_readdir(fd: u32, buffer: *mut u8, len: usize, cookie: u64, out: *mut u32) -> u32;
    fn sock_send(fd: u32, data: *const u8, count: usize, flags: u32, out: *mut u32) -> u32;
}

const FAULT: u32 = 21;
const NOT_CAPABLE: u32 = 76;

fn main() {
    std::fs::create_dir_all("/jail/sub").unwrap();
    let mut out = 0u32;
    let mut failures = 0;
    let mut check = |what: &str, got: u32, want: &[u32]| {
        let ok = want.contains(&got);
        failures += u32::from(!ok);
        println!("{} {what}: errno {got}", if ok { "refused" } else { "ALLOWED" });
    };

    let mut open = |dir: u32, path: &str| unsafe {
        path_open(dir, 0, path.as_ptr(), path.len(), 0, 2, 2, 0, &mut out)
    };
    assert_eq!(open(3, "jail"), 0);
    let jail = 4;
    check("open ../ from /", open(3, "../etc/name"), &[NOT_CAPABLE]);
    check("open ../ from a subdirectory", open(jail, "../etc/name"), &[NOT_CAPABLE]);
    check("open sub/../../", open(jail, "sub/../../etc/name"), &[NOT_CAPABLE]);
    check("open an absolute path", open(3, "/etc/name"), &[NOT_CAPABLE]);
    check("open relative to stdin", open(0, "etc/name"), &[54]);
    check("open relative to a closed fd", open(999, "etc/name"), &[8]);
    check(
        "open with invalid utf-8",
        unsafe { path_open(3, 0, [0xff_u8, 0xfe].as_ptr(), 2, 0, 2, 2, 0, &mut out) },
        &[25],
    );

    // Pointers outside linear memory must be reported, not crash the host or read past the end.
    let far = usize::MAX - 3;
    let iov = [far as u32, 1024u32];
    let wild = [16u32, u32::MAX];
    unsafe {
        check("write from a wild iovec list", fd_write(1, far as _, 1, &mut out), &[FAULT]);
        check("write a wild buffer", fd_write(1, iov.as_ptr().cast(), 1, &mut out), &[FAULT]);
        check("write a wild length", fd_write(1, wild.as_ptr().cast(), 1, &mut out), &[FAULT]);
        check(
            "write 4 billion iovecs",
            fd_write(1, wild.as_ptr().cast(), usize::MAX, &mut out),
            &[28],
        );
        check(
            "read into a wild buffer",
            fd_read(3, iov.as_ptr().cast(), 1, &mut out),
            &[FAULT, 31],
        );
        check("random into a wild buffer", random_get(far as _, 1 << 20), &[FAULT]);
        check("args into a wild buffer", args_get(far as _, far as _), &[FAULT]);
        check("readdir into a wild buffer", fd_readdir(3, far as _, 4096, 0, &mut out), &[FAULT]);
        check(
            "write the result out of bounds",
            fd_write(1, iov.as_ptr().cast(), 0, far as _),
            &[FAULT],
        );
        check("use a socket", sock_send(3, iov.as_ptr().cast(), 1, 0, &mut out), &[58]);
    }
    std::process::exit(failures.min(100) as i32);
}
