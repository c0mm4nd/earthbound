import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPublicClient, decodeFunctionData, erc20Abi, http, padHex } from "viem";
import { createLoader } from "./helpers/load-ts.mjs";

const load = createLoader();
const { buildDirectOftQuote } = load("direct-oft");
const { buildDirectStargateQuote, stargateAbi } = load("direct-stargate");
const { STARGATE_DEPLOYMENTS, findStargateRoute, isStargateNativeToken } = load("stargate-deployments");
const { getAdditionalQuoteFees, getReceiveBreakdown } = load("quote-fees");
const { buildLayerZeroExecutorLzReceiveOption, getLayerZeroV2EndpointId } = load("custom-oft");
const address = n => `0x${n.toString(16).padStart(40, "0")}`;
const from = address(1), to = address(2);
const amount = 1_000_000_000n;
const deployment = (chainKey, asset = "USDC") => STARGATE_DEPLOYMENTS.find(d => d.chainKey === chainKey && d.asset === asset);
const chain = d => ({ chainKey: d.chainKey, chainId: d.chainId, chainType: "EVM", nativeCurrency: { symbol: d.chainKey === "flow" ? "FLOW" : d.chainKey === "bera" ? "BERA" : d.chainKey === "plasma" ? "XPL" : "ETH", decimals: 18 } });
const tokenDecimals = d => ["ETH", "mETH", "METIS"].includes(d.asset) || d.chainKey === "bsc" ? 18 : 6;
const token = d => ({ chainKey: d.chainKey, address: isStargateNativeToken(d.token) ? "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" : d.token,
  decimals: tokenDecimals(d), symbol: d.asset === "ETH" && !isStargateNativeToken(d.token) ? "WETH" : d.asset });

function fixture(sourceKey = "flow", destinationKey = "ethereum", settings = {}) {
  const source = deployment(sourceKey, settings.asset), destination = deployment(destinationKey, settings.asset);
  const transferAmount = settings.amount ?? (settings.asset === "ETH" ? 10n ** 18n : 1000n * 10n ** BigInt(tokenDecimals(source)));
  const protocolFee = (settings.asset === "ETH" ? 601n : 2000001n) * 10n ** BigInt(tokenDecimals(source) - 6);
  const assetId = { USDC: 1, USDT: 2, ETH: 13, EURC: 15, mETH: 16, METIS: 17 }[source.asset];
  const calls = [];
  const read = async request => {
    calls.push(request);
    const { chain: c, address: target, functionName, args: params = [] } = request;
    const local = c.chainKey === sourceKey ? source : destination;
    const remote = local === source ? destination : source;
    if (["decimals", "balanceOf", "allowance"].includes(functionName))
      assert.ok(!isStargateNativeToken(target), "native pools must not perform ERC-20 token calls");
    const override = settings.override?.(request, local, remote);
    if (override !== undefined) return override;
    switch (functionName) {
      case "getAddressConfig": return { tokenMessaging: local.messaging };
      case "localEid": return getLayerZeroV2EndpointId(local.chainKey);
      case "oftVersion": return ["0x02e49c2c", 0n];
      case "stargateType": return local.type;
      case "status": return 1;
      case "sharedDecimals": return 6;
      case "token": return local.token;
      case "decimals": return tokenDecimals(local);
      case "approvalRequired": return true;
      case "peers":
        assert.equal(target, local.messaging, "Hydra peers belong to TokenMessaging");
        assert.equal(params[0], getLayerZeroV2EndpointId(remote.chainKey));
        return padHex(remote.messaging, { size: 32 });
      case "assetIds":
        assert.equal(target, local.messaging);
        assert.equal(params[0], local.address);
        return assetId;
      case "stargateImpls":
        assert.equal(target, local.messaging);
        assert.equal(params[0], assetId);
        return local.address;
      case "enforcedOptions":
        assert.equal(target, source.messaging);
        assert.equal(params[1], 1, "Taxi message type");
        return buildLayerZeroExecutorLzReceiveOption(200000n);
      case "busQueues": return [20, 100n, 200n, 0, 10n];
      case "queueCapacity": return 512;
      case "gasLimits": return [60000n, 10000n];
      case "quoteFares":
        assert.equal(params[0], getLayerZeroV2EndpointId(destination.chainKey));
        assert.equal(params[1], 1);
        return [1000n, 2000n];
      case "quoteOFT":
        assert.equal(request.account, from);
        return [{ minAmountLD: 1n, maxAmountLD: settings.credit ?? transferAmount * 2n }, [], {
          amountSentLD: settings.sent ?? params[0].amountLD,
          amountReceivedLD: settings.received ?? params[0].amountLD - protocolFee,
        }];
      case "quoteSend":
        assert.equal(request.account, from);
        assert.equal(params[0].minAmountLD, settings.received ?? params[0].amountLD - protocolFee);
        assert.equal(params[0].oftCmd, settings.stargateMode === "bus" ? "0x01" : "0x");
        assert.equal(params[0].composeMsg, "0x");
        assert.equal(params[0].extraOptions, "0x");
        return { nativeFee: 100n, lzTokenFee: 0n };
      case "allowance":
        assert.equal(target, source.token);
        assert.equal(params[0], from);
        assert.equal(params[1], source.address, "approve the Stargate contract, never a wrapper");
        return settings.allowance ?? 0n;
      case "poolBalance":
      case "balanceOf": return transferAmount * 2n * 10n ** BigInt(tokenDecimals(local)) / 10n ** BigInt(tokenDecimals(source));
      default: throw Error(`Unexpected call: ${functionName}`);
    }
  };
  return { calls, source, destination, args: {
    stargateMode: settings.stargateMode,
    metadata: {}, srcChain: chain(source), dstChain: chain(destination), srcToken: token(source), dstToken: token(destination),
    amount: transferAmount, from, to, read, discoverPeers: true,
    readNativeBalance: async (c, a) => {
      assert.equal(c.chainKey, destinationKey);
      assert.equal(a, destination.address);
      return settings.nativeBalance ?? transferAmount * 2n;
    },
    fetchDiscoveryQuote: () => { throw Error("Stargate direct routes must not require the third-party quote API"); },
  } };
}

