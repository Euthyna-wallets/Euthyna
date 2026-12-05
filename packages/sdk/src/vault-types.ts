/**
 * What the vault answers, as the SDK reads it: bank payouts, NEAR tokens, the condition format's
 * encodings and operators. Shared by the agent client and Euthyna's role compiler.
 */
export type BankConfig = {
  outlayer_id: string;
  signer_url: string;
  signer_hash: string;
  secrets_owner: string;
  secrets_profile: string;
  customer_id: string;
  network: string;
  crypto: string;
  chain_id: number;
  token: number[];
  decimals: number;
  gas_limit: string;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
};
export type SealedBeneficiary = { id: number; label: string; commitment: string; sealed_for_signer: string; sealed_for_members: string };
/** Budget charged in the euro token's base units; the ceiling applies to one payout. */
export type BankPermission = { allowance: number[]; max_per_payout: string };
export type BankPayoutState = "Requested" | "Transferring" | "Failed";
export type BankPayout = {
  op_id: number[];
  member: string;
  role: string;
  beneficiary_id: number;
  beneficiary_label: string;
  commitment: string;
  amount: string;
  reference: string;
  state: BankPayoutState;
  created_at_ns: string;
  expires_at_ns: string;
  rule_id: string | null;
  deposit_address: number[] | null;
  fiat_amount: string | null;
  transfer_op_id: number[] | null;
  error: string | null;
};

export type NearToken = { accountId: string; symbol: string; decimals: number };
/** NEP-141 tokens on NEAR testnet a role may send. USDC is Circle's (faucet.circle.com). */
export const NEAR_TESTNET_TOKENS: NearToken[] = [
  { accountId: "3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af", symbol: "USDC", decimals: 6 },
  { accountId: "test-ft-v4.mandateos-root-20261021.testnet", symbol: "TestUSDC", decimals: 6 },
];

export function nearTokenOf(token: string, tokens: NearToken[] = NEAR_TESTNET_TOKENS): NearToken {
  const found = tokens.find((item) => item.accountId === token || item.symbol === token);
  if (!found) throw new Error(`unknown NEAR token ${token}`);
  return found;
}

// Encodings and operators of the vault's condition format.
export const Encoding = { None: 0, Static: 1, Dynamic: 2, Tuple: 3, Array: 4, AbiEncoded: 5, EtherValue: 6 } as const;
export const Operator = {
  InAddressList: 40, Pass: 0, And: 1, Or: 2, Empty: 4, Matches: 5, ArraySome: 6, ArrayEvery: 7,
  EqualToAvatar: 15, EqualTo: 16, GreaterThan: 17, LessThan: 18,
  SignedIntGreaterThan: 19, SignedIntLessThan: 20, Bitmask: 21,
  WithinAllowance: 28, CallWithinAllowance: 30,
} as const;
