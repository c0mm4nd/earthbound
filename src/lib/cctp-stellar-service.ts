import { Networks, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { CCTP_STELLAR_RPC } from "./cctp-stellar-monitor";
import { cctpStellarBurnOperations, cctpStellarClaimOperation } from "./cctp-stellar";
import type { CctpNativeTransfer } from "./cctp-native-lifecycle";
import type { CctpNativeProof } from "./cctp-native-proof";

export async function prepareCctpStellarTransaction(t: CctpNativeTransfer, payer: string, action: "prepare" | "burn" | "claim", proof?: CctpNativeProof) {
  const server = new rpc.Server(CCTP_STELLAR_RPC);
  if ((await server.getNetwork()).passphrase !== Networks.PUBLIC) throw new Error("CCTP requires Stellar mainnet.");
  async function buildOperation() {
    if (action === "claim") {
      if (!proof) throw new Error("Missing Stellar CCTP claim proof.");
      return cctpStellarClaimOperation(t.recipient, proof.message, proof.attestation);
    }
    // Read the allowance expiry height without decoding the ledger header XDR,
    // which can introduce new enum values before the SDK supports them.
    const { latestLedger } = await server.getHealth();
    if (!Number.isSafeInteger(latestLedger) || latestLedger < 1) throw new Error("Stellar RPC did not return a valid ledger number.");
    return cctpStellarBurnOperations(t, latestLedger + 120)[action === "prepare" ? "approve" : "burn"];
  }
  const [account, operation, stats] = await Promise.all([
    server.getAccount(payer), buildOperation(), action === "claim" ? server.getFeeStats().catch(() => null) : null,
  ]);
  // Cap the inclusion bid at 0.0001 XLM. The SDK adds the simulated resource fee.
  const bid = Number(stats?.sorobanInclusionFee?.p95);
  const fee = Number.isSafeInteger(bid) ? Math.min(1000, Math.max(100, bid)) : 100;
  const tx = new TransactionBuilder(account, { networkPassphrase: Networks.PUBLIC, fee: String(fee) }).addOperation(operation).setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  const maxTime = Number(prepared.timeBounds?.maxTime);
  if (!Number.isSafeInteger(maxTime) || maxTime <= 0) throw new Error("Missing Stellar transaction expiry.");
  return { serializedTransaction: prepared.toXDR(), maxTime };
}
