//! Strict reading of an agent's action, and writing it back as the exchange endpoint takes it.
//!
//! serde_json's own `Value` keeps the last of two equal keys; two parsers could then read the same
//! bytes differently. This reader refuses a duplicated key, any float or negative number, and any
//! key it does not know.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::msgpack::{grouping_name, tif_name, tpsl_name};
use crate::{
    Action, Address, Builder, Cancel, Chain, Decimal, Error, Grouping, L1Action, Order, OrderType,
    SIGNATURE_CHAIN_ID, Tif, Tpsl, UserAction,
};

enum Value {
    Null,
    Bool(bool),
    UInt(u64),
    Str(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl<'de> Deserialize<'de> for Value {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(ValueVisitor)
    }
}

struct ValueVisitor;

impl<'de> Visitor<'de> for ValueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON without floats, negative numbers or duplicated keys")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(Value::UInt(value))
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Value, E> {
        Err(E::custom("negative number"))
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Value, E> {
        Err(E::custom("float"))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(Value::Str(String::from(value)))
    }

    fn visit_string<E>(self, value: String) -> Result<Value, E> {
        Ok(Value::Str(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut entries: Vec<(String, Value)> = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
            if entries.iter().any(|(existing, _)| *existing == key) {
                return Err(de::Error::custom("duplicated key"));
            }
            let value = map.next_value()?;
            entries.push((key, value));
        }
        Ok(Value::Object(entries))
    }
}

/// The fields of an object, each read once; whatever is left unread is an unknown field.
struct Fields(Vec<(String, Value)>);

impl Fields {
    fn of(value: Value, field: &'static str) -> Result<Fields, Error> {
        match value {
            Value::Object(entries) => Ok(Fields(entries)),
            _ => Err(Error::Field(field)),
        }
    }

    fn take(&mut self, key: &str) -> Option<Value> {
        let index = self.0.iter().position(|(existing, _)| existing == key)?;
        Some(self.0.remove(index).1)
    }

    fn required(&mut self, key: &'static str) -> Result<Value, Error> {
        self.take(key).ok_or(Error::Field(key))
    }

    fn done(self) -> Result<(), Error> {
        match self.0.first() {
            None => Ok(()),
            Some(_) => Err(Error::Field("ERR_HL_UNKNOWN_FIELD")),
        }
    }
}

fn string(value: Value, field: &'static str) -> Result<String, Error> {
    match value {
        Value::Str(text) => Ok(text),
        _ => Err(Error::Field(field)),
    }
}

fn boolean(value: Value, field: &'static str) -> Result<bool, Error> {
    match value {
        Value::Bool(flag) => Ok(flag),
        _ => Err(Error::Field(field)),
    }
}

fn uint(value: Value, field: &'static str) -> Result<u64, Error> {
    match value {
        Value::UInt(number) => Ok(number),
        _ => Err(Error::Field(field)),
    }
}

fn u32_field(value: Value, field: &'static str) -> Result<u32, Error> {
    u32::try_from(uint(value, field)?).map_err(|_| Error::Field(field))
}

fn array(value: Value, field: &'static str) -> Result<Vec<Value>, Error> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(Error::Field(field)),
    }
}

fn decimal(value: Value, field: &'static str) -> Result<Decimal, Error> {
    Decimal::parse(&string(value, field)?)
}

/// `0x` and 40 lowercase hex digits: the form the SDK hashes and signs.
fn address(value: Value, field: &'static str) -> Result<Address, Error> {
    let text = string(value, field)?;
    let bytes = lower_hex(&text, 20).ok_or(Error::Field(field))?;
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn lower_hex(text: &str, len: usize) -> Option<Vec<u8>> {
    let digits = text.strip_prefix("0x")?;
    if digits.len() != len * 2
        || !digits
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let nibble = |b: u8| {
        if b.is_ascii_digit() {
            b - b'0'
        } else {
            b - b'a' + 10
        }
    };
    Some(
        digits
            .as_bytes()
            .chunks(2)
            .map(|pair| nibble(pair[0]) << 4 | nibble(pair[1]))
            .collect(),
    )
}

/// Lowercase `0x` hex, as the SDK writes addresses.
pub(crate) fn address_hex(address: &Address) -> String {
    hex(address)
}

pub(crate) fn cloid_hex(cloid: &[u8; 16]) -> String {
    hex(cloid)
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(2 + bytes.len() * 2);
    out.push_str("0x");
    for byte in bytes {
        out.push(DIGITS[usize::from(byte >> 4)] as char);
        out.push(DIGITS[usize::from(byte & 0xf)] as char);
    }
    out
}

/// A spot token as `spotMeta` names it: `NAME:0x` and its 16-byte id in lowercase hex.
fn token(value: Value) -> Result<String, Error> {
    let text = string(value, "token")?;
    let (name, id) = text.split_once(':').ok_or(Error::Field("token"))?;
    if name.is_empty()
        || name.len() > 32
        || !name.bytes().all(|b| b.is_ascii_alphanumeric())
        || lower_hex(id, 16).is_none()
    {
        return Err(Error::Field("token"));
    }
    Ok(text)
}

pub(crate) fn parse_action(input: &str) -> Result<Action, Error> {
    let value: Value = serde_json::from_slice(input.as_bytes()).map_err(|_| Error::Json)?;
    let mut fields = Fields::of(value, "action")?;
    let kind = string(fields.required("type")?, "type")?;
    let action = match kind.as_str() {
        "order" => Action::L1(order_action(&mut fields)?),
        "cancel" => {
            let mut cancels = Vec::new();
            for item in array(fields.required("cancels")?, "cancels")? {
                let mut cancel = Fields::of(item, "cancels")?;
                let asset = u32_field(cancel.required("a")?, "a")?;
                let oid = uint(cancel.required("o")?, "o")?;
                cancel.done()?;
                cancels.push(Cancel { asset, oid });
            }
            if cancels.is_empty() {
                return Err(Error::Field("cancels"));
            }
            Action::L1(L1Action::Cancel { cancels })
        }
        "updateLeverage" => {
            let asset = u32_field(fields.required("asset")?, "asset")?;
            let is_cross = boolean(fields.required("isCross")?, "isCross")?;
            let leverage = u32_field(fields.required("leverage")?, "leverage")?;
            if leverage == 0 {
                return Err(Error::Field("leverage"));
            }
            Action::L1(L1Action::UpdateLeverage {
                asset,
                is_cross,
                leverage,
            })
        }
        "usdSend" => Action::User(UserAction::UsdSend {
            destination: address(fields.required("destination")?, "destination")?,
            amount: decimal(fields.required("amount")?, "amount")?,
            time: uint(fields.required("time")?, "time")?,
        }),
        "spotSend" => Action::User(UserAction::SpotSend {
            destination: address(fields.required("destination")?, "destination")?,
            token: token(fields.required("token")?)?,
            amount: decimal(fields.required("amount")?, "amount")?,
            time: uint(fields.required("time")?, "time")?,
        }),
        "withdraw3" => Action::User(UserAction::Withdraw {
            destination: address(fields.required("destination")?, "destination")?,
            amount: decimal(fields.required("amount")?, "amount")?,
            time: uint(fields.required("time")?, "time")?,
        }),
        "usdClassTransfer" => Action::User(UserAction::UsdClassTransfer {
            // A sub-account suffix ("<amount> subaccount:<address>") is not a decimal: refused.
            amount: decimal(fields.required("amount")?, "amount")?,
            to_perp: boolean(fields.required("toPerp")?, "toPerp")?,
            nonce: uint(fields.required("nonce")?, "nonce")?,
        }),
        "approveAgent" => return Err(Error::AgentWallet),
        _ => return Err(Error::ActionType),
    };
    fields.done()?;
    Ok(action)
}

fn order_action(fields: &mut Fields) -> Result<L1Action, Error> {
    let mut orders = Vec::new();
    for item in array(fields.required("orders")?, "orders")? {
        orders.push(order(item)?);
    }
    if orders.is_empty() {
        return Err(Error::Field("orders"));
    }
    let grouping = match string(fields.required("grouping")?, "grouping")?.as_str() {
        "na" => Grouping::Na,
        "normalTpsl" => Grouping::NormalTpsl,
        "positionTpsl" => Grouping::PositionTpsl,
        _ => return Err(Error::Field("grouping")),
    };
    let builder = match fields.take("builder") {
        None => None,
        Some(value) => {
            let mut builder = Fields::of(value, "builder")?;
            let address = address(builder.required("b")?, "b")?;
            let fee = uint(builder.required("f")?, "f")?;
            // Sub-builders (`s`) are not supported: an unknown field.
            builder.done()?;
            Some(Builder { address, fee })
        }
    };
    Ok(L1Action::Order {
        orders,
        grouping,
        builder,
    })
}

fn order(value: Value) -> Result<Order, Error> {
    let mut fields = Fields::of(value, "orders")?;
    let asset = u32_field(fields.required("a")?, "a")?;
    let is_buy = boolean(fields.required("b")?, "b")?;
    let price = decimal(fields.required("p")?, "p")?;
    let size = decimal(fields.required("s")?, "s")?;
    let reduce_only = boolean(fields.required("r")?, "r")?;
    let mut kind = Fields::of(fields.required("t")?, "t")?;
    let order_type = if let Some(limit) = kind.take("limit") {
        let mut limit = Fields::of(limit, "limit")?;
        let tif = match string(limit.required("tif")?, "tif")?.as_str() {
            "Alo" => Tif::Alo,
            "Ioc" => Tif::Ioc,
            "Gtc" => Tif::Gtc,
            _ => return Err(Error::Field("tif")),
        };
        limit.done()?;
        OrderType::Limit { tif }
    } else if let Some(trigger) = kind.take("trigger") {
        let mut trigger = Fields::of(trigger, "trigger")?;
        let is_market = boolean(trigger.required("isMarket")?, "isMarket")?;
        let trigger_px = decimal(trigger.required("triggerPx")?, "triggerPx")?;
        let tpsl = match string(trigger.required("tpsl")?, "tpsl")?.as_str() {
            "tp" => Tpsl::Tp,
            "sl" => Tpsl::Sl,
            _ => return Err(Error::Field("tpsl")),
        };
        trigger.done()?;
        OrderType::Trigger {
            trigger_px,
            is_market,
            tpsl,
        }
    } else {
        return Err(Error::Field("t"));
    };
    // Exactly one of limit and trigger.
    kind.done()?;
    let cloid = match fields.take("c") {
        None => None,
        Some(value) => {
            let bytes = lower_hex(&string(value, "c")?, 16).ok_or(Error::Field("c"))?;
            let mut cloid = [0u8; 16];
            cloid.copy_from_slice(&bytes);
            Some(cloid)
        }
    };
    fields.done()?;
    Ok(Order {
        asset,
        is_buy,
        price,
        size,
        reduce_only,
        order_type,
        cloid,
    })
}

fn quoted(text: &str) -> String {
    // A spot token name is checked alphanumeric and every other string is ours, so nothing here
    // needs escaping; serde_json escapes anyway.
    serde_json::to_string(text).unwrap_or_default()
}

pub(crate) fn write_action(action: &Action, chain: Chain) -> String {
    match action {
        Action::L1(L1Action::Order {
            orders,
            grouping,
            builder,
        }) => {
            let orders: Vec<String> = orders.iter().map(order_json).collect();
            let builder = match builder {
                None => String::new(),
                Some(Builder { address, fee }) => format!(
                    ",\"builder\":{{\"b\":{},\"f\":{}}}",
                    quoted(&address_hex(address)),
                    fee
                ),
            };
            format!(
                "{{\"type\":\"order\",\"orders\":[{}],\"grouping\":{}{}}}",
                orders.join(","),
                quoted(grouping_name(*grouping)),
                builder
            )
        }
        Action::L1(L1Action::Cancel { cancels }) => {
            let cancels: Vec<String> = cancels
                .iter()
                .map(|c| format!("{{\"a\":{},\"o\":{}}}", c.asset, c.oid))
                .collect();
            format!(
                "{{\"type\":\"cancel\",\"cancels\":[{}]}}",
                cancels.join(",")
            )
        }
        Action::L1(L1Action::UpdateLeverage {
            asset,
            is_cross,
            leverage,
        }) => {
            format!(
                "{{\"type\":\"updateLeverage\",\"asset\":{},\"isCross\":{},\"leverage\":{}}}",
                asset, is_cross, leverage
            )
        }
        Action::User(user) => {
            let tail = format!(
                ",\"signatureChainId\":\"0x{:x}\",\"hyperliquidChain\":{}",
                SIGNATURE_CHAIN_ID,
                quoted(crate::eip712::chain_name(chain))
            );
            match user {
                UserAction::UsdSend {
                    destination,
                    amount,
                    time,
                } => format!(
                    "{{\"destination\":{},\"amount\":{},\"time\":{},\"type\":\"usdSend\"{}}}",
                    quoted(&address_hex(destination)),
                    quoted(amount.wire()),
                    time,
                    tail
                ),
                UserAction::SpotSend {
                    destination,
                    token,
                    amount,
                    time,
                } => format!(
                    "{{\"destination\":{},\"amount\":{},\"token\":{},\"time\":{},\"type\":\"spotSend\"{}}}",
                    quoted(&address_hex(destination)),
                    quoted(amount.wire()),
                    quoted(token),
                    time,
                    tail
                ),
                UserAction::Withdraw {
                    destination,
                    amount,
                    time,
                } => format!(
                    "{{\"destination\":{},\"amount\":{},\"time\":{},\"type\":\"withdraw3\"{}}}",
                    quoted(&address_hex(destination)),
                    quoted(amount.wire()),
                    time,
                    tail
                ),
                UserAction::UsdClassTransfer {
                    amount,
                    to_perp,
                    nonce,
                } => format!(
                    "{{\"type\":\"usdClassTransfer\",\"amount\":{},\"toPerp\":{},\"nonce\":{}{}}}",
                    quoted(amount.wire()),
                    to_perp,
                    nonce,
                    tail
                ),
            }
        }
    }
}

fn order_json(order: &Order) -> String {
    let kind = match &order.order_type {
        OrderType::Limit { tif } => format!("{{\"limit\":{{\"tif\":{}}}}}", quoted(tif_name(*tif))),
        OrderType::Trigger {
            trigger_px,
            is_market,
            tpsl,
        } => format!(
            "{{\"trigger\":{{\"isMarket\":{},\"triggerPx\":{},\"tpsl\":{}}}}}",
            is_market,
            quoted(trigger_px.wire()),
            quoted(tpsl_name(*tpsl))
        ),
    };
    let cloid = match &order.cloid {
        None => String::new(),
        Some(cloid) => format!(",\"c\":{}", quoted(&cloid_hex(cloid))),
    };
    format!(
        "{{\"a\":{},\"b\":{},\"p\":{},\"s\":{},\"r\":{},\"t\":{}{}}}",
        order.asset,
        order.is_buy,
        quoted(order.price.wire()),
        quoted(order.size.wire()),
        order.reduce_only,
        kind,
        cloid
    )
}
