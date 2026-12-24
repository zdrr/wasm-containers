use kernel::abi::{Op, Reply, Request};
use kernel::errno::Errno;
use kernel::pipe::{Io, PIPE_CAPACITY};
use kernel::{Kernel, MAX_PROCESSES, Outcome};

const READ: u64 = 1 << 1;
const WRITE: u64 = 1 << 6;
const CREAT: u64 = 1;

fn kernel() -> Kernel {
    Kernel::new(1 << 24)
}

fn call(kernel: &mut Kernel, pid: u32, op: Op, args: &[u64], data: &[u8]) -> Outcome {
    kernel.syscall(pid, &Request::encode(op, args, data))
}

fn done(kernel: &mut Kernel, pid: u32, op: Op, args: &[u64], data: &[u8]) -> Reply {
    match call(kernel, pid, op, args, data) {
        Outcome::Done(reply) => reply,
        Outcome::Blocked => panic!("{op:?} blocked"),
    }
}

fn errno(reply: &Reply) -> u32 {
    reply.errno
}

#[test]
fn stdout_reaches_the_host_and_ends_with_the_process() {
    let mut k = kernel();
    let pid = k.spawn("hello").unwrap();
    assert_eq!(done(&mut k, pid, Op::FdWrite, &[1], b"hello world\n").vals[0], 12);
    assert_eq!(k.host_read(pid, 1, 100), Ok(Io::Ready(b"hello world\n".to_vec())));
    assert_eq!(k.host_read(pid, 1, 100), Ok(Io::Pending));
    k.exit(pid);
    assert_eq!(k.host_read(pid, 1, 100), Ok(Io::Ready(vec![])));
    assert_eq!(k.host_read(pid, 2, 100), Ok(Io::Ready(vec![])));
    assert_eq!(k.open_pipes(), 0);
}

#[test]
fn output_written_before_exit_can_still_be_read() {
    let mut k = kernel();
    let pid = k.spawn("p").unwrap();
    done(&mut k, pid, Op::FdWrite, &[1], b"late");
    k.exit(pid);
    assert_eq!(k.host_read(pid, 1, 2), Ok(Io::Ready(b"la".to_vec())));
    assert_eq!(k.host_read(pid, 1, 9), Ok(Io::Ready(b"te".to_vec())));
    assert_eq!(k.host_read(pid, 1, 9), Ok(Io::Ready(vec![])));
}

#[test]
fn reading_empty_stdin_blocks_until_the_host_writes_or_closes() {
    let mut k = kernel();
    let pid = k.spawn("cat").unwrap();
    assert_eq!(call(&mut k, pid, Op::FdRead, &[0, 100], b""), Outcome::Blocked);
    assert_eq!(k.next_completion(), None);
    k.host_write(pid, b"hi").unwrap();
    assert_eq!(k.next_completion(), Some((pid, Reply::data(b"hi".to_vec()))));
    assert_eq!(k.next_completion(), None);

    assert_eq!(call(&mut k, pid, Op::FdRead, &[0, 100], b""), Outcome::Blocked);
    k.host_close(pid, 0);
    assert_eq!(k.next_completion(), Some((pid, Reply::default())));
}

#[test]
fn writing_to_a_full_pipe_blocks_until_it_is_drained() {
    let mut k = kernel();
    let pid = k.spawn("yes").unwrap();
    let chunk = vec![b'y'; PIPE_CAPACITY];
    assert_eq!(done(&mut k, pid, Op::FdWrite, &[1], &chunk).vals[0], PIPE_CAPACITY as u64);
    assert_eq!(call(&mut k, pid, Op::FdWrite, &[1], b"more"), Outcome::Blocked);
    k.host_read(pid, 1, 10).unwrap();
    assert_eq!(k.next_completion(), Some((pid, Reply::val(4))));
    k.host_close(pid, 1);
    assert_eq!(errno(&done(&mut k, pid, Op::FdWrite, &[1], b"x")), Errno::Pipe as u32);
}

#[test]
fn killing_a_blocked_process_forgets_its_request() {
    let mut k = kernel();
    let pid = k.spawn("cat").unwrap();
    assert_eq!(call(&mut k, pid, Op::FdRead, &[0, 1], b""), Outcome::Blocked);
    k.exit(pid);
    assert_eq!(k.next_completion(), None);
    assert_eq!(k.processes().count(), 0);
}

#[test]
fn processes_share_files_but_not_descriptors() {
    let mut k = kernel();
    k.vfs.mkdir_all("/tmp").unwrap();
    let (a, b) = (k.spawn("a").unwrap(), k.spawn("b").unwrap());
    let fd = done(&mut k, a, Op::PathOpen, &[3, CREAT, WRITE, 0], b"tmp/x").vals[0];
    assert_eq!(fd, 4);
    done(&mut k, a, Op::FdWrite, &[fd], b"shared");
    assert_eq!(errno(&done(&mut k, b, Op::FdRead, &[fd, 10], b"")), Errno::BadF as u32);
    let fd = done(&mut k, b, Op::PathOpen, &[3, 0, READ, 0], b"tmp/x").vals[0];
    assert_eq!(done(&mut k, b, Op::FdRead, &[fd, 10], b"").data, b"shared");
}

