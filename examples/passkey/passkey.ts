/**
 * A passkey as the owner of a Euthyna account, in the browser, without any library.
 * `rpId` is your own domain: the passkey is registered there and signs only there.
 */
const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer)));
const b64url = (bytes: ArrayBuffer | Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * The signer string of a new passkey: `passkey:<rp id>:<compressed P-256 key, base64url>`.
 * `publicKey` is what `response.getPublicKey()` gives at registration (SPKI, 91 bytes for ES256).
 */
export function passkeySigner(rpId: string, publicKey: ArrayBuffer): string {
  const spki = new Uint8Array(publicKey);
  if (spki.length !== 91 || spki[26] !== 4) throw new Error("not an ES256 (P-256) public key");
  const x = spki.slice(27, 59);
  const yIsOdd = (spki[90]! & 1) === 1;
  return `passkey:${rpId}:${b64url(Uint8Array.of(yIsOdd ? 3 : 2, ...x))}`;
}

/** Registers a passkey on this device and returns its signer string. */
export async function registerPasskey(rpId: string, user: { id: Uint8Array; name: string }): Promise<string> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { id: rpId, name: rpId },
      user: { id: user.id as BufferSource, name: user.name, displayName: user.name },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], // ES256 only
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    },
  })) as PublicKeyCredential;
  return passkeySigner(rpId, (credential.response as AuthenticatorAttestationResponse).getPublicKey()!);
}

/** What the API returns for a passkey owner, in an account's creation request or an action's payload. */
export type WebauthnRequest = { kind: "webauthn"; rp_id: string; challenge: string };

/** Asks the passkey to sign a request, and returns the fields the API takes. */
export async function signWithPasskey(request: WebauthnRequest): Promise<{ signature: string; authenticator_data: string; client_data_json: string }> {
  const assertion = (await navigator.credentials.get({
    publicKey: { rpId: request.rp_id, challenge: fromB64url(request.challenge), userVerification: "required" },
  })) as PublicKeyCredential;
  const response = assertion.response as AuthenticatorAssertionResponse;
  return { signature: b64(response.signature), authenticator_data: b64(response.authenticatorData), client_data_json: b64(response.clientDataJSON) };
}
