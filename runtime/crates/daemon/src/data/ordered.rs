//! JSON objects that keep their keys in order, both ways. A record's properties have the
//! order its file gives them, which `serde_json::Value` would sort away.

use std::fmt;

use mdbn_wire::common::Value as WireValue;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeMap, Serializer};

/// The properties a write gives.
#[derive(Debug, Default)]
pub(super) struct Fields(pub Vec<(String, WireValue)>);

/// One value as it is written out.
pub(super) struct Shown<'a>(pub &'a WireValue);

/// Properties as they are written out.
pub(super) struct ShownMap<'a>(pub &'a [(String, WireValue)]);

struct Given(WireValue);

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        match Given::deserialize(d)?.0 {
            WireValue::Map(m) => Ok(Self(m)),
            _ => Err(de::Error::custom("must be a JSON object")),
        }
    }
}

impl<'de> Deserialize<'de> for Given {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(AnyValue).map(Self)
    }
}

struct AnyValue;

impl<'de> Visitor<'de> for AnyValue {
    type Value = WireValue;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<WireValue, E> {
        Ok(WireValue::Null)
    }
    fn visit_none<E>(self) -> Result<WireValue, E> {
        Ok(WireValue::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<WireValue, E> {
        Ok(WireValue::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<WireValue, E> {
        Ok(WireValue::Int(v))
    }
    fn visit_u64<E>(self, v: u64) -> Result<WireValue, E> {
        Ok(i64::try_from(v).map_or(WireValue::Float(v as f64), WireValue::Int))
    }
    fn visit_f64<E>(self, v: f64) -> Result<WireValue, E> {
        Ok(WireValue::Float(v))
    }
    fn visit_str<E>(self, v: &str) -> Result<WireValue, E> {
        Ok(WireValue::Text(v.to_owned()))
    }
    fn visit_string<E>(self, v: String) -> Result<WireValue, E> {
        Ok(WireValue::Text(v))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<WireValue, A::Error> {
        let mut out = Vec::new();
        while let Some(Given(v)) = a.next_element()? {
            out.push(v);
        }
        Ok(WireValue::List(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<WireValue, A::Error> {
        let mut out: Vec<(String, WireValue)> = Vec::new();
        while let Some((k, Given(v))) = a.next_entry::<String, Given>()? {
            // The last of two equal keys counts, as in any JSON reader.
            match out.iter_mut().find(|(had, _)| *had == k) {
                Some(had) => had.1 = v,
                None => out.push((k, v)),
            }
        }
        Ok(WireValue::Map(out))
    }
}

impl Serialize for Shown<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            WireValue::Null => s.serialize_unit(),
            WireValue::Bool(b) => s.serialize_bool(*b),
            WireValue::Int(i) => s.serialize_i64(*i),
            // JSON has no way to say infinity or not-a-number.
            WireValue::Float(f) if !f.is_finite() => s.serialize_unit(),
            WireValue::Float(f) => s.serialize_f64(*f),
            WireValue::Text(t) => s.serialize_str(t),
            WireValue::List(l) => s.collect_seq(l.iter().map(Shown)),
            WireValue::Map(m) => ShownMap(m).serialize(s),
        }
    }
}

impl Serialize for ShownMap<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut out = s.serialize_map(Some(self.0.len()))?;
        for (k, v) in self.0 {
            out.serialize_entry(k, &Shown(v))?;
        }
        out.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_keep_their_order_both_ways() {
        let text = r#"{"title":"B","due":"2026-01-02","a":{"z":1,"b":[1.5,null,true]}}"#;
        let f: Fields = serde_json::from_str(text).unwrap();
        assert_eq!(serde_json::to_string(&ShownMap(&f.0)).unwrap(), text);
        let twice: Fields = serde_json::from_str(r#"{"a":1,"b":2,"a":3}"#).unwrap();
        assert_eq!(
            serde_json::to_string(&ShownMap(&twice.0)).unwrap(),
            r#"{"a":3,"b":2}"#
        );
        assert!(serde_json::from_str::<Fields>("[1]").is_err());
    }
}
