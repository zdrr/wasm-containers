//! Never finishes, to show that a runaway process can be killed.
fn main() {
    println!("spinning");
    let mut n = 0u64;
    loop {
        n = std::hint::black_box(n.wrapping_add(1));
    }
}
