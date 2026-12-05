//! Strict JSON reading for untrusted input: a struct must be a JSON object.
//!
//! serde's derived structs also accept a JSON array of their fields in declaration order,
//! so `"region": [1, 2, 3, 4]` would read as a region. The contract allows only objects.
//! [`from_slice`] and [`from_value`] wrap the JSON deserializer so that every struct, at any
//! depth, refuses an array, while arrays stay valid wherever a list is expected. Every
//! boundary parser in these crates reads through them.
//!
//! An internally tagged or untagged enum derived by serde buffers its content past this
//! wrapper and then accepts a struct in array form, so no type read through here derives
//! one. The protocol's tagged messages implement `Deserialize` themselves: they read a JSON
//! object, split off the tag and read the rest through [`from_value`].

use serde::de::{
    self, DeserializeOwned, DeserializeSeed, Deserializer, EnumAccess, MapAccess, SeqAccess,
    VariantAccess, Visitor,
};
use serde_json::Value;
use std::fmt;

/// Reads `T` from JSON bytes, refusing an array where a struct is expected. Trailing
/// non-whitespace is refused, as with [`serde_json::from_slice`].
pub fn from_slice<T: DeserializeOwned>(bytes: &[u8]) -> serde_json::Result<T> {
    let mut d = serde_json::Deserializer::from_slice(bytes);
    let value = T::deserialize(Strict(&mut d))?;
    d.end()?;
    Ok(value)
}

/// Reads `T` from a JSON value, refusing an array where a struct is expected.
pub fn from_value<T: DeserializeOwned>(value: Value) -> serde_json::Result<T> {
    T::deserialize(Strict(value))
}

/// A deserializer that hands every struct visitor a guard refusing arrays.
struct Strict<D>(D);

/// Wraps a visitor: refuses an array when it reads a struct, and wraps everything nested.
struct Guard<V> {
    inner: V,
    struct_expected: bool,
}

impl<V> Guard<V> {
    fn any(inner: V) -> Self {
        Self {
            inner,
            struct_expected: false,
        }
    }

    fn structure(inner: V) -> Self {
        Self {
            inner,
            struct_expected: true,
        }
    }
}

/// A seed whose deserializer is wrapped too.
struct Seed<S>(S);

impl<'de, S: DeserializeSeed<'de>> DeserializeSeed<'de> for Seed<S> {
    type Value = S::Value;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<S::Value, D::Error> {
        self.0.deserialize(Strict(d))
    }
}

macro_rules! forward {
    ($($method:ident),* $(,)?) => {
        $(
            fn $method<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, D::Error> {
                self.0.$method(Guard::any(visitor))
            }
        )*
    };
}

impl<'de, D: Deserializer<'de>> Deserializer<'de> for Strict<D> {
    type Error = D::Error;

    forward!(
        deserialize_any,
        deserialize_bool,
        deserialize_i8,
        deserialize_i16,
        deserialize_i32,
        deserialize_i64,
        deserialize_i128,
        deserialize_u8,
        deserialize_u16,
        deserialize_u32,
        deserialize_u64,
        deserialize_u128,
        deserialize_f32,
        deserialize_f64,
        deserialize_char,
        deserialize_str,
        deserialize_string,
        deserialize_bytes,
        deserialize_byte_buf,
        deserialize_option,
        deserialize_unit,
        deserialize_seq,
        deserialize_map,
        deserialize_identifier,
        deserialize_ignored_any,
    );

    fn deserialize_unit_struct<V: Visitor<'de>>(
        self,
        name: &'static str,
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0.deserialize_unit_struct(name, Guard::any(visitor))
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        name: &'static str,
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0.deserialize_newtype_struct(name, Guard::any(visitor))
    }

    fn deserialize_tuple<V: Visitor<'de>>(
        self,
        len: usize,
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0.deserialize_tuple(len, Guard::any(visitor))
    }

    fn deserialize_tuple_struct<V: Visitor<'de>>(
        self,
        name: &'static str,
        len: usize,
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0
            .deserialize_tuple_struct(name, len, Guard::any(visitor))
    }

    fn deserialize_struct<V: Visitor<'de>>(
        self,
        name: &'static str,
        fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0
            .deserialize_struct(name, fields, Guard::structure(visitor))
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        name: &'static str,
        variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, D::Error> {
        self.0.deserialize_enum(name, variants, Guard::any(visitor))
    }

    fn is_human_readable(&self) -> bool {
        self.0.is_human_readable()
    }
}

