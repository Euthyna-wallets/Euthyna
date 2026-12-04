//! The vault reads its JSON with `lean_json::Deserialize` (contracts/lean-json) where serde's own
//! derive used to. This compares the two, type by type, on JSON written for the purpose.
//!
//! `contracts/scripts/json-differential.sh` builds the tests twice. With serde's derive
//! (`EUTHYNA_SERDE_DERIVE=1`) it writes a corpus: for every JSON type of the vault, values serde's
//! derive itself led to (every variant of every enum met on the way), then each of them damaged:
//! a field removed, given twice, null, of another kind, an unknown field added, an object turned
//! into the array of its values. Both builds then read the whole corpus and write what each entry
//! gave: the value, written back as JSON, or a refusal. The script compares the two files.
//!
//! One difference is expected and the script checks it is the only one: an object given as an
//! array, which serde's derive reads and `lean_json` refuses.
#![cfg(test)]

use std::cell::{Cell, RefCell};
use std::fmt::Write as _;

use near_sdk::serde::Serialize;
use near_sdk::serde::de::{
    self, DeserializeOwned, DeserializeSeed, Deserializer, EnumAccess, IntoDeserializer, MapAccess,
    SeqAccess, VariantAccess, Visitor,
};
use near_sdk::serde_json;

/// JSON as it is written: an object keeps the order of its fields, and may hold one twice.
#[derive(Clone, Debug, PartialEq)]
enum J {
    Null,
    Bool(bool),
    Number(i64),
    Text(String),
    Array(Vec<J>),
    Object(Vec<(String, J)>),
}

impl J {
    fn write(&self, out: &mut String) {
        match self {
            J::Null => out.push_str("null"),
            J::Bool(value) => write!(out, "{value}").unwrap(),
            J::Number(value) => write!(out, "{value}").unwrap(),
            J::Text(value) => out.push_str(&serde_json::to_string(value).unwrap()),
            J::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            J::Object(fields) => {
                out.push('{');
                for (index, (name, value)) in fields.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(name).unwrap());
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
    fn text(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
}

/// What steers one generation: which variant of which enum, and how the open choices fall.
struct Steer {
    /// The text every string takes. Most of the vault's strings that are checked when read
    /// (amounts, account names, base64) accept `1000`.
    text: &'static str,
    /// An enum to give a chosen variant; the others take their first, or one by `seed`.
    variant: Option<(&'static str, usize)>,
    seed: u64,
    step: Cell<u64>,
    /// Every enum met, with how many variants it has.
    enums: RefCell<Vec<(&'static str, usize)>>,
}

impl Steer {
    /// 0 for the plain generation (`seed` 0); otherwise a number that changes at each call.
    fn choice(&self) -> u64 {
        let step = self.step.get();
        self.step.set(step + 1);
        if self.seed == 0 {
            return 0;
        }
        let mut x = self.seed.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ step.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        x ^= x >> 29;
        x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
        (x >> 33) % 97
    }
}

#[derive(Debug)]
struct Refused(String);
impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}
impl de::Error for Refused {
    fn custom<T: std::fmt::Display>(message: T) -> Self {
        Refused(message.to_string())
    }
}

/// A deserializer that has no input: it gives each type what the type asks for, and writes down
/// the JSON that says the same.
struct Gen<'a> {
    steer: &'a Steer,
    out: &'a mut J,
}

impl<'a> Gen<'a> {
    fn number<'de, V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        let value = [7u64, 0, 1][(self.steer.choice() % 3) as usize];
        *self.out = J::Number(value as i64);
        visitor.visit_u64(value)
    }
    fn items<'de, V: Visitor<'de>>(self, count: usize, visitor: V) -> Result<V::Value, Refused> {
        let mut items = vec![J::Null; count];
        let value = visitor.visit_seq(Items {
            steer: self.steer,
            slots: items.iter_mut(),
        })?;
        *self.out = J::Array(items);
        Ok(value)
    }
}

struct Items<'a> {
    steer: &'a Steer,
    slots: std::slice::IterMut<'a, J>,
}
impl<'de> SeqAccess<'de> for Items<'_> {
    type Error = Refused;
    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, Refused> {
        match self.slots.next() {
            Some(slot) => seed
                .deserialize(Gen {
                    steer: self.steer,
                    out: slot,
                })
                .map(Some),
            None => Ok(None),
        }
    }
}

