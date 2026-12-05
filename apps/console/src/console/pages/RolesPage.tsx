/**
 * Roles & kits: what a member holding a role may do with the account, on which protocol, up to how
 * much. A role is written as blocks (pay, swap, lend, wrap, transfers) compiled as the kits are,
 * or as raw permissions; every change is an owners' proposal, signed in Requests.
 */
import { BASE_SEPOLIA, NEAR_TESTNET_TOKENS, describePermission, type Permission } from "@euthyna/core/roles";
import { SOLANA_DEVNET } from "@euthyna/sdk/solana";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { useAccounts } from "../account-context.js";
import { consoleApi, proposed, type Account, type Action, type Kit, type Role, type RoleBlocksInput } from "../api.js";
import { Button, Card, Empty, ErrorLine, Field, Loading, PageHead, duration, networkName, short } from "../ui.js";
import { TryCall } from "./MembersPage.js";
import { KitCard } from "./kit-form.js";
import { PROTOCOL_TITLES, ProtocolBlockFields, newProtocolBlock, protocolBlockInput, type ProtocolDraft } from "./protocol-blocks.js";
import { EVM_CALL_TITLE, EvmCallFields, REGISTRY_TITLE, RegistryBlockFields, RegistryPicker, evmCallBlockInput, newEvmCall, registryBlockInputs, type EvmCallDraft, type RegistryDraft } from "./registry-blocks.js";
import { CHAINS, type RegistryEntry } from "@euthyna/core/protocols";

const TOKENS = BASE_SEPOLIA.tokens;
const tokenName = (address: string) => TOKENS.find((token) => token.address.toLowerCase() === address.toLowerCase())?.symbol ?? short(address, 8);

/** A RoleView permission as the SDK's `describePermission` reads chain permissions. */
export function permissionLines(evm: Role["evm"][number]): { title: string; rules: string[] } {
  const chainId = Number(evm.network.replace(/^eip155:/, ""));
  if (chainId !== BASE_SEPOLIA.chainId) return { title: `${evm.function ?? "any function"} on ${evm.target} (${networkName(evm.network)})`, rules: [`${evm.conditions.length} condition(s)`] };
  const bytes = (hex: string) => Array.from({ length: (hex.length - 2) / 2 }, (_, index) => parseInt(hex.slice(2 + index * 2, 4 + index * 2), 16));
  const permission: Permission = { chain_id: chainId, target: bytes(evm.target), selector: evm.function ? bytes(evm.function) : null, conditions: evm.conditions as Permission["conditions"], allow_value: evm.allow_value };
  try {
    return describePermission(permission, { profile: BASE_SEPOLIA });
  } catch {
    return { title: `${evm.function ?? "any function"} on ${evm.target}`, rules: [] };
  }
}

/** A role's euro payout right in words: its budget per period and its ceiling, in euros (EURC, 6 decimals). */
export function bankPayoutLine(role: Role): string {
  if (!role.bank) return "";
  const euros = (units: string) => `${(Number(BigInt(units)) / 1e6).toLocaleString("en", { maximumFractionDigits: 2 })} EUR`;
  const budget = role.allowances.find((allowance) => allowance.key.toLowerCase() === role.bank!.allowance.toLowerCase());
  return [budget ? `${euros(budget.refill)} per ${duration(budget.period_seconds)}` : null, `at most ${euros(role.bank.max_per_payout)} per payout`].filter(Boolean).join(" · ");
}

