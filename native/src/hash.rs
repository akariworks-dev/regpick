pub mod text;
use regpick_policy::Digest;
use sha2::{Digest as _, Sha256};

pub fn digest(bytes: impl AsRef<[u8]>) -> Digest {
    Sha256::digest(bytes).into()
}

pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(digest(bytes))
}

pub fn parse(value: &str) -> Option<Digest> {
    if value.len() != 64 || value.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let mut result = [0; 32];
    hex::decode_to_slice(value, &mut result).ok()?;
    Some(result)
}

use std::io::Write;
pub struct HashSink<'a>(pub &'a mut Sha256);
impl Write for HashSink<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The v1 protocol hashes ECMAScript JSON. Finite numbers can have
/// different exponent thresholds and whitespace-free spellings in Rust.
struct Js;
impl serde_json::ser::Formatter for Js {
    fn write_f64<W: ?Sized + Write>(&mut self, w: &mut W, value: f64) -> std::io::Result<()> {
        w.write_all(ryu_js::Buffer::new().format_finite(value).as_bytes())
    }
    fn write_u64<W: ?Sized + Write>(&mut self, w: &mut W, value: u64) -> std::io::Result<()> {
        self.write_f64(w, value as f64)
    }
    fn write_i64<W: ?Sized + Write>(&mut self, w: &mut W, value: i64) -> std::io::Result<()> {
        self.write_f64(w, value as f64)
    }
}

pub fn json(value: &impl serde::Serialize) -> String {
    hex::encode(json_digest(value))
}

pub fn json_digest(value: &impl serde::Serialize) -> Digest {
    let mut sha = Sha256::new();
    value
        .serialize(&mut serde_json::Serializer::with_formatter(
            HashSink(&mut sha),
            Js,
        ))
        .expect("serializable evidence");
    sha.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_match_ecmascript_evidence() {
        let values = serde_json::json!([-0.0, 1.0, 1e-6, 1e-7, 1e20, 1e21, 9007199254740993_u64]);
        assert_eq!(
            json(&values),
            hash("[0,1,0.000001,1e-7,100000000000000000000,1e+21,9007199254740992]")
        );
    }
}
