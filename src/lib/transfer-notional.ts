import { formatUnits } from "viem";
import type { BridgeToken } from "./bridge-types";

export const LARGE_TRANSFER_USD = 100_000;

export function transferNotionalUsd(amount: string, token: BridgeToken) {
  if (!/^\d+$/.test(amount)) return;
  const address = token.address.toLowerCase();
  // Ripple's official RLUSD contracts are denominated in USD. Use nominal
  // value for the confirmation prompt when the catalog has no market price.
  const rlusd = token.chainKey === "ethereum"
    ? address === "0x8292bb45bf1ee4d140127049757c2e0ff06317ed"
    : ["base", "optimism", "unichain", "ink", "xrplevm", "robinhood"].includes(token.chainKey) &&
      address === "0x8d58c0c60b8d6b88fa98b291a646db34d0f98258";
  const market = Number(token.price?.usd);
  const price = market > 0 && Number.isFinite(market) ? market : rlusd ? 1 : 0;
  const value = Number(formatUnits(BigInt(amount), token.decimals)) * price;
  if (value > 0 && Number.isFinite(value)) return value;
}