function RoleCard({ account, role }: { account: Account; role: Role }) {
  const holders = role.members.filter((member) => member.active);
  return (
    <Card title={role.name} action={<Link className="kl-btn kl-btn-small" to={`/authority/roles/${encodeURIComponent(role.name)}`}>Open</Link>}>
      {role.evm.map((evm, index) => {
        const lines = permissionLines(evm);
        return (
          <div key={index} className="kl-kv">
            <span>{lines.title}</span>
            <b className="kl-small">{lines.rules.join(" · ") || "—"}</b>
          </div>
        );
      })}
      {(role.bitcoin ?? []).map((permission, index) => <div key={`b${index}`} className="kl-kv"><span>Bitcoin</span><b>{`${permission.recipients.length} address(es) · fee up to ${permission.max_fee_sats} sats`}</b></div>)}
      {role.solana.map((permission, index) => <div key={`s${index}`} className="kl-kv"><span>Solana · {permission.asset === "SOL" ? "SOL" : short(permission.asset, 6)}</span><b>{`${permission.recipients.length} recipient(s)`}</b></div>)}
      {role.near.map((permission, index) => <div key={`n${index}`} className="kl-kv"><span>NEAR · {NEAR_TESTNET_TOKENS.find((token) => token.accountId === permission.token)?.symbol ?? short(permission.token, 8)}</span><b>{`${permission.receivers.length} receiver(s)`}</b></div>)}
      {role.bank ? <div className="kl-kv"><span>Pays bank payees</span><b>{bankPayoutLine(role)}</b></div> : null}
      <div className="kl-kv"><span>Safeguards</span><b className="kl-small">{[role.delay ? `above ${role.delay.above}: waits ${duration(role.delay.seconds)}` : null, role.co_sign ? `above ${role.co_sign.above}: ${role.co_sign.role} co-signs` : null, role.velocity ? `${role.velocity.limit} per ${duration(role.velocity.window_seconds)}` : null].filter(Boolean).join(" · ") || "None"}</b></div>
      <div className="kl-kv"><span>Held by</span><b>{holders.length ? holders.map((member) => `${short(member.account, 14)}${member.kind === "agent" ? " (agent)" : ""}`).join(", ") : "Nobody"}</b></div>
      <div className="kl-kv"><span>Account</span><b>{account.name}</b></div>
    </Card>
  );
}

export function RolesPage() {
  const { account } = useAccounts();
  const navigate = useNavigate();
  const roles = useQuery({ queryKey: ["c-roles", account?.id], queryFn: () => consoleApi.roles(account!.id), enabled: Boolean(account) });
  const kits = useQuery({ queryKey: ["c-kits"], queryFn: consoleApi.kits, staleTime: 300_000 });
  if (!account) return <Empty>No account yet.</Empty>;
  return (
    <>
      <PageHead
        eyebrow={`Authority / ${account.name}`}
        title="Roles & kits"
        lead="What a member holding a role may do with this account. Anything else is refused by the account itself."
        actions={<Button variant="primary" onClick={() => navigate("/authority/roles/new")}>New role</Button>}
      />
      <ErrorLine error={roles.error} />
      {roles.isLoading ? <Loading /> : roles.data?.data.length ? (
        <div className="kl-grid-2">{roles.data.data.map((role) => <RoleCard key={role.name} account={account} role={role} />)}</div>
      ) : <Empty>This account has no role yet: no member can act with it.</Empty>}
      <h2 className="kl-h2">Kits</h2>
      <ErrorLine error={kits.error} />
      {kits.data?.data.length ? <div className="kl-grid-2">{kits.data.data.map((kit) => <KitCard key={kit.id} account={account} kit={kit} />)}</div> : kits.isLoading ? <Loading /> : <Empty>No kit on this network.</Empty>}
    </>
  );
}

// ---------- the role editor ----------

type Budget = { amount: string; periodDays: number };
export type BlockDraft =
  | { kind: "payments"; token: string; recipients: Array<{ address: string; label: string }>; budget: Budget }
  | { kind: "swap"; tokenIn: string; tokensOut: string[]; protocols: Array<"uniswap-v3" | "uniswap-v2">; budget: Budget; maxApproval: string }
  | { kind: "lending"; protocol: "aave-v3"; token: string; budget: Budget; maxApproval: string }
  | { kind: "wrap"; budget: Budget }
  | { kind: "solana-transfer"; token: string | null; recipients: Array<{ address: string; label: string }>; budget: Budget }
  | { kind: "near-transfer"; token: string; receivers: Array<{ accountId: string; label: string }>; budget: Budget; maxPerTransfer: string }
  /** Pay listed Bitcoin addresses: the budget (BTC) is charged with each amount and its network fee. */
  | { kind: "bitcoin-transfer"; recipients: Array<{ address: string; label: string }>; budget: Budget; maxFee: string }
  /** Pay the bank payees the owners voted, in euros: the vault sends EURC only to Noah's address for that payee. */
  | { kind: "bank-payout"; budget: Budget; maxPerPayout: string }
  | ProtocolDraft
  | RegistryDraft
  | EvmCallDraft;