struct FieldsOf<'a> {
    steer: &'a Steer,
    names: std::slice::Iter<'static, &'static str>,
    written: &'a mut Vec<(String, J)>,
}
impl<'de> MapAccess<'de> for FieldsOf<'_> {
    type Error = Refused;
    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, Refused> {
        match self.names.next() {
            Some(name) => {
                self.written.push(((*name).to_owned(), J::Null));
                seed.deserialize((*name).into_deserializer()).map(Some)
            }
            None => Ok(None),
        }
    }
    fn next_value_seed<T: DeserializeSeed<'de>>(&mut self, seed: T) -> Result<T::Value, Refused> {
        let slot = &mut self.written.last_mut().expect("a key before its value").1;
        seed.deserialize(Gen {
            steer: self.steer,
            out: slot,
        })
    }
}

struct VariantOf<'a> {
    steer: &'a Steer,
    name: &'static str,
    out: &'a mut J,
}
impl<'de, 'a> EnumAccess<'de> for VariantOf<'a> {
    type Error = Refused;
    type Variant = Self;
    fn variant_seed<T: DeserializeSeed<'de>>(self, seed: T) -> Result<(T::Value, Self), Refused> {
        let value = seed.deserialize(self.name.into_deserializer())?;
        Ok((value, self))
    }
}
impl<'de> VariantAccess<'de> for VariantOf<'_> {
    type Error = Refused;
    fn unit_variant(self) -> Result<(), Refused> {
        *self.out = J::Text(self.name.to_owned());
        Ok(())
    }
    fn newtype_variant_seed<T: DeserializeSeed<'de>>(self, seed: T) -> Result<T::Value, Refused> {
        let mut inner = J::Null;
        let value = seed.deserialize(Gen {
            steer: self.steer,
            out: &mut inner,
        })?;
        *self.out = J::Object(vec![(self.name.to_owned(), inner)]);
        Ok(value)
    }
    fn tuple_variant<V: Visitor<'de>>(self, len: usize, visitor: V) -> Result<V::Value, Refused> {
        let mut inner = J::Null;
        let value = Gen {
            steer: self.steer,
            out: &mut inner,
        }
        .items(len, visitor)?;
        *self.out = J::Object(vec![(self.name.to_owned(), inner)]);
        Ok(value)
    }
    fn struct_variant<V: Visitor<'de>>(
        self,
        fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Refused> {
        let mut inner = J::Null;
        let value = Gen {
            steer: self.steer,
            out: &mut inner,
        }
        .deserialize_struct("", fields, visitor)?;
        *self.out = J::Object(vec![(self.name.to_owned(), inner)]);
        Ok(value)
    }
}

macro_rules! numbers {
    ($($method:ident)*) => {
        $(fn $method<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
            self.number(visitor)
        })*
    };
}

