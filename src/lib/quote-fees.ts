import type { BridgeQuote } from "./bridge-types";

// Presentation only: ranking can still use the complete economic cost. Do not
// infer payment behavior from fee type or currency (both can also be paid extra).
export function getAdditionalQuoteFees(quote: Pick<BridgeQuote, "fees" | "feeUsd">): Pick<BridgeQuote, "fees" | "feeUsd"> {
  if (!quote.fees?.some(fee => fee.includedInAmount)) return quote;
  const fees = quote.fees.filter(fee => !fee.includedInAmount);
  // An upstream aggregate may include principal deductions. Recompute from the
  // remaining entries in the formatter instead of displaying that aggregate.
  return { fees, feeUsd: fees.length ? undefined : "0" };
}

// Express all terms in destination token units, without rounding or assuming
// source/destination decimals match. Unknown or lossy fees keep the plain receipt.
export function getReceiveBreakdown(quote: Pick<BridgeQuote, "fees" | "dstAmount">, decimals: number) {
  const fees = quote.fees?.filter(fee => fee.includedInAmount);
  if (!fees?.length || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  try {
    let deduction = BigInt(0);
    for (const fee of fees) {
      if (fee.amount === undefined || fee.decimals === undefined || !Number.isInteger(fee.decimals) || fee.decimals < 0 || fee.decimals > 255) return null;
      const amount = BigInt(fee.amount);
      if (fee.decimals > decimals) {
        const factor = BigInt(10) ** BigInt(fee.decimals - decimals);
        if (amount % factor !== BigInt(0)) return null;
        deduction += amount / factor;
      } else {
        deduction += amount * BigInt(10) ** BigInt(decimals - fee.decimals);
      }
    }
    const received = BigInt(quote.dstAmount);
    const principal = received + deduction;
    if (deduction === BigInt(0) || received <= BigInt(0) || principal <= BigInt(0)) return null;
    return {
      principal: principal.toString(),
      fee: (deduction < BigInt(0) ? -deduction : deduction).toString(),
      reward: deduction < BigInt(0),
    };
  } catch {
    return null;
  }
}
