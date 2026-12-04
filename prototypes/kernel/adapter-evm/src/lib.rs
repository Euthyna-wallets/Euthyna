//! The rule as a contract of its own: no state, no owner, one method. A kernel that its owners
//! pointed here asks it what an agent's request is worth and signs what it answers.
use near_sdk::near;
use rule::{Decision, Params, Request};

#[near(contract_state)]
#[derive(Default)]
pub struct Adapter {}

#[near]
impl Adapter {
    /// Pure: the same answer for the same arguments, from any caller. A request the rule refuses
    /// fails the call with the rule's error.
    pub fn evaluate(&self, params: Params, request: Request, nonce: u64) -> Decision {
        rule::evaluate(&params, &request, nonce)
            .unwrap_or_else(|error| near_sdk::env::panic_str(&error))
    }
}