macro_rules! visit {
    ($($method:ident: $ty:ty),* $(,)?) => {
        $(
            fn $method<E: de::Error>(self, v: $ty) -> Result<V::Value, E> {
                self.inner.$method(v)
            }
        )*
    };
}

impl<'de, V: Visitor<'de>> Visitor<'de> for Guard<V> {
    type Value = V::Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.inner.expecting(f)
    }

    visit!(
        visit_bool: bool,
        visit_i8: i8,
        visit_i16: i16,
        visit_i32: i32,
        visit_i64: i64,
        visit_i128: i128,
        visit_u8: u8,
        visit_u16: u16,
        visit_u32: u32,
        visit_u64: u64,
        visit_u128: u128,
        visit_f32: f32,
        visit_f64: f64,
        visit_char: char,
        visit_str: &str,
        visit_borrowed_str: &'de str,
        visit_string: String,
        visit_bytes: &[u8],
        visit_borrowed_bytes: &'de [u8],
        visit_byte_buf: Vec<u8>,
    );

    fn visit_none<E: de::Error>(self) -> Result<V::Value, E> {
        self.inner.visit_none()
    }

    fn visit_unit<E: de::Error>(self) -> Result<V::Value, E> {
        self.inner.visit_unit()
    }

    fn visit_some<D: Deserializer<'de>>(self, d: D) -> Result<V::Value, D::Error> {
        self.inner.visit_some(Strict(d))
    }

    fn visit_newtype_struct<D: Deserializer<'de>>(self, d: D) -> Result<V::Value, D::Error> {
        self.inner.visit_newtype_struct(Strict(d))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<V::Value, A::Error> {
        if self.struct_expected {
            return Err(de::Error::invalid_type(
                de::Unexpected::Seq,
                &"a JSON object",
            ));
        }
        self.inner.visit_seq(Strict(seq))
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<V::Value, A::Error> {
        self.inner.visit_map(Strict(map))
    }

    fn visit_enum<A: EnumAccess<'de>>(self, data: A) -> Result<V::Value, A::Error> {
        self.inner.visit_enum(Strict(data))
    }
}

impl<'de, A: SeqAccess<'de>> SeqAccess<'de> for Strict<A> {
    type Error = A::Error;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, A::Error> {
        self.0.next_element_seed(Seed(seed))
    }

    fn size_hint(&self) -> Option<usize> {
        self.0.size_hint()
    }
}

impl<'de, A: MapAccess<'de>> MapAccess<'de> for Strict<A> {
    type Error = A::Error;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, A::Error> {
        self.0.next_key_seed(Seed(seed))
    }

    fn next_value_seed<T: DeserializeSeed<'de>>(&mut self, seed: T) -> Result<T::Value, A::Error> {
        self.0.next_value_seed(Seed(seed))
    }

    fn size_hint(&self) -> Option<usize> {
        self.0.size_hint()
    }
}

impl<'de, A: EnumAccess<'de>> EnumAccess<'de> for Strict<A> {
    type Error = A::Error;
    type Variant = Strict<A::Variant>;

    fn variant_seed<T: DeserializeSeed<'de>>(
        self,
        seed: T,
    ) -> Result<(T::Value, Self::Variant), A::Error> {
        self.0
            .variant_seed(Seed(seed))
            .map(|(value, variant)| (value, Strict(variant)))
    }
}