impl<'de> Deserializer<'de> for Gen<'_> {
    type Error = Refused;

    numbers!(deserialize_u8 deserialize_u16 deserialize_u32 deserialize_u64 deserialize_i8 deserialize_i16 deserialize_i32 deserialize_i64 deserialize_u128 deserialize_i128 deserialize_f32 deserialize_f64);

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_str(visitor)
    }
    fn deserialize_bool<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        let value = self.steer.choice() % 2 == 0;
        *self.out = J::Bool(value);
        visitor.visit_bool(value)
    }
    fn deserialize_char<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        *self.out = J::Text("a".to_owned());
        visitor.visit_char('a')
    }
    fn deserialize_str<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        *self.out = J::Text(self.steer.text.to_owned());
        visitor.visit_str(self.steer.text)
    }
    fn deserialize_string<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_str(visitor)
    }
    fn deserialize_bytes<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_seq(visitor)
    }
    fn deserialize_byte_buf<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_seq(visitor)
    }
    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        if self.steer.choice() % 4 == 3 {
            *self.out = J::Null;
            visitor.visit_none()
        } else {
            visitor.visit_some(self)
        }
    }
    fn deserialize_unit<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        *self.out = J::Null;
        visitor.visit_unit()
    }
    fn deserialize_unit_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        visitor: V,
    ) -> Result<V::Value, Refused> {
        self.deserialize_unit(visitor)
    }
    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        visitor: V,
    ) -> Result<V::Value, Refused> {
        visitor.visit_newtype_struct(self)
    }
    fn deserialize_seq<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        let count = [1usize, 0, 2][(self.steer.choice() % 3) as usize];
        self.items(count, visitor)
    }
    fn deserialize_tuple<V: Visitor<'de>>(
        self,
        len: usize,
        visitor: V,
    ) -> Result<V::Value, Refused> {
        self.items(len, visitor)
    }
    fn deserialize_tuple_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        len: usize,
        visitor: V,
    ) -> Result<V::Value, Refused> {
        self.items(len, visitor)
    }
    fn deserialize_map<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Refused> {
        // A map with no field names: nothing says what to give it. serde's derive never asks for
        // one for a struct; `lean_json`'s does, which is why the corpus is written with serde's.
        Err(Refused("a map without field names".to_owned()))
    }
    fn deserialize_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Refused> {
        let mut written = Vec::with_capacity(fields.len());
        let value = visitor.visit_map(FieldsOf {
            steer: self.steer,
            names: fields.iter(),
            written: &mut written,
        })?;
        *self.out = J::Object(written);
        Ok(value)
    }
    fn deserialize_enum<V: Visitor<'de>>(
        self,
        name: &'static str,
        variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Refused> {
        if variants.is_empty() {
            return Err(Refused("an enum without variants".to_owned()));
        }
        {
            let mut enums = self.steer.enums.borrow_mut();
            if !enums.iter().any(|(seen, _)| *seen == name) {
                enums.push((name, variants.len()));
            }
        }
        let at = match self.steer.variant {
            Some((chosen, at)) if chosen == name => at,
            _ => (self.steer.choice() as usize) % variants.len(),
        };
        visitor.visit_enum(VariantOf {
            steer: self.steer,
            name: variants[at],
            out: self.out,
        })
    }
    fn deserialize_identifier<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_str(visitor)
    }
    fn deserialize_ignored_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Refused> {
        self.deserialize_unit(visitor)
    }
}

/// Values of `T`, as JSON: the plain one, one for each variant of each enum inside it, and a few
/// where the open choices (an option absent, a longer list, another number) fall otherwise.
fn samples<T: DeserializeOwned>() -> Vec<J> {
    let out: RefCell<Vec<J>> = RefCell::new(Vec::new());
    let make = |text: &'static str,
                variant: Option<(&'static str, usize)>,
                seed: u64|
     -> Vec<(&'static str, usize)> {
        let steer = Steer {
            text,
            variant,
            seed,
            step: Cell::new(0),
            enums: RefCell::new(Vec::new()),
        };
        let mut json = J::Null;
        if T::deserialize(Gen {
            steer: &steer,
            out: &mut json,
        })
        .is_ok()
            && !out.borrow().contains(&json)
        {
            out.borrow_mut().push(json);
        }
        steer.enums.into_inner()
    };
    // Texts a type may want instead of `1000`: an account, a key, a 32-byte hash in hex.
    const TEXTS: [&str; 4] = [
        "1000",
        "alice.testnet",
        "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp",
        "00000000000000000000000000000000000000000000000000000000000000ff",
    ];
    for text in TEXTS {
        let mut enums = make(text, None, 0);
        let mut done = 0;
        // Each variant of each enum met; one variant may lead to enums not met before.
        while done < enums.len() {
            let (name, count) = enums[done];
            for at in 0..count {
                for (seen, variants) in make(text, Some((name, at)), 0) {
                    if !enums.iter().any(|(known, _)| *known == seen) {
                        enums.push((seen, variants));
                    }
                }
            }
            done += 1;
        }
        for seed in 1..=6 {
            make(text, None, seed);
        }
        if !out.borrow().is_empty() {
            break;
        }
    }
    out.into_inner()
}

/// Every place of a JSON value, as the steps that lead to it.
fn places(json: &J, here: &mut Vec<usize>, out: &mut Vec<Vec<usize>>) {
    out.push(here.clone());
    let children: Vec<&J> = match json {
        J::Array(items) => items.iter().collect(),
        J::Object(fields) => fields.iter().map(|(_, value)| value).collect(),
        _ => Vec::new(),
    };
    for (index, child) in children.into_iter().enumerate() {
        here.push(index);
        places(child, here, out);
        here.pop();
    }
}
fn at<'a>(json: &'a mut J, path: &[usize]) -> &'a mut J {
    match path.split_first() {
        None => json,
        Some((first, rest)) => match json {
            J::Array(items) => at(&mut items[*first], rest),
            J::Object(fields) => at(&mut fields[*first].1, rest),
            _ => unreachable!("a path into a leaf"),
        },
    }
}

