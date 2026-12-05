/**
 * NEAR accounts for the sandbox integration tests, each signing with its key: what near-api-js 5's
 * `Near` with an in-memory key store gave, written on near-api-js 7.
 */
import { Account, actions, PublicKey, type KeyPair, type KeyPairString } from "near-api-js";

export type SandboxAccount = Account & {
  createAccount(newAccountId: string, publicKey: PublicKey | string, amount: bigint): Promise<unknown>;
  functionCall(input: { contractId: string; methodName: string; args?: object; gas?: bigint; attachedDeposit?: bigint }): Promise<Awaited<ReturnType<Account["signAndSendTransaction"]>>>;
  viewFunction(input: { contractId: string; methodName: string; args?: object }): Promise<unknown>;
};

export function sandboxNear(rpcUrl: string) {
  const keys = new Map<string, KeyPair>();
  return {
    setKey(accountId: string, key: KeyPair) {
      keys.set(accountId, key);
    },
    async account(accountId: string): Promise<SandboxAccount> {
      const key = keys.get(accountId);
      const account = new Account(accountId, rpcUrl, key?.toString() as KeyPairString | undefined) as SandboxAccount;
      account.createAccount = ((newAccountId: string, publicKey: PublicKey | string, amount: bigint) => account.signAndSendTransaction({
        receiverId: newAccountId,
        actions: [actions.createAccount(), actions.transfer(amount), actions.addFullAccessKey(PublicKey.from(publicKey))],
      })) as never;
      account.functionCall = (input) => account.signAndSendTransaction({
        receiverId: input.contractId,
        actions: [actions.functionCall(input.methodName, input.args ?? {}, input.gas ?? 30_000_000_000_000n, input.attachedDeposit ?? 0n)],
      });
      account.viewFunction = (input) => account.provider.callFunction({ contractId: input.contractId, method: input.methodName, args: (input.args ?? {}) as Record<string, unknown> });
      return account;
    },
  };
}
