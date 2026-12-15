import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const snapshot = require("../src/lib/oft-deployments.generated.json");
function load(name, mocks = {}, globals = {}) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Script(code).runInNewContext({ exports, AbortSignal, ...globals, require: id => mocks[id] ?? require(id) });
  return exports;
}
const catalog = load("oft-catalog");
const { networkOfts, mergeOftCatalogs, searchOfts, supplementOftTokens } = catalog;
const address = n => "0x" + n.toString(16).padStart(40, "0");
const adapter = (n, id) => ({
  symbol: "TEST", type: "ProxyOFT", erc20TokenAddress: address(n), decimals: 6,
  tokenMeshId: id, endpointVersion: 2, oftVersion: 3,
});
function network(eid, tokens) {
  return { environment: "mainnet", deployments: [{ eid, version: 2, stage: "mainnet" }],
    chainDetails: { chainType: "evm", chainStatus: "ACTIVE" }, tokens };
}
const networks = {
  ethereum: network(30101, {
    [address(1)]: adapter(11, "alpha"), [address(2)]: adapter(11, "alpha"),
    [address(3)]: adapter(12, "beta"), [address(4)]: { ...adapter(11, "alpha"), status: "DEPRECATED" },
    [address(5)]: { ...adapter(11, "alpha"), endpointVersion: 1 },
    [address(6)]: { ...adapter(11, "alpha"), eid: 30110 },
  }),
  arbitrum: network(30110, { [address(7)]: adapter(13, "alpha"), [address(8)]: adapter(14, "beta") }),
  testnet: { ...network(40101, { [address(9)]: adapter(15, "alpha") }), environment: "testnet" },
};
const registry = networkOfts(networks);
const merged = mergeOftCatalogs(null, { TEST: [null, 1, { endpointVersion: "v2", deployments: { ethereum: null } }] }, registry, registry);
assert.equal(merged.TEST.length, 3);
const search = (params, source = merged) => searchOfts(source, new URLSearchParams(params));
assert.equal(search({ symbols: "test" }).TEST.length, 3);
assert.equal(search({ contractAddresses: address(11).toUpperCase() }).TEST.length, 2);
assert.equal(search({ contractAddresses: address(7), chainNames: "arbitrum" }).TEST[0].deployments.ethereum, undefined);
assert.equal(search({ contractAddresses: address(7), chainNames: "ethereum" }).TEST, undefined);
assert.equal(search({ contractAddresses: [4, 5, 6, 9].map(address).join(",") }).TEST, undefined);
const destinations = supplementOftTokens([], merged, "ethereum", address(11));
assert.equal(destinations.length, 1, "do not match by symbol");
assert.equal(destinations[0].address, address(13));
const base = { chainKey: "ethereum", address: address(11), symbol: "original", price: { usd: 2 } };
const token = supplementOftTokens([base], merged, null, null)[0];
assert.equal(token.symbol, base.symbol);
assert.equal(token.price.usd, 2);
assert.deepEqual([...token.oftAdapters], [address(1), address(2)]);
assert.equal(base.oftAdapters, undefined);
const sol = mergeOftCatalogs({ SOL: [{ endpointVersion: "v2", deployments: {
  solana: { address: "AbCd", details: { oftPDA: "CaseSensitive" } },
} }] });
assert.ok(search({ contractAddresses: "CaseSensitive" }, sol).SOL);
assert.equal(search({ contractAddresses: "abcd" }, sol).SOL, undefined);

let now = 100, calls = 0, offline = true;
const { getOftCatalog } = load("oft-catalog-server", {
  "./oft-catalog": catalog,
  "./stellar-address": load("stellar-address"),
  "./oft-deployments.generated.json": snapshot,
  "./layerzero": { fetchLayerZeroOftJson: async path => {
    assert.equal(path, "/list");
    calls++;
    if (offline) throw new Error("offline");
    return { response: { ok: true }, data: {} };
  } },
}, { Date: { now: () => now }, fetch: async () => {
  calls++;
  return { ok: true, json: async () => offline ? null : networks };
} });
const [first, second] = await Promise.all([getOftCatalog(), getOftCatalog()]);
assert.equal(calls, 2, "one fetch per source for concurrent lookups");
assert.equal(first, second);
assert.ok(first.USDai?.length && first.reUSD?.length, "cold-start fallback");
const monad = supplementOftTokens([], first, null, null).find(t => t.symbol === "AUSD" && t.chainKey === "monad");
assert.ok(supplementOftTokens([], first, "monad", monad.address).some(t => t.chainKey === "ethereum" && t.address === monad.address),
  "identical deployments split across registry groups");
offline = false;
now += 31_000;
assert.ok(search({ contractAddresses: address(7) }, await getOftCatalog()).TEST);
offline = true;
now += 310_000;
assert.ok(search({ contractAddresses: address(7) }, await getOftCatalog()).TEST, "preserve previously usable registry");
assert.equal(calls, 6);
console.log("OFT catalogs: filters, migrations, identity, deduplication, outage, cache and snapshot passed.");
