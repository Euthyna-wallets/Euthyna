/**
 * Agents' NEAR gas paid by Euthyna (NEP-366 meta transactions). The agent signs a delegate action
 * with its function-call key, for one call to its vault or to the sealed-orders contract; the
 * relayer puts it in a transaction it signs, and pays the gas. The agent's account then only needs
 * its storage.
 *
 * Checked before anything is sent: the sender is this agent, the receiver its vault or the
 * sealed-orders contract, one function call, no deposit, at most 300 Tgas, a valid signature.
 * The key itself is checked by NEAR (a function-call key cannot reach another contract anyway).
 * Capped per agent per day and in total per day, in memory.
 */
import { decodeSignedDelegate, relayAction } from "./delegate.js";
import { MemoryQuota, type Quota } from "./quota.js";

export type RelayOutcome = {
  transaction_outcome: { id: string };
  receipts_outcome: Array<{ id: string; outcome: { executor_id: string; logs: string[]; receipt_ids: string[]; status: unknown } }>;
  status: unknown;
};

export interface AgentRelayNear {
  relayDelegate(senderId: string, action: unknown): Promise<RelayOutcome>;
}

export class AgentRelayError extends Error {
  constructor(readonly status: 400 | 403 | 429, readonly code: string, message: string) {
    super(message);
  }
}

const MAX_GAS = 300_000_000_000_000n;
const DAY_MS = 86_400_000;

export class AgentRelay {
  constructor(
    private readonly near: AgentRelayNear,
    private readonly config: { sealedOrdersId: string | null; perAgentPerDay: number; totalPerDay: number },
    /** Where the day's relayed calls are counted: PostgreSQL in production (A-12). */
    private readonly quota: Quota = new MemoryQuota(),
  ) {}

  async relay(agent: { nearAccountId: string; vaultAccountId: string }, signedDelegate: string): Promise<{ receiverId: string; outcome: RelayOutcome }> {
    let delegate: ReturnType<typeof decodeSignedDelegate>;
    try {
      delegate = decodeSignedDelegate(signedDelegate);
    } catch {
      throw new AgentRelayError(400, "delegate_malformed", "signedDelegate is not a borsh SignedDelegate (base64)");
    }
    if (!delegate.signatureValid) throw new AgentRelayError(400, "delegate_signature", "the delegate's signature is not valid");
    if (delegate.senderId !== agent.nearAccountId) throw new AgentRelayError(403, "delegate_sender", "the delegate must come from this agent's account");
    const allowed = [agent.vaultAccountId, ...(this.config.sealedOrdersId ? [this.config.sealedOrdersId] : [])];
    if (!allowed.includes(delegate.receiverId)) throw new AgentRelayError(403, "delegate_receiver", `only calls to ${allowed.join(" or ")} are relayed`);
    if (delegate.actionCount !== 1 || !delegate.methodName || delegate.deposit !== 0n) {
      throw new AgentRelayError(403, "delegate_action", "one function call without deposit");
    }
    if (delegate.gas <= 0n || delegate.gas > MAX_GAS) throw new AgentRelayError(403, "delegate_gas", "at most 300 Tgas");

    const capped = () => new AgentRelayError(429, "relay_capped", "the daily quota of relayed calls is reached: the agent pays its gas itself");
    const agentKey = `relay:agent:${agent.nearAccountId}`;
    if (!(await this.quota.take(agentKey, 1n, BigInt(this.config.perAgentPerDay), DAY_MS))) throw capped();
    if (!(await this.quota.take("relay:all", 1n, BigInt(this.config.totalPerDay), DAY_MS))) {
      await this.quota.release(agentKey, 1n);
      throw capped();
    }
    const outcome = await this.near.relayDelegate(agent.nearAccountId, relayAction(signedDelegate));
    return { receiverId: delegate.receiverId, outcome };
  }
}