test("FLOW USDC routes through Hydra without metadata and preserves the protocol fee", async () => {
  const f = fixture();
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.routeSteps[0].type, "DIRECT_STARGATE_V2");
  assert.equal(q.dstAmount, "997999999");
  assert.equal(q.dstAmountMin, q.dstAmount);
  assert.equal(q.fees.find(f => f.type === "PROTOCOL").amount, "2000001");
  assert.equal(getAdditionalQuoteFees(q).fees.length, 1, "principal deduction is reflected in receive, not in the extra Fee display");
  assert.equal(q.userSteps.length, 2);
  const approval = decodeFunctionData({ abi: erc20Abi, data: q.userSteps[0].transaction.encoded.data });
  assert.equal(approval.args[0].toLowerCase(), f.source.address.toLowerCase());
  assert.equal(approval.args[1], amount);
  const tx = q.userSteps.at(-1).transaction.encoded;
  assert.equal(tx.to, f.source.address);
  assert.equal(tx.value, "100");
  assert.equal(tx.from, from);
  assert.equal(tx.chainId, 747);
  assert.equal(tx.data.slice(0, 10), "0xcbef2aa9", "official IStargate.sendToken selector");
  const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
  assert.equal(send.functionName, "sendToken");
  assert.equal(send.args[0].amountLD, amount);
  assert.equal(send.args[0].minAmountLD, 997999999n);
  assert.equal(send.args[0].to, padHex(to, { size: 32 }));
  assert.equal(send.args[2], from);
  assert.equal(q.directOft.nativeFee, "100");
  assert.ok(q.directOft.meshKey.includes(f.source.messaging));
});

test("Bera's zero fee and pool rewards remain in the quote", async () => {
  const zero = await buildDirectOftQuote(fixture("bera", "ethereum", { received: amount }).args);
  assert.equal(zero.dstAmount, amount.toString());
  assert.equal(zero.fees.length, 1);
  const reward = await buildDirectOftQuote(fixture("ethereum", "flow", { received: amount + 100n }).args);
  assert.equal(reward.dstAmount, (amount + 100n).toString());
  assert.equal(reward.fees[1].amount, "-100");
  assert.match(reward.fees[1].description, /reward/);
});

test("nonzero insufficient allowance resets; sufficient allowance sends directly", async () => {
  const reset = await buildDirectOftQuote(fixture("flow", "ethereum", { allowance: 1n }).args);
  assert.equal(reset.userSteps.length, 3);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: reset.userSteps[0].transaction.encoded.data }).args[1], 0n);
  const approved = await buildDirectOftQuote(fixture("flow", "ethereum", { allowance: amount }).args);
  assert.equal(approved.userSteps.length, 1);
});

test("registry binds chain IDs and token addresses, never token names", async () => {
  const { args } = fixture();
  assert.equal(findStargateRoute({ ...args.srcChain, chainId: 1 }, args.dstChain, args.srcToken, args.dstToken), null);
  assert.equal(findStargateRoute(args.srcChain, args.dstChain, { ...args.srcToken, address: address(99) }, args.dstToken), null);
  assert.equal(findStargateRoute(args.srcChain, args.dstChain, args.srcToken, token(deployment("ethereum", "USDT"))), null);
  assert.equal(findStargateRoute(args.srcChain, args.dstChain, { ...args.srcToken, chainKey: "bera" }, args.dstToken), null);
  await assert.rejects(buildDirectStargateQuote({ ...args, srcToken: { ...args.srcToken, address: address(99) } }), /No registered/);
  for (const [key, asset] of [["flow", "USDT"], ["base", "USDC"], ["polygon", "USDC"]]) {
    const src = deployment(key, asset), dst = deployment("ethereum", asset);
    assert.ok(findStargateRoute(chain(src), chain(dst), token(src), token(dst)));
  }
});

