//! npm cache envelopes contain hex(sha256(name + LF + payload)) + LF + payload.
//! Only expose bytes to callers after checking the whole entry.
use super::{Cache, Kind, invalid};
use crate::atomic;
use crate::error::Result;
use crate::hash;
use crate::paths::{file_hash, metadata, open_regular};
use regpick_policy::{Digest, same};
use sha2::{Digest as _, Sha256};
use std::fs::File;
use std::io::{self, Read, Write};

fn checksum(name: &str) -> Sha256 {
    Sha256::new().chain_update(name).chain_update(b"\n")
}

struct Payload {
    file: File,
    expected: Digest,
    actual: Sha256,
}

impl Read for Payload {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        self.actual.update(&buf[..n]);
        Ok(n)
    }
}

impl Payload {
    fn verified(self) -> bool {
        same(&self.expected, &self.actual.finalize().into())
    }
}

impl Cache {
    fn open(&self, kind: Kind, key: &str) -> Result<Option<Payload>> {
        let Some(dir) = self.directory(false)? else {
            return Ok(None);
        };
        let name = kind.name(key);
        let path = dir.join(&name);
        if !metadata(&path)?.is_some_and(|m| m.is_file()) {
            return Ok(None);
        }
        let mut file = open_regular(&path)?;
        let mut header = [0; 65];
        match file.read_exact(&mut header) {
            Ok(()) if header[64] == b'\n' => {}
            Err(e) if e.kind() != io::ErrorKind::UnexpectedEof => return Err(e.into()),
            _ => return Ok(None),
        }
        let Some(expected) = str::from_utf8(&header[..64]).ok().and_then(hash::parse) else {
            return Ok(None);
        };
        Ok(Some(Payload {
            file,
            expected,
            actual: checksum(&name),
        }))
    }

    pub fn read(&self, kind: Kind, key: &str) -> Result<Option<String>> {
        let Some(mut entry) = self.open(kind, key)? else {
            return Ok(None);
        };
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes)?;
        if !entry.verified() {
            return Ok(None);
        }
        Ok(String::from_utf8(bytes).ok())
    }

    pub fn base(&self, key: &str, limit: usize) -> Result<Option<hash::text::Text>> {
        let Some(expected) = hash::parse(key) else {
            return Ok(None);
        };
        let Some(mut entry) = self.open(Kind::Base, key)? else {
            return Ok(None);
        };
        let text = hash::text::inspect(&mut entry, limit)?;
        Ok((entry.verified() && text.utf8 && same(&text.digest, &expected)).then_some(text))
    }

    pub fn write(&self, kind: Kind, key: &str, payload: &str) -> Result<()> {
        let dir = self.directory(true)?.ok_or_else(invalid)?;
        let name = kind.name(key);
        let file = dir.join(&name);
        let digest = checksum(&name).chain_update(payload).finalize();
        atomic::publish_from(
            &file,
            |staged| {
                let header = format!("{}\n", hex::encode(digest));
                staged.write_all(header.as_bytes())?;
                staged.write_all(payload.as_bytes())?;
                Ok(Sha256::new()
                    .chain_update(header)
                    .chain_update(payload)
                    .finalize()
                    .into())
            },
            file_hash(&file)?,
            Some(0o600),
            || {
                if self.directory(false)?.as_ref() != Some(&dir) {
                    return Err(invalid());
                }
                Ok(())
            },
            || Ok(()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::hash;
    use std::fs;

    #[test]
    fn short_corrupt_and_misplaced_payloads_are_cache_misses() {
        let home = tempfile::tempdir().unwrap();
        let cache = Cache {
            home: crate::paths::canonical(home.path()).unwrap(),
            namespace: "test".into(),
        };
        let text = "a".repeat(32 * 1024 - 1) + "🦀";
        let key = hash(&text);
        cache.write(Kind::Base, &key, &text).unwrap();
        let file = cache
            .directory(false)
            .unwrap()
            .unwrap()
            .join(Kind::Base.name(&key));
        let stored = fs::read(&file).unwrap();
        let expected = hash(format!("{}\n{text}", Kind::Base.name(&key)));
        assert_eq!(stored, format!("{expected}\n{text}").as_bytes());
        assert_eq!(cache.read(Kind::Base, &key).unwrap().as_ref(), Some(&text));
        let full = cache.base(&key, text.len()).unwrap().unwrap();
        assert_eq!(full.bytes.as_deref(), Some(text.as_bytes()));
        assert!(cache.base(&key, 0).unwrap().unwrap().bytes.is_none());
        for len in [0, 1, 63, 64, 65, stored.len() - 1] {
            fs::write(&file, &stored[..len]).unwrap();
            assert!(cache.read(Kind::Base, &key).unwrap().is_none());
            assert!(cache.base(&key, 0).unwrap().is_none());
        }
        for at in [0, 64, 65, stored.len() - 1] {
            let mut damaged = stored.clone();
            damaged[at] ^= 0x40;
            fs::write(&file, damaged).unwrap();
            assert!(cache.read(Kind::Base, &key).unwrap().is_none());
            assert!(cache.base(&key, 0).unwrap().is_none());
        }
        cache.write(Kind::Base, &key, "different").unwrap();
        assert!(cache.base(&key, 0).unwrap().is_none());
        cache.write(Kind::Http, &key, &text).unwrap();
        assert!(cache.base(&key, 0).unwrap().is_none());
        let invalid = b"\xe2\x82";
        let key = hash(invalid);
        let name = Kind::Base.name(&key);
        let tag = hash([name.as_bytes(), b"\n", invalid].concat());
        fs::write(
            file.with_file_name(name),
            [tag.as_bytes(), b"\n", invalid].concat(),
        )
        .unwrap();
        assert!(cache.base(&key, 0).unwrap().is_none());
        assert!(cache.read(Kind::Base, &key).unwrap().is_none());
    }
}
