//! WASI preview 1 error numbers. The kernel uses them natively so nothing needs translating.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u16)]
pub enum Errno {
    Again = 6,
    BadF = 8,
    Exist = 20,
    FBig = 22,
    IlSeq = 25,
    Inval = 28,
    IsDir = 31,
    MFile = 33,
    NameTooLong = 37,
    NoEnt = 44,
    NoMem = 48,
    NoSpc = 51,
    NoSys = 52,
    NotDir = 54,
    NotEmpty = 55,
    NotSup = 58,
    Pipe = 64,
    SPipe = 70,
    Srch = 71,
    /// The path would leave the directory it was opened relative to.
    NotCapable = 76,
}

pub type Result<T> = std::result::Result<T, Errno>;
