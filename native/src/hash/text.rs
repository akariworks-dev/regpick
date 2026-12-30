//! Fingerprint UTF-8 originals without retaining their contents. An
//! incomplete code point can leave at most three bytes for the next read.
use crate::error::Result;
use regpick_policy::Digest;
use sha2::{Digest as _, Sha256};
use std::io::{ErrorKind, Read};

pub struct Text {
    pub digest: Digest,
    pub utf8: bool,
    /// None once the caller's byte limit is exceeded. Continue hashing
    /// every byte so a late edit cannot masquerade as an oversized file.
    pub bytes: Option<Vec<u8>>,
}

pub fn inspect(mut source: impl Read, limit: usize) -> Result<Text> {
    let mut bytes = Some(Vec::new());
    let mut sha = Sha256::new();
    let mut buffer = [0; 32 * 1024];
    let mut carried = 0;
    let mut utf8 = true;
    loop {
        crate::runtime::check()?;
        let n = match source.read(&mut buffer[carried..]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        let end = carried + n;
        let next = &buffer[carried..end];
        sha.update(next);
        if let Some(retained) = &mut bytes {
            if n > limit - retained.len() {
                bytes = None;
            } else {
                retained.extend_from_slice(next);
            }
        }
        carried = 0;
        if utf8 && let Err(error) = str::from_utf8(&buffer[..end]) {
            if error.error_len().is_some() {
                // Checksum mismatches take precedence over a decoding error.
                utf8 = false;
            } else {
                carried = end - error.valid_up_to();
                buffer.copy_within(error.valid_up_to()..end, 0);
            }
        }
    }
    Ok(Text {
        digest: sha.finalize().into(),
        utf8: utf8 && carried == 0,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn short_reads_keep_incomplete_characters_and_hash_each_byte_once() {
        for text in [
            &b""[..],
            "Aß🦀ł漢B".as_bytes(),
            b"ok\xc0\xaf",
            b"\xf4\x90\x80\x80",
            b"\xed\xa0\x80",
            b"\xf0\x9f\x8d",
            b"\xc2",
            b"\xe2\x82\xac\x80",
            b"\xf0\x9f\x8d\x8e\x00a",
        ] {
            for at in 0..=text.len() {
                let (left, right) = text.split_at(at);
                for limit in 0..=text.len() + 1 {
                    let result = inspect(left.chain(right), limit).unwrap();
                    assert_eq!(result.digest, crate::hash::digest(text));
                    assert_eq!(result.utf8, str::from_utf8(text).is_ok());
                    assert_eq!(
                        result.bytes.as_deref(),
                        (text.len() <= limit).then_some(text)
                    );
                }
            }
        }
    }
}
