import { Field } from "../ui.js";

/**
 * Role blocks for protocols outside EVM: a NEAR contract's method, a Solana instruction,
 * Hyperliquid trading. The editor keeps them as text the person types; `protocolBlockInput`
 * reads that text into the API's block (`RoleBlocks` in the API reference), or says what is
 * wrong with it. Nothing here decides: the vault checks every call against what is signed.
 */

type Budget = { amount: string; periodDays: number };

export type ProtocolDraft =
  | { kind: "near-call"; contract: string; method: string; conditions: string; maxDeposit: string; maxGasTgas: string; budget: string; periodDays: string; chargeFrom: string }
  | { kind: "solana-program"; program: string; discriminator: string; dataLen: string; accountCount: string; accounts: string; writable: string; data: string; budget: string; periodDays: string; chargeOffset: string }
  | {
      kind: "hyperliquid";
      assets: string;
      side: "" | "buy" | "sell";
      reduceOnly: boolean;
      maxSize: string;
      maxNotionalUsd: string;
      budget: string;
      periodDays: string;
      maxLeverage: string;
      allowCross: boolean;
      allowCancel: boolean;
      transfers: string;
      transfersDays: string;
    };

export const PROTOCOL_TITLES: Record<ProtocolDraft["kind"], string> = {
  "near-call": "Call a NEAR contract",
  "solana-program": "Call a Solana program",
  hyperliquid: "Trade on Hyperliquid",
};

export function newProtocolBlock(kind: ProtocolDraft["kind"]): ProtocolDraft {
  switch (kind) {
    case "near-call":
      return { kind, contract: "", method: "ft_transfer_call", conditions: "", maxDeposit: "1", maxGasTgas: "100", budget: "", periodDays: "1", chargeFrom: "amount" };
    case "solana-program":
      return { kind, program: "", discriminator: "", dataLen: "", accountCount: "", accounts: "", writable: "", data: "", budget: "", periodDays: "1", chargeOffset: "" };
    case "hyperliquid":
      return { kind, assets: "", side: "", reduceOnly: false, maxSize: "", maxNotionalUsd: "", budget: "", periodDays: "1", maxLeverage: "1", allowCross: false, allowCancel: true, transfers: "", transfersDays: "7" };
  }
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
const budgetOf = (amount: string, days: string): Budget | undefined => (amount.trim() ? { amount: amount.trim(), periodDays: Number(days) || 0 } : undefined);
const numbers = (text: string) => text.split(",").map((item) => item.trim()).filter(Boolean).map(Number);

/**
 * One condition a line: `path op value`. The path is dotted (`msg.@json.actions.0.token_out`);
 * ops: `=` (a JSON value), `in` (JSON values separated by commas), `<=`, `>=` (integers),
 * `is vault`, `absent`.
 */
export function parseNearConditions(text: string): Array<{ path: string[]; check: Record<string, unknown> }> {
  return lines(text).map((line) => {
    const match = /^(\S+)\s+(=|in|<=|>=|is vault|absent)\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Condition not understood: "${line}" (path, then =, in, <=, >=, is vault or absent)`);
    const [, dotted, op, rest] = match as unknown as [string, string, string, string];
    const path = dotted.split(".");
    const value = rest.trim();
    const jsonValue = (text: string) => {
      try {
        JSON.parse(text);
      } catch {
        throw new Error(`Not a JSON value in "${line}": ${text} (strings take quotes: "wrap.near")`);
      }
      return text;
    };
    switch (op) {
      case "=":
        return { path, check: { op: "eq", value: jsonValue(value) } };
      case "in":
        return { path, check: { op: "one_of", value: splitJson(value).map(jsonValue) } };
      case "<=":
      case ">=":
        if (!/^\d+$/.test(value)) throw new Error(`An integer in "${line}"`);
        return { path, check: { op: op === "<=" ? "lte" : "gte", value } };
      case "is vault":
        return { path, check: { op: "is_vault" } };
      default:
        return { path, check: { op: "absent" } };
    }
  });
}

/** Comma-separated JSON values, commas inside strings kept. */
function splitJson(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' && text[i - 1] !== "\\") quoted = !quoted;
    if (c === "," && !quoted) {
      out.push(current.trim());
      current = "";
    } else current += c;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** `index rule`, rule: `vault`, `address X`, `one of X, Y`, `vault token MINT`, `vault token2022 MINT`. */
export function parseSolanaAccounts(text: string): Array<{ index: number; is: unknown }> {
  return lines(text).map((line) => {
    const match = /^(\d+)\s+(vault token2022|vault token|vault|address|one of)\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Account rule not understood: "${line}"`);
    const [, index, rule, rest] = match as unknown as [string, string, string, string];
    const value = rest.trim();
    const is = rule === "vault" ? "vault"
      : rule === "address" ? { address: value }
      : rule === "one of" ? { oneOf: value.split(",").map((item) => item.trim()).filter(Boolean) }
      : rule === "vault token" ? { vaultTokenAccount: value }
      : { vaultToken2022Account: value };
    return { index: Number(index), is };
  });
}

