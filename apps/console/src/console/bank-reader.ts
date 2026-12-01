/**
 * This browser's reading key for an account's bank payees (X25519, WebCrypto). A payee's bank
 * details are sealed in the browser to the bank signer enclave and to this key: nobody else, this
 * server included, reads them. The key stays in this browser (localStorage); another browser shows
 * only the payee's public name.
 */
const STORE = "euthyna.bank-reader.v1";

type Stored = { publicKey: string; privateKey: string };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

function read(): Stored | null {
  try {
    const value = JSON.parse(localStorage.getItem(STORE) ?? "null") as Stored | null;
    return value && typeof value.publicKey === "string" && typeof value.privateKey === "string" ? value : null;
  } catch {
    return null;
  }
}

/** The reader's name in an envelope: the browser's key, by its public half. */
export const readerName = (publicKey: string) => `browser:${publicKey.slice(0, 16)}`;

/** This browser's reading key, made on first use. Null when the browser keeps nothing. */
export async function readingKey(): Promise<{ account: string; publicKey: string; privateKey: Uint8Array } | null> {
  let stored = read();
  if (!stored) {
    try {
      const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
      const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
      stored = { publicKey: b64(publicKey), privateKey: b64(pkcs8.slice(-32)) };
      localStorage.setItem(STORE, JSON.stringify(stored));
    } catch {
      return null;
    }
  }
  return { account: readerName(stored.publicKey), publicKey: stored.publicKey, privateKey: unb64(stored.privateKey) };
}
