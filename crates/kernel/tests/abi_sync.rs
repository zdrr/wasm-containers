//! The wire format is written down twice. This keeps the TypeScript copy honest.

use kernel::abi::{ABI_VERSION, HEADER_LEN, MAX_DATA, Op};

const TS: &str = include_str!("../../../packages/container/src/abi.ts");

fn has_line(line: &str) -> bool {
    TS.lines().any(|candidate| candidate.trim() == line)
}

#[test]
fn typescript_matches() {
    for (name, value) in Op::ALL {
        assert!(has_line(&format!("{name}: {value},")), "abi.ts: expected `{name}: {value},`");
    }
    let ops = TS.split("export const Op = {").nth(1).unwrap().split('}').next().unwrap();
    assert_eq!(ops.matches(':').count(), Op::ALL.len(), "abi.ts has operations Rust lacks");
    for (name, value) in
        [("ABI_VERSION", ABI_VERSION as usize), ("HEADER_LEN", HEADER_LEN), ("MAX_DATA", MAX_DATA)]
    {
        assert!(has_line(&format!("export const {name} = {value};")), "abi.ts: {name}");
    }
}