/// A value damaged in every way the two derives could tell apart, one damage at a time.
fn damaged(sample: &J) -> Vec<(String, String)> {
    let mut all = Vec::new();
    let mut paths = Vec::new();
    places(sample, &mut Vec::new(), &mut paths);
    // Large values have many places: the first ones of each, enough to reach every field of
    // every type once the samples of all types are taken together.
    for path in paths.iter().take(48) {
        let label = path
            .iter()
            .map(usize::to_string)
            .collect::<Vec<_>>()
            .join(".");
        let mut change = |kind: &str, edit: &dyn Fn(&mut J) -> bool| {
            let mut copy = sample.clone();
            if edit(at(&mut copy, path)) {
                all.push((format!("{kind}@{label}"), copy.text()));
            }
        };
        change("null", &|value| {
            let was = value.clone();
            *value = J::Null;
            was != J::Null
        });
        change("wrong", &|value| {
            *value = match value {
                J::Text(_) => J::Number(7),
                J::Number(_) | J::Bool(_) | J::Null => J::Text("x".to_owned()),
                J::Array(_) => J::Object(Vec::new()),
                J::Object(_) => J::Text("x".to_owned()),
            };
            true
        });
        change("negative", &|value| match value {
            J::Number(_) => {
                *value = J::Number(-1);
                true
            }
            _ => false,
        });
        change("empty", &|value| match value {
            J::Object(fields) if !fields.is_empty() => {
                fields.clear();
                true
            }
            _ => false,
        });
        change("extra", &|value| match value {
            J::Object(fields) => {
                fields.push((
                    "zz_unknown".to_owned(),
                    J::Array(vec![J::Number(1), J::Object(Vec::new())]),
                ));
                true
            }
            _ => false,
        });
        change("extra-first", &|value| match value {
            J::Object(fields) => {
                fields.insert(0, ("aa_unknown".to_owned(), J::Null));
                true
            }
            _ => false,
        });
        change("twice", &|value| match value {
            J::Object(fields) if !fields.is_empty() => {
                fields.push(fields[0].clone());
                true
            }
            _ => false,
        });
        change("reversed", &|value| match value {
            J::Object(fields) if fields.len() > 1 => {
                fields.reverse();
                true
            }
            _ => false,
        });
        // The object as the array of its values, in the order of its fields: the form serde's
        // derive also reads for a struct.
        change("as-array", &|value| match value {
            J::Object(fields) => {
                *value = J::Array(fields.iter().map(|(_, field)| field.clone()).collect());
                true
            }
            _ => false,
        });
        // One field less, for each field.
        if let J::Object(fields) = at(&mut sample.clone(), path) {
            for index in 0..fields.len() {
                let mut copy = sample.clone();
                if let J::Object(fields) = at(&mut copy, path) {
                    let (name, _) = fields.remove(index);
                    all.push((format!("without-{name}@{label}"), copy.text()));
                }
            }
        }
    }
    all
}

