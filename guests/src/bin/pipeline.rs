//! Exercise runtime_proc using only child handles and explicit pipe bindings.
use std::time::Duration;

#[link(wasm_import_module = "runtime_proc")]
unsafe extern "C" {
    fn pipe(out: *mut u32) -> i32;
    fn spawn(desc: *const u8, len: usize) -> i32;
    fn wait(pid: i32, status: *mut i32) -> i32;
    fn kill(pid: i32, signal: i32) -> i32;
    #[link_name = "read"]
    fn runtime_read(fd: u32, buf: *mut u8, len: usize) -> i32;
    fn fd_kind(fd: u32) -> i32;
    fn parent_process_id() -> i32;
}
#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    fn fd_close(fd: u32) -> u32;
    fn poll_oneoff(input: *const u64, output: *mut u64, count: u32, n: *mut u32) -> u32;
}

fn start(name: &str, input: u32, output: u32) -> i32 {
    let desc = format!(
        r#"{{"executable":"/bin/{name}","argv":["{name}"],"env":{{}},"fds":[{{"child":0,"parent":{input}}},{{"child":1,"parent":{output}}},{{"child":2,"parent":2}}]}}"#
    );
    let id = unsafe { spawn(desc.as_ptr(), desc.len()) };
    assert!(id > 0, "spawn returned {id}");
    id
}

fn status(id: i32) -> [i32; 2] {
    let mut result = [0; 2];
    loop {
        match unsafe { wait(id, result.as_mut_ptr()) } {
            0 => return result,
            -6 => std::thread::sleep(Duration::from_millis(2)),
            other => panic!("wait returned {other}"),
        }
    }
}

fn main() {
    let mut ends = [0; 2];
    unsafe {
        assert_eq!(pipe(ends.as_mut_ptr()), 0);
        assert!(spawn(u32::MAX as *const u8, 12) < 0);
        assert!(kill(parent_process_id(), 9) < 0);
    }
    let [read, write] = ends;
    unsafe {
        let mut byte = 0u8;
        assert_eq!(fd_kind(ends[0]), 1);
        assert_eq!(runtime_read(ends[0], &mut byte, 1), -6);
    }
    let producer = start("hello", 0, write);
    unsafe {
        assert_eq!(fd_close(write), 0);
        let subscription = [123u64, 1, read as u64, 0, 0, 0];
        let mut event = [0u64; 4];
        let mut count = 0;
        assert_eq!(poll_oneoff(subscription.as_ptr(), event.as_mut_ptr(), 1, &mut count), 0);
        assert_eq!((count, event[0], event[1], event[2]), (1, 123, 1 << 16, 12));
    }
    let consumer = start("cat", read, 1);
    unsafe {
        assert_eq!(fd_close(read), 0);
    }
    assert_eq!(status(producer), [0, 0]);
    assert_eq!(status(consumer), [0, 0]);
    let spin = start("spin", 0, 2);
    unsafe {
        assert_eq!(kill(spin, 9), 0);
    }
    assert_eq!(status(spin), [1, 9]);
}