/** `offset field check`, field: u8, u16_le, u32_le, u64_le, address; check: `= 0x…`, `<= N`, `>= N`, `is vault`. */
export function parseSolanaData(text: string): Array<{ offset: number; field: string; check: unknown }> {
  return lines(text).map((line) => {
    const match = /^(\d+)\s+(u8|u16_le|u32_le|u64_le|address)\s+(=|<=|>=|is vault)\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Data rule not understood: "${line}"`);
    const [, offset, field, op, rest] = match as unknown as [string, string, string, string, string];
    const value = rest.trim();
    const check = op === "is vault" ? "is_vault" : op === "=" ? { eq: value } : op === "<=" ? { lte: value } : { gte: value };
    return { offset: Number(offset), field, check };
  });
}

/** The API's block for a protocol draft. */
export function protocolBlockInput(draft: ProtocolDraft): Record<string, unknown> {
  if (draft.kind === "near-call") {
    const budget = budgetOf(draft.budget, draft.periodDays);
    const from = draft.chargeFrom.trim();
    return {
      kind: draft.kind,
      contract: draft.contract.trim(),
      method: draft.method.trim(),
      conditions: parseNearConditions(draft.conditions),
      maxDeposit: draft.maxDeposit.trim(),
      maxGasTgas: Number(draft.maxGasTgas),
      ...(budget ? { budget, chargeFrom: from === "deposit" ? "deposit" : { arg: from.split(".") } } : {}),
    };
  }
  if (draft.kind === "solana-program") {
    const budget = budgetOf(draft.budget, draft.periodDays);
    return {
      kind: draft.kind,
      program: draft.program.trim(),
      discriminator: draft.discriminator.trim().startsWith("0x") ? draft.discriminator.trim() : `0x${draft.discriminator.trim()}`,
      ...(draft.dataLen.trim() ? { dataLen: Number(draft.dataLen) } : {}),
      ...(draft.accountCount.trim() ? { accountCount: Number(draft.accountCount) } : {}),
      accounts: parseSolanaAccounts(draft.accounts),
      ...(draft.writable.trim() ? { writable: numbers(draft.writable) } : {}),
      data: parseSolanaData(draft.data),
      ...(budget ? { budget, chargeOffset: Number(draft.chargeOffset) } : {}),
    };
  }
  const budget = budgetOf(draft.budget, draft.periodDays);
  const transfers = budgetOf(draft.transfers, draft.transfersDays);
  return {
    kind: draft.kind,
    assets: numbers(draft.assets),
    ...(draft.side ? { side: draft.side } : {}),
    reduceOnly: draft.reduceOnly,
    maxSize: draft.maxSize.trim(),
    maxNotionalUsd: draft.maxNotionalUsd.trim(),
    ...(budget ? { budget } : {}),
    maxLeverage: Number(draft.maxLeverage),
    allowCross: draft.allowCross,
    allowCancel: draft.allowCancel,
    ...(transfers ? { transfers } : {}),
  };
}

export function ProtocolBlockFields({ block, onChange }: { block: ProtocolDraft; onChange: (block: ProtocolDraft) => void }) {
  const text = (key: string, label: string, hint?: string, rows?: number) => {
    const value = (block as Record<string, unknown>)[key] as string;
    const set = (next: string) => onChange({ ...block, [key]: next } as ProtocolDraft);
    return (
      <Field label={label} {...(hint ? { hint } : {})}>
        {rows ? <textarea rows={rows} value={value} onChange={(event) => set(event.target.value)} spellCheck={false} /> : <input value={value} onChange={(event) => set(event.target.value)} spellCheck={false} />}
      </Field>
    );
  };
  if (block.kind === "near-call") {
    return (
      <>
        <div className="kl-fields">
          {text("contract", "Contract")}
          {text("method", "Method")}
          {text("maxDeposit", "Largest deposit (yoctoNEAR)")}
          {text("maxGasTgas", "Largest gas (Tgas)")}
        </div>
        {text("conditions", "Conditions on the arguments, one a line", 'e.g. receiver_id = "v2.ref-finance.near" · amount <= 5000000 · msg.@json.actions.0.token_out in "wrap.near" · memo absent', 4)}
        <div className="kl-fields">
          {text("budget", "Budget per period (base units, required)")}
          {text("periodDays", "Refills every (days)")}
          {text("chargeFrom", "Charged from", "deposit, or the argument's path (amount)")}
        </div>
        <span className="kl-small kl-muted">The account sends the arguments it checked, written again; a key given twice is refused.</span>
      </>
    );
  }
  if (block.kind === "solana-program") {
    return (
      <>
        <div className="kl-fields">
          {text("program", "Program (base58)")}
          {text("discriminator", "Instruction (hex)", "Anchor: 8 bytes; SPL programs: 1")}
          {text("dataLen", "Data length (optional)")}
          {text("accountCount", "Number of accounts (optional)")}
        </div>
        {text("accounts", "Accounts, one rule a line", "e.g. 0 vault token <mint> · 1 one of <a>, <b> · 2 vault", 3)}
        {text("writable", "Writable positions (optional)", "e.g. 0, 1")}
        {text("data", "Data fields, one rule a line", "e.g. 1 u64_le <= 5000000 · 9 address is vault", 3)}
        <div className="kl-fields">
          {text("budget", "Budget per period (base units, required)")}
          {text("periodDays", "Refills every (days)")}
          {text("chargeOffset", "Charged from the u64 at offset")}
        </div>
        <span className="kl-small kl-muted">The company wallet pays and signs alone; every instruction must match a rule of the role.</span>
      </>
    );
  }
  const check = (key: "reduceOnly" | "allowCross" | "allowCancel", label: string) => (
    <label className="kl-row kl-small">
      <input type="checkbox" checked={block[key]} onChange={() => onChange({ ...block, [key]: !block[key] })} />
      {label}
    </label>
  );
  return (
    <>
      <div className="kl-fields">
        {text("assets", "Assets (indexes)", "perps: index in meta.universe; spot: 10000 + index")}
        <Field label="Side">
          <select value={block.side} onChange={(event) => onChange({ ...block, side: event.target.value as "" | "buy" | "sell" })}>
            <option value="">Buy and sell</option>
            <option value="buy">Buy only</option>
            <option value="sell">Sell only</option>
          </select>
        </Field>
        {text("maxSize", "Largest order (asset units)")}
        {text("maxNotionalUsd", "Largest order (USD)")}
        {text("budget", "Traded per period (USD, required)")}
        {text("periodDays", "Refills every (days)")}
        {text("maxLeverage", "Highest leverage")}
        {text("transfers", "Moved per period (USDC, optional)")}
      </div>
      <span className="kl-row">
        {check("reduceOnly", "Reduce-only")}
        {check("allowCross", "Cross margin")}
        {check("allowCancel", "Cancel orders")}
      </span>
      <span className="kl-small kl-muted">Funds only ever move to the company's own address. Agent wallets are never approved: the account signs each action itself.</span>
    </>
  );
}
