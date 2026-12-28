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
