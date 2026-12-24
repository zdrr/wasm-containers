#[derive(serde::Serialize)]
struct Message {
    text: String,
}

fn main() {
    println!("{}", Message { text: "hello serde".into() }.text);
}

#[test]
fn derives_serialize() {
    fn check<T: serde::Serialize>() {}
    check::<Message>();
    assert_eq!(Message { text: "ok".into() }.text, "ok");
}