/** Blocks the "Add:" buttons create directly; registry blocks come from the registry picker. */
type AddableKind = Exclude<BlockDraft["kind"], "registry">;

const byKind = (symbol: string) => TOKENS.find((token) => token.symbol === symbol)?.address ?? TOKENS[0]!.address;

export function newBlock(kind: AddableKind): BlockDraft {
  const budget = { amount: "100", periodDays: 1 };
  switch (kind) {
    case "evm-call":
      return newEvmCall();
    case "near-call":
    case "solana-program":
    case "hyperliquid":
      return newProtocolBlock(kind);
    case "payments":
      return { kind, token: byKind("USDC"), recipients: [], budget };
    case "swap":
      return { kind, tokenIn: byKind("USDC"), tokensOut: [byKind("WETH")], protocols: ["uniswap-v3"], budget, maxApproval: "100" };
    case "lending":
      return { kind, protocol: "aave-v3", token: byKind("WETH"), budget: { amount: "1", periodDays: 7 }, maxApproval: "1" };
    case "wrap":
      return { kind, budget: { amount: "1", periodDays: 1 } };
    case "solana-transfer":
      return { kind, token: SOLANA_DEVNET.tokens.find((token) => token.symbol === "USDC")?.mint ?? null, recipients: [], budget };
    case "near-transfer":
      return { kind, token: NEAR_TESTNET_TOKENS[0]!.accountId, receivers: [], budget, maxPerTransfer: "10" };
    case "bitcoin-transfer":
      return { kind, recipients: [], budget: { amount: "0.01", periodDays: 7 }, maxFee: "0.0001" };
    case "bank-payout":
      return { kind, budget: { amount: "1000", periodDays: 30 }, maxPerPayout: "500" };
  }
}

const BLOCK_TITLES: Record<BlockDraft["kind"], string> = {
  registry: REGISTRY_TITLE,
  "evm-call": EVM_CALL_TITLE,
  payments: "Pay",
  swap: "Swap",
  lending: "Lend",
  wrap: "Wrap",
  "solana-transfer": "Pay on Solana",
  "near-transfer": "Pay on NEAR",
  "bitcoin-transfer": "Pay in bitcoin",
  "bank-payout": "Pay bank payees",
  ...PROTOCOL_TITLES,
};

const isProtocol = (block: BlockDraft): block is ProtocolDraft => block.kind === "near-call" || block.kind === "solana-program" || block.kind === "hyperliquid";

/** The API's blocks: drafts are read from their text or compiled from the registry, the others sent as they are. */
export function blockInputs(block: BlockDraft): unknown[] {
  if (block.kind === "registry") return registryBlockInputs(block);
  if (block.kind === "evm-call") return [evmCallBlockInput(block)];
  return [isProtocol(block) ? protocolBlockInput(block) : block];
}

/** Lines of "address, label" into a list; a line without a label takes its address as one. */
function parseList(text: string): Array<{ address: string; label: string }> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [address, ...label] = line.split(",");
      return { address: address!.trim(), label: label.join(",").trim() || address!.trim().slice(0, 16) };
    });
}
const listText = (items: Array<{ address: string; label: string }>) => items.map((item) => `${item.address}, ${item.label}`).join("\n");

function BudgetFields({ budget, onChange, unit }: { budget: Budget; onChange: (budget: Budget) => void; unit: string }) {
  return (
    <>
      <Field label={`Budget (${unit})`}>
        <input value={budget.amount} inputMode="decimal" onChange={(event) => onChange({ ...budget, amount: event.target.value })} />
      </Field>
      <Field label="Refills every (days)">
        <input value={String(budget.periodDays)} inputMode="decimal" onChange={(event) => onChange({ ...budget, periodDays: Number(event.target.value) || 0 })} />
      </Field>
    </>
  );
}

function TokenSelect({ value, onChange, label, only }: { value: string; onChange: (address: string) => void; label: string; only?: string[] }) {
  return (
    <Field label={label}>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {TOKENS.filter((token) => !only || only.includes(token.symbol)).map((token) => (
          <option key={token.address} value={token.address}>{token.symbol}</option>
        ))}
      </select>
    </Field>
  );
}

