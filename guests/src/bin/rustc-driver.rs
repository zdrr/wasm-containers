//! Equivalent of the WASI rustc package's shell driver for a shell-less container.
use std::{env, ffi::CString, process};

#[link(wasm_import_module = "wasix_32v1")]
unsafe extern "C" {
    fn proc_spawn3(
        name: *const u8,
        len: usize,
        argv: *const *const i8,
        argc: usize,
        env: usize,
        envc: usize,
        ops: usize,
        op_count: usize,
        dispositions: usize,
        count: usize,
        search: usize,
        path: usize,
        path_len: usize,
        pid: *mut u32,
    ) -> u32;
    fn proc_join(pid: *mut u32, flags: u32, status: *mut u16) -> u32;
}

fn main() {
    let path = "/bin/rustc.wasm";
    let args: Vec<_> = env::args().skip(1).collect();
    let mut command = vec![path.to_string()];
    for (flag, default) in [("--sysroot", "/"), ("--target", "wasm32-wasip1")] {
        if !args.iter().any(|a| a == flag || a.starts_with(&format!("{flag}="))) {
            command.push(format!("{flag}={default}"));
        }
    }
    command.extend(args);
    let strings: Vec<_> = command.iter().map(|a| CString::new(a.as_str()).unwrap()).collect();
    let argv: Vec<_> = strings.iter().map(|s| s.as_ptr()).collect();
    let mut child = [1u32, 0];
    let mut status = [0u16; 3];
    // SAFETY: arguments stay live for the call, both output buffers have the WASIX layout.
    unsafe {
        let err = proc_spawn3(
            path.as_ptr(),
            path.len(),
            argv.as_ptr(),
            argv.len(),
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            &mut child[1],
        );
        assert_eq!(err, 0, "could not launch rustc");
        assert_eq!(proc_join(child.as_mut_ptr(), 0, status.as_mut_ptr()), 0);
    }
    process::exit(if status[0] == 1 { status[1].into() } else { 128 + i32::from(status[2]) });
}
