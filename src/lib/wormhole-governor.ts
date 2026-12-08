import type { WormholeGovernor } from "./wormhole-record";

const api = "https://api.wormholescan.io/v1/governor";
type Entry = Record<string, unknown>;
let snapshot: { expires: number; value: Promise<[Entry[], Entry[]] | null> } | undefined;

async function readGovernor(path: string) {
  const response = await fetch(`${api}/${path}`, { cache: "no-store", signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error("Governor data unavailable.");
  return response.json();
}

function entries(data: { entries?: unknown }): Entry[] {
  if (!Array.isArray(data.entries) || !data.entries.length) throw new Error("Governor data is empty.");
  return data.entries.filter(entry => entry && typeof entry === "object");
}

function numeric(value: unknown) {
  return typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN;
}

export function assessWormholeGovernor(
  tokens: Entry[], limits: Entry[], sourceChain: number, originChain: number, originAddress: string, amount: number,
): WormholeGovernor | undefined {
  const token = tokens.find(entry => entry.originChainId === originChain &&
    typeof entry.originAddress === "string" && entry.originAddress.toLowerCase() === originAddress.toLowerCase());
  const limit = limits.find(entry => entry.chainId === sourceChain);
  if (!token || !limit) return;

  const price = numeric(token.price);
  const available = numeric(limit.remainingAvailableNotional);
  const threshold = numeric(limit.bigTransactionSize);
  const notionalUsd = amount * price;
  if (price <= 0 || !Number.isFinite(notionalUsd) || notionalUsd <= 0 ||
      !Number.isFinite(available) || available < 0 || !Number.isFinite(threshold) || threshold < 0) {
    return { status: "unavailable" };
  }
  if (threshold > 0 && notionalUsd >= threshold) {
    return { status: "large_transfer", notionalUsd, limitUsd: threshold };
  }
  if (notionalUsd > available) {
    return { status: "outflow_limit", notionalUsd, limitUsd: available };
  }
  return { status: "within_limits", notionalUsd };
}

export async function quoteWormholeGovernor(sourceChain: number, originChain: number, originAddress: string, amount: number) {
  if (!snapshot || snapshot.expires <= Date.now()) {
    snapshot = { expires: Date.now() + 20_000, value: Promise.all([
      readGovernor("token_list").then(entries),
      readGovernor("available_notional_by_chain").then(entries),
    ]).catch(() => null) };
  }
  const lists = await snapshot.value;
  return lists ? assessWormholeGovernor(...lists, sourceChain, originChain, originAddress, amount)
    : { status: "unavailable" } as const;
}

export async function isWormholeGovernorQueued(chain: number, emitter: string, sequence: bigint) {
  try {
    const result = await readGovernor(`is_vaa_enqueued/${chain}/${emitter}/${sequence}`);
    return typeof result?.isEnqueued === "boolean" ? result.isEnqueued : undefined;
  } catch {
    return undefined;
  }
}