export function BlockEditor({ block, onChange, onRemove, payees, registry = [] }: { block: BlockDraft; onChange: (block: BlockDraft) => void; onRemove: () => void; payees: Array<{ address: string; label: string }>; registry?: RegistryEntry[] }) {
  if (block.kind === "registry" || block.kind === "evm-call") {
    return (
      <section className="kl-block">
        <div className="kl-block-head">
          <span className="kl-label" style={{ color: "var(--text)" }}>{block.kind === "registry" ? block.name : BLOCK_TITLES[block.kind]}</span>
          <Button size="small" variant="danger" onClick={onRemove}>Remove</Button>
        </div>
        <div className="kl-card-body">
          {block.kind === "registry" ? <RegistryBlockFields block={block} entries={registry} onChange={onChange} /> : <EvmCallFields block={block} onChange={onChange} />}
        </div>
      </section>
    );
  }
  return (
    <section className="kl-block">
      <div className="kl-block-head">
        <span className="kl-label" style={{ color: "var(--text)" }}>{BLOCK_TITLES[block.kind]}</span>
        <Button size="small" variant="danger" onClick={onRemove}>Remove</Button>
      </div>
      <div className="kl-card-body">
        {isProtocol(block) ? <ProtocolBlockFields block={block} onChange={onChange} /> : null}
        {isProtocol(block) ? null : <div className="kl-fields">
          {block.kind === "payments" ? (
            <>
              <TokenSelect label="Token" value={block.token} onChange={(token) => onChange({ ...block, token })} only={["USDC", "EURC", "TestUSDC"]} />
              <BudgetFields budget={block.budget} unit={tokenName(block.token)} onChange={(budget) => onChange({ ...block, budget })} />
            </>
          ) : block.kind === "swap" ? (
            <>
              <TokenSelect label="Sell" value={block.tokenIn} onChange={(tokenIn) => onChange({ ...block, tokenIn })} />
              <TokenSelect label="Buy" value={block.tokensOut[0] ?? ""} onChange={(token) => onChange({ ...block, tokensOut: [token] })} />
              <BudgetFields budget={block.budget} unit={tokenName(block.tokenIn)} onChange={(budget) => onChange({ ...block, budget })} />
              <Field label={`Largest approval (${tokenName(block.tokenIn)})`}>
                <input value={block.maxApproval} inputMode="decimal" onChange={(event) => onChange({ ...block, maxApproval: event.target.value })} />
              </Field>
            </>
          ) : block.kind === "lending" ? (
            <>
              <TokenSelect label="Deposit on Aave V3" value={block.token} onChange={(token) => onChange({ ...block, token })} only={["WETH", "USDC (Aave test)"]} />
              <BudgetFields budget={block.budget} unit={tokenName(block.token)} onChange={(budget) => onChange({ ...block, budget })} />
              <Field label={`Largest approval (${tokenName(block.token)})`}>
                <input value={block.maxApproval} inputMode="decimal" onChange={(event) => onChange({ ...block, maxApproval: event.target.value })} />
              </Field>
            </>
          ) : block.kind === "wrap" ? (
            <BudgetFields budget={block.budget} unit="ETH" onChange={(budget) => onChange({ ...block, budget })} />
          ) : block.kind === "solana-transfer" ? (
            <>
              <Field label="Token">
                <select value={block.token ?? "SOL"} onChange={(event) => onChange({ ...block, token: event.target.value === "SOL" ? null : event.target.value })}>
                  {SOLANA_DEVNET.tokens.map((token) => <option key={token.symbol} value={token.mint ?? "SOL"}>{token.symbol}</option>)}
                </select>
              </Field>
              <BudgetFields budget={block.budget} unit={SOLANA_DEVNET.tokens.find((token) => token.mint === block.token)?.symbol ?? "SOL"} onChange={(budget) => onChange({ ...block, budget })} />
            </>
          ) : block.kind === "near-transfer" ? (
            <>
              <Field label="Token">
                <select value={block.token} onChange={(event) => onChange({ ...block, token: event.target.value })}>
                  {NEAR_TESTNET_TOKENS.map((token) => <option key={token.accountId} value={token.accountId}>{token.symbol}</option>)}
                </select>
              </Field>
              <BudgetFields budget={block.budget} unit={NEAR_TESTNET_TOKENS.find((token) => token.accountId === block.token)?.symbol ?? "units"} onChange={(budget) => onChange({ ...block, budget })} />
              <Field label="At most per transfer">
                <input value={block.maxPerTransfer} inputMode="decimal" onChange={(event) => onChange({ ...block, maxPerTransfer: event.target.value })} />
              </Field>
            </>
          ) : block.kind === "bitcoin-transfer" ? (
            <>
              <BudgetFields budget={block.budget} unit="BTC" onChange={(budget) => onChange({ ...block, budget })} />
              <Field label="Network fee, at most per transaction (BTC)">
                <input value={block.maxFee} inputMode="decimal" onChange={(event) => onChange({ ...block, maxFee: event.target.value })} />
              </Field>
            </>
          ) : block.kind === "bank-payout" ? (
            <>
              <BudgetFields budget={block.budget} unit="EUR" onChange={(budget) => onChange({ ...block, budget })} />
              <Field label="At most per payout (EUR)">
                <input value={block.maxPerPayout} inputMode="decimal" onChange={(event) => onChange({ ...block, maxPerPayout: event.target.value })} />
              </Field>
            </>
          ) : null}
        </div>}
        {block.kind === "bank-payout" ? (
          <span className="kl-small kl-muted">
            Pays only the bank payees the owners voted under Payees. The account sends EURC to the deposit address Noah gives for that payee, never to an address the agent names; Noah then pays the bank account.
          </span>
        ) : null}
        {block.kind === "payments" ? (
          <>
            <span className="kl-label">Payees it may pay</span>
            {payees.length === 0 ? <span className="kl-small kl-muted">This account has no payee yet: add them under Payees first.</span> : payees.map((payee) => {
              const on = block.recipients.some((recipient) => recipient.address.toLowerCase() === payee.address.toLowerCase());
              return (
                <label key={payee.address} className="kl-row kl-small">
                  <input type="checkbox" checked={on} onChange={() => onChange({ ...block, recipients: on ? block.recipients.filter((recipient) => recipient.address.toLowerCase() !== payee.address.toLowerCase()) : [...block.recipients, payee] })} />
                  {payee.label} <span className="kl-code">{short(payee.address, 8)}</span>
                </label>
              );
            })}
          </>
        ) : null}
        {block.kind === "swap" ? (
          <span className="kl-row kl-small">
            {(["uniswap-v3", "uniswap-v2"] as const).map((protocol) => (
              <label key={protocol} className="kl-row">
                <input type="checkbox" checked={block.protocols.includes(protocol)} onChange={() => onChange({ ...block, protocols: block.protocols.includes(protocol) ? block.protocols.filter((item) => item !== protocol) : [...block.protocols, protocol] })} />
                {BASE_SEPOLIA.protocols[protocol].name}
              </label>
            ))}
            <span className="kl-muted">The tokens bought come back to the account only.</span>
          </span>
        ) : null}
        {block.kind === "lending" ? <span className="kl-small kl-muted">Withdrawals go back to the account only.</span> : null}
        {block.kind === "solana-transfer" ? (
          <Field label="Wallets it may pay (one per line: address, label)">
            <textarea rows={3} value={listText(block.recipients)} onChange={(event) => onChange({ ...block, recipients: parseList(event.target.value) })} spellCheck={false} />
          </Field>
        ) : null}
        {block.kind === "bitcoin-transfer" ? (
          <>
            <Field label="Addresses it may pay (one per line: address, label)">
              <textarea rows={3} value={listText(block.recipients)} onChange={(event) => onChange({ ...block, recipients: parseList(event.target.value) })} spellCheck={false} />
            </Field>
            <span className="kl-small kl-muted">The budget is charged with each amount and its network fee when the account accepts the payment, and does not come back. Needs vault version 18.</span>
          </>
        ) : null}
        {block.kind === "near-transfer" ? (
          <Field label="Accounts it may pay (one per line: account, label)">
            <textarea rows={3} value={block.receivers.map((item) => `${item.accountId}, ${item.label}`).join("\n")} onChange={(event) => onChange({ ...block, receivers: parseList(event.target.value).map((item) => ({ accountId: item.address, label: item.label })) })} spellCheck={false} />
          </Field>
        ) : null}
      </div>
    </section>
  );
}

