import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { actions, baseEncode, createTransaction, KeyPair } from "near-api-js";
import { afterEach, describe, expect, it } from "vitest";

import { SignerAgentApi } from "./index.js";
import { SignerError, SignerSocket, SocketNearSigner } from "./signer-socket.js";

const AGENT = "naomi-agent.euthyna.testnet";
const VAULT = "acme-vault.euthyna.testnet";
const key = KeyPair.fromRandom("ed25519");
const servers: Server[] = [];
const dirs: string[] = [];

/** A stand-in for euthyna-signer: same protocol, signs with an in-test key. */
function fakeSigner(handler: (request: Record<string, unknown>) => Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "euthyna-"));
  dirs.push(dir);
  const path = join(dir, "signer.sock");
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end >= 0) socket.end(`${JSON.stringify(handler(JSON.parse(buffer.slice(0, end))))}\n`);
    });
  });
  server.listen(path);
  servers.push(server);
  return path;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("euthyna-signer client", () => {
  it("signs a near-api-js transaction through the socket, and the signature verifies", async () => {
    const seen: Record<string, unknown>[] = [];
    const path = fakeSigner((request) => {
      seen.push(request);
      if (request.op === "public_key") return { ok: true, public_key: key.getPublicKey().toString() };
      const bytes = Buffer.from(String(request.tx_borsh_b64), "base64");
      const hash = new Uint8Array(createHash("sha256").update(bytes).digest());
      const { signature } = key.sign(hash);
      return { ok: true, signature: `ed25519:${baseEncode(signature)}`, public_key: key.getPublicKey().toString(), tx_hash: baseEncode(hash) };
    });
    const signer = new SocketNearSigner(new SignerSocket(path), AGENT);
    const transaction = createTransaction(AGENT, await signer.getPublicKey(), VAULT, 5n, [actions.functionCall("prepare", {}, 100_000_000_000_000n, 0n)], new Uint8Array(32));
    const { txHash: hash, signedTransaction: signed } = await signer.signTransaction(transaction);
    expect(seen.map((request) => request.op)).toEqual(["public_key", "sign_near_tx"]);
    expect(seen[1]!.agent).toBe(AGENT);
    expect(signed.transaction.receiverId).toBe(VAULT);
    expect(key.verify(hash, signed.signature.ed25519Signature!.data)).toBe(true);
  });

  it("turns a refusal into a SignerError with the signer's code", async () => {
    const path = fakeSigner(() => ({ ok: false, error: "RECEIVER_NOT_ALLOWED", detail: "usdc.fakes.testnet" }));
    const signer = new SocketNearSigner(new SignerSocket(path), AGENT);
    const publicKey = key.getPublicKey();
    await expect(signer.signTransaction(createTransaction(AGENT, publicKey, VAULT, 1n, [], new Uint8Array(32)))).rejects.toMatchObject({ name: "SignerError", code: "RECEIVER_NOT_ALLOWED" });
    await expect(signer.signTransaction(createTransaction("someone-else.testnet", publicKey, VAULT, 1n, [], new Uint8Array(32)))).rejects.toThrow("serves");
    expect(new SignerError("X", "y").message).toContain("X");
  });

  it("forwards agent API calls through the signer, without any API key here", async () => {
    const seen: Record<string, unknown>[] = [];
    const path = fakeSigner((request) => {
      seen.push(request);
      return { ok: true, status: 200, body: { mandate: "payments" } };
    });
    const api = new SignerAgentApi(new SignerSocket(path), AGENT);
    expect(await api.mandate()).toEqual({ mandate: "payments" });
    await api.checkPayment(Array(32).fill(1));
    expect(seen).toEqual([
      { op: "api", agent: AGENT, method: "GET", path: "/v1/agent/mandate" },
      { op: "api", agent: AGENT, method: "POST", path: "/v1/operations", body: { operation_id: "01".repeat(32) } },
    ]);
  });

  it("says what to check when the signer is not there", async () => {
    const signer = new SocketNearSigner(new SignerSocket("/nonexistent/signer.sock"), AGENT);
    await expect(signer.getPublicKey()).rejects.toThrow("is euthyna-signer running?");
  });
});
