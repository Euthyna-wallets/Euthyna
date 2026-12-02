import { MemoryQuota, type Quota } from "./quota.js";

/**
 * Keeps agents' NEAR accounts funded. Their calls to the vault go through Euthyna's relay
 * (agent-relay.ts, NEP-366): the relayer pays the gas, so an agent's account only holds its storage
 * and a small margin (`belowYocto` / `toYocto`).
 *
 * A call an agent signs and sends itself (a sealed order) reserves its gas up front at a
 * pessimistic price: a 300 Tgas call needs about 0.3 NEAR available even when it costs a hundredth
 * of that. Before such a call the agent asks (`POST /v1/agent/gas`), and only then is it brought to
 * `heavy.toYocto`.
 *
 * Capped per agent and per day, and in total per day, so a compromised agent key cannot drain the
 * relayer.
 */
export interface AgentGasConfig {
  belowYocto: bigint;
  toYocto: bigint;
  /** Before a call the agent sends itself: below this, brought up to `toYocto`. Absent: as above. */
  heavy?: { belowYocto: bigint; toYocto: bigint } | undefined;
  perAgentPerDay: number;
  totalPerDayYocto: bigint;
}

interface GasNear {
  getAccount(accountId: string): Promise<{ amount: string; locked?: string; storage_usage?: number }>;
  executeActions(receiverId: string, actions: Array<{ type: "Transfer"; depositYocto: string }>): Promise<string>;
}

/** What storage keeps locked on an account: 10^19 yoctoNEAR per byte. */
const STORAGE_YOCTO_PER_BYTE = 10_000_000_000_000_000_000n;
const CHECK_EVERY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export class AgentGasKeeper {
  private readonly checkedAt = new Map<string, number>();
  private readonly busy = new Set<string>();

  constructor(
    private readonly near: GasNear,
    private readonly config: AgentGasConfig,
    private readonly now: () => number = () => Date.now(),
    private readonly log: (event: Record<string, unknown>) => void = (event) => console.log(JSON.stringify(event)),
    /** Where the day's top-ups are counted: PostgreSQL in production (A-12). */
    private readonly quota: Quota = new MemoryQuota(() => new Date(now())),
  ) {}

  /**
   * Called on each request of an agent. Never throws; at most one read every few minutes per agent,
   * except before a call the agent sends itself (`heavy`), which is always read.
   */
  async check(agentAccountId: string, heavy = false): Promise<void> {
    const now = this.now();
    if (this.busy.has(agentAccountId)) return;
    if (!heavy && now - (this.checkedAt.get(agentAccountId) ?? Number.NEGATIVE_INFINITY) < CHECK_EVERY_MS) return;
    const level = heavy && this.config.heavy ? this.config.heavy : this.config;
    this.busy.add(agentAccountId);
    this.checkedAt.set(agentAccountId, now);
    try {
      const account = await this.near.getAccount(agentAccountId);
      const available = BigInt(account.amount) - BigInt(account.storage_usage ?? 0) * STORAGE_YOCTO_PER_BYTE;
      if (available >= level.belowYocto) return;
      const amount = level.toYocto - (available > 0n ? available : 0n);
      const agentKey = `gas-topup:agent:${agentAccountId}`;
      const capped = () => this.log({ event: "agent.gas_topup_capped", agentAccountId, availableYocto: available.toString() });
      if (!(await this.quota.take(agentKey, 1n, BigInt(this.config.perAgentPerDay), DAY_MS))) return capped();
      if (!(await this.quota.take("gas-topup:all", amount, this.config.totalPerDayYocto, DAY_MS))) {
        await this.quota.release(agentKey, 1n);
        return capped();
      }
      let transactionHash: string;
      try {
        transactionHash = await this.near.executeActions(agentAccountId, [{ type: "Transfer", depositYocto: amount.toString() }]);
      } catch (error) {
        // Not sent: what was counted for it is given back.
        await this.quota.release(agentKey, 1n);
        await this.quota.release("gas-topup:all", amount);
        throw error;
      }
      this.log({ event: "agent.gas_topped_up", agentAccountId, fromYocto: available.toString(), amountYocto: amount.toString(), transactionHash });
    } catch (error) {
      this.log({ event: "agent.gas_topup_failed", agentAccountId, message: String(error).slice(0, 160) });
    } finally {
      this.busy.delete(agentAccountId);
    }
  }
}
