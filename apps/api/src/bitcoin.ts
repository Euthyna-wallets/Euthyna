/**
 * Bitcoin for the owners' sends (vault version 17): the account's native SegWit coins, read from
 * an Esplora API (mempool.space, Blockstream), chosen and laid out as the transaction the owners
 * approve. The vault computes what is signed; nothing here is trusted by it.
 */
export type Utxo = { txid: string; vout: number; value: number; confirmed: boolean };

export type BitcoinApi = {
  utxos(address: string): Promise<Utxo[]>;
  /** Satoshis per virtual byte for a confirmation within about an hour. */
  feeRate(): Promise<number>;
  /** Broadcasts a signed transaction (hex); resolves to its id. */
  broadcast(rawHex: string): Promise<string>;
  /** Whether the network knows the transaction, and how deep it is. */
  status(txid: string): Promise<{ known: boolean; confirmed: boolean }>;
};

const TIMEOUT_MS = 15_000;

export function esploraApi(base: string, fetcher: typeof fetch = fetch): BitcoinApi {
  const url = (path: string) => `${base.replace(/\/$/, "")}${path}`;
  const get = async (path: string) => fetcher(url(path), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return {
    async utxos(address) {
      const response = await get(`/address/${address}/utxo`);
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading the coins of ${address}`);
      const list = (await response.json()) as Array<{ txid: string; vout: number; value: number; status: { confirmed: boolean } }>;
      return list.map((coin) => ({ txid: coin.txid, vout: coin.vout, value: coin.value, confirmed: coin.status.confirmed }));
    },
    async feeRate() {
      // mempool.space's own estimate where it exists, Esplora's (by confirmation target) otherwise.
      const recommended = await get("/v1/fees/recommended").catch(() => null);
      if (recommended?.ok) {
        const fees = (await recommended.json()) as { hourFee?: number };
        if (typeof fees.hourFee === "number" && fees.hourFee > 0) return fees.hourFee;
      }
      const response = await get("/fee-estimates");
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading fees`);
      const estimates = (await response.json()) as Record<string, number>;
      return Math.max(1, estimates["6"] ?? estimates["3"] ?? 1);
    },
    async broadcast(rawHex) {
      const response = await fetcher(url("/tx"), { method: "POST", body: rawHex, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await response.text();
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} ${text.slice(0, 200)}`);
      return text.trim();
    },
    async status(txid) {
      const response = await get(`/tx/${txid}/status`);
      if (response.status === 404) return { known: false, confirmed: false };
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading ${txid}`);
      return { known: true, confirmed: Boolean(((await response.json()) as { confirmed?: boolean }).confirmed) };
    },
  };
}

/** Virtual size of a transaction spending `inputs` native SegWit coins to these output scripts (hex). */
export function virtualSize(inputs: number, outputScripts: string[]): number {
  // 10.5 for the envelope, 68 for each P2WPKH input with its witness, 9 plus its script for each output.
  const outputs = outputScripts.reduce((sum, script) => sum + 9 + script.length / 2, 0);
  return Math.ceil(10.5 + 68 * inputs + outputs);
}

export const MAX_INPUTS = 8;
/** Below this a change output costs more to spend than it holds: it goes to the fee. */
export const CHANGE_DUST = 546;
export const MAX_FEE = 1_000_000;

export type Payment = { address: string; value: number; script: string };
export type Laid = { inputs: Utxo[]; outputs: Array<{ address: string; value: number }>; fee: number; change: number };

export class BitcoinFundsError extends Error {}

/**
 * The transaction that pays `payments` from `coins`: the largest confirmed coins first, change
 * back to the account when it is worth an output. Throws when the coins do not cover it.
 */
export function layOut(coins: Utxo[], payments: Payment[], changeAddress: string, changeScript: string, feeRate: number): Laid {
  if (!(feeRate >= 1 && feeRate <= 1_000)) throw new Error("fee rate: 1 to 1000 satoshis per virtual byte");
  const spend = payments.reduce((sum, payment) => sum + payment.value, 0);
  const usable = coins.filter((coin) => coin.confirmed).sort((a, b) => b.value - a.value || a.txid.localeCompare(b.txid) || a.vout - b.vout);
  const scripts = payments.map((payment) => payment.script);
  const inputs: Utxo[] = [];
  let total = 0;
  for (const coin of usable.slice(0, MAX_INPUTS)) {
    inputs.push(coin);
    total += coin.value;
    const withChange = Math.ceil(virtualSize(inputs.length, [...scripts, changeScript]) * feeRate);
    const without = Math.ceil(virtualSize(inputs.length, scripts) * feeRate);
    const change = total - spend - withChange;
    if (change >= CHANGE_DUST) {
      if (withChange > MAX_FEE) throw new BitcoinFundsError("the fee would pass 0.01 BTC");
      return { inputs, outputs: [...payments.map(({ address, value }) => ({ address, value })), { address: changeAddress, value: change }], fee: withChange, change };
    }
    if (total - spend >= without) {
      // What is left is too small for an output: it goes to the fee.
      const fee = total - spend;
      if (fee > MAX_FEE) throw new BitcoinFundsError("the fee would pass 0.01 BTC");
      return { inputs, outputs: payments.map(({ address, value }) => ({ address, value })), fee, change: 0 };
    }
  }
  const have = usable.reduce((sum, coin) => sum + coin.value, 0);
  throw new BitcoinFundsError(
    usable.length > MAX_INPUTS && have >= spend
      ? `the amount needs more than ${MAX_INPUTS} coins: send it in several transactions`
      : `the account's confirmed coins hold ${have} satoshis: not enough for ${spend} and the fee`,
  );
}
