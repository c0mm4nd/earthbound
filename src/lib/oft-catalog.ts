import type { BridgeToken, LayerZeroOftListDeployment, LayerZeroOftListEntry, LayerZeroOftListResponse } from "./bridge-types";

type Catalog = LayerZeroOftListResponse;
type Deployment = LayerZeroOftListDeployment;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= 256;
const chainKey = (v: string) => /^[a-z0-9_-]+$/i.test(v) && !(v in Object.prototype);
const decimals = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255;
const evmAddress = /^0x[0-9a-f]{40}$/i;
function addressKey(value: string) {
  if (/^0x0{40}$/i.test(value)) return "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  return /^0x[0-9a-f]+$/i.test(value) ? value.toLowerCase() : value;
}

function selectableAddress(chain: string, address: string) {
  if (chain === "solana") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  if (chain === "stellar") return /^C[A-Z2-7]{55}$/.test(address);
  if (chain === "ton" || chain === "starknet") return /^0x[0-9a-f]{64}$/i.test(address);
  if (chain === "aptos" || chain === "sui") return /^0x[0-9a-f]{1,64}(::\w+::\w+)?$/i.test(address);
  return evmAddress.test(address);
}

const tokenAddress = (deployment: Deployment) => deployment.innerTokenAddress || deployment.address;

function add(catalog: Catalog, symbol: string, entry: LayerZeroOftListEntry) {
  (catalog[symbol] ??= []).push(entry);
}

// The experimental OFT list and the network registry are independent views.
// Never join unrelated deployments by symbol. Keep alternative adapters for
// the same chain so peer verification can distinguish migrations.
export function networkOfts(data: unknown): Catalog {
  const meshes = new Map<string, Map<string, Deployment[]>>();
  const names = new Map<string, string>();
  const result: Catalog = Object.create(null);
  if (!record(data)) return result;
  for (const [chain, net] of Object.entries(data)) {
    if (!chainKey(chain) || !record(net) || net.environment !== "mainnet" ||
        !record(net.chainDetails) || net.chainDetails.chainStatus !== "ACTIVE" ||
        !record(net.tokens) || !Array.isArray(net.deployments)) continue;
    const endpoint = net.deployments.find(d => d?.version === 2 && d.stage === "mainnet");
    if (!endpoint) continue;
    for (const [address, token] of Object.entries(net.tokens)) {
      if (!record(token) || token.status === "DEPRECATED" || !text(token.symbol) || !text(token.tokenMeshId) ||
          !text(address) || !decimals(token.decimals) ||
          (token.type !== "ProxyOFT" && token.type !== "NativeOFT")) continue;
      // OFT v3+ uses Endpoint V2. Older OFT versions can use Endpoint V1.
      if ((token.eid != null && String(token.eid) !== String(endpoint.eid)) ||
          (token.endpointVersion != null ? token.endpointVersion !== 2 :
            token.eid == null && !(typeof token.oftVersion === "number" && token.oftVersion >= 3))) continue;
      const inner = token.erc20TokenAddress;
      if (token.type === "ProxyOFT" && !text(inner)) continue;
      if (net.chainDetails.chainType === "evm" &&
          (!evmAddress.test(address) || (text(inner) && !evmAddress.test(inner)))) continue;
      const deployment: Deployment = {
        address, symbol: token.symbol, localDecimals: token.decimals, type: token.type === "ProxyOFT" ? "OFT_ADAPTER" : "OFT",
        ...(text(inner) && { innerTokenAddress: inner }),
        ...(decimals(token.sharedDecimals) && { sharedDecimals: token.sharedDecimals }),
      };
      if (chain === "solana" && text(inner)) {
        // The registry keys Solana adapters by store. The list keys them by mint.
        deployment.address = inner;
        deployment.details = {
          oftPDA: address,
          ...(text(token.oftProgramId) && { oftProgramId: token.oftProgramId }),
          ...(text(token.escrowTokenAddress) && { escrowTokenAccount: token.escrowTokenAddress }),
        };
      }
      const id = token.tokenMeshId;
      if (!meshes.has(id)) {
        meshes.set(id, new Map());
        names.set(id, token.symbol);
      }
      const mesh = meshes.get(id)!;
      const variants = mesh.get(chain) ?? [];
      variants.push(deployment);
      mesh.set(chain, variants);
    }
  }
  for (const [id, mesh] of meshes) {
    const symbol = names.get(id)!;
    const defaults = Object.fromEntries(Array.from(mesh, ([chain, variants]) => [chain, variants[0]]));
    add(result, symbol, { endpointVersion: "v2", deployments: defaults });
    for (const [chain, variants] of mesh) {
      for (const other of variants.slice(1)) {
        add(result, symbol, { endpointVersion: "v2", deployments: { ...defaults, [chain]: other } });
      }
    }
  }
  return result;
}

