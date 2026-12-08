import type { BridgeQuote, TransactionUserStep } from "./bridge-types";
import type { CcipQuoteRequest } from "./ccip";
import { assertWormholeTransfer, normalizeWormholeAmount, wormholeAddressKey, wormholeTransferKey, type WormholeTransfer } from "./wormhole-record";

export function wormholeWalletEqual(a: string, b: string) {
  return /^0x[\da-f]+$/i.test(a) && /^0x[\da-f]+$/i.test(b) ? BigInt(a) === BigInt(b) : a === b;
}

export function bindWormholeQuote(quote: BridgeQuote, request: CcipQuoteRequest, sourceDecimals: number, destinationDecimals: number): WormholeTransfer {
  const intent = quote.wormhole;
  const { quotedAt, requestedAmount, ...reviewed } = intent ?? {};
  const t = { ...reviewed, state: "preparing" as const };
  assertWormholeTransfer(t);
  const expected = normalizeWormholeAmount(BigInt(request.amount), sourceDecimals, destinationDecimals, t.protocol);
  if (quote.provider !== "wormhole" || !intent || !request.srcWalletAddress ||
      !wormholeWalletEqual(t.srcWalletAddress, request.srcWalletAddress) || !wormholeWalletEqual(t.dstWalletAddress, request.dstWalletAddress) ||
      t.srcChainKey !== request.srcChainKey || t.dstChainKey !== request.dstChainKey ||
      wormholeAddressKey(t.srcTokenAddress) !== wormholeAddressKey(request.srcTokenAddress) ||
      wormholeAddressKey(t.dstTokenAddress) !== wormholeAddressKey(request.dstTokenAddress) ||
      (requestedAmount ?? t.amount) !== request.amount || t.amount !== expected.sourceAmount.toString() ||
      t.receiveAmount !== expected.receiveAmount.toString() || quote.srcAmount !== t.amount || quote.dstAmount !== t.receiveAmount ||
      quote.dstAmountMin !== t.receiveAmount || quotedAt === undefined || !Number.isFinite(quotedAt) ||
      Date.now() - quotedAt > 60_000 || quotedAt > Date.now() + 5000) {
    throw new Error("Wormhole quote changed or expired. Request a new quote.");
  }
  return t;
}

export async function requestWormhole<T>(action: "check" | "send" | "claim", transfer: WormholeTransfer, payer?: string): Promise<T> {
  const response = await fetch("/api/bridge/wormhole", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, transfer, payer }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Wormhole service unavailable.");
  return result;
}

type Plan = { transfer: WormholeTransfer; steps: TransactionUserStep[] };
type Execution = {
  persist(t: WormholeTransfer): void;
  assertContext(): void;
  submit(step: TransactionUserStep, submitted: (hash: string) => void, prerequisite: boolean): Promise<string | undefined>;
};

export async function executeWormhole(
  transfer: WormholeTransfer,
  action: "send" | "claim",
  payer: string,
  chain: { chainKey: string; chainType: string; chainId: number },
  execution: Execution,
) {
  if (action === "send" && (transfer.state !== "preparing" || transfer.sourceHash) ||
      action === "claim" && (transfer.state !== "claim_ready" || !transfer.sourceHash || transfer.claimHash)) {
    throw new Error("Check the saved Wormhole transfer before signing again.");
  }
  execution.assertContext();
  const result = await requestWormhole<Plan>(action, transfer, payer);
  assertWormholeTransfer(result.transfer);
  if (wormholeTransferKey(result.transfer) !== wormholeTransferKey(transfer) ||
      result.transfer.receiveAmount !== transfer.receiveAmount || result.transfer.messageFee !== transfer.messageFee ||
      result.transfer.sourceHash !== transfer.sourceHash || result.transfer.claimHash !== transfer.claimHash) {
    throw new Error("Wormhole transaction plan does not match the reviewed transfer.");
  }
  if (result.transfer.state === "complete") {
    execution.persist(result.transfer);
    return;
  }
  if (chain.chainKey !== (action === "send" ? transfer.srcChainKey : transfer.dstChainKey) || !result.steps.length ||
      result.steps.length > 12 || result.steps.some(s => s.type !== "TRANSACTION" || s.chainKey !== chain.chainKey || s.chainType !== chain.chainType ||
        chain.chainType === "EVM" && s.transaction.encoded.wormholeChainId !== chain.chainId)) {
    throw new Error("Wormhole transaction plan does not match the wallet network.");
  }
  for (const [index, step] of result.steps.entries()) {
    execution.assertContext();
    const prerequisite = index < result.steps.length - 1;
    if (prerequisite) {
      if (!await execution.submit(step, () => {}, true)) throw new Error("Check the prerequisite transaction in your wallet before retrying.");
      continue;
    }
    const before = transfer;
    transfer = { ...transfer, state: action === "send" ? "source_pending" : "claim_pending" };
    execution.persist(transfer);
    const submitted = (hash: string) => {
      transfer = { ...transfer, ...(action === "send" ? { sourceHash: hash } : { claimHash: hash }) };
      execution.persist(transfer);
    };
    try {
      const hash = await execution.submit(step, submitted, false);
      if (hash) submitted(hash);
      else if (!(action === "send" ? transfer.sourceHash : transfer.claimHash)) throw new Error("Check wallet activity and recover the submitted Wormhole transaction.");
    } catch (error) {
      let cause: unknown = error;
      for (let depth = 0; depth < 5 && cause && typeof cause === "object"; depth++) {
        const wrapped = cause as { code?: number; name?: string; cause?: unknown };
        if (wrapped.code === 4001 || wrapped.name === "UserRejectedRequestError") {
          if (transfer.sourceHash === before.sourceHash && transfer.claimHash === before.claimHash) execution.persist(before);
          break;
        }
        cause = wrapped.cause;
      }
      throw error;
    }
  }
}
