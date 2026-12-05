/**
 * A pool of NEAR RPC endpoints, in order of preference (the paid one first, then public ones).
 *
 * An endpoint that refuses for its rate or its quota is set aside for a while and the call goes
 * to the next one at once; the preferred endpoint is used again as soon as its rest is over.
 * Only refusals that never reached the chain move a call: a rate or quota refusal, a 5xx or a
 * connection failure. An answer from the chain (a contract error, an unknown account) is the
 * answer, from any endpoint.
 */
import { rpcUsage } from "./rpc-usage.js";
import { createHash } from "node:crypto";

import { Account, baseEncode, decodeSignedTransaction, encodeTransaction, JsonRpcProvider, type KeyPairString } from "near-api-js";

const RATE_REST_FIRST_MS = 30_000;
/**
 * How long one call may take. near-api-js sets no timeout, and an endpoint that accepts a
 * connection and never answers held the whole background job on 2 December (no rule applied, no
 * owner transaction started, until a restart). A read that times out goes to the next endpoint; a
 * send is not resent (it may have been accepted) and fails for its caller, which knows its hash.
 */
export const READ_TIMEOUT_MS = 20_000;
export const SEND_TIMEOUT_MS = 90_000;
const isSend = (method: string) => method.startsWith("broadcast_tx") || method === "send_tx";

export class RpcTimeout extends Error {
  constructor(method: string, ms: number) {
    super(`NEAR RPC: ${method} gave no answer in ${ms / 1_000} s`);
  }
}

/** `work`, or a rejection after `ms`. The call itself is left to end on its own. */
export function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    timer.unref?.();
  });
  // The late answer of a call given up on must not become an unhandled rejection.
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
const REST_MAX_MS = 10 * 60_000;

export type RestReason = "rate" | "quota" | "down";

/** A refusal for the rate or the quota: nothing reached the chain. */
export function isRateRefusal(status: number | undefined, text: string): RestReason | null {
  if (/quota|daily request limit|credits? (are )?exhausted/i.test(text)) return "quota";
  if (status === 429 || /"code"\s*:\s*-?429\b|\[-?429\]|rate limits? exceeded|too many requests/i.test(text)) return "rate";
  return null;
}

/**
 * An endpoint that did not reach the chain: refused the connection, failed with a 5xx or a proxy
 * error. Only for reads: a transaction whose send failed may still have reached the chain, and
 * resending it elsewhere is left to the caller, which knows its hash.
 */
export function isDown(method: string, text: string): boolean {
  if (method.startsWith("broadcast_tx") || method === "send_tx") return false;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|\b50[0234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out/i.test(text);
}

/** The host only: a paid endpoint's URL carries its key in the path or the query. */
export const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
};

export class RpcPool {
  readonly urls: string[];
  private readonly state = new Map<string, { until: number; strikes: number }>();

  constructor(urls: Array<string | undefined>, private readonly now: () => number = () => Date.now()) {
    this.urls = [...new Set(urls.filter((url): url is string => Boolean(url)))];
    if (!this.urls.length) throw new Error("at least one NEAR RPC endpoint is needed");
  }

  /** The preferred endpoint not resting and not tried yet; when all rest, the one whose rest ends first. */
  pick(tried: ReadonlySet<string> = new Set()): string | null {
    const open = this.urls.filter((url) => !tried.has(url));
    if (!open.length) return null;
    const now = this.now();
    return open.find((url) => (this.state.get(url)?.until ?? 0) <= now)
      ?? open.reduce((best, url) => ((this.state.get(url)?.until ?? 0) < (this.state.get(best)?.until ?? 0) ? url : best));
  }

  /** Set an endpoint aside: a spent quota for 10 minutes, a rate refusal 30 s then twice longer each time. */
  rest(url: string, reason: RestReason): void {
    const strikes = (this.state.get(url)?.strikes ?? 0) + 1;
    const ms = reason === "quota" ? REST_MAX_MS : Math.min(RATE_REST_FIRST_MS * 2 ** (strikes - 1), REST_MAX_MS);
    // A down endpoint rests as a rate refusal does: 30 s, then twice longer each time.
    this.state.set(url, { until: this.now() + ms, strikes });
    console.warn(JSON.stringify({ event: "near.rpc_rest", endpoint: this.urls.indexOf(url), host: hostOf(url), reason, seconds: ms / 1_000 }));
  }

  ok(url: string): void {
    if (this.state.get(url)?.strikes) this.state.delete(url);
  }

  resting(url: string): boolean {
    return (this.state.get(url)?.until ?? 0) > this.now();
  }
}

/**
 * near-api-js's JSON-RPC provider on the pool: every method (views, blocks, transactions) goes
 * through `sendJsonRpc`, so a signed transaction refused for its rate is resent, as the same bytes,
 * to the next endpoint. A timeout is not resent: the transaction may have been accepted.
 */