for (const [name, override, error] of [
  ["changed messaging contract", r => r.functionName === "getAddressConfig" ? { tokenMessaging: address(99) } : undefined, /configuration changed/],
  ["wrong endpoint", r => r.functionName === "localEid" ? 123 : undefined, /configuration changed/],
  ["standard OFT wire format", r => r.functionName === "oftVersion" ? ["0x02e49c2c", 1n] : undefined, /configuration changed/],
  ["wrong pool type", r => r.functionName === "stargateType" ? 5 : undefined, /configuration changed/],
  ["paused destination", r => r.chain.chainKey === "ethereum" && r.functionName === "status" ? 3 : undefined, /paused/],
  ["different token", r => r.functionName === "token" ? address(99) : undefined, /selected asset/],
  ["wrong decimals", r => r.functionName === "decimals" ? 18 : undefined, /decimal configuration/],
  ["incompatible shared decimals", r => r.chain.chainKey === "ethereum" && r.functionName === "sharedDecimals" ? 5 : undefined, /shared decimals/],
  ["missing peer", r => r.functionName === "peers" ? padHex(address(0), { size: 32 }) : undefined, /peers do not match/],
  ["nonreciprocal destination peer", r => r.chain.chainKey === "ethereum" && r.functionName === "peers" ? padHex(address(99), { size: 32 }) : undefined, /peers do not match/],
  ["unregistered asset", r => r.functionName === "assetIds" ? 0 : undefined, /not registered/],
  ["wrong implementation", r => r.functionName === "stargateImpls" ? address(99) : undefined, /asset mapping/],
  ["missing receive gas", r => r.functionName === "enforcedOptions" ? "0x" : undefined, /receive gas/],
  ["insufficient pool accounting balance", r => r.functionName === "poolBalance" ? 1n : undefined, /insufficient liquidity/],
  ["insufficient actual pool tokens", r => r.functionName === "balanceOf" ? 1n : undefined, /insufficient liquidity/],
  ["LZ token payment", r => r.functionName === "quoteSend" ? { nativeFee: 1n, lzTokenFee: 1n } : undefined, /LZ token payment/],
]) {
  test(`rejects ${name}`, async () => {
    await assert.rejects(buildDirectOftQuote(fixture("flow", "ethereum", { override }).args), error);
  });
}

test("rejects mismatched asset IDs even with individually valid implementation mappings", async () => {
  const f = fixture("flow", "ethereum", { override: (r, local) => {
    if (r.chain.chainKey !== "ethereum") return;
    if (r.functionName === "assetIds") return 2;
    if (r.functionName === "stargateImpls") return local.address;
  } });
  await assert.rejects(buildDirectOftQuote(f.args), /asset IDs/);
});

test("rejects partial transfers, exhausted credit, zero receipts and wire overflow", async () => {
  for (const settings of [{ credit: 0n }, { credit: amount - 1n }, { sent: amount - 1n }, { received: 0n }, { received: 1n << 64n }]) {
    await assert.rejects(buildDirectOftQuote(fixture("flow", "ethereum", settings).args), /transfer limits/);
  }
  for (const n of [0n, -1n, 1n << 64n]) {
    await assert.rejects(buildDirectOftQuote({ ...fixture().args, amount: n }), /amount|limits/i);
  }
  await assert.rejects(buildDirectOftQuote({ ...fixture().args, to: address(0) }), /recipient/);
});

test("execution refresh re-reads credit, liquidity, allowance and fees", async () => {
  const settings = {};
  const f = fixture("flow", "ethereum", settings);
  const q = await buildDirectOftQuote(f.args);
  settings.received = amount - 3000001n;
  settings.allowance = amount;
  const fresh = await buildDirectOftQuote(f.args);
  assert.equal(q.directOft.meshKey, fresh.directOft.meshKey);
  assert.ok(BigInt(fresh.dstAmount) < BigInt(q.dstAmountMin));
  assert.equal(fresh.userSteps.length, 1);
  settings.credit = 0n;
  await assert.rejects(buildDirectOftQuote(f.args), /credit/);
});

test("Plasma WETH → native ETH preserves the deducted fee and reads native pool liquidity", async () => {
  const f = fixture("plasma", "ethereum", { asset: "ETH" });
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.dstAmount, "999399000000000000");
  assert.equal(q.userSteps.length, 2);
  assert.equal(q.userSteps[0].transaction.encoded.to, f.source.token);
  const tx = q.userSteps.at(-1).transaction.encoded;
  assert.equal(tx.value, "100", "ERC-20 source pays only messaging in XPL");
  assert.equal(tx.chainId, 9745);
  const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
  assert.equal(send.args[0].minAmountLD.toString(), q.dstAmount);
  const additional = getAdditionalQuoteFees(q);
  assert.equal(additional.fees.length, 1);
  assert.equal(additional.fees[0].symbol, "XPL");
  assert.equal(additional.fees[0].amount, "100");
  assert.equal(q.fees[1].amount, "601000000000000");
});

