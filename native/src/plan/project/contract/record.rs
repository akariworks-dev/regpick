//! Serde accepts positional structs and object tags in addition to JSON
//! records. Persisted answers and approvals have only one wire form.
use super::{Answer, Decision, Operation, ProjectReference};
use serde::de::{IntoDeserializer, MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer};
use std::fmt;
use std::marker::PhantomData;

pub(super) fn named<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> {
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

pub(super) fn choice<'de, D: Deserializer<'de>>(d: D) -> Result<Answer, D::Error> {
    Answer::deserialize(String::deserialize(d)?.into_deserializer())
}

impl<'de> Deserialize<'de> for Decision {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct AnswerRecord {
            #[serde(deserialize_with = "choice")]
            choice: Answer,
            id: String,
        }

        let AnswerRecord { choice, id } = named(d)?;
        Ok(Self { choice, id })
    }
}

impl<'de> Deserialize<'de> for ProjectReference {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Reference {
            version: u8,
            request: Operation,
            answers: Vec<Decision>,
            plan_id: String,
        }
        let Reference {
            version,
            request,
            answers,
            plan_id,
        } = named(d)?;
        Ok(Self {
            version,
            request,
            answers,
            plan_id,
        })
    }
}