export class PooledJsonRpcProvider extends JsonRpcProvider {
  private readonly byUrl = new Map<string, JsonRpcProvider>();

  constructor(private readonly pool: RpcPool, private readonly timeouts: { read: number; send: number; follow: number } = { read: READ_TIMEOUT_MS, send: SEND_TIMEOUT_MS, follow: 60_000 }) {
    super({ url: pool.urls[0]! });
  }

  private on(url: string): JsonRpcProvider {
    let provider = this.byUrl.get(url);
    if (!provider) {
      provider = new JsonRpcProvider({ url });
      this.byUrl.set(url, provider);
    }
    return provider;
  }

  /**
   * The outcome of a transaction whose send got no answer: read by its hash for up to a minute,
   * on the endpoints that answer. Null when the chain does not know it.
   */
  private async outcomeOf<T>(method: string, params: object): Promise<T | null> {
    const sent = sentTransaction(method, params);
    if (!sent) return null;
    const until = Date.now() + this.timeouts.follow;
    for (;;) {
      try {
        return await this.pooled<T>("tx", { tx_hash: sent.hash, sender_account_id: sent.signerId, wait_until: sent.waitUntil });
      } catch (error) {
        const text = `${(error as Error).name ?? ""} ${String((error as Error).message ?? error)} ${JSON.stringify((error as { cause?: unknown }).cause ?? "")}`;
        // Not there yet (or still running, for the endpoint's own timeout): asked again.
        if (Date.now() >= until || !/UNKNOWN_TRANSACTION|UnknownTransaction|Unknown transaction|TIMEOUT_ERROR|Timeout|doesn't exist|gave no answer|every endpoint refused/i.test(text)) return null;
        await new Promise((resolve) => setTimeout(resolve, Math.min(3_000, this.timeouts.follow / 4)));
      }
    }
  }

  /** Every request near-api-js makes comes here: its typed signature, the pool's untyped one. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override async sendJsonRpc(method: any, params: any): Promise<any> {
    return this.pooled(String(method), params as object);
  }

  private async pooled<T>(method: string, params: object): Promise<T> {
    const tried = new Set<string>();
    for (;;) {
      const url = this.pool.pick(tried);
      if (!url) throw new Error(`NEAR RPC: every endpoint refused ${method} for its rate or quota`);
      tried.add(url);
      rpcUsage.record(this.pool.urls.indexOf(url), method, params);
      try {
        const ms = isSend(method) ? this.timeouts.send : this.timeouts.read;
        const result = await withTimeout(this.on(url).sendJsonRpc(method as never, params as never) as Promise<T>, ms, () => new RpcTimeout(method, ms));
        this.pool.ok(url);
        return result;
      } catch (error) {
        if (error instanceof RpcTimeout) {
          this.pool.rest(url, "down");
          if (!isSend(method)) continue;
          // Never resent: it may have been accepted. Its outcome is asked for by its hash, elsewhere.
          const outcome = await this.outcomeOf<T>(method, params).catch(() => null);
          if (outcome !== null) return outcome;
          throw error;
        }
        const cause = (error as { cause?: unknown }).cause;
        const text = `${String((error as Error).message ?? error)} ${JSON.stringify(cause ?? "")}`;
        const reason = isRateRefusal(typeof cause === "number" ? cause : undefined, text) ?? (isDown(method, text) ? "down" : null);
        if (!reason) throw error;
        this.pool.rest(url, reason);
      }
    }
  }
}

/** A signed transaction's hash and signer, from what `send_tx` or `broadcast_tx_*` was given. */
export function sentTransaction(method: string, params: object): { hash: string; signerId: string; waitUntil: string } | null {
  const base64 = method === "send_tx" ? (params as { signed_tx_base64?: unknown }).signed_tx_base64 : (params as unknown[])[0];
  if (typeof base64 !== "string") return null;
  try {
    const signed = decodeSignedTransaction(Buffer.from(base64, "base64"));
    const hash = baseEncode(createHash("sha256").update(encodeTransaction(signed.transaction)).digest());
    const waitUntil = method === "send_tx" ? String((params as { wait_until?: unknown }).wait_until ?? "EXECUTED_OPTIMISTIC") : "EXECUTED_OPTIMISTIC";
    return { hash, signerId: signed.transaction.signerId, waitUntil };
  } catch {
    return null;
  }
}

/** An account whose calls and transactions go through the pool. */
export async function pooledAccount(pool: RpcPool, _networkId: string, accountId: string, privateKey: string): Promise<Account> {
  return new Account(accountId, new PooledJsonRpcProvider(pool), privateKey as KeyPairString);
}