test("native ETH → Plasma WETH sends dustless principal plus messaging, without approval", async () => {
  const f = fixture("ethereum", "plasma", { asset: "ETH", amount: 10n ** 18n + 123n });
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.srcAmount, (10n ** 18n).toString());
  assert.equal(q.userSteps.length, 1);
  assert.ok(!f.calls.some(r => r.functionName === "allowance"));
  const tx = q.userSteps[0].transaction.encoded;
  assert.equal(tx.value, (10n ** 18n + 100n).toString());
  const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
  assert.equal(send.args[0].amountLD, 10n ** 18n);
  assert.equal(send.args[1].nativeFee, 100n, "fee struct must not include principal");
  assert.equal(getAdditionalQuoteFees(q).fees[0].amount, "100");
});

test("native aliases are chain-scoped; Ethereum WETH and Plasma XPL are not the ETH route", () => {
  const { args } = fixture("plasma", "ethereum", { asset: "ETH" });
  assert.ok(findStargateRoute(args.srcChain, args.dstChain, args.srcToken, { ...args.dstToken, address: address(0) }));
  assert.equal(findStargateRoute(args.srcChain, args.dstChain, args.srcToken, { ...args.dstToken, address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" }), null);
  assert.equal(findStargateRoute(args.srcChain, args.dstChain, { ...args.srcToken, address: args.dstToken.address }, args.dstToken), null);
});

test("native route fails closed on missing/insufficient balance and changed token identity", async () => {
  const f = fixture("plasma", "ethereum", { asset: "ETH" });
  await assert.rejects(buildDirectOftQuote({ ...f.args, readNativeBalance: undefined }), /native liquidity cannot be verified/);
  await assert.rejects(buildDirectOftQuote(fixture("plasma", "ethereum", { asset: "ETH", nativeBalance: 1n }).args), /insufficient liquidity/);
  for (const [functionName, value, error] of [["poolBalance", 1n, /insufficient liquidity/], ["token", address(99), /selected asset/]]) {
    await assert.rejects(buildDirectOftQuote(fixture("plasma", "ethereum", { asset: "ETH", override: r =>
      r.chain.chainKey === "ethereum" && r.functionName === functionName ? value : undefined }).args), error);
  }
});

test("Fee presentation excludes principal fees/rewards without mutating totals or hiding additional fees", () => {
  const messaging = { type: "MESSAGING", amount: "100", amountUsd: "2", symbol: "XPL", decimals: 18 };
  const deduction = { type: "PROTOCOL", includedInAmount: true, amount: "601000000000000", amountUsd: "1.2" };
  const q = { feeUsd: "3.2", fees: [messaging, deduction] };
  const display = getAdditionalQuoteFees(q);
  assert.equal(display.fees.length, 1);
  assert.equal(display.fees[0], messaging);
  assert.equal(display.feeUsd, undefined, "do not reuse an aggregate including principal fees");
  assert.equal(q.fees.length, 2);
  assert.equal(q.feeUsd, "3.2", "economic ranking retains complete costs");
  assert.equal(getAdditionalQuoteFees({ fees: [{ ...deduction, amount: "-100" }] }).feeUsd, "0");
  const extra = { feeUsd: "3", fees: [messaging, { type: "PROTOCOL", amountUsd: "1" }] };
  assert.equal(getAdditionalQuoteFees(extra), extra, "an unmarked protocol fee may be paid separately");
  const unknown = { fees: [{ type: "MESSAGE" }, deduction] };
  assert.equal(getAdditionalQuoteFees(unknown).fees[0].amount, undefined, "missing fees must not become zero");
});

test("receive equation uses exact destination units and distinguishes deductions from rewards", async () => {
  const q = await buildDirectOftQuote(fixture("plasma", "ethereum", { asset: "ETH" }).args);
  const b = getReceiveBreakdown(q, 18);
  assert.equal(b.principal, "1000000000000000000");
  assert.equal(b.fee, "601000000000000");
  assert.equal(b.reward, false);
  assert.equal(BigInt(b.principal) - BigInt(b.fee), BigInt(q.dstAmount));
  // Same underlying asset can have different local precision on each chain.
  const converted = getReceiveBreakdown({ dstAmount: "999399", fees: q.fees }, 6);
  assert.equal(converted.principal, "1000000");
  assert.equal(converted.fee, "601");
  const reward = getReceiveBreakdown({ dstAmount: "1000100", fees: [{ includedInAmount: true, amount: "-100", decimals: 6 }] }, 6);
  assert.equal(reward.principal, "1000000");
  assert.equal(reward.fee, "100");
  assert.equal(reward.reward, true);
  assert.equal(getReceiveBreakdown({ dstAmount: "100", fees: [{ amount: "10", decimals: 6 }] }, 6), null);
  assert.equal(getReceiveBreakdown({ dstAmount: "100", fees: [{ includedInAmount: true, amount: "0", decimals: 6 }] }, 6), null);
  assert.equal(getReceiveBreakdown({ dstAmount: "100", fees: [{ includedInAmount: true, amount: "1", decimals: 18 }] }, 6), null, "never display a rounded, incorrect equation");
  assert.equal(getReceiveBreakdown({ dstAmount: "100", fees: [{ includedInAmount: true }] }, 6), null);
});

test("complete pinned registry covers all six assets and resolves every endpoint", () => {
  assert.equal(STARGATE_DEPLOYMENTS.length, 161);
  assert.equal(new Set(STARGATE_DEPLOYMENTS.map(d => d.chainKey)).size, 72);
  assert.equal(new Set(STARGATE_DEPLOYMENTS.map(d => `${d.chainId}:${d.token.toLowerCase()}`)).size, 161);
  for (const d of STARGATE_DEPLOYMENTS) {
    assert.ok(getLayerZeroV2EndpointId(d.chainKey), d.chainKey);
    const remote = deployment(d.chainKey === "ethereum" ? ({ mETH: "mantle", METIS: "metis" }[d.asset] ?? "base") : "ethereum", d.asset)
      ?? deployment("flow", d.asset);
    assert.ok(remote, d.asset);
    assert.ok(findStargateRoute(chain(d), chain(remote), token(d), token(remote)), `${d.chainKey} ${d.asset}`);
  }
  for (const [key, asset] of [["flow", "ETH"], ["bera", "ETH"], ["arbitrum", "ETH"], ["base", "ETH"], ["optimism", "ETH"], ["ink", "USDC"], ["bsc", "USDT"], ["linea", "ETH"], ["plumephoenix", "EURC"], ["mantle", "mETH"], ["metis", "METIS"]])
    assert.ok(deployment(key, asset), `${key} ${asset}`);
  assert.equal(deployment("base", "ETH").address.toLowerCase(), "0xdc181bd607330aeebef6ea62e03e5e1fb4b6f7c7");
  assert.equal(deployment("linea", "ETH").chainId, 59144);
  assert.equal(deployment("gravity").chainId, 1625, "Gravity Alpha deployments must not migrate silently to Gravity L1");
});

test("BSC stablecoins convert 18 ↔ 6 decimals without changing principal or calldata units", async () => {
  for (const [src, dst] of [["bsc", "ethereum"], ["ethereum", "bsc"]]) {
    const f = fixture(src, dst, { asset: "USDT" });
    const q = await buildDirectOftQuote(f.args);
    const send = decodeFunctionData({ abi: stargateAbi, data: q.userSteps.at(-1).transaction.encoded.data });
    const breakdown = getReceiveBreakdown(q, f.args.dstToken.decimals);
    assert.equal(BigInt(breakdown.principal), 1000n * 10n ** BigInt(f.args.dstToken.decimals));
    assert.equal(BigInt(breakdown.principal) - BigInt(breakdown.fee), BigInt(q.dstAmount));
    assert.equal(send.args[0].minAmountLD, 997999999n * 10n ** BigInt(f.args.srcToken.decimals - 6));
    assert.equal(getAdditionalQuoteFees(q).fees.length, 1);
  }
});

test("new EURC/mETH pools and ETH pool-to-pool paths build direct sends", async () => {
  for (const [src, dst, asset] of [["base", "ethereum", "EURC"], ["bera", "base", "EURC"], ["mantle", "ethereum", "mETH"], ["base", "optimism", "ETH"], ["flow", "bera", "ETH"]]) {
    const f = fixture(src, dst, { asset });
    const q = await buildDirectOftQuote(f.args);
    assert.equal(q.routeSteps[0].type, "DIRECT_STARGATE_V2");
    assert.equal(q.userSteps.at(-1).transaction.encoded.to, f.source.address);
  }
});

test("Metis native alias uses the ERC-20 system token and never adds principal to value", async () => {
  const f = fixture("metis", "ethereum", { asset: "METIS" });
  f.args.srcToken.address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.userSteps[0].transaction.encoded.to.toLowerCase(), "0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000");
  assert.equal(q.userSteps.at(-1).transaction.encoded.value, "100");
  const reverse = fixture("ethereum", "metis", { asset: "METIS" });
  reverse.args.dstToken.address = f.args.srcToken.address;
  assert.equal((await buildDirectOftQuote(reverse.args)).dstAmount, q.dstAmount);
  const eth = deployment("metis", "ETH");
  assert.equal(findStargateRoute(chain(eth), chain(f.destination), f.args.srcToken, token(deployment("ethereum", "ETH"))), null);
});

test("Hedera ABI fees use tinybars while transaction value and displayed HBAR use weibars", async () => {
  const f = fixture("hedera", "ethereum", { asset: "ETH" });
  f.args.srcChain.nativeCurrency.symbol = "HBAR";
  const q = await buildDirectOftQuote(f.args);
  const tx = q.userSteps.at(-1).transaction.encoded;
  assert.equal(decodeFunctionData({ abi: stargateAbi, data: tx.data }).args[1].nativeFee, 100n);
  assert.equal(tx.value, "1000000000000");
  assert.equal(q.fees[0].amount, tx.value);
  assert.equal(q.fees[0].symbol, "HBAR");
  assert.equal(q.fees[0].decimals, 18);
});

test("Tempo ERC-20 messaging fee is approved separately and never included in native value", async () => {
  const feeToken = address(33);
  const f = fixture("tempo", "ethereum", { override: r => {
    if (r.functionName === "feeToken") return feeToken;
    if (r.address === feeToken) return { decimals: 6, symbol: "PathUSD", allowance: 1n }[r.functionName];
  } });
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.userSteps.length, 4, "principal approval, fee reset, fee approval, send");
  assert.equal(q.userSteps[1].transaction.encoded.to, feeToken);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: q.userSteps[1].transaction.encoded.data }).args[1], 0n);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: q.userSteps[2].transaction.encoded.data }).args[1], 100n);
  assert.equal(q.userSteps.at(-1).transaction.encoded.value, "0");
  assert.equal(q.fees[0].symbol, "PathUSD");
  assert.equal(q.fees[0].address, feeToken);
  assert.equal(q.fees[0].decimals, 6);
  assert.equal(getAdditionalQuoteFees(q).fees[0].amount, "100");
  assert.ok(q.directOft.meshKey.endsWith(`:fee:${feeToken}`));
  const changed = await buildDirectOftQuote(fixture("tempo", "ethereum", { override: r => {
    if (r.functionName === "feeToken") return address(34);
    if (r.address === address(34)) return { decimals: 6, symbol: "PathUSD", allowance: 0n }[r.functionName];
  } }).args);
  assert.notEqual(changed.directOft.meshKey, q.directOft.meshKey, "refresh must reject changed fee-token identity");
});

