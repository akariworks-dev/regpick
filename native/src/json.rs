//! Parse decoded keys before constructing a map. Duplicate keys at any depth
//! invalidate state even if the second spelling uses a Unicode escape.
mod record;
pub(crate) use record::{named, record};

use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use std::fmt;

/// Missing evidence is distinct from an explicit null, including on a
/// read-modify-write round trip.
pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// Use the ECMAScript whitespace set at JS data boundaries.
pub(crate) fn name(text: &str) -> bool {
    !text.is_empty()
        && text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
            == text
}

pub fn unique(bytes: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice::<Unique>(bytes).map(|v| v.0)
}

/// Only Regpick's own subtree is subject to unique-key validation. Avoid
/// materializing unrelated package metadata or imposing our schema on it.
pub fn package_settings(bytes: &[u8]) -> serde_json::Result<Option<Value>> {
    #[derive(Deserialize)]
    struct Package {
        #[serde(default, deserialize_with = "field")]
        regpick: Option<Value>,
    }
    fn field<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
        Unique::deserialize(d).map(|v| Some(v.0))
    }
    if bytes.iter().find(|c| !c.is_ascii_whitespace()) != Some(&b'{') {
        return serde_json::from_slice::<de::IgnoredAny>(bytes).map(|_| None);
    }
    serde_json::from_slice::<Package>(bytes).map(|p| p.regpick)
}

pub(crate) struct Unique(pub(crate) Value);
struct JsonVisitor;

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(JsonVisitor)
    }
}

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Unique;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JSON")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut values: M) -> Result<Unique, M::Error> {
        let mut object = Map::new();
        while let Some(key) = values.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(de::Error::custom("Duplicate JSON property."));
            }
            object.insert(key, values.next_value::<Unique>()?.0);
        }
        Ok(Unique(Value::Object(object)))
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut values: S) -> Result<Unique, S::Error> {
        let mut array = Vec::new();
        while let Some(item) = values.next_element::<Unique>()? {
            array.push(item.0);
        }
        Ok(Unique(Value::Array(array)))
    }

    fn visit_bool<E>(self, value: bool) -> Result<Unique, E> {
        Ok(Unique(value.into()))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Unique, E> {
        Ok(Unique(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Unique, E> {
        Ok(Unique(value.into()))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Unique, E> {
        Ok(Unique(value.into()))
    }

    fn visit_str<E>(self, value: &str) -> Result<Unique, E> {
        Ok(Unique(value.into()))
    }

    fn visit_unit<E>(self) -> Result<Unique, E> {
        Ok(Unique(Value::Null))
    }
}
