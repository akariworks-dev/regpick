//! JSON input records have named fields. Serde's default struct visitor
//! also accepts arrays in field order, even [] for a record with defaults.
use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer};
use std::fmt;
use std::marker::PhantomData;

pub(crate) fn named<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> {
    struct Record<T>(PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for Record<T> {
        type Value = T;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a JSON object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }

    d.deserialize_map(Record(PhantomData))
}

// Give Serde a private copy of the field declarations for decoding. A
// single definition keeps all defaults and field names in sync. Forward
// the map directly to preserve duplicate checks without a JSON tree.
// Both directions use camelCase. "input" generates only the decoder.
macro_rules! record {
    (
        $(#[$meta:meta])*
        pub struct $name:ident {
            $($(#[$attr:meta])* $vis:vis $field:ident: $ty:ty,)*
        }
    ) => {
        $(#[$meta])*
        #[serde(rename_all = "camelCase")]
        pub struct $name {
            $($(#[$attr])* $vis $field: $ty,)*
        }
        $crate::json::record!(@decode $name { $($(#[$attr])* $field: $ty,)* });
    };

    // Input-only types have no Serialize derive to consume field attributes.
    (
        input $(#[$meta:meta])*
        pub struct $name:ident {
            $($(#[doc = $doc:expr])* $(#[serde($($attr:tt)*)])* $vis:vis $field:ident: $ty:ty,)*
        }
    ) => {
        $(#[$meta])*
        pub struct $name {
            $($(#[doc = $doc])* $vis $field: $ty,)*
        }
        $crate::json::record!(@decode $name { $($(#[serde($($attr)*)])* $field: $ty,)* });
    };

    (@decode $name:ident { $($(#[$attr:meta])* $field:ident: $ty:ty,)* }) => {
        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Fields { $($(#[$attr])* $field: $ty,)* }
                let Fields { $($field,)* } = $crate::json::named(d)?;
                Ok(Self { $($field,)* })
            }
        }
    };
}

pub(crate) use record;
