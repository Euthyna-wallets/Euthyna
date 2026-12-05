/** What the owners' actions read on NEAR, at finality final: an access key, the chain's height. */
type Rpc = <T>(method: string, params: unknown) => Promise<T>;

export interface NearReads {
  accessKey(accountId: string, publicKey: string): Promise<{ nonce: bigint; permission: "FullAccess" | { FunctionCall: { receiver_id: string; method_names: string[] } } } | null>;
  blockHeight(): Promise<bigint>;
}

export function nearReads(rpc: Rpc): NearReads {
  return {
    async accessKey(accountId, publicKey) {
      try {
        const key = await rpc<{ nonce?: number | string; permission?: "FullAccess" | { FunctionCall: { receiver_id: string; method_names: string[] } }; error?: string }>(
          "query", { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey },
        );
        // Some nodes answer a missing key inside the result rather than as an RPC error.
        if (key.error !== undefined || key.nonce === undefined || key.permission === undefined) throw new Error(key.error ?? "malformed view_access_key answer");
        return { nonce: BigInt(key.nonce), permission: key.permission };
      } catch (error) {
        // A missing key or account is an answer; anything else is not.
        if (/does not exist|UNKNOWN_ACCESS_KEY|UNKNOWN_ACCOUNT|AccessKeyDoesNotExist/i.test(String(error))) return null;
        throw error;
      }
    },
    async blockHeight() {
      const block = await rpc<{ header: { height: number } }>("block", { finality: "final" });
      return BigInt(block.header.height);
    },
  };
}
