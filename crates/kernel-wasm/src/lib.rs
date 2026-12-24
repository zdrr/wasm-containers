//! Exports used by `packages/container/src/kernel.ts`. The module imports nothing.
//!
//! Functions return a count, id or 0 on success and a negative WASI errno on failure. Payloads
//! travel through buffers from `alloc`, or come back through `result_ptr`/`result_len`, which stay
//! valid until the next call.

use std::cell::RefCell;

use kernel::Kernel;
use kernel::Outcome;
use kernel::abi::{ABI_VERSION, MESSAGE_LEN, Reply};
use kernel::errno::Errno;
use kernel::pipe::Io;

/// Not an errno: the call would block and should be retried after the next state change.
const PENDING: i32 = i32::MIN;

struct State {
    kernel: Kernel,
    message: Box<[u8; MESSAGE_LEN]>,
    result: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
    static PANIC: RefCell<String> = const { RefCell::new(String::new()) };
}

fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with_borrow_mut(|state| f(state.as_mut().expect("kernel_init was not called")))
}

fn code<T>(result: Result<T, Errno>, ok: impl FnOnce(T) -> i32) -> i32 {
    match result {
        Ok(value) => ok(value),
        Err(errno) => -(errno as i32),
    }
}

/// # Safety
/// `ptr` and `len` must describe memory the host wrote through a buffer from `alloc`.
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    unsafe { std::slice::from_raw_parts(ptr, len) }
}

/// # Safety
/// As for `bytes`.
unsafe fn string<'a>(ptr: *const u8, len: usize) -> Result<&'a str, Errno> {
    std::str::from_utf8(unsafe { bytes(ptr, len) }).map_err(|_| Errno::IlSeq)
}

#[unsafe(no_mangle)]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn kernel_init(fs_quota: u64) {
    // With panic=abort the trap has no message, so keep it where the host can still read it.
    std::panic::set_hook(Box::new(|info| PANIC.set(info.to_string())));
    let message = Box::new([0; MESSAGE_LEN]);
    STATE.set(Some(State { kernel: Kernel::new(fs_quota), message, result: Vec::new() }));
}

#[unsafe(no_mangle)]
pub extern "C" fn panic_ptr() -> *const u8 {
    PANIC.with_borrow(|message| message.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn panic_len() -> usize {
    PANIC.with_borrow(|message| message.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn set_time(now: u64) {
    with(|state| state.kernel.vfs.now = now);
}

/// Returns 0 when out of memory.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buffer: Vec<u8> = Vec::new();
    if buffer.try_reserve_exact(len.max(1)).is_err() {
        return std::ptr::null_mut();
    }
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// # Safety
/// `ptr` must come from `alloc(len)` and not have been freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len.max(1)) });
}

#[unsafe(no_mangle)]
pub extern "C" fn result_ptr() -> *const u8 {
    with(|state| state.result.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn result_len() -> usize {
    with(|state| state.result.len())
}

/// Where the host puts a request before `syscall` and finds the reply afterwards.
#[unsafe(no_mangle)]
pub extern "C" fn message_ptr() -> *mut u8 {
    with(|state| state.message.as_mut_ptr())
}

fn put_reply(state: &mut State, reply: &Reply) -> i32 {
    reply.encode_into(&mut state.message[..]) as i32
}

/// Returns the reply's length, or `PENDING` if the guest has to keep waiting.
#[unsafe(no_mangle)]
pub extern "C" fn syscall(pid: u32, len: usize) -> i32 {
    with(|state| match state.kernel.dispatch(pid, &state.message[..len.min(MESSAGE_LEN)]) {
        Outcome::Done(reply) => put_reply(state, &reply),
        Outcome::Blocked => PENDING,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bind_stdio(parent: u32, fd: u32, child: u32, to: u32) -> i32 {
    with(|state| code(state.kernel.bind_stdio(parent, fd, child, to), |()| 0))
}

/// # Safety
/// See `bytes`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn spawn(name: *const u8, name_len: usize) -> i32 {
    with(|state| {
        let name = unsafe { string(name, name_len) };
        code(name.and_then(|name| state.kernel.spawn(name)), |pid| pid as i32)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn exit(pid: u32) {
    with(|state| state.kernel.exit(pid));
}

/// Lists processes as `pid name\n` lines in the result buffer.
#[unsafe(no_mangle)]
pub extern "C" fn processes() {
    with(|state| {
        let lines: String =
            state.kernel.processes().map(|(pid, name)| format!("{pid} {name}\n")).collect();
        state.result = lines.into_bytes();
    });
}

/// Returns the number of bytes now in the result buffer (0 at end of file) or `PENDING`.
#[unsafe(no_mangle)]
pub extern "C" fn host_read(pid: u32, fd: u32, max: usize) -> i32 {
    with(|state| match state.kernel.host_read(pid, fd, max) {
        Ok(Io::Ready(data)) => {
            state.result = data;
            state.result.len() as i32
        }
        Ok(Io::Pending) => PENDING,
        Err(errno) => -(errno as i32),
    })
}

/// # Safety
/// See `bytes`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn host_write(pid: u32, data: *const u8, len: usize) -> i32 {
    with(|state| match state.kernel.host_write(pid, unsafe { bytes(data, len) }) {
        Ok(Io::Ready(n)) => n as i32,
        Ok(Io::Pending) => PENDING,
        Err(errno) => -(errno as i32),
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_close(pid: u32, fd: u32) {
    with(|state| state.kernel.host_close(pid, fd));
}

/// # Safety
/// See `bytes`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fs_write(
    path: *const u8,
    path_len: usize,
    data: *const u8,
    data_len: usize,
) -> i32 {
    with(|state| {
        let path = unsafe { string(path, path_len) };
        let data = unsafe { bytes(data, data_len) };
        code(path.and_then(|path| state.kernel.vfs.write_file(path, data)), |()| 0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn snapshot() -> i32 {
    with(|state| {
        code(state.kernel.vfs.snapshot(), |data| {
            state.result = data;
            0
        })
    })
}

/// Leaves the contents in the result buffer.
///
/// # Safety
/// See `bytes`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fs_read(path: *const u8, path_len: usize) -> i32 {
    with(|state| {
        let path = unsafe { string(path, path_len) };
        code(path.and_then(|path| state.kernel.vfs.read_file(path)), |data| {
            state.result = data;
            0
        })
    })
}

/// # Safety
/// See `bytes`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fs_mkdir(path: *const u8, path_len: usize) -> i32 {
    with(|state| {
        let path = unsafe { string(path, path_len) };
        code(path.and_then(|path| state.kernel.vfs.mkdir_all(path)), |()| 0)
    })
}
