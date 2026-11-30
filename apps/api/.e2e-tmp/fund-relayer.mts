// Testnet: 1 NEAR from the test agent account to Euthyna's relayer, which pays new accounts' storage.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { NearRelayer } from "/home/claude/nia/src/nearRelayer.ts";
const seed = Buffer.from(process.env.NIA_TEST_AGENT_SEED!, "base64");
const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const pub = Buffer.from(createPublicKey(priv).export({ format: "jwk" }).x!, "base64url");
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (b: Buffer) => { let n = BigInt("0x" + b.toString("hex")), s = ""; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const x of b) { if (x === 0) s = "1" + s; else break; } return s; };
const funder = new NearRelayer(process.env.NIA_TEST_AGENT_ACCOUNT!, b58(Buffer.concat([seed, pub])), "https://rpc.testnet.near.org", fetch);
const out = await funder.send("mandateos.testnet", [{ kind: "transfer", deposit: 10n ** 24n }]);
console.log("relayer", out.failure ?? "funded");
