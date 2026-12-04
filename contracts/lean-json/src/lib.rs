//! A smaller `serde::Deserialize` for the vault's JSON arguments.
//!
//! serde's own derive writes, for every struct, a visitor that reads the struct as a map *and* as
//! a sequence, and a second visitor that matches field names as text, bytes and numbers. In the
//! vault that is one such pair per entry point and per type: about 40% of its code. This derive
//! writes one visitor per type, for maps only, and matches field names with one shared function.
//!
//! What it reads is what serde's derive reads from JSON objects, with the same answers: unknown
//! fields are skipped, a field given twice is an error, a missing field is an error unless its
//! type is `Option` or it says `#[serde(default)]`. What changes: a struct written as a JSON
//! array (`[1, "a"]` for `{ "x": 1, "y": "a" }`), which serde's derive accepts, is refused.
//! The types still go through serde: `serde_json` reads the JSON, and what a field holds is read
//! by that field's own `Deserialize`.
#![no_std]

pub use lean_json_derive::Deserialize;
#[doc(hidden)]
pub use serde;

use core::fmt;
use serde::de::{self, DeserializeSeed, Deserializer, IgnoredAny, MapAccess, Visitor};

/// A field's place among a struct's fields; their count for a name that is none of them.
pub struct Field(pub &'static [&'static str]);

impl<'de> DeserializeSeed<'de> for Field {
    type Value = usize;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<usize, D::Error> {
        deserializer.deserialize_identifier(self)
    }
}
impl Visitor<'_> for Field {
    type Value = usize;
    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("field identifier")
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<usize, E> {
        Ok(self
            .0
            .iter()
            .position(|field| *field == value)
            .unwrap_or(self.0.len()))
    }
}

/// A variant's place among an enum's variants; an unknown one is an error, as with serde's derive.
pub struct Variant(pub &'static [&'static str]);

impl<'de> DeserializeSeed<'de> for Variant {
    type Value = usize;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<usize, D::Error> {
        deserializer.deserialize_identifier(self)
    }
}
impl Visitor<'_> for Variant {
    type Value = usize;
    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("variant identifier")
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<usize, E> {
        self.0
            .iter()
            .position(|variant| *variant == value)
            .ok_or_else(|| E::unknown_variant(value, self.0))
    }
}

/// Reads a field's value into its slot; a field given twice is an error.
pub fn put<'de, T: de::Deserialize<'de>, A: MapAccess<'de>>(
    slot: &mut Option<T>,
    map: &mut A,
    name: &'static str,
) -> Result<(), A::Error> {
    if slot.is_some() {
        return Err(de::Error::duplicate_field(name));
    }
    *slot = Some(map.next_value()?);
    Ok(())
}

/// A field the type cannot do without.
pub fn need<T, E: de::Error>(slot: Option<T>, name: &'static str) -> Result<T, E> {
    slot.ok_or_else(|| E::missing_field(name))
}

/// A field the struct does not have: read and dropped.
pub fn skip<'de, A: MapAccess<'de>>(map: &mut A) -> Result<(), A::Error> {
    map.next_value::<IgnoredAny>().map(|_| ())
}
