//! The msgpack the SDK hashes: `msgpack.packb(action)` from msgpack-python, which writes each
//! integer, string, array and map in its smallest form, and dictionaries in insertion order. The
//! insertion order is the SDK's (`exchange.py`, `signing.py`), reproduced here key by key.

use alloc::vec::Vec;

use crate::{Builder, Cancel, Grouping, L1Action, Order, OrderType, Tif, Tpsl};

pub(crate) fn action(action: &L1Action) -> Vec<u8> {
    let mut out = Vec::new();
    match action {
        L1Action::Order {
            orders,
            grouping,
            builder,
        } => {
            map(&mut out, if builder.is_some() { 4 } else { 3 });
            str(&mut out, "type");
            str(&mut out, "order");
            str(&mut out, "orders");
            array(&mut out, orders.len());
            for order in orders {
                order_wire(&mut out, order);
            }
            str(&mut out, "grouping");
            str(&mut out, grouping_name(*grouping));
            if let Some(Builder { address, fee }) = builder {
                str(&mut out, "builder");
                map(&mut out, 2);
                str(&mut out, "b");
                str(&mut out, &crate::json::address_hex(address));
                str(&mut out, "f");
                uint(&mut out, *fee);
            }
        }
        L1Action::Cancel { cancels } => {
            map(&mut out, 2);
            str(&mut out, "type");
            str(&mut out, "cancel");
            str(&mut out, "cancels");
            array(&mut out, cancels.len());
            for Cancel { asset, oid } in cancels {
                map(&mut out, 2);
                str(&mut out, "a");
                uint(&mut out, u64::from(*asset));
                str(&mut out, "o");
                uint(&mut out, *oid);
            }
        }
        L1Action::UpdateLeverage {
            asset,
            is_cross,
            leverage,
        } => {
            map(&mut out, 4);
            str(&mut out, "type");
            str(&mut out, "updateLeverage");
            str(&mut out, "asset");
            uint(&mut out, u64::from(*asset));
            str(&mut out, "isCross");
            boolean(&mut out, *is_cross);
            str(&mut out, "leverage");
            uint(&mut out, u64::from(*leverage));
        }
    }
    out
}

fn order_wire(out: &mut Vec<u8>, order: &Order) {
    map(out, if order.cloid.is_some() { 7 } else { 6 });
    str(out, "a");
    uint(out, u64::from(order.asset));
    str(out, "b");
    boolean(out, order.is_buy);
    str(out, "p");
    str(out, order.price.wire());
    str(out, "s");
    str(out, order.size.wire());
    str(out, "r");
    boolean(out, order.reduce_only);
    str(out, "t");
    map(out, 1);
    match &order.order_type {
        OrderType::Limit { tif } => {
            str(out, "limit");
            map(out, 1);
            str(out, "tif");
            str(out, tif_name(*tif));
        }
        OrderType::Trigger {
            trigger_px,
            is_market,
            tpsl,
        } => {
            // order_type_to_wire: isMarket, triggerPx, tpsl.
            str(out, "trigger");
            map(out, 3);
            str(out, "isMarket");
            boolean(out, *is_market);
            str(out, "triggerPx");
            str(out, trigger_px.wire());
            str(out, "tpsl");
            str(out, tpsl_name(*tpsl));
        }
    }
    if let Some(cloid) = &order.cloid {
        str(out, "c");
        str(out, &crate::json::cloid_hex(cloid));
    }
}

pub(crate) fn tif_name(tif: Tif) -> &'static str {
    match tif {
        Tif::Alo => "Alo",
        Tif::Ioc => "Ioc",
        Tif::Gtc => "Gtc",
    }
}

pub(crate) fn tpsl_name(tpsl: Tpsl) -> &'static str {
    match tpsl {
        Tpsl::Tp => "tp",
        Tpsl::Sl => "sl",
    }
}

pub(crate) fn grouping_name(grouping: Grouping) -> &'static str {
    match grouping {
        Grouping::Na => "na",
        Grouping::NormalTpsl => "normalTpsl",
        Grouping::PositionTpsl => "positionTpsl",
    }
}

fn boolean(out: &mut Vec<u8>, value: bool) {
    out.push(if value { 0xc3 } else { 0xc2 });
}

fn uint(out: &mut Vec<u8>, value: u64) {
    if value <= 0x7f {
        out.push(value as u8);
    } else if value <= 0xff {
        out.push(0xcc);
        out.push(value as u8);
    } else if value <= 0xffff {
        out.push(0xcd);
        out.extend_from_slice(&(value as u16).to_be_bytes());
    } else if value <= 0xffff_ffff {
        out.push(0xce);
        out.extend_from_slice(&(value as u32).to_be_bytes());
    } else {
        out.push(0xcf);
        out.extend_from_slice(&value.to_be_bytes());
    }
}

fn str(out: &mut Vec<u8>, value: &str) {
    let len = value.len();
    if len < 32 {
        out.push(0xa0 | len as u8);
    } else if len <= 0xff {
        out.push(0xd9);
        out.push(len as u8);
    } else if len <= 0xffff {
        out.push(0xda);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0xdb);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
    out.extend_from_slice(value.as_bytes());
}

fn array(out: &mut Vec<u8>, len: usize) {
    if len < 16 {
        out.push(0x90 | len as u8);
    } else if len <= 0xffff {
        out.push(0xdc);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0xdd);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
}

fn map(out: &mut Vec<u8>, len: usize) {
    if len < 16 {
        out.push(0x80 | len as u8);
    } else if len <= 0xffff {
        out.push(0xde);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0xdf);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each form at its edges, as the msgpack specification lays them out (msgpack-python writes
    // the smallest one).
    #[test]
    fn smallest_forms() {
        let packed = |f: &dyn Fn(&mut Vec<u8>)| {
            let mut out = Vec::new();
            f(&mut out);
            out
        };
        assert_eq!(packed(&|o| uint(o, 0x7f)), [0x7f]);
        assert_eq!(packed(&|o| uint(o, 0x80)), [0xcc, 0x80]);
        assert_eq!(packed(&|o| uint(o, 0x100)), [0xcd, 0x01, 0x00]);
        assert_eq!(packed(&|o| uint(o, 0x1_0000)), [0xce, 0, 1, 0, 0]);
        assert_eq!(
            packed(&|o| uint(o, 0x1_0000_0000)),
            [0xcf, 0, 0, 0, 1, 0, 0, 0, 0]
        );
        assert_eq!(packed(&|o| str(o, &"x".repeat(31)))[0], 0xbf);
        assert_eq!(packed(&|o| str(o, &"x".repeat(32)))[..2], [0xd9, 32]);
        assert_eq!(packed(&|o| str(o, &"x".repeat(256)))[..3], [0xda, 1, 0]);
        assert_eq!(packed(&|o| array(o, 15)), [0x9f]);
        assert_eq!(packed(&|o| array(o, 16)), [0xdc, 0, 16]);
        assert_eq!(packed(&|o| map(o, 15)), [0x8f]);
        assert_eq!(packed(&|o| map(o, 16)), [0xde, 0, 16]);
        assert_eq!(packed(&|o| boolean(o, true)), [0xc3]);
        assert_eq!(packed(&|o| boolean(o, false)), [0xc2]);
    }
}
