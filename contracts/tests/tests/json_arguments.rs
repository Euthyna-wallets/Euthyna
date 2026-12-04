//! Every entry point of the vault reads its arguments as it did with serde's derive.
//!
//! The vault's arguments are read by `lean_json::Deserialize` (contracts/lean-json). This deploys
//! the vault twice, built with serde's derive (`VAULT_SERDE_WASM`: in contracts/vault,
//! `EUTHYNA_SERDE_DERIVE=1 cargo near build non-reproducible-wasm --no-embed-abi`, in a target
//! directory of its own) and as released (`res/vault.wasm`), and calls every
//! method that takes arguments on both, with arguments written from the ABI and then damaged: one
//! missing, one null, one given twice, an unknown one added, none at all. Each call is made by the
//! contract itself, without deposit, so that private methods read their arguments too. What is
//! compared is whether the arguments were read: near-sdk says so before anything else runs.
//!
//! One difference is expected: arguments given as an array, in the order of the parameters, which
//! serde's derive reads and `lean_json` refuses.
//!
//! Without `VAULT_SERDE_WASM` the test does nothing. Where the sandbox cannot start,
//! contracts/scripts/json-arguments-testnet.cjs makes the same comparison on testnet.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use near_workspaces::types::Gas;
use near_workspaces::{Contract, Worker, network::Sandbox};
use serde_json::{Map, Value, json};

const LEAN_WASM: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../res/vault.wasm"));
const ABI: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../res/vault_abi.json"
));
const NOT_READ: &str = "Failed to deserialize input from JSON";
const PAIRS: usize = 8;

/// A value the schema describes. `turn` picks among alternatives, so that several calls reach
/// several variants of an enum.
fn instance(schema: &Value, definitions: &Map<String, Value>, depth: usize, turn: usize) -> Value {
    if depth > 12 {
        return Value::Null;
    }
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        let name = reference.rsplit('/').next().unwrap_or_default();
        // What these read is a text, whatever their schema says of the bytes inside.
        return match name {
            "Base64VecU8" => json!("AAAA"),
            "PublicKey" | "Signer" => json!("ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp"),
            _ => instance(&definitions[name], definitions, depth + 1, turn),
        };
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(options) = schema.get(key).and_then(Value::as_array) {
            let real: Vec<&Value> = options
                .iter()
                .filter(|option| option.get("type") != Some(&json!("null")))
                .collect();
            return instance(
                real[turn % real.len()],
                definitions,
                depth + 1,
                turn / real.len().max(1),
            );
        }
    }
    if let Some(all) = schema.get("allOf").and_then(Value::as_array) {
        return instance(&all[0], definitions, depth + 1, turn);
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        return values[turn % values.len()].clone();
    }
    let kind = match schema.get("type") {
        Some(Value::String(kind)) => kind.as_str(),
        Some(Value::Array(kinds)) => kinds
            .iter()
            .filter_map(Value::as_str)
            .find(|kind| *kind != "null")
            .unwrap_or("null"),
        _ => "string",
    };
    match kind {
        "string" => json!("1000"),
        "integer" | "number" => json!(7),
        "boolean" => json!(true),
        "array" => {
            let count = schema.get("minItems").and_then(Value::as_u64).unwrap_or(1) as usize;
            match schema.get("items") {
                Some(Value::Array(each)) => Value::Array(
                    each.iter()
                        .map(|item| instance(item, definitions, depth + 1, turn))
                        .collect(),
                ),
                Some(item) => Value::Array(
                    (0..count)
                        .map(|_| instance(item, definitions, depth + 1, turn))
                        .collect(),
                ),
                None => json!([]),
            }
        }
        "object" => {
            let mut out = Map::new();
            if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
                for (name, property) in properties {
                    out.insert(
                        name.clone(),
                        instance(property, definitions, depth + 1, turn),
                    );
                }
            }
            Value::Object(out)
        }
        _ => Value::Null,
    }
}

/// The calls made for one method: a label, the arguments as sent, and whether they are given as
/// an array (the one form the two builds may read differently).
fn calls(names: &[String], base: &Map<String, Value>) -> Vec<(String, Vec<u8>, bool)> {
    let text = |value: &Value| serde_json::to_vec(value).unwrap();
    let mut out = vec![
        (
            "as written".to_owned(),
            text(&Value::Object(base.clone())),
            false,
        ),
        ("none".to_owned(), b"{}".to_vec(), false),
        ("nothing".to_owned(), Vec::new(), false),
        ("not an object".to_owned(), b"7".to_vec(), false),
        ("an empty array".to_owned(), b"[]".to_vec(), true),
        (
            "in order, as an array".to_owned(),
            text(&Value::Array(
                names.iter().map(|name| base[name].clone()).collect(),
            )),
            true,
        ),
    ];
    let mut unknown = base.clone();
    unknown.insert("zz_unknown".to_owned(), json!({"a": [1, null]}));
    out.push((
        "an unknown one added".to_owned(),
        text(&Value::Object(unknown)),
        false,
    ));
    // The first argument twice: written by hand, a JSON library would keep one.
    let first = &names[0];
    let mut twice = String::from_utf8(text(&Value::Object(base.clone()))).unwrap();
    twice.pop();
    twice.push_str(&format!(",{}:{}}}", json!(first), base[first]));
    out.push((format!("{first} twice"), twice.into_bytes(), false));
    for name in names.iter().take(6) {
        let mut without = base.clone();
        without.remove(name);
        out.push((
            format!("without {name}"),
            text(&Value::Object(without)),
            false,
        ));
        let mut null = base.clone();
        null.insert(name.clone(), Value::Null);
        out.push((format!("{name} null"), text(&Value::Object(null)), false));
        let mut wrong = base.clone();
        wrong.insert(name.clone(), json!({"zz": true}));
        out.push((
            format!("{name} of another kind"),
            text(&Value::Object(wrong)),
            false,
        ));
    }
    out
}

