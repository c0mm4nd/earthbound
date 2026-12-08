import { CONFIG, isChain, type Chain } from "@wormhole-foundation/sdk-connect";
import { keccak256, stringToHex } from "viem";
import { viemChainById } from "./viem-chains-by-id";
import { wormholeAddressKey, type WormholeProtocol } from "./wormhole-record";
import type { BridgeChain, BridgeToken } from "./bridge-types";

const configs = CONFIG.Mainnet.chains;
const networkKeys: Partial<Record<Chain, string>> = {
  Berachain: "bera", HyperEVM: "hyperliquid", Seievm: "sei", Worldchain: "worldchain",
  ZeroGravity: "og", CreditCoin: "creditcoin", XRPLEVM: "xrplevm",
};
export const wormholeNetworks = Object.values(configs).flatMap(config => {
  const { key: chain, platform, nativeChainId, contracts } = config;
  if (!contracts.coreBridge || !(platform === "Evm" && typeof nativeChainId === "bigint" ||
      chain === "Solana" || chain === "Aptos" || chain === "Sui")) return [];
  const chainKey = networkKeys[chain] ?? chain.toLowerCase();
  const chainType = platform.toUpperCase();
  const chainId = platform === "Evm" ? Number(nativeChainId) : chain === "Aptos" ? 1 : 0;
  const currency = platform === "Evm" ? viemChainById[chainId]?.nativeCurrency
    : { name: chain, symbol: ({ Solana: "SOL", Aptos: "APT", Sui: "SUI" } as Record<string, string>)[chain], decimals: config.nativeTokenDecimals };
  if (!currency) return [];
  const bridgeChain: BridgeChain = {
    chainKey, chainType, chainId, name: viemChainById[chainId]?.name && platform === "Evm" ? viemChainById[chainId].name : chain,
    shortName: chain, nativeCurrency: { ...currency, chainKey, address: "native" },
  };
  return [{ chain, chainKey, chainType, chainId, bridgeChain }];
});
export const wormholeByChain = new Map<Chain, (typeof wormholeNetworks)[number]>(wormholeNetworks.map(network => [network.chain, network]));
export const wormholeByKey = new Map(wormholeNetworks.map(network => [network.chainKey, network]));

type Endpoint = BridgeToken & { chain: Chain; manager?: string; transceiver?: string; native?: boolean };
const nativeTokenAddress = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export type WormholeGroup = {
  id: string;
  protocol: WormholeProtocol;
  origin?: { chain: Chain; address: string };
  endpoints: Endpoint[];
};
type Catalog = { groups: WormholeGroup[]; tokens: BridgeToken[]; warnings: string[] };
type Row = Record<string, unknown>;
const rows = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const tokenKey = (chain: string, address: string) => `${chain}:${wormholeAddressKey(address)}`;
const validAddress = (chain: Chain, address: unknown): address is string => typeof address === "string" &&
  (configs[chain]?.platform === "Evm" ? /^0x(?!0{40}$)[\da-f]{40}$/i.test(address)
    : chain === "Solana" ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) : /^0x[\da-f]{1,64}::\w+::\w+$/i.test(address));
const contractAddress = (chain: Chain, address: unknown): address is string =>
  validAddress(chain, address) || chain === "Sui" && typeof address === "string" && /^0x[\da-f]{64}$/i.test(address);