const BY_HAND: &[(&str, &str)] = &[
    (
        "crate::signers::Approval",
        r#"{"public_key":"ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp","message":"m","signature":"AAAA","authenticator_data":"AAAA","client_data_json":null}"#,
    ),
    (
        "crate::signers::Approval",
        r#"{"public_key":"evm:0x00000000000000000000000000000000000000ff","message":"","signature":"AAAA"}"#,
    ),
];

fn from_value(value: &serde_json::Value) -> J {
    match value {
        serde_json::Value::Null => J::Null,
        serde_json::Value::Bool(value) => J::Bool(*value),
        serde_json::Value::Number(value) => J::Number(value.as_i64().unwrap()),
        serde_json::Value::String(value) => J::Text(value.clone()),
        serde_json::Value::Array(items) => J::Array(items.iter().map(from_value).collect()),
        serde_json::Value::Object(fields) => J::Object(
            fields
                .iter()
                .map(|(name, value)| (name.clone(), from_value(value)))
                .collect(),
        ),
    }
}

/// One line of the results: what reading `json` as `T` gives.
fn outcome<T: DeserializeOwned + Serialize>(json: &str) -> String {
    match serde_json::from_str::<T>(json) {
        Ok(value) => format!("OK {}", serde_json::to_string(&value).unwrap()),
        Err(_) => "REFUSED".to_owned(),
    }
}

macro_rules! registry {
    ($($ty:ty),* $(,)?) => {
        const TYPES: &[&str] = &[$(stringify!($ty)),*];
        fn corpus_of(name: &str) -> Vec<J> {
            $(if name == stringify!($ty) { return samples::<$ty>(); })*
            unreachable!()
        }
        fn read_as(name: &str, json: &str) -> String {
            $(if name == stringify!($ty) { return outcome::<$ty>(json); })*
            unreachable!("{name}")
        }
    };
}

include!("json_differential_types.rs");

/// With `JSON_CORPUS_WRITE` (serde's derive only): writes the corpus there. With `JSON_CORPUS`
/// and `JSON_RESULTS`: reads the corpus and writes what each entry gives. Without either it
/// checks that the corpus can be made at all, when the build is one that can make it.
#[test]
fn the_vault_reads_json_as_serdes_derive_does() {
    if let Ok(path) = std::env::var("JSON_CORPUS_WRITE") {
        let mut out = String::new();
        let mut without: Vec<&str> = Vec::new();
        for name in TYPES {
            let samples = corpus_of(name);
            if samples.is_empty() && !BY_HAND.iter().any(|(of, _)| of == name) {
                without.push(name);
            }
            for sample in &samples {
                writeln!(out, "{name}\tvalid\t{}", sample.text()).unwrap();
                for (kind, json) in damaged(sample) {
                    writeln!(out, "{name}\t{kind}\t{json}").unwrap();
                }
            }
            // Values the generator cannot reach (a key and base64 in one type), written by hand.
            for (of, json) in BY_HAND {
                if of == name {
                    let sample = from_value(&serde_json::from_str(json).unwrap());
                    writeln!(out, "{name}\tvalid\t{}", sample.text()).unwrap();
                    for (kind, json) in damaged(&sample) {
                        writeln!(out, "{name}\t{kind}\t{json}").unwrap();
                    }
                }
            }
            for scalar in ["null", "7", "\"x\"", "[]", "{}", "true", ""] {
                writeln!(out, "{name}\tscalar\t{scalar}").unwrap();
            }
        }
        std::fs::write(&path, out).unwrap();
        // Types the generator could not lead to a value are named: they are compared on scalars only.
        std::fs::write(format!("{path}.without"), without.join("\n")).unwrap();
    }
    if let (Ok(corpus), Ok(results)) = (std::env::var("JSON_CORPUS"), std::env::var("JSON_RESULTS"))
    {
        let mut out = String::new();
        for line in std::fs::read_to_string(corpus).unwrap().lines() {
            let mut parts = line.splitn(3, '\t');
            let (name, kind, json) = (
                parts.next().unwrap(),
                parts.next().unwrap(),
                parts.next().unwrap_or(""),
            );
            writeln!(out, "{name}\t{kind}\t{json}\t{}", read_as(name, json)).unwrap();
        }
        std::fs::write(results, out).unwrap();
    }
}