test("shared principal/fee token gets a combined allowance; zero fee needs no extra approval", async () => {
  const f = fixture("tempo", "ethereum", { allowance: amount, override: (r, local) => {
    if (r.functionName === "feeToken") return local.token;
    if (r.functionName === "symbol") return "USDC.e";
  } });
  const q = await buildDirectOftQuote(f.args);
  assert.equal(q.userSteps.length, 3);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: q.userSteps[1].transaction.encoded.data }).args[1], amount + 100n);
  const zero = await buildDirectOftQuote(fixture("tempo", "ethereum", { allowance: amount, override: r => {
    if (r.functionName === "feeToken") return address(33);
    if (r.address === address(33)) return { decimals: 6, symbol: "PathUSD", allowance: 0n }[r.functionName];
    if (r.functionName === "quoteSend") return { nativeFee: 0n, lzTokenFee: 0n };
  } }).args);
  assert.equal(zero.userSteps.length, 1);
  await assert.rejects(buildDirectOftQuote(fixture("tempo", "ethereum", { override: r => r.functionName === "feeToken" ? address(0) : undefined }).args), /Invalid Stargate messaging fee token/);
});

test("Bus quotes its own receipt and fare, with no native drop or compose", async () => {
  const bus = fixture("flow", "ethereum", { stargateMode: "bus", received: amount - 123n });
  const q = await buildDirectOftQuote(bus.args);
  const taxi = await buildDirectOftQuote(fixture().args);
  assert.equal(q.routeSteps[0].type, "DIRECT_STARGATE_V2_BUS");
  assert.equal(q.stargate.mode, "bus");
  assert.notEqual(q.directOft.meshKey, taxi.directOft.meshKey, "execution refresh cannot switch modes");
  const send = decodeFunctionData({ abi: stargateAbi, data: q.userSteps.at(-1).transaction.encoded.data });
  assert.equal(send.functionName, "sendToken");
  assert.equal(send.args[0].oftCmd, "0x01");
  assert.equal(send.args[0].extraOptions, "0x", "any nonempty Bus options would purchase native drop");
  assert.equal(send.args[0].composeMsg, "0x");
  assert.equal(send.args[0].minAmountLD, amount - 123n);
  assert.equal(q.stargate.minimumAmountSD, (amount - 123n).toString());
  assert.equal(q.fees[1].amount, "123");
  assert.match(q.fees[0].description, /Bus fare/);
  assert.equal(getAdditionalQuoteFees(q).fees.length, 1);
  assert.equal(bus.calls.some(c => c.functionName === "enforcedOptions"), false, "Bus gas is built per passenger, independently of Taxi enforced options");
  assert.ok(bus.calls.some(c => c.functionName === "quoteFares"));
  for (const c of bus.calls.filter(c => ["quoteOFT", "quoteSend"].includes(c.functionName))) assert.equal(c.args[0].oftCmd, "0x01");
});