export function mergeOftCatalogs(...sources: unknown[]): Catalog {
  const result: Catalog = Object.create(null);
  const seen = new Set<string>();
  for (const source of sources) {
    if (!record(source)) continue;
    for (const [symbol, entries] of Object.entries(source)) {
      if (!text(symbol) || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!record(entry) || !record(entry.deployments) || !text(entry.endpointVersion)) continue;
        const version = entry.endpointVersion.toLowerCase();
        if (!["v1", "v2"].includes(version)) continue;
        const deployments: Record<string, Deployment> = Object.create(null);
        for (const [chain, d] of Object.entries(entry.deployments)) {
          if (!chainKey(chain) || !record(d) || !text(d.address) ||
              (d.innerTokenAddress != null && !text(d.innerTokenAddress))) continue;
          // Keep valid siblings when a single deployment is malformed.
          const deployment: Deployment = { address: d.address };
          if (text(d.symbol)) deployment.symbol = d.symbol;
          if (text(d.innerTokenAddress)) deployment.innerTokenAddress = d.innerTokenAddress;
          if (text(d.type)) deployment.type = d.type;
          if (decimals(d.localDecimals)) deployment.localDecimals = d.localDecimals;
          if (decimals(d.sharedDecimals)) deployment.sharedDecimals = d.sharedDecimals;
          if (typeof d.approvalRequired === "boolean") deployment.approvalRequired = d.approvalRequired;
          if (record(d.details)) {
            const details: Deployment["details"] = {};
            for (const field of ["oftProgramId", "mintAuthority", "oftPDA", "escrowTokenAccount"] as const) {
              if (text(d.details[field])) details[field] = d.details[field];
            }
            deployment.details = details;
          }
          deployments[chain] = deployment;
        }
        const keys = Object.keys(deployments).sort();
        if (!keys.length) continue;
        const key = JSON.stringify([symbol, version, ...keys.map(chain => {
          const d = deployments[chain];
          return [chain, addressKey(d.address), addressKey(tokenAddress(d)), d.details?.oftPDA, d.details?.oftProgramId];
        })]);
        if (seen.has(key)) continue;
        seen.add(key);
        add(result, symbol, {
          endpointVersion: version, deployments,
          ...(text(entry.name) && { name: entry.name }),
          ...(text(entry.symbol) && { symbol: entry.symbol }),
          ...(decimals(entry.sharedDecimals) && { sharedDecimals: entry.sharedDecimals }),
        });
      }
    }
  }
  return result;
}

