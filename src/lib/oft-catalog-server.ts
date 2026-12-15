import type { LayerZeroOftListResponse } from "./bridge-types";
import { fetchLayerZeroOftJson } from "./layerzero";
import { mergeOftCatalogs, networkOfts } from "./oft-catalog";
import { stellarContractAddress } from "./stellar-address";
import snapshot from "./oft-deployments.generated.json";

// Cache the two independent sources separately. Never discard the last usable
// result of either source on a timeout, an empty 200, or a malformed response.
let list: LayerZeroOftListResponse = {};
let registry: LayerZeroOftListResponse = {};
let catalog: LayerZeroOftListResponse;
let expires = 0;
let pending: Promise<LayerZeroOftListResponse> | undefined;

async function refresh() {
  const signal = AbortSignal.timeout(4000);
  const [ofts, networks] = await Promise.allSettled([
    fetchLayerZeroOftJson("/list", { signal }).then(({ response, data }) => response.ok ? mergeOftCatalogs(data) : {}),
    fetch("https://metadata.layerzero-api.com/v1/metadata", { signal, cache: "no-store" })
      .then(async response => response.ok ? networkOfts(await response.json()) : {}),
  ]);
  let ttl = 5 * 60_000;
  if (ofts.status === "fulfilled" && Object.keys(ofts.value).length) list = ofts.value;
  else ttl = 30_000;
  if (networks.status === "fulfilled" && Object.keys(networks.value).length) registry = networks.value;
  else ttl = 30_000;
  catalog = mergeOftCatalogs(list, registry, snapshot);
  // The network registry uses raw bytes for Stellar. The transfer API and
  // the recipient validator both use the checksummed contract address.
  for (const entry of Object.values(catalog).flat()) {
    const stellar = entry.deployments?.stellar;
    if (stellar?.innerTokenAddress && /^0x[0-9a-f]{64}$/i.test(stellar.innerTokenAddress)) {
      stellar.innerTokenAddress = stellarContractAddress(stellar.innerTokenAddress as `0x${string}`);
    }
  }
  expires = Date.now() + ttl;
  return catalog;
}

export async function getOftCatalog() {
  if (Date.now() < expires) return catalog;
  return pending ??= refresh().finally(() => { pending = undefined; });
}
