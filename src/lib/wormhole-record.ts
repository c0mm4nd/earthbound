import type { BridgeToken } from "./bridge-types";

export type WormholeProtocol = "wtt" | "ntt";

export function normalizeWormholeAmount(amount: bigint, sourceDecimals: number, destinationDecimals: number, protocol: WormholeProtocol) {
  const precision = Math.min(8, sourceDecimals, destinationDecimals);
  const sourceUnit = BigInt(10) ** BigInt(sourceDecimals - precision);
  const wireAmount = amount / sourceUnit;
  if (wireAmount <= BigInt(0)) {
    const minimum = precision === 0 ? "1" : `0.${"0".repeat(precision - 1)}1`;
    throw new Error(`This Wormhole route requires at least ${minimum} tokens.`);
  }
  if (protocol === "ntt" && wireAmount >= BigInt(2) ** BigInt(64)) throw new Error("Amount exceeds the NTT transfer format.");
  return {
    sourceAmount: wireAmount * sourceUnit,
    receiveAmount: wireAmount * BigInt(10) ** BigInt(destinationDecimals - precision),
  };
}

export type WormholeGovernor =
  | { status: "large_transfer" | "outflow_limit"; limitUsd: number; notionalUsd: number }
  | { status: "within_limits"; notionalUsd: number }
  | { status: "unavailable" };
export type WormholeIntent = {
  protocol: WormholeProtocol;
  srcChainKey: string;
  dstChainKey: string;
  srcTokenAddress: string;
  dstTokenAddress: string;
  srcWalletAddress: string;
  dstWalletAddress: string;
  amount: string;
  receiveAmount: string;
  messageFee: string;
  routeId: string;
};
export type WormholeTransfer = WormholeIntent & {
  state: "preparing" | "source_pending" | "governor_queued" | "claim_ready" | "claim_queued" | "claim_pending" | "complete" | "failed";
  sourceHash?: string;
  claimHash?: string;
  releaseAt?: number;
  actualReceiveAmount?: string;
  destinationDecimals?: number;
};

export const WORMHOLE_STATES = {
  preparing: "Preparing Wormhole transfer",
  source_pending: "Waiting for Wormhole attestation",
  governor_queued: "Held by Wormhole Governor",
  claim_ready: "Ready to claim on the destination",
  claim_queued: "Waiting for destination capacity",
  claim_pending: "Checking destination claim",
  complete: "Delivered",
  failed: "Source transaction failed",
} satisfies Record<WormholeTransfer["state"], string>;

export function wormholeAddressKey(address: string) {
  if (!address.startsWith("0x")) return address;
  const [prefix, ...args] = address.split("::");
  if (args.length && /^0x[0-9a-f]{1,64}$/i.test(prefix)) {
    return [`0x${BigInt(prefix).toString(16)}`, ...args].join("::");
  }
  return address.toLowerCase();
}

export function supportsWormholePair(source: BridgeToken | null, destination: BridgeToken | null) {
  return Boolean(source && destination && source.chainKey !== destination.chainKey &&
    source.wormhole?.some(group => destination.wormhole?.includes(group)));
}

export function wormholeTransferKey(t: WormholeIntent) {
  return JSON.stringify([t.protocol, t.routeId, t.srcChainKey, t.dstChainKey, wormholeAddressKey(t.srcTokenAddress),
    wormholeAddressKey(t.dstTokenAddress), wormholeAddressKey(t.srcWalletAddress), wormholeAddressKey(t.dstWalletAddress), t.amount]);
}

export function assertWormholeTransfer(input: unknown): asserts input is WormholeTransfer {
  if (!input || typeof input !== "object") throw new Error("Invalid Wormhole transfer.");
  const t = input as WormholeTransfer;
  const unsigned = (value: unknown) => typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < BigInt(2) ** BigInt(256);
  const hash = (value?: string) => value === undefined || typeof value === "string" &&
    /^(?:0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,88})$/.test(value);
  const address = (value: unknown) => typeof value === "string" && value.length > 1 && value.length <= 250;
  if (!(t.protocol === "wtt" || t.protocol === "ntt") || typeof t.state !== "string" || !Object.hasOwn(WORMHOLE_STATES, t.state) ||
      typeof t.routeId !== "string" || !/^0x[\da-f]{64}$/.test(t.routeId) ||
      ![t.srcChainKey, t.dstChainKey].every(key => typeof key === "string" && /^[a-z0-9-]{2,32}$/.test(key)) || t.srcChainKey === t.dstChainKey ||
      ![t.srcWalletAddress, t.dstWalletAddress, t.srcTokenAddress, t.dstTokenAddress].every(address) ||
      ![t.amount, t.receiveAmount, t.messageFee].every(unsigned) || t.amount === "0" || t.receiveAmount === "0" ||
      !hash(t.sourceHash) || !hash(t.claimHash) ||
      t.actualReceiveAmount !== undefined && (!unsigned(t.actualReceiveAmount) || t.actualReceiveAmount === "0") ||
      t.destinationDecimals !== undefined && (!Number.isInteger(t.destinationDecimals) || t.destinationDecimals < 0 || t.destinationDecimals > 77) ||
      t.releaseAt !== undefined &&
      (!Number.isSafeInteger(t.releaseAt) || t.releaseAt <= 0)) throw new Error("Invalid Wormhole transfer.");
}
