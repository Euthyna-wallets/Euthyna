import { CHAINS, compileRegistryAction, type Chain, type RegistryEntry } from "@euthyna/core/protocols";
import { evmFunction, type EvmArg } from "@euthyna/core/roles";
import { useState } from "react";

import { Button, Field } from "../ui.js";

/**
 * Two ways to give a role a protocol:
 * - from the registry (packages/sdk/src/protocols.ts, served at GET /v1/protocols): pick the
 *   protocol, the chain and the action, then the tokens and the budget; the SDK writes the blocks;
 * - any EVM contract by hand: its address, the function (read from its verified source on
 *   Sourcify when there is one), and a check per argument.
 * Either way the result is ordinary role blocks, checked by the vault like the others.
 */

type Budget = { amount: string; periodDays: number };

export type RegistryDraft = { kind: "registry"; entry: string; name: string; chain: Chain; action: string; tokens: string[]; tokensOut: string[]; budget: Budget };

/** One argument check as the editor holds it: a mode and, for some modes, a value. */
export type ArgDraft = { mode: "pass" | "vault" | "budget" | "eq" | "oneOf" | "lte"; value: string };
export type EvmCallDraft = { kind: "evm-call"; chainId: string; target: string; signature: string; args: ArgDraft[]; value: boolean; approve: string; budget: string; decimals: string; periodDays: string };

export const REGISTRY_TITLE = "Protocol from the registry";
export const EVM_CALL_TITLE = "Call an EVM contract";

export function newRegistryBlock(entry: RegistryEntry, chain: Chain, action: string): RegistryDraft {
  const found = entry.deployments.flatMap((item) => (item.chain === chain ? item.actions : [])).find((item) => item.id === action)!;
  const offered = found.kind === "evm-call" ? found.tokens ?? [] : [];
  const out = found.kind === "evm-call" ? (found.tokensOut ?? []).filter((symbol) => symbol !== offered[0]) : [];
  return { kind: "registry", entry: entry.id, name: `${entry.name} · ${found.label}`, chain, action, tokens: offered.slice(0, 1), tokensOut: out.slice(0, 1), budget: { amount: "", periodDays: 1 } };
}

export function newEvmCall(): EvmCallDraft {
  return { kind: "evm-call", chainId: "", target: "", signature: "", args: [], value: false, approve: "", budget: "", decimals: "18", periodDays: "1" };
}

/** The registry action as the API's blocks (an action may need an approval and a call). */
export function registryBlockInputs(draft: RegistryDraft): unknown[] {
  const budget = draft.budget.amount.trim() ? { budget: { amount: draft.budget.amount.trim(), periodDays: draft.budget.periodDays } } : {};
  return compileRegistryAction(draft.entry, draft.chain, draft.action, { tokens: draft.tokens, tokensOut: draft.tokensOut, ...budget });
}

function argOf(draft: ArgDraft): EvmArg {
  const values = () => draft.value.split(",").map((item) => item.trim()).filter(Boolean);
  switch (draft.mode) {
    case "pass":
    case "vault":
    case "budget":
      return draft.mode;
    case "eq":
      if (!draft.value.trim()) throw new Error("A value is missing for “equal to”");
      return { eq: draft.value.trim() };
    case "oneOf":
      if (values().length === 0) throw new Error("A list is missing for “one of”");
      return { oneOf: values() };
    case "lte":
      if (!/^\d+$/.test(draft.value.trim())) throw new Error("“At most” takes an integer in base units");
      return { lte: draft.value.trim() };
  }
}