for (const [name, override, error] of [
  ["zero fare", r => r.functionName === "busQueues" ? [20, 0n, 200n, 0, 10n] : undefined, /not configured/],
  ["no driver capacity", r => r.functionName === "busQueues" ? [0, 100n, 200n, 0, 10n] : undefined, /not configured/],
  ["full queue", r => r.functionName === "busQueues" ? [20, 100n, 200n, 511, 10n] : undefined, /queue is full/],
  ["no Bus receive gas", r => r.functionName === "gasLimits" ? [0n, 10000n] : undefined, /configured receive gas/],
  ["unquotable drive", r => { if (r.functionName === "quoteFares") throw Error("drive unavailable"); }, /drive unavailable/],
]) test(`Bus rejects ${name}`, async () => {
  await assert.rejects(buildDirectOftQuote(fixture("flow", "ethereum", { stargateMode: "bus", override }).args), error);
});

test("Bus supports native principal and destination Alt, but never Alt sources or non-Stargate fallback", async () => {
  const native = await buildDirectOftQuote(fixture("ethereum", "plasma", { stargateMode: "bus", asset: "ETH" }).args);
  assert.equal(native.userSteps.length, 1);
  assert.equal(native.userSteps[0].transaction.encoded.value, (10n ** 18n + 100n).toString());
  assert.equal((await buildDirectOftQuote(fixture("ethereum", "tempo", { stargateMode: "bus" }).args)).stargate.mode, "bus");
  await assert.rejects(buildDirectOftQuote(fixture("tempo", "ethereum", { stargateMode: "bus" }).args), /EndpointV2Alt/);
  const f = fixture("flow", "ethereum", { stargateMode: "bus" });
  await assert.rejects(buildDirectOftQuote({ ...f.args, srcToken: { ...f.args.srcToken, address: address(99) } }), /No registered Stargate Bus/);
});