export function parseWormholeCatalog(tokenConfig: unknown, wrappedConfig: unknown, nttConfig: unknown): Catalog {
  const groups: WormholeGroup[] = [];
  const metadata = new Map<string, { symbol: string; decimals: number; icon?: string }>();
  for (const config of Object.values(configs)) for (const token of Object.values(config.tokenMap ?? {})) {
    metadata.set(tokenKey(config.key, token.address), { symbol: token.symbol, decimals: token.decimals });
  }
  for (const value of Object.values(rows(tokenConfig))) {
    const { tokenId, symbol, decimals, icon } = rows(value);
    const { chain, address } = rows(tokenId);
    if (typeof chain !== "string" || !isChain(chain) || !validAddress(chain, address) ||
        typeof symbol !== "string" || !symbol || symbol.length > 40 ||
        typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 77) continue;
    metadata.set(tokenKey(chain, address), { symbol, decimals, icon: typeof icon === "string" && /^https:\/\//.test(icon) ? icon : undefined });
  }
  function endpoint(chain: Chain, address: string, details: { symbol: string; decimals: number; icon?: string }): Endpoint | undefined {
    const network = wormholeByChain.get(chain);
    return network && { ...details, name: details.symbol, chain, chainKey: network.chainKey, address, isSupported: true, isBridgeable: true };
  }
  function add(protocol: WormholeProtocol, endpoints: Endpoint[], key: string, origin?: WormholeGroup["origin"]) {
    if (new Set(endpoints.map(token => token.chain)).size < 2) return;
    const id = keccak256(stringToHex(JSON.stringify([protocol, key])));
    groups.push({ id, protocol, origin, endpoints });
  }
  // The live directory supplements the SDK registry. Keep canonical
  // origin/address relationships the SDK already knows even when the UI
  // directory omits them (for example Ethereum WBTC on Solana).
  const wrapped = new Map<Chain, Map<string, { address: string; targets: Row }>>();
  function addWrapped(origin: Chain, address: string, targets: Row) {
    const entries = wrapped.get(origin) ?? new Map();
    const key = wormholeAddressKey(address);
    entries.set(key, { address, targets: { ...entries.get(key)?.targets, ...targets } });
    wrapped.set(origin, entries);
  }
  for (const config of Object.values(configs)) {
    for (const token of Object.values(config.tokenMap ?? {})) {
      if (!token.original || !validAddress(config.key, token.address)) continue;
      const native = configs[token.original]?.tokenMap?.[token.key];
      if (native && !native.original && validAddress(token.original, native.address)) {
        addWrapped(token.original, native.address, { [config.key]: token.address });
      }
    }
  }
  for (const [chain, entries] of Object.entries(rows(wrappedConfig))) {
    if (!isChain(chain)) continue;
    for (const [address, targets] of Object.entries(rows(entries))) addWrapped(chain, address, rows(targets));
  }
  for (const [originChain, entries] of wrapped) {
    if (!isChain(originChain)) continue;
    for (const { address, targets } of entries.values()) {
      const details = metadata.get(tokenKey(originChain, address));
      if (!details || !validAddress(originChain, address)) continue;
      const origin = { chain: originChain, address };
      const endpoints: Endpoint[] = [];
      const original = endpoint(originChain, address, details);
      if (original && configs[originChain]?.contracts.tokenBridge) {
        endpoints.push(original);
        const network = wormholeByChain.get(originChain);
        const wrappedNative = configs[originChain]?.wrappedNative;
        if (network && wrappedNative && wormholeAddressKey(wrappedNative.address) === wormholeAddressKey(address)) {
          endpoints.push({ ...original, ...network.bridgeChain.nativeCurrency, address: nativeTokenAddress, native: true });
        }
      }
      for (const [chain, wrapped] of Object.entries(targets)) {
        if (!isChain(chain) || chain === originChain || !validAddress(chain, wrapped) || !configs[chain]?.contracts.tokenBridge) continue;
        const item = endpoint(chain, wrapped, metadata.get(tokenKey(chain, wrapped)) ??
          { ...details, decimals: configs[chain]?.platform === "Evm" ? details.decimals : Math.min(8, details.decimals) });
        if (item) endpoints.push(item);
      }
      add("wtt", endpoints, tokenKey(origin.chain, origin.address), origin);
    }
  }
  for (const [group, value] of Object.entries(rows(nttConfig))) {
    if (!Array.isArray(value)) continue;
    const endpoints = value.flatMap((record: unknown) => {
      const { chain, token, manager, transceiver } = rows(record);
      if (typeof chain !== "string" || !isChain(chain) || chain === "Aptos" || !validAddress(chain, token) ||
          !contractAddress(chain, manager) || !Array.isArray(transceiver)) return [];
      const wormhole = rows(transceiver.find(x => rows(x).type === "wormhole")).address;
      const details = metadata.get(tokenKey(chain, token));
      if (!details || !contractAddress(chain, wormhole)) return [];
      const item = endpoint(chain, token, details);
      return item ? [{ ...item, manager, transceiver: wormhole }] : [];
    });
    add("ntt", endpoints, group);
  }
  const tokens = new Map<string, BridgeToken>();
  for (const group of groups) for (const { chainKey, address, symbol, name, decimals, icon } of group.endpoints) {
    const key = tokenKey(chainKey, address);
    const prior = tokens.get(key);
    tokens.set(key, { chainKey, address, symbol, name, decimals, icon, isSupported: true, isBridgeable: true, wormhole: [...(prior?.wormhole ?? []), group.id], bridgeProviders: ["wormhole"] });
  }
  return { groups, tokens: [...tokens.values()], warnings: [] };
}

const directoryNames = ["config", "wrapped", "ntt"] as const;
const previousDirectory = new Map<(typeof directoryNames)[number], unknown>();
let cache: { expires: number; value: Promise<Catalog> } | undefined;
export function getWormholeCatalog() {
  if (cache && cache.expires > Date.now()) return cache.value;
  const request = Promise.allSettled(directoryNames.map(async name => {
    const response = await fetch(`https://configs.labsapis.com/mainnet/tokens.${name}.json`, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error(`Wormhole directory returned HTTP ${response.status}.`);
    const data: unknown = await response.json();
    if (!Object.keys(rows(data)).length) throw new Error("Wormhole directory returned no entries.");
    previousDirectory.set(name, data);
  }));
  const value = request.then(results => {
    const result = parseWormholeCatalog(previousDirectory.get("config"), previousDirectory.get("wrapped"), previousDirectory.get("ntt"));
    if (results.some(r => r.status === "rejected")) {
      result.warnings.push("Some Wormhole directory data could not be refreshed.");
      if (cache?.value === value) cache.expires = Date.now() + 30_000;
    }
    return result;
  });
  cache = { expires: Date.now() + 5 * 60_000, value };
  return value;
}

export function mergeWormholeTokens(base: BridgeToken[], catalog: Catalog, sourceChain?: string | null, sourceAddress?: string | null) {
  const tokens = new Map(base.map(t => [tokenKey(t.chainKey, t.address), t]));
  const source = catalog.tokens.find(t => sourceChain && sourceAddress &&
    tokenKey(t.chainKey, t.address) === tokenKey(sourceChain, sourceAddress));
  for (const token of catalog.tokens) {
    if (sourceChain && (token.chainKey === sourceChain || !source?.wormhole?.some(group => token.wormhole?.includes(group)))) continue;
    const key = tokenKey(token.chainKey, token.address), prior = tokens.get(key);
    tokens.set(key, { ...token, ...prior, wormhole: token.wormhole,
      bridgeProviders: [...new Set([...(prior?.bridgeProviders ?? []), "wormhole" as const])] });
  }
  return [...tokens.values()];
}