impl<'de, A: VariantAccess<'de>> VariantAccess<'de> for Strict<A> {
    type Error = A::Error;

    fn unit_variant(self) -> Result<(), A::Error> {
        self.0.unit_variant()
    }

    fn newtype_variant_seed<T: DeserializeSeed<'de>>(self, seed: T) -> Result<T::Value, A::Error> {
        self.0.newtype_variant_seed(Seed(seed))
    }

    fn tuple_variant<V: Visitor<'de>>(self, len: usize, visitor: V) -> Result<V::Value, A::Error> {
        self.0.tuple_variant(len, Guard::any(visitor))
    }

    fn struct_variant<V: Visitor<'de>>(
        self,
        fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, A::Error> {
        self.0.struct_variant(fields, Guard::structure(visitor))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Debug, PartialEq, Deserialize)]
    struct Point {
        x: i64,
        y: i64,
    }

    #[derive(Debug, PartialEq, Deserialize)]
    struct Shape {
        points: Vec<Point>,
        origin: Option<Point>,
        pair: (u8, u8),
    }

    #[derive(Debug, PartialEq, Deserialize)]
    enum Kind {
        Moved { to: Point },
        Wrapped(Point),
    }

    #[test]
    fn structs_at_any_depth_refuse_arrays_and_lists_stay_lists() {
        let ok = json!({"points": [{"x": 1, "y": 2}], "origin": {"x": 0, "y": 0}, "pair": [1, 2]});
        assert!(from_value::<Shape>(ok.clone()).is_ok());
        assert!(from_slice::<Shape>(ok.to_string().as_bytes()).is_ok());
        for bad in [
            json!([[], null, [1, 2]]),
            json!({"points": [[1, 2]], "origin": null, "pair": [1, 2]}),
            json!({"points": [], "origin": [0, 0], "pair": [1, 2]}),
        ] {
            assert!(from_value::<Shape>(bad.clone()).is_err(), "{bad}");
            assert!(
                from_slice::<Shape>(bad.to_string().as_bytes()).is_err(),
                "{bad}"
            );
        }
        // Plain serde would accept these.
        assert!(serde_json::from_value::<Point>(json!([1, 2])).is_ok());
        assert!(from_value::<Point>(json!([1, 2])).is_err());
    }

    #[test]
    fn enum_variants_refuse_arrays_for_struct_content() {
        assert!(from_value::<Kind>(json!({"Moved": {"to": {"x": 1, "y": 2}}})).is_ok());
        assert!(from_value::<Kind>(json!({"Moved": [{"x": 1, "y": 2}]})).is_err());
        assert!(from_value::<Kind>(json!({"Moved": {"to": [1, 2]}})).is_err());
        assert!(from_value::<Kind>(json!({"Wrapped": [1, 2]})).is_err());
    }

    /// Every `.rs` file under `dir`.
    fn sources(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                if path.file_name().is_some_and(|n| n != "target") {
                    sources(&path, out);
                }
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn no_type_in_these_crates_derives_a_buffering_deserialize() {
        let crates = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let mut files = Vec::new();
        for krate in ["protocol", "device-broker", "desktop-control"] {
            sources(&crates.join(krate), &mut files);
        }
        assert!(!files.is_empty());
        let buffering = [
            "serde(tag",
            "serde(untagged",
            "serde(flatten",
            "serde(content",
        ];
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if !buffering.iter().any(|b| line.contains(b)) || line.contains("buffering") {
                    continue;
                }
                // The attributes above it, up to the item, name its derives.
                let derives = lines[..i]
                    .iter()
                    .rev()
                    .take_while(|l| {
                        l.trim_start().starts_with("#[") || l.trim_start().starts_with("///")
                    })
                    .any(|l| l.contains("derive(") && l.contains("Deserialize"));
                assert!(!derives, "{}:{} derives Deserialize", file.display(), i + 1);
            }
        }
    }

    #[test]
    fn trailing_input_is_refused() {
        assert!(from_slice::<Point>(br#"{"x":1,"y":2} x"#).is_err());
    }
}
