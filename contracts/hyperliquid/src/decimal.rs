//! Decimals in the SDK's wire form (`float_to_wire`): `f"{x:.8f}"`, normalised, printed without
//! an exponent. So `1`, `0.1`, `2100.5`, `0.00000001`, never `1.0`, `1e-8`, `+1` or `.5`.

use alloc::string::String;

use crate::Error;

/// 10^8: the SDK rounds every price and size to 8 decimals.
pub(crate) const SCALE: u128 = 100_000_000;
const MAX_DECIMALS: usize = 8;
/// 10^30 * 10^8 stays under u128::MAX (about 3.4 * 10^38).
const MAX_INTEGER_DIGITS: usize = 30;

/// A non-negative decimal kept as the exact string Hyperliquid hashes, and as an integer of
/// 10^-8 units for comparisons.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decimal {
    wire: String,
    scaled: u128,
}

impl Decimal {
    /// Accepts only the wire form: digits, an optional fraction of 1 to 8 digits ending in a
    /// non-zero digit, no leading zero but a lone `0`, no sign.
    pub fn parse(text: &str) -> Result<Decimal, Error> {
        let (integer, fraction) = match text.split_once('.') {
            Some((integer, fraction)) => (integer, Some(fraction)),
            None => (text, None),
        };
        if integer.is_empty() || !integer.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::Decimal("ERR_HL_DECIMAL_FORM"));
        }
        if integer.len() > 1 && integer.starts_with('0') {
            return Err(Error::Decimal("ERR_HL_DECIMAL_FORM"));
        }
        if integer.len() > MAX_INTEGER_DIGITS {
            return Err(Error::Decimal("ERR_HL_DECIMAL_TOO_LARGE"));
        }
        let mut scaled: u128 = 0;
        for digit in integer.bytes() {
            scaled = scaled * 10 + u128::from(digit - b'0');
        }
        let mut fraction_value: u128 = 0;
        let mut places = 0usize;
        if let Some(fraction) = fraction {
            if fraction.is_empty()
                || !fraction.bytes().all(|b| b.is_ascii_digit())
                || fraction.ends_with('0')
            {
                return Err(Error::Decimal("ERR_HL_DECIMAL_FORM"));
            }
            if fraction.len() > MAX_DECIMALS {
                return Err(Error::Decimal("ERR_HL_DECIMAL_PRECISION"));
            }
            for digit in fraction.bytes() {
                fraction_value = fraction_value * 10 + u128::from(digit - b'0');
            }
            places = fraction.len();
        }
        let scaled = scaled * SCALE + fraction_value * 10u128.pow((MAX_DECIMALS - places) as u32);
        Ok(Decimal {
            wire: String::from(text),
            scaled,
        })
    }

    /// The string Hyperliquid hashes and the exchange endpoint takes.
    pub fn wire(&self) -> &str {
        &self.wire
    }

    /// The value in units of 10^-8.
    pub fn scaled(&self) -> u128 {
        self.scaled
    }
}