test("Bus rechecks fare and queue capacity on execution refresh", async () => {
  let crowded = false;
  const f = fixture("flow", "ethereum", { stargateMode: "bus", override: r => {
    if (crowded && r.functionName === "busQueues") return [20, 100n, 200n, 511, 10n];
  } });
  await buildDirectOftQuote(f.args);
  crowded = true;
  await assert.rejects(buildDirectOftQuote(f.args), /queue is full/);
});

test("mainnet read-only Hydra/Pool quotes and transaction construction", { skip: process.env.LIVE_STARGATE !== "1" }, async () => {
  const clients = Object.fromEntries(Object.entries({
    flow: "https://mainnet.evm.nodes.onflow.org", bera: "https://rpc.berachain.com", ethereum: "https://ethereum-rpc.publicnode.com", plasma: "https://rpc.plasma.to",
  }).map(([key, url]) => [key, createPublicClient({ transport: http(url, { batch: { batchSize: 4 }, timeout: 20000, retryCount: 1 }) })]));
  for (const [src, dst, asset] of [["flow", "ethereum"], ["bera", "ethereum"], ["flow", "bera"], ["ethereum", "flow"], ["plasma", "ethereum", "ETH"], ["ethereum", "plasma", "ETH"]]) {
    const f = fixture(src, dst, { asset });
    const q = await buildDirectOftQuote({ ...f.args, read: ({ chain, ...request }) => clients[chain.chainKey].readContract(request),
      readNativeBalance: (chain, address) => clients[chain.chainKey].getBalance({ address }) });
    assert.equal(q.routeSteps[0].type, "DIRECT_STARGATE_V2");
    const tx = q.userSteps.at(-1).transaction.encoded;
    const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
    assert.equal(send.functionName, "sendToken");
    assert.equal(send.args[0].minAmountLD.toString(), q.dstAmount);
    assert.equal(BigInt(tx.value), BigInt(q.directOft.nativeFee) + (isStargateNativeToken(f.source.token) ? BigInt(q.srcAmount) : 0n));
    console.log(`${src} → ${dst}`, JSON.stringify({ src: q.srcAmount, dst: q.dstAmount, fees: q.fees }));
  }
});

const expandedLiveRoutes = [
  ["flow", "ethereum", "ETH"], ["bera", "ethereum", "ETH"],
  ["base", "ethereum", "ETH"], ["arbitrum", "ethereum", "ETH"], ["optimism", "ethereum", "ETH"],
  ["linea", "ethereum", "ETH"], ["ink", "ethereum", "USDC"],
  ["bsc", "ethereum", "USDT"], ["ethereum", "bsc", "USDT"],
  ["base", "ethereum", "EURC"], ["bera", "ethereum", "EURC"], ["plumephoenix", "ethereum", "EURC"],
  ["mantle", "ethereum", "mETH"], ["metis", "ethereum", "METIS"], ["ethereum", "metis", "METIS"],
  ["tempo", "ethereum", "USDC"], ["ethereum", "tempo", "USDC"], ["hedera", "ethereum", "ETH"],
];
describe("expanded mainnet coverage", { concurrency: 3 }, () => {
  for (const [src, dst, asset] of expandedLiveRoutes) {
    const name = `${src}:${dst}:${asset}`;
    test(`expanded mainnet quote ${name}`, { skip: process.env.LIVE_STARGATE_EXTENDED !== "1" ||
      Boolean(process.env.LIVE_STARGATE_ROUTES && !process.env.LIVE_STARGATE_ROUTES.split(",").includes(name)) }, async () => {
      const { viemChainById } = load("viem-chains-by-id");
      const f = fixture(src, dst, { asset, amount: ["ETH", "mETH"].includes(asset) ? 10n ** 15n : 10n ** BigInt(tokenDecimals(deployment(src, asset))) });
      const clients = new Map();
      const overrides = { ethereum: "https://ethereum-rpc.publicnode.com", metis: "https://andromeda.metis.io/?owner=1088", mantle: "https://rpc.mantle.xyz" };
      for (const d of [f.source, f.destination]) {
        const definition = viemChainById[d.chainId];
        const client = createPublicClient({ transport: http(overrides[d.chainKey] ?? definition.rpcUrls.default.http[0], { batch: { batchSize: 4 }, timeout: 20000, retryCount: 1 }) });
        assert.equal(await client.getChainId(), d.chainId);
        clients.set(d.chainKey, client);
        const c = d === f.source ? f.args.srcChain : f.args.dstChain;
        c.nativeCurrency.symbol = definition.nativeCurrency.symbol;
      }
      for (const t of [f.args.srcToken, f.args.dstToken]) if (t.chainKey === "metis" && asset === "METIS") t.address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
      const q = await buildDirectOftQuote({ ...f.args,
        read: ({ chain, ...request }) => clients.get(chain.chainKey).readContract(request),
        readNativeBalance: (chain, address) => clients.get(chain.chainKey).getBalance({ address }),
      });
      const tx = q.userSteps.at(-1).transaction.encoded;
      const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
      assert.equal(q.routeSteps[0].type, "DIRECT_STARGATE_V2");
      assert.equal(send.functionName, "sendToken");
      assert.equal(send.args[0].amountLD.toString(), q.srcAmount);
      assert.equal(send.args[0].minAmountLD * 10n ** BigInt(f.args.dstToken.decimals) / 10n ** BigInt(f.args.srcToken.decimals), BigInt(q.dstAmount));
      assert.equal(BigInt(tx.value), (f.source.erc20MessagingFee ? 0n : BigInt(q.directOft.nativeFee) * (src === "hedera" ? 10n ** 10n : 1n)) + (isStargateNativeToken(f.source.token) ? BigInt(q.srcAmount) : 0n));
      console.log(name, JSON.stringify({ src: q.srcAmount, dst: q.dstAmount, fees: q.fees }));
    });
  }
});