export function searchOfts(catalog: Catalog, params: URLSearchParams): Catalog {
  const values = (key: string) => params.getAll(key).flatMap(v => v.split(",")).map(v => v.trim()).filter(Boolean);
  const chains = new Set(values("chainNames"));
  const addresses = new Set(values("contractAddresses").map(addressKey));
  const symbols = new Set(values("symbols").map(v => v.toUpperCase()));
  const result: Catalog = Object.create(null);
  for (const [symbol, entries] of Object.entries(catalog)) {
    for (const entry of entries) {
      const selected = Object.entries(entry.deployments ?? {}).filter(([chain]) => !chains.size || chains.has(chain));
      if (symbols.size && !symbols.has(symbol.toUpperCase()) &&
          !selected.some(([, d]) => text(d.symbol) && symbols.has(d.symbol.toUpperCase()))) continue;
      if (!selected.length || (addresses.size && !selected.some(([, d]) =>
        [d.address, d.innerTokenAddress, d.details?.oftPDA].some(a => text(a) && addresses.has(addressKey(a)))))) continue;
      add(result, symbol, { ...entry, deployments: Object.fromEntries(selected) });
    }
  }
  return result;
}

// Supplement (never replace) the transfer API's tokens. A mesh is only a
// discovery hint. Direct quotes still need the actual two-way on-chain peers.
export function supplementOftTokens(base: BridgeToken[], catalog: Catalog, fromChain: string | null, fromToken: string | null) {
  const key = (chain: string, address: string) => chain + ":" + addressKey(address);
  const tokens = new Map(base.filter(t => text(t?.chainKey) && text(t.address)).map(t => [key(t.chainKey, t.address), { ...t }]));
  // Collect all adapter alternatives before applying the destination filter.
  // A migration may be listed earlier than the mesh that adds this token.
  const adapters = new Map<string, Set<string>>();
  const chainsByDeployment = new Map<string, Set<string>>();
  const identity = (d: Deployment) => addressKey(d.address) + ":" + addressKey(tokenAddress(d));
  for (const entry of Object.values(catalog).flat()) {
    if (entry.endpointVersion !== "v2") continue;
    for (const [chain, d] of Object.entries(entry.deployments ?? {})) {
      if (!evmAddress.test(d.address)) continue;
      const id = identity(d);
      if (!chainsByDeployment.has(id)) chainsByDeployment.set(id, new Set());
      chainsByDeployment.get(id)!.add(chain);
      if (addressKey(d.address) === addressKey(tokenAddress(d))) continue;
      const k = key(chain, tokenAddress(d));
      if (!adapters.has(k)) adapters.set(k, new Set());
      adapters.get(k)!.add(addressKey(d.address));
    }
  }
  for (const [symbol, entries] of Object.entries(catalog)) {
    for (const entry of entries) {
      if (entry.endpointVersion !== "v2" || !entry.deployments) continue;
      const src = fromChain && entry.deployments[fromChain];
      const matches = !fromChain || (src && fromToken && addressKey(tokenAddress(src)) === addressKey(fromToken));
      const deployments = Object.entries(entry.deployments);
      for (const [chain, d] of deployments) {
        if (chain === fromChain || !decimals(d.localDecimals)) continue;
        const raw = tokenAddress(d);
        const address = /^0x0{40}$/i.test(raw) ? addressKey(raw) : raw;
        const k = key(chain, address);
        if (tokens.has(k) || !selectableAddress(chain, address)) continue;
        // A registry can split identical EVM deployments across two mesh IDs.
        // Require both the adapter and underlying address to match in that case.
        if (!matches || deployments.length < 2) {
          const chains = chainsByDeployment.get(identity(d));
          if (!chains || chains.size < 2) continue;
          if (fromChain && (!chains.has(fromChain) || !fromToken || addressKey(fromToken) !== addressKey(address))) continue;
        }
        const localSymbol = text(d.symbol) ? d.symbol : symbol;
        tokens.set(k, { chainKey: chain, address, decimals: d.localDecimals, symbol: localSymbol, name: text(entry.name) ? entry.name : localSymbol });
      }
    }
  }
  for (const [k, candidates] of adapters) {
    const token = tokens.get(k);
    if (token) token.oftAdapters = [...candidates];
  }
  return [...tokens.values()];
}
