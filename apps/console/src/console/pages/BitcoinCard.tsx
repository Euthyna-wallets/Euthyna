/**
 * The account's bitcoin (vault version 17): its native SegWit address, that of its EVM key, what
 * it holds, and a send the owners sign in Requests. Euthyna picks the coins and the fee.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";

import { consoleApi, type Account } from "../api.js";
import { Address, Button, Card, ErrorLine, Verdict } from "../ui.js";

/** Satoshis as bitcoin, to the satoshi. */
export function btc(sats: string | number): string {
  const value = BigInt(sats);
  return `${value / 100_000_000n}.${(value % 100_000_000n).toString().padStart(8, "0")}`;
}

/** An amount typed in bitcoin as satoshis, or nothing when it is not one. */
export function satsOf(text: string): string | null {
  const match = /^(\d{1,8})(?:[.,](\d{1,8}))?$/.exec(text.trim());
  if (!match) return null;
  const sats = BigInt(match[1]!) * 100_000_000n + BigInt((match[2] ?? "").padEnd(8, "0"));
  return sats > 0n ? sats.toString() : null;
}

const STATE = { scheduled: "Waiting", signing: "Being signed", signed: "Sent" } as const;

export function BitcoinCard({ account, canSend }: { account: Account; canSend: boolean }) {
  const hasEvm = account.wallets.some((wallet) => wallet.network.startsWith("eip155:") && wallet.address);
  const queryClient = useQueryClient();
  const bitcoin = useQuery({ queryKey: ["c-bitcoin", account.id], queryFn: () => consoleApi.bitcoin(account.id), enabled: hasEvm, retry: false, refetchInterval: 60_000 });
  const sent = useQuery({ queryKey: ["c-bitcoin-txs", account.id], queryFn: () => consoleApi.bitcoinTransactions(account.id), enabled: Boolean(bitcoin.data), retry: false, refetchInterval: 30_000 });
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const sats = satsOf(amount);
  const send = useMutation({
    mutationFn: () => consoleApi.proposeBitcoinTransaction(account.id, { payments: [{ to: to.trim(), amount_sats: sats! }] }),
    onSuccess: () => {
      setTo("");
      setAmount("");
      void queryClient.invalidateQueries({ queryKey: ["c-actions", account.id] });
    },
  });
  if (!hasEvm) return null;
  const outdated = bitcoin.error instanceof Error && bitcoin.error.message.includes("vault version 17");
  const data = bitcoin.data;
  const explorer = data?.network === "bitcoin" ? "https://mempool.space" : "https://mempool.space/testnet4";
  return (
    <Card title="Bitcoin" meta={data && data.network !== "bitcoin" ? <Verdict kind="outline">testnet4</Verdict> : undefined}>
      {outdated ? (
        <div className="kl-kv"><span>Address</span><b className="kl-small kl-muted">Bitcoin needs vault version 17: move the account to the latest version first.</b></div>
      ) : !data ? (
        bitcoin.isLoading ? <div className="kl-kv"><span>Address</span><b>…</b></div> : <ErrorLine error={bitcoin.error} />
      ) : (
        <>
          <div className="kl-kv">
            <span className="kl-stack" style={{ gap: 4 }}>
              <span>Address</span>
              <span className="kl-small kl-muted">Native SegWit, from the key of the EVM address</span>
            </span>
            <b><Address value={data.address} full /></b>
          </div>
          <div className="kl-kv">
            <span>Balance</span>
            <b className="kl-stack" style={{ gap: 4 }}>
              <span>{`${btc(data.balance_sats)} BTC`}</span>
              {data.unconfirmed_sats !== "0" ? <span className="kl-small kl-muted">{`${btc(data.unconfirmed_sats)} BTC not confirmed yet`}</span> : null}
            </b>
          </div>
          {canSend ? (
            <form className="kl-kv" onSubmit={(event) => { event.preventDefault(); if (sats) send.mutate(); }}>
              <span className="kl-stack" style={{ gap: 4 }}>
                <span>Send</span>
                <span className="kl-small kl-muted">From confirmed coins; the fee is shown to the owners before they sign</span>
              </span>
              <b className="kl-stack" style={{ gap: 6 }}>
                <input aria-label="Bitcoin address" placeholder="Address" value={to} onChange={(event) => setTo(event.target.value)} required minLength={14} maxLength={90} spellCheck={false} />
                <span className="kl-row">
                  <input aria-label="Amount in BTC" placeholder="0.001" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required style={{ width: 120 }} /> BTC
                  <Button size="small" variant="primary" type="submit" disabled={send.isPending || !sats}>Propose</Button>
                </span>
                {send.data ? <span className="kl-small">{"Proposed: the owners sign it in Requests. "}<Link to="/requests">Open Requests</Link></span> : null}
                <ErrorLine error={send.error} />
              </b>
            </form>
          ) : null}
          {sent.data?.data.map((tx) => (
            <div key={tx.sequence} className="kl-kv">
              <span className="kl-stack" style={{ gap: 4 }}>
                <span>{tx.outputs.length ? `${btc(tx.outputs[0]!.value)} BTC to ${tx.outputs[0]!.address.slice(0, 10)}…` : `Transaction ${tx.sequence}`}</span>
                <span className="kl-small kl-muted">{`Fee ${btc(tx.fee_sats)} BTC`}</span>
              </span>
              <b className="kl-row">
                <Verdict kind={tx.state === "signed" ? "pass" : "outline"}>{tx.state === "signing" ? `${STATE.signing} · ${tx.inputs_signed}/${tx.inputs}` : STATE[tx.state]}</Verdict>
                {tx.state === "signed" && tx.txid ? <a className="kl-small" href={`${explorer}/tx/${tx.txid}`} target="_blank" rel="noreferrer">View</a> : null}
              </b>
            </div>
          ))}
        </>
      )}
    </Card>
  );
}