describe("mainnet Bus availability and quotes", { concurrency: 2 }, () => {
  for (const [src, dst, asset] of [["flow", "ethereum", "USDC"], ["bera", "ethereum", "USDC"], ["ethereum", "flow", "USDC"], ["base", "ethereum", "ETH"], ["plasma", "ethereum", "ETH"]]) {
    test(`${src} → ${dst} ${asset} Bus`, { skip: process.env.LIVE_STARGATE_BUS !== "1" }, async t => {
      const { viemChainById } = load("viem-chains-by-id");
      const f = fixture(src, dst, { asset, stargateMode: "bus", amount: asset === "ETH" ? 10n ** 15n : 10n ** 6n });
      const clients = Object.fromEntries([f.source, f.destination].map(d => [d.chainKey, createPublicClient({ transport: http(d.chainKey === "ethereum" ? "https://ethereum-rpc.publicnode.com" : viemChainById[d.chainId].rpcUrls.default.http[0], { batch: { batchSize: 4 }, timeout: 20000, retryCount: 1 }) })]));
      const args = { ...f.args, read: ({ chain, ...request }) => clients[chain.chainKey].readContract(request),
        readNativeBalance: (chain, address) => clients[chain.chainKey].getBalance({ address }) };
      const { stargateMessagingAbi } = load("direct-stargate");
      const queue = await clients[src].readContract({ address: f.source.messaging, abi: stargateMessagingAbi, functionName: "busQueues", args: [getLayerZeroV2EndpointId(dst)] });
      if (queue[0] === 0 || queue[1] === 0n) {
        await assert.rejects(buildDirectOftQuote(args), /Bus is not configured/);
        t.diagnostic(`Bus disabled on chain: capacity=${queue[0]}, fare=${queue[1]}. Verified no executable Bus quote is produced.`);
        return;
      }
      const bus = await buildDirectOftQuote(args);
      const taxi = await buildDirectOftQuote({ ...args, stargateMode: "taxi" });
      const tx = bus.userSteps.at(-1).transaction.encoded;
      const send = decodeFunctionData({ abi: stargateAbi, data: tx.data });
      assert.equal(send.args[0].oftCmd, "0x01");
      assert.equal(send.args[0].extraOptions, "0x");
      assert.equal(bus.routeSteps[0].type, "DIRECT_STARGATE_V2_BUS");
      assert.notEqual(bus.directOft.meshKey, taxi.directOft.meshKey);
      if (isStargateNativeToken(f.source.token)) {
        const { decodeFunctionResult } = await import("viem");
        const result = await clients[src].call({ account: from, to: tx.to, data: tx.data, value: BigInt(tx.value),
          stateOverride: [{ address: from, balance: 10n ** 21n }] });
        const [receipt, amounts, ticket] = decodeFunctionResult({ abi: stargateAbi, functionName: "sendToken", data: result.data });
        assert.equal(receipt.guid, padHex(address(0), { size: 32 }), "boarding is not a LayerZero dispatch");
        assert.equal(amounts.amountSentLD.toString(), bus.srcAmount);
        assert.equal(ticket.passengerBytes.length, 88);
      }
      console.log(`Bus ${src} → ${dst}`, JSON.stringify({ received: bus.dstAmount, busFare: bus.directOft.nativeFee, taxiFee: taxi.directOft.nativeFee }));
    });
  }
});