export function evmCallBlockInput(draft: EvmCallDraft): unknown {
  const chainId = Number(draft.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("Chain id: a positive integer (1 for Ethereum, 8453 for Base…)");
  if (!/^0x[0-9a-fA-F]{40}$/.test(draft.target.trim())) throw new Error("Contract: an 0x address");
  const fn = evmFunction(draft.signature.trim());
  if (fn.inputs.length !== draft.args.length) throw new Error(`${draft.signature}: ${fn.inputs.length} argument(s) to check`);
  const budget = draft.budget.trim() ? { budget: { amount: draft.budget.trim(), periodDays: Number(draft.periodDays) || 0 }, budgetDecimals: Number(draft.decimals) } : {};
  return {
    kind: "evm-call",
    chainId,
    target: draft.target.trim(),
    signature: draft.signature.trim(),
    args: draft.args.map(argOf),
    ...(draft.value ? { value: "budget" } : {}),
    ...budget,
    ...(draft.approve.trim() ? { approve: draft.approve.trim() } : {}),
  };
}

type AbiInput = { name?: string; type: string; components?: AbiInput[] };
type AbiItem = { type: string; name?: string; inputs?: AbiInput[]; stateMutability?: string };
const STATIC = /^(address|bool|u?int\d*|bytes([1-9]|[12]\d|3[0-2]))$/;
const canonical = (input: AbiInput): string => (input.type === "tuple" ? `(${(input.components ?? []).map(canonical).join(",")})` : input.type);
const checkable = (input: AbiInput): boolean => (input.type === "tuple" ? (input.components ?? []).every(checkable) : STATIC.test(input.type));

export type ContractFunction = { signature: string; inputs: AbiInput[]; payable: boolean };

/**
 * The functions of a verified contract, from Sourcify (its v2 API); a proxy's are its
 * implementation's. Only functions that change state and whose arguments the vault can check.
 */
export async function loadFunctions(chainId: number, address: string, fetcher: typeof fetch = fetch): Promise<ContractFunction[]> {
  const read = async (at: string) => {
    const response = await fetcher(`https://sourcify.dev/server/v2/contract/${chainId}/${at}?fields=abi,proxyResolution`);
    if (response.status === 404) throw new Error("This contract's source is not verified on Sourcify: write the function by hand");
    if (!response.ok) throw new Error(`Sourcify answered ${response.status}`);
    return (await response.json()) as { abi?: AbiItem[]; proxyResolution?: { isProxy?: boolean; implementations?: Array<{ address: string }> } };
  };
  let contract = await read(address);
  const implementation = contract.proxyResolution?.isProxy ? contract.proxyResolution.implementations?.[0]?.address : undefined;
  if (implementation) contract = await read(implementation);
  return (contract.abi ?? [])
    .filter((item) => item.type === "function" && item.stateMutability !== "view" && item.stateMutability !== "pure" && (item.inputs ?? []).every(checkable))
    .map((item) => ({ signature: `${item.name}(${(item.inputs ?? []).map(canonical).join(",")})`, inputs: item.inputs ?? [], payable: item.stateMutability === "payable" }))
    .sort((a, b) => a.signature.localeCompare(b.signature));
}

const MODES: Array<{ mode: ArgDraft["mode"]; label: string }> = [
  { mode: "pass", label: "Any value" },
  { mode: "vault", label: "The account itself" },
  { mode: "budget", label: "Drawn from the budget" },
  { mode: "eq", label: "Equal to" },
  { mode: "oneOf", label: "One of (comma separated)" },
  { mode: "lte", label: "At most (base units)" },
];

export function EvmCallFields({ block, onChange, fetcher }: { block: EvmCallDraft; onChange: (block: EvmCallDraft) => void; fetcher?: typeof fetch }) {
  const [functions, setFunctions] = useState<ContractFunction[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const pick = (signature: string) => {
    const found = functions?.find((item) => item.signature === signature);
    let inputs = 0;
    try {
      inputs = found ? found.inputs.length : evmFunction(signature).inputs.length;
    } catch {
      inputs = 0;
    }
    onChange({ ...block, signature, args: Array.from({ length: inputs }, (_, index) => block.args[index] ?? { mode: "pass", value: "" }) });
  };
  const load = async () => {
    setError(null);
    setLoading(true);
    try {
      setFunctions(await loadFunctions(Number(block.chainId), block.target.trim(), fetcher));
    } catch (cause) {
      setFunctions(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };
  const params = (() => {
    try {
      return block.signature ? evmFunction(block.signature).inputs : [];
    } catch {
      return [];
    }
  })();
  return (
    <div className="kl-stack">
      <div className="kl-fields">
        <Field label="Chain id" hint="1 Ethereum · 42161 Arbitrum · 8453 Base · 999 HyperEVM">
          <input value={block.chainId} inputMode="numeric" onChange={(event) => onChange({ ...block, chainId: event.target.value })} />
        </Field>
        <Field label="Contract">
          <input value={block.target} placeholder="0x…" onChange={(event) => onChange({ ...block, target: event.target.value })} spellCheck={false} />
        </Field>
      </div>
      <span className="kl-row">
        <Button size="small" disabled={loading || !block.chainId || !block.target} onClick={() => void load()}>{loading ? "Reading…" : "Read its functions"}</Button>
        <span className="kl-small kl-muted">From its verified source on Sourcify; a proxy's are its implementation's.</span>
      </span>
      {error ? <p className="kl-small kl-error">{error}</p> : null}
      <Field label="Function" hint="As Solidity writes it: name(type,type…), static types only">
        {functions ? (
          <select value={block.signature} onChange={(event) => pick(event.target.value)}>
            <option value="">—</option>
            {functions.map((item) => <option key={item.signature} value={item.signature}>{item.signature}{item.payable ? " · payable" : ""}</option>)}
          </select>
        ) : (
          <input value={block.signature} placeholder="supply(address,uint256,address,uint16)" onChange={(event) => pick(event.target.value)} spellCheck={false} />
        )}
      </Field>
      {params.map((param, index) => {
        const arg = block.args[index] ?? { mode: "pass", value: "" };
        const set = (next: ArgDraft) => onChange({ ...block, args: block.args.map((item, at) => (at === index ? next : item)) });
        return (
          <div key={index} className="kl-fields">
            <Field label={`${param.name || `argument ${index + 1}`} · ${param.type === "tuple" ? "tuple" : param.type}`}>
              <select value={arg.mode} onChange={(event) => set({ ...arg, mode: event.target.value as ArgDraft["mode"] })} disabled={param.type === "tuple"}>
                {MODES.map((item) => <option key={item.mode} value={item.mode}>{item.label}</option>)}
              </select>
            </Field>
            {arg.mode === "eq" || arg.mode === "oneOf" || arg.mode === "lte" ? (
              <Field label="Value">
                <input value={arg.value} onChange={(event) => set({ ...arg, value: event.target.value })} spellCheck={false} />
              </Field>
            ) : null}
          </div>
        );
      })}
      <div className="kl-fields">
        <Field label="Budget"><input value={block.budget} inputMode="decimal" placeholder="none" onChange={(event) => onChange({ ...block, budget: event.target.value })} /></Field>
        <Field label="Decimals"><input value={block.decimals} inputMode="numeric" onChange={(event) => onChange({ ...block, decimals: event.target.value })} /></Field>
        <Field label="Refills every (days)"><input value={block.periodDays} inputMode="decimal" onChange={(event) => onChange({ ...block, periodDays: event.target.value })} /></Field>
      </div>
      <Field label="Approve this token to the contract first (optional)" hint="An ERC-20 the call spends, approved for at most the budget">
        <input value={block.approve} placeholder="0x…" onChange={(event) => onChange({ ...block, approve: event.target.value })} spellCheck={false} />
      </Field>
      <label className="kl-row kl-small">
        <input type="checkbox" checked={block.value} onChange={(event) => onChange({ ...block, value: event.target.checked })} />
        The call may send the native token, drawn from the budget
      </label>
    </div>
  );
}

/** Picks a protocol, a chain and an action from the registry, then hands a draft back. */
export function RegistryPicker({ entries, network, onPick, onCancel }: { entries: RegistryEntry[]; network: "mainnet" | "testnet" | null; onPick: (draft: RegistryDraft) => void; onCancel: () => void }) {
  const [entryId, setEntryId] = useState(entries[0]?.id ?? "");
  const entry = entries.find((item) => item.id === entryId);
  const chains = entry ? [...new Set(entry.deployments.map((item) => item.chain))] : [];
  const [chain, setChain] = useState<Chain | "">("");
  const at = (chain && chains.includes(chain) ? chain : chains[0]) as Chain | undefined;
  const actions = entry && at ? entry.deployments.filter((item) => item.chain === at).flatMap((item) => item.actions) : [];
  const [actionId, setActionId] = useState("");
  const action = actions.find((item) => item.id === actionId) ?? actions[0];
  const usable = at ? network === null || CHAINS[at].network === network : false;
  return (
    <div className="kl-stack">
      <div className="kl-fields">
        <Field label="Protocol">
          <select value={entryId} onChange={(event) => { setEntryId(event.target.value); setChain(""); setActionId(""); }}>
            {entries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        <Field label="Chain">
          <select value={at ?? ""} onChange={(event) => { setChain(event.target.value as Chain); setActionId(""); }}>
            {chains.map((item) => <option key={item} value={item}>{CHAINS[item].name}</option>)}
          </select>
        </Field>
        <Field label="Action">
          <select value={action?.id ?? ""} onChange={(event) => setActionId(event.target.value)}>
            {actions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </Field>
      </div>
      {action ? <span className="kl-small kl-muted">{action.description}</span> : null}
      {entry && at ? (
        <span className="kl-small kl-muted">
          {entry.deployments.filter((item) => item.chain === at).flatMap((item) => item.contracts).map((contract) => (
            <span key={contract.address}>{contract.label}: <a href={contract.source.url} target="_blank" rel="noreferrer">{contract.address}</a> (checked {contract.verified}) </span>
          ))}
        </span>
      ) : null}
      {!usable && at ? <p className="kl-small kl-muted">{CHAINS[at].name} is on mainnet: this server runs on testnet, so the role cannot be signed here yet.</p> : null}
      <span className="kl-row">
        <Button size="small" variant="primary" disabled={!entry || !at || !action || !usable} onClick={() => entry && at && action && onPick(newRegistryBlock(entry, at, action.id))}>Add this action</Button>
        <Button size="small" onClick={onCancel}>Cancel</Button>
      </span>
    </div>
  );
}

export function RegistryBlockFields({ block, entries, onChange }: { block: RegistryDraft; entries: RegistryEntry[]; onChange: (block: RegistryDraft) => void }) {
  const entry = entries.find((item) => item.id === block.entry);
  const action = entry?.deployments.filter((item) => item.chain === block.chain).flatMap((item) => item.actions).find((item) => item.id === block.action);
  if (!entry || !action) return <p className="kl-small kl-muted">This protocol is not in the registry any more.</p>;
  const offered = action.kind === "evm-call" ? action.tokens ?? [] : [];
  const outs = action.kind === "evm-call" ? (action.tokensOut ?? []).filter((symbol) => !block.tokens.includes(symbol)) : [];
  const toggle = (list: string[], symbol: string) => (list.includes(symbol) ? list.filter((item) => item !== symbol) : [...list, symbol]);
  const unit = action.kind === "near-call" ? "NEAR" : action.kind === "solana-program" ? "SOL" : action.budget === "native" ? "native token" : block.tokens[0] ?? "token";
  return (
    <div className="kl-stack">
      <span className="kl-small kl-muted">{`${CHAINS[block.chain].name} · ${action.description}`}</span>
      {offered.length ? (
        <div className="kl-row">
          <span className="kl-label">Tokens</span>
          {offered.map((symbol) => (
            <label key={symbol} className="kl-row kl-small"><input type="checkbox" checked={block.tokens.includes(symbol)} onChange={() => onChange({ ...block, tokens: toggle(block.tokens, symbol) })} />{symbol}</label>
          ))}
        </div>
      ) : null}
      {outs.length ? (
        <div className="kl-row">
          <span className="kl-label">Buy</span>
          {outs.map((symbol) => (
            <label key={symbol} className="kl-row kl-small"><input type="checkbox" checked={block.tokensOut.includes(symbol)} onChange={() => onChange({ ...block, tokensOut: toggle(block.tokensOut, symbol) })} />{symbol}</label>
          ))}
        </div>
      ) : null}
      {action.budget !== "none" ? (
        <div className="kl-fields">
          <Field label={`Budget (${unit})`}><input value={block.budget.amount} inputMode="decimal" onChange={(event) => onChange({ ...block, budget: { ...block.budget, amount: event.target.value } })} /></Field>
          <Field label="Refills every (days)"><input value={String(block.budget.periodDays)} inputMode="decimal" onChange={(event) => onChange({ ...block, budget: { ...block.budget, periodDays: Number(event.target.value) || 0 } })} /></Field>
        </div>
      ) : null}
    </div>
  );
}