#[test]
fn descriptors_enforce_how_they_were_opened() {
    let mut k = kernel();
    k.vfs.write_file("/f", b"abc").unwrap();
    let pid = k.spawn("p").unwrap();
    let ro = done(&mut k, pid, Op::PathOpen, &[3, 0, READ, 0], b"f").vals[0];
    let wo = done(&mut k, pid, Op::PathOpen, &[3, 0, WRITE, 1], b"f").vals[0];
    assert_eq!(errno(&done(&mut k, pid, Op::FdWrite, &[ro], b"x")), Errno::BadF as u32);
    assert_eq!(errno(&done(&mut k, pid, Op::FdRead, &[wo, 1], b"")), Errno::BadF as u32);
    done(&mut k, pid, Op::FdWrite, &[wo], b"def");
    assert_eq!(k.vfs.read_file("/f").unwrap(), b"abcdef");
    // Seeking before the start fails; stdin can't be written, stdout can't be read.
    let back = (-1i64) as u64;
    assert_eq!(errno(&done(&mut k, pid, Op::FdSeek, &[ro, back, 0], b"")), Errno::Inval as u32);
    assert_eq!(errno(&done(&mut k, pid, Op::FdWrite, &[0], b"x")), Errno::BadF as u32);
    assert_eq!(errno(&done(&mut k, pid, Op::FdRead, &[1, 1], b"")), Errno::BadF as u32);
}

#[test]
fn child_pipe_readiness_and_eof() {
    let mut k = kernel();
    let parent = k.spawn("parent").unwrap();
    let child = k.spawn("child").unwrap();
    let pair = done(&mut k, parent, Op::Pipe, &[], b"").vals[0];
    let (read, write) = (pair & 0xffffffff, pair >> 32);
    assert_eq!(k.bind_stdio(parent, write as u32, child, 3), Err(Errno::BadF));
    k.bind_stdio(parent, write as u32, child, 1).unwrap();
    done(&mut k, parent, Op::FdClose, &[write], b"");
    assert_eq!(done(&mut k, parent, Op::Poll, &[read, 1], b""), Reply::val(0));
    done(&mut k, child, Op::FdWrite, &[1], b"abc");
    assert_eq!(done(&mut k, parent, Op::Poll, &[read, 1], b""), Reply::val(3));
    k.exit(child);
    assert_eq!(done(&mut k, parent, Op::FdRead, &[read, 9], b"").data, b"abc");
    assert_eq!(done(&mut k, parent, Op::Poll, &[read, 1], b""), Reply::val(1 << 32));
    k.exit(parent);
    for pid in [child, parent] {
        k.host_close(pid, 1);
        k.host_close(pid, 2);
    }
    assert_eq!(k.open_pipes(), 0);
}

#[test]
fn hostile_requests_get_errors() {
    let mut k = kernel();
    let pid = k.spawn("evil").unwrap();
    let max = u64::MAX;
    for &(_, op) in Op::ALL {
        let op = Op::from_u32(op).unwrap();
        // Descriptor numbers must not be truncated to 32 bits: 2^32 + 1 is not stdout.
        for args in [[max; 6], [(1 << 32) + 1, 0, 0, 0, 0, 0]] {
            let reply = done(&mut k, pid, op, &args, &[0xff; 8]);
            assert_ne!(errno(&reply), 0, "{op:?} {args:?}");
        }
    }
    assert_eq!(k.syscall(pid, &[]), Outcome::Done(Reply::err(Errno::Inval)));
    let mut lying = Request::encode(Op::FdWrite, &[1], b"abc");
    lying[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(k.syscall(pid, &lying), Outcome::Done(Reply::err(Errno::Inval)));
    lying[0..4].copy_from_slice(&999u32.to_le_bytes());
    lying[4..8].copy_from_slice(&0u32.to_le_bytes());
    assert_eq!(k.syscall(pid, &lying), Outcome::Done(Reply::err(Errno::NoSys)));
}

#[test]
fn limits_apply() {
    let mut k = kernel();
    let first = k.spawn("p").unwrap();
    for _ in 1..MAX_PROCESSES {
        k.spawn("p").unwrap();
    }
    assert_eq!(k.spawn("p"), Err(Errno::Again));
    k.exit(first);
    let pid = k.spawn("p").unwrap();
    let error = (0..2000)
        .map(|_| done(&mut k, pid, Op::PathOpen, &[3, 0, READ, 0], b"."))
        .find(|reply| reply.errno != 0);
    assert_eq!(error, Some(Reply::err(Errno::MFile)));
}

#[test]
fn renumber_replaces_the_target() {
    let mut k = kernel();
    k.vfs.write_file("/f", b"abc").unwrap();
    let pid = k.spawn("p").unwrap();
    let fd = done(&mut k, pid, Op::PathOpen, &[3, 0, READ, 0], b"f").vals[0];
    assert_eq!(errno(&done(&mut k, pid, Op::FdRenumber, &[fd, 0], b"")), 0);
    assert_eq!(done(&mut k, pid, Op::FdRead, &[0, 9], b"").data, b"abc");
    assert_eq!(k.host_write(pid, b"x"), Err(Errno::Pipe));
}
