//! The bank signer's setup reader (docs/bank.md, "Deployment").
//!
//! The enclave's manifest refuses direct callers, so its public keys are read through a contract:
//! this one forwards its caller's arguments to OutLayer's `request_execution`, with the deposit
//! attached, and returns what the run returned. Only the account it is deployed under may call
//! it (its parent), and the enclave pays nothing out for it: `payout` refuses any caller that is
//! not a vault. No near-sdk: a few host functions, so the contract stays a few hundred bytes.
#![no_std]

const OUTLAYER: &[u8] = b"outlayer.testnet";
const METHOD: &[u8] = b"request_execution";
const OWNER: &[u8] = b"euthyna-bank.testnet";
const KEEP_GAS: u64 = 10_000_000_000_000;

#[link(wasm_import_module = "env")]
extern "C" {
    fn input(register_id: u64);
    fn register_len(register_id: u64) -> u64;
    fn read_register(register_id: u64, ptr: u64);
    fn predecessor_account_id(register_id: u64);
    fn attached_deposit(balance_ptr: u64);
    fn prepaid_gas() -> u64;
    fn used_gas() -> u64;
    fn promise_batch_create(account_id_len: u64, account_id_ptr: u64) -> u64;
    fn promise_batch_action_function_call(promise_index: u64, method_name_len: u64, method_name_ptr: u64, arguments_len: u64, arguments_ptr: u64, amount_ptr: u64, gas: u64);
    fn promise_return(promise_idx: u64);
    fn panic_utf8(len: u64, ptr: u64) -> !;
}

static mut BUFFER: [u8; 8192] = [0; 8192];

fn fail(message: &[u8]) -> ! {
    unsafe { panic_utf8(message.len() as u64, message.as_ptr() as u64) }
}

#[no_mangle]
pub extern "C" fn run() {
    unsafe {
        predecessor_account_id(0);
        let len = register_len(0) as usize;
        let buffer = &mut *core::ptr::addr_of_mut!(BUFFER);
        if len != OWNER.len() {
            fail(b"only the project owner");
        }
        read_register(0, buffer.as_mut_ptr() as u64);
        if &buffer[..len] != OWNER {
            fail(b"only the project owner");
        }
        input(0);
        let len = register_len(0);
        if len == u64::MAX || len as usize > buffer.len() {
            fail(b"arguments too long");
        }
        read_register(0, buffer.as_mut_ptr() as u64);
        let mut deposit = [0u8; 16];
        attached_deposit(deposit.as_mut_ptr() as u64);
        let gas = prepaid_gas().saturating_sub(used_gas()).saturating_sub(KEEP_GAS);
        let promise = promise_batch_create(OUTLAYER.len() as u64, OUTLAYER.as_ptr() as u64);
        promise_batch_action_function_call(promise, METHOD.len() as u64, METHOD.as_ptr() as u64, len, buffer.as_ptr() as u64, deposit.as_ptr() as u64, gas);
        promise_return(promise);
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    fail(b"panic")
}