type Safeguards = { delayAbove: string; delayHours: string; coSignAbove: string; coSignRole: string; velocityLimit: string; velocityHours: string; agentCoSigners?: boolean };

/** The editor's safeguards as the API takes them; blank fields mean none. */
export function safeguardsInput(value: Safeguards): Pick<RoleBlocksInput, "delay" | "co_sign" | "velocity" | "agent_co_signers"> {
  const hours = (text: string) => Math.round(Number(text) * 3_600);
  return {
    ...(value.agentCoSigners === undefined ? {} : { agent_co_signers: value.agentCoSigners }),
    delay: value.delayAbove && value.delayHours ? { above: value.delayAbove, seconds: hours(value.delayHours) } : null,
    co_sign: value.coSignAbove && value.coSignRole ? { above: value.coSignAbove, role: value.coSignRole } : null,
    velocity: value.velocityLimit && value.velocityHours ? { limit: value.velocityLimit, window_seconds: hours(value.velocityHours) } : null,
  };
}

export function RoleEditorPage() {
  const { name: param = "new" } = useParams();
  const isNew = param === "new";
  const { account } = useAccounts();
  const queryClient = useQueryClient();
  const role = useQuery({ queryKey: ["c-role", account?.id, param], queryFn: () => consoleApi.role(account!.id, param), enabled: Boolean(account) && !isNew, retry: false });
  const roles = useQuery({ queryKey: ["c-roles", account?.id], queryFn: () => consoleApi.roles(account!.id), enabled: Boolean(account) });
  const payees = useQuery({ queryKey: ["c-payees", account?.id], queryFn: () => consoleApi.payees(account!.id), enabled: Boolean(account) });
  const agents = useQuery({ queryKey: ["c-agents", account?.id], queryFn: () => consoleApi.agents(account!.id), enabled: Boolean(account) });
  const [name, setName] = useState(isNew ? "" : param);
  const [blocks, setBlocks] = useState<BlockDraft[]>([]);
  const [raw, setRaw] = useState<string | null>(null);
  const [safeguards, setSafeguards] = useState<Safeguards>({ delayAbove: "", delayHours: "", coSignAbove: "", coSignRole: "", velocityLimit: "", velocityHours: "" });
  const [tryAgent, setTryAgent] = useState("");
  const [picking, setPicking] = useState(false);
  const registryAll = useQuery({ queryKey: ["c-protocols", "all"], queryFn: () => consoleApi.protocols("all") });
  const registryOwn = useQuery({ queryKey: ["c-protocols", "own"], queryFn: () => consoleApi.protocols("own") });
  // The server's network, as its own registry says: it lists that network's chains only.
  const serverNetwork = registryOwn.data ? (registryOwn.data.data[0] ? CHAINS[registryOwn.data.data[0].deployments[0]!.chain].network : "testnet") : null;
  const propose = useMutation<Action>({
    mutationFn: async () => {
      if (raw !== null) return consoleApi.putRoleRaw(account!.id, name, JSON.parse(raw));
      // Protocol rights the role holds and the new blocks drop are removed, not left behind.
      const held = role.data ? (role.data.near_calls?.length ?? 0) + (role.data.solana_programs?.length ?? 0) + (role.data.hyperliquid ? 1 : 0) > 0 : false;
      // A bank payout right the role holds and the new blocks drop is removed too.
      const bankDropped = Boolean(role.data?.bank) && !blocks.some((block) => block.kind === "bank-payout");
      // And a Bitcoin right the new blocks drop.
      const bitcoinDropped = Boolean(role.data?.bitcoin?.length) && !blocks.some((block) => block.kind === "bitcoin-transfer");
      return consoleApi.putRoleBlocks(account!.id, name, { blocks: blocks.flatMap(blockInputs), ...safeguardsInput(safeguards), ...(held ? { clear_protocol_rights: true } : {}), ...(bankDropped ? { clear_bank_payout: true } : {}), ...(bitcoinDropped ? { clear_bitcoin: true } : {}) });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", account!.id] }),
  });
  const remove = useMutation<Action>({ mutationFn: () => consoleApi.deleteRole(account!.id, name), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", account!.id] }) });
  if (!account) return <Empty>No account yet.</Empty>;
  const holders = (agents.data?.data ?? []).filter((agent) => agent.roles.includes(name) && agent.status === "active");
  const tryWith = holders.find((agent) => agent.id === tryAgent) ?? holders[0];
  const otherRoles = (roles.data?.data ?? []).map((item) => item.name).filter((item) => item !== name);
  return (
    <>
      <PageHead
        eyebrow={`Authority / Roles · ${account.name}`}
        title={isNew ? "New role" : param}
        lead="Blocks say what the role may do, on which protocol, up to how much. Writing a role replaces it whole; the owners sign it, then it waits for the account's delay."
        actions={<Link className="kl-btn" to="/authority/roles">All roles</Link>}
      />
      <div className="kl-split">
        <div className="kl-stack">
          {isNew ? (
            <Field label="Role name" hint="2 to 32 lowercase letters, digits or dashes">
              <input value={name} onChange={(event) => setName(event.target.value)} pattern="^[a-z][a-z0-9-]{1,31}$" />
            </Field>
          ) : null}
          {!isNew && role.data ? (
            <Card title="As the account holds it now">
              {role.data.evm.map((evm, index) => {
                const lines = permissionLines(evm);
                return <div key={index} className="kl-kv"><span>{lines.title}</span><b className="kl-small">{lines.rules.join(" · ") || "—"}</b></div>;
              })}
              {role.data.evm.length === 0 ? <Empty>No EVM permission.</Empty> : null}
              {(role.data.near_calls ?? []).map((call, index) => <div key={`nc${index}`} className="kl-kv"><span>NEAR · {call.contract}.{call.method}</span><b className="kl-small">{`${call.conditions.length} condition(s) · ${call.max_gas_tgas} Tgas${call.charge ? " · budget" : ""}`}</b></div>)}
              {(role.data.solana_programs ?? []).map((program, index) => <div key={`sp${index}`} className="kl-kv"><span>Solana · {short(program.program, 8)}</span><b className="kl-small">{`${program.accounts.length} account rule(s) · ${program.data.length} data rule(s)`}</b></div>)}
              {role.data.hyperliquid ? <div className="kl-kv"><span>Hyperliquid · assets {role.data.hyperliquid.assets.join(", ")}</span><b className="kl-small">{`${role.data.hyperliquid.reduce_only ? "reduce-only · " : ""}leverage ≤ ${role.data.hyperliquid.max_leverage}`}</b></div> : null}
            </Card>
          ) : null}
          <ErrorLine error={role.error} />
          {raw === null ? (
            <>
              {blocks.map((block, index) => (
                <BlockEditor
                  key={index}
                  block={block}
                  payees={payees.data?.data ?? []}
                  registry={registryAll.data?.data ?? []}
                  onChange={(next) => setBlocks(blocks.map((item, at) => (at === index ? next : item)))}
                  onRemove={() => setBlocks(blocks.filter((_, at) => at !== index))}
                />
              ))}
              {picking ? (
                <Card title="Add a protocol">
                  <div className="kl-card-body">
                    {registryAll.data?.data.length ? (
                      <RegistryPicker
                        entries={registryAll.data.data}
                        network={serverNetwork}
                        onPick={(draft) => { setBlocks([...blocks, draft]); setPicking(false); }}
                        onCancel={() => setPicking(false)}
                      />
                    ) : registryAll.isLoading ? <Loading /> : <Empty>The registry could not be read.</Empty>}
                  </div>
                </Card>
              ) : null}
              <span className="kl-row">
                <Button size="small" variant="primary" onClick={() => setPicking(true)}>Add a protocol</Button>
                {(Object.keys(BLOCK_TITLES) as BlockDraft["kind"][]).filter((kind): kind is AddableKind => kind !== "registry").map((kind) => (
                  <Button key={kind} size="small" onClick={() => setBlocks([...blocks, newBlock(kind)])}>{`Add: ${BLOCK_TITLES[kind].toLowerCase()}`}</Button>
                ))}
                <Button size="small" onClick={() => setRaw(JSON.stringify({ evm: [], evm_fees: { gas_limit: "500000", max_fee_per_gas: "1000000000", max_priority_fee_per_gas: "1000000000", max_total_fee: "500000000000000" } }, null, 2))}>
                  Advanced: raw permissions
                </Button>
              </span>
            </>
          ) : (
            <Card title="Raw permissions" action={<Button size="small" onClick={() => setRaw(null)}>Back to blocks</Button>}>
              <div className="kl-card-body">
                <span className="kl-small kl-muted">The role written as the vault holds it (RoleWrite in the API reference): any contract, any function, with conditions on its arguments. For calls no block covers.</span>
                <Field label="RoleWrite (JSON)">
                  <textarea rows={14} value={raw} onChange={(event) => setRaw(event.target.value)} spellCheck={false} />
                </Field>
              </div>
            </Card>
          )}
        </div>
        <div className="kl-stack">
          {raw === null ? (
            <Card title="Safeguards for the whole role">
              <div className="kl-card-body">
                <span className="kl-small kl-muted">Amounts in the base units the account measures (6 decimals for USDC: 1000000 is 1 USDC).</span>
                <div className="kl-fields">
                  <Field label="Above this, wait"><input value={safeguards.delayAbove} inputMode="numeric" onChange={(event) => setSafeguards({ ...safeguards, delayAbove: event.target.value })} /></Field>
                  <Field label="Hours"><input value={safeguards.delayHours} inputMode="decimal" onChange={(event) => setSafeguards({ ...safeguards, delayHours: event.target.value })} /></Field>
                </div>
                <div className="kl-fields">
                  <Field label="Above this, co-sign"><input value={safeguards.coSignAbove} inputMode="numeric" onChange={(event) => setSafeguards({ ...safeguards, coSignAbove: event.target.value })} /></Field>
                  <Field label="By a member of">
                    <select value={safeguards.coSignRole} onChange={(event) => setSafeguards({ ...safeguards, coSignRole: event.target.value })}>
                      <option value="">—</option>
                      {otherRoles.map((item) => <option key={item}>{item}</option>)}
                    </select>
                  </Field>
                </div>
                <label className="kl-row kl-small">
                  <input type="checkbox" checked={safeguards.agentCoSigners ?? role.data?.agent_co_signers ?? false} onChange={(event) => setSafeguards({ ...safeguards, agentCoSigners: event.target.checked })} />
                  Agents holding that role may co-sign (never their own operations)
                </label>
                <div className="kl-fields">
                  <Field label="At most"><input value={safeguards.velocityLimit} inputMode="numeric" onChange={(event) => setSafeguards({ ...safeguards, velocityLimit: event.target.value })} /></Field>
                  <Field label="Per hours"><input value={safeguards.velocityHours} inputMode="decimal" onChange={(event) => setSafeguards({ ...safeguards, velocityHours: event.target.value })} /></Field>
                </div>
              </div>
            </Card>
          ) : null}
          {!isNew ? (
            <Card title="Try a call">
              <div className="kl-card-body">
                {holders.length === 0 ? <span className="kl-small kl-muted">No agent holds this role on this account yet.</span> : (
                  <>
                    <Field label="As">
                      <select value={tryWith?.id ?? ""} onChange={(event) => setTryAgent(event.target.value)}>
                        {holders.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                      </select>
                    </Field>
                    {tryWith ? <TryCall account={account} agent={tryWith} /> : null}
                    <span className="kl-small kl-muted">Asks the account as it is now, before your changes.</span>
                  </>
                )}
              </div>
            </Card>
          ) : null}
          <div className="kl-notice kl-stack">
            <span>Saving needs the owners of {account.name} to sign it in Requests, then it waits for the account's delay.</span>
            <span className="kl-row">
              <Button variant="primary" size="small" disabled={propose.isPending || !name || (raw === null && blocks.length === 0)} onClick={() => propose.mutate()}>
                {propose.isPending ? "Proposing…" : "Propose changes"}
              </Button>
              {!isNew ? <Button variant="danger" size="small" disabled={remove.isPending} onClick={() => remove.mutate()}>Propose removing it</Button> : null}
            </span>
          </div>
          <ErrorLine error={propose.error ?? remove.error} />
          {propose.data ? <p className="kl-notice">{proposed(propose.data)}</p> : null}
          {remove.data ? <p className="kl-notice">{proposed(remove.data)}</p> : null}
        </div>
      </div>
    </>
  );
}