/// Whether the contract read its arguments.
async fn read(contract: &Contract, method: &str, arguments: Vec<u8>) -> Result<bool> {
    let outcome = contract
        .as_account()
        .call(contract.id(), method)
        .args(arguments)
        .gas(Gas::from_tgas(300))
        .transact()
        .await?;
    Ok(!format!("{:?}", outcome.failures()).contains(NOT_READ))
}

#[tokio::test]
async fn every_entry_point_reads_its_arguments_as_with_serdes_derive() -> Result<()> {
    let Ok(path) = std::env::var("VAULT_SERDE_WASM") else {
        eprintln!("VAULT_SERDE_WASM is not set: nothing compared (see the head of this file)");
        return Ok(());
    };
    let serde_wasm = std::fs::read(&path).with_context(|| format!("reading {path}"))?;
    let abi: Value = serde_json::from_str(ABI)?;
    let definitions = abi["body"]["root_schema"]["definitions"]
        .as_object()
        .context("definitions")?;
    let mut work: Vec<(String, String, Vec<u8>, bool)> = Vec::new();
    let mut methods = 0;
    for function in abi["body"]["functions"].as_array().context("functions")? {
        let Some(arguments) = function["params"]["args"]
            .as_array()
            .filter(|list| !list.is_empty())
        else {
            continue;
        };
        methods += 1;
        let method = function["name"].as_str().context("name")?;
        let names: Vec<String> = arguments
            .iter()
            .map(|argument| argument["name"].as_str().unwrap().to_owned())
            .collect();
        // Several turns, so that an argument that is an enum is given several of its variants.
        for turn in 0..3 {
            let base: Map<String, Value> = arguments
                .iter()
                .map(|argument| {
                    (
                        argument["name"].as_str().unwrap().to_owned(),
                        instance(&argument["type_schema"], definitions, 0, turn),
                    )
                })
                .collect();
            for (label, bytes, array) in calls(&names, &base) {
                if turn > 0 && label != "as written" {
                    continue;
                }
                work.push((
                    method.to_owned(),
                    format!("{label} (turn {turn})"),
                    bytes,
                    array,
                ));
            }
        }
    }

    let worker: Worker<Sandbox> = near_workspaces::sandbox().await?;
    let mut tasks = Vec::new();
    let per = work.len().div_ceil(PAIRS);
    for chunk in work.chunks(per) {
        let serde = worker.dev_deploy(&serde_wasm).await?;
        let lean = worker.dev_deploy(LEAN_WASM).await?;
        let chunk = chunk.to_vec();
        tasks.push(tokio::spawn(async move {
            let mut out = Vec::new();
            for (method, label, bytes, array) in chunk {
                let (before, after) = tokio::try_join!(
                    read(&serde, &method, bytes.clone()),
                    read(&lean, &method, bytes)
                )?;
                out.push((method, label, array, before, after));
            }
            anyhow::Ok(out)
        }));
    }
    let mut differences = Vec::new();
    let mut expected = 0;
    let mut read_as_written: BTreeMap<String, bool> = BTreeMap::new();
    let mut total = 0;
    for task in tasks {
        for (method, label, array, before, after) in task.await?? {
            total += 1;
            if label.starts_with("as written") {
                *read_as_written.entry(method.clone()).or_default() |= before;
            }
            if before == after {
                continue;
            }
            // An array where an object is expected: serde's derive may read it, the vault does not.
            if array && before && !after {
                expected += 1;
            } else {
                differences.push(format!(
                    "{method}: {label}: serde's derive {}, the vault {}",
                    if before { "read it" } else { "refused it" },
                    if after { "read it" } else { "refused it" }
                ));
            }
        }
    }
    let reached = read_as_written.values().filter(|read| **read).count();
    eprintln!(
        "{total} calls on {methods} methods; {reached} methods read arguments written from the ABI; {expected} arrays read by serde's derive only"
    );
    let shallow: Vec<&String> = read_as_written
        .iter()
        .filter(|(_, read)| !**read)
        .map(|(method, _)| method)
        .collect();
    eprintln!("not read as written from the ABI (compared on refusals only): {shallow:?}");
    assert!(
        differences.is_empty(),
        "{} differences:\n{}",
        differences.len(),
        differences.join("\n")
    );
    assert!(
        reached * 10 >= methods * 8,
        "too few methods were given arguments they read"
    );
    Ok(())
}
