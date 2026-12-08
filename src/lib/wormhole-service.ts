import "@wormhole-foundation/sdk-evm-core";
import "@wormhole-foundation/sdk-evm-tokenbridge";
import "@wormhole-foundation/sdk-solana-core";
import "@wormhole-foundation/sdk-solana-tokenbridge";
import "@wormhole-foundation/sdk-aptos-core";
import "@wormhole-foundation/sdk-aptos-tokenbridge";
import "@wormhole-foundation/sdk-sui-core";
import "@wormhole-foundation/sdk-sui-tokenbridge";
import { register as registerEvmNtt } from "@wormhole-foundation/sdk-evm-ntt";
import { register as registerSolanaNtt } from "@wormhole-foundation/sdk-solana-ntt";
import { register as registerSuiNtt } from "@wormhole-foundation/sdk-sui-ntt";

import { CONFIG, Wormhole, deserialize, deserializePayload, toChainId, toNative, type Chain, type UnsignedTransaction } from "@wormhole-foundation/sdk-connect";
import { EvmPlatform, EvmUnsignedTransaction } from "@wormhole-foundation/sdk-evm";
import { SolanaPlatform, SolanaUnsignedTransaction } from "@wormhole-foundation/sdk-solana";
import { AptosPlatform, AptosUnsignedTransaction } from "@wormhole-foundation/sdk-aptos";
import { SuiPlatform, SuiUnsignedTransaction } from "@wormhole-foundation/sdk-sui";
import { TransactionMessage, VersionedTransaction, PublicKey } from "@solana/web3.js";
import { decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, isHex, type Address } from "viem";
import { getWormholeCatalog, wormholeByKey, wormholeByChain, type WormholeGroup } from "./wormhole-catalog";
import { assertWormholeTransfer, normalizeWormholeAmount, wormholeAddressKey, type WormholeIntent, type WormholeTransfer } from "./wormhole-record";
import type { BridgeQuote, BridgeQuoteResponse, TransactionUserStep, TransactionPayload } from "./bridge-types";
import type { CcipQuoteRequest } from "./ccip";
import { wormholeShimMessages } from "./wormhole-solana-shim";
import { isWormholeGovernorQueued, quoteWormholeGovernor } from "./wormhole-governor";
import { WormholeEvmPlatform } from "./wormhole-evm-platform";
import { bridgeQuoteError, WORMHOLE_QUOTE_UNAVAILABLE } from "./bridge-quote-error";

registerEvmNtt();
registerSolanaNtt();
registerSuiNtt();

const wh = new Wormhole("Mainnet", [WormholeEvmPlatform, SolanaPlatform, AptosPlatform, SuiPlatform], {
  chains: { Solana: { rpc: "https://solana-rpc.publicnode.com" } },
});
const manual = { queue: false, automatic: false };
const pow10 = (decimals: number) => BigInt(10) ** BigInt(decimals);
const same = (left: string, right: string) => wormholeAddressKey(left) === wormholeAddressKey(right);
const universal = (chain: Chain, address: string) => toNative(chain, address).toUniversalAddress();
type Endpoint = WormholeGroup["endpoints"][number];

class WormholeCapacityError extends Error {}

function account(chain: Chain, address: unknown) {
  if (typeof address !== "string" || !address || address.includes("::")) throw new Error(`Enter a wallet address on ${chain}.`);
  const value = toNative(chain, address);
  if (value.toUniversalAddress().toUint8Array().every(byte => byte === 0)) throw new Error("A zero address cannot receive a Wormhole transfer.");
  if (chain === "Solana" && !PublicKey.isOnCurve(value.toUniversalAddress().toUint8Array())) throw new Error("Use a Solana wallet address.");
  return value;
}

function getEndpoints(group: WormholeGroup, r: Pick<CcipQuoteRequest, "srcChainKey" | "dstChainKey" | "srcTokenAddress" | "dstTokenAddress">) {
  const source = group.endpoints.find(e => e.chainKey === r.srcChainKey && same(e.address, r.srcTokenAddress));
  const destination = group.endpoints.find(e => e.chainKey === r.dstChainKey && same(e.address, r.dstTokenAddress));
  return source && destination && source.chain !== destination.chain ? { source, destination } : undefined;
}

async function checkedChain(chain: Chain) {
  const context = wh.getChain(chain);
  const config = CONFIG.Mainnet.chains[chain];
  const platform = { Evm: EvmPlatform, Solana: SolanaPlatform, Aptos: AptosPlatform, Sui: SuiPlatform };
  const rpc = await context.getRpc();
  let identity: [string, string];
  switch (config?.platform) {
    case "Evm": identity = await platform.Evm.chainFromRpc(rpc as Parameters<typeof EvmPlatform.chainFromRpc>[0]); break;
    case "Solana": identity = await platform.Solana.chainFromRpc(rpc as Parameters<typeof SolanaPlatform.chainFromRpc>[0]); break;
    case "Aptos": identity = await platform.Aptos.chainFromRpc(rpc as Parameters<typeof AptosPlatform.chainFromRpc>[0]); break;
    case "Sui": identity = await platform.Sui.chainFromRpc(rpc as Parameters<typeof SuiPlatform.chainFromRpc>[0]); break;
    default: throw new Error("Unsupported Wormhole network.");
  }
  if (identity[0] !== "Mainnet" || identity[1] !== chain) throw new Error(`Wormhole RPC does not match ${chain} mainnet.`);
  return context;
}

function ntt(context: Awaited<ReturnType<typeof checkedChain>>, token: Endpoint) {
  const canonical = (address: string) => CONFIG.Mainnet.chains[token.chain]?.platform === "Evm" ? getAddress(address.toLowerCase()) : address;
  return context.getProtocol("Ntt", { ntt: {
    manager: canonical(token.manager!), token: canonical(token.address), tokenDecimals: token.decimals,
    transceiver: { wormhole: canonical(token.transceiver!) },
  } });
}

async function wttFee(source: Awaited<ReturnType<typeof checkedChain>>) {
  if (source.chain === "Aptos") {
    // Aptos's public SDK leaves getMessageFee unimplemented.
    const rpc = await source.getRpc() as Parameters<typeof AptosPlatform.chainFromRpc>[0];
    const core = CONFIG.Mainnet.chains.Aptos!.contracts.coreBridge!;
    const state = await rpc.getAccountResource({ accountAddress: core, resourceType: `${core}::state::WormholeState` });
    const fee = (state as { message_fee?: string }).message_fee;
    if (typeof fee !== "string" || !/^\d+$/.test(fee)) throw new Error("Unable to verify the Aptos Wormhole message fee.");
    return BigInt(fee);
  }
  if (source.chain === "Sui") {
    const rpc = await source.getRpc() as Parameters<typeof SuiPlatform.chainFromRpc>[0];
    const id = CONFIG.Mainnet.chains.Sui!.contracts.coreBridge!;
    const { object } = await rpc.getObject({ objectId: id, include: { json: true } });
    const raw = object.json as { fee_collector?: { fee_amount?: string | number } } | null | undefined;
    const fee = raw?.fee_collector?.fee_amount;
    if (fee === undefined || !/^\d+$/.test(String(fee))) throw new Error("Unable to verify the Sui Wormhole message fee.");
    return BigInt(fee);
  }
  return (await source.getWormholeCore()).getMessageFee();
}

async function verifyRoute(group: WormholeGroup, source: Endpoint, destination: Endpoint, amount: bigint) {
  const [src, dst] = await Promise.all([checkedChain(source.chain), checkedChain(destination.chain)]);
  const srcToken = toNative(source.chain, source.native ? group.origin!.address : source.address);
  const dstToken = toNative(destination.chain, destination.native ? group.origin!.address : destination.address);
  const [srcDecimals, dstDecimals] = await Promise.all([src.getDecimals(srcToken), dst.getDecimals(dstToken)]);
  if (srcDecimals !== source.decimals || dstDecimals !== destination.decimals) throw new Error("Wormhole token precision differs from the catalog.");
  const normalized = normalizeWormholeAmount(amount, srcDecimals, dstDecimals, group.protocol);
  if (group.protocol === "ntt") {
    const [from, to] = await Promise.all([ntt(src, source), ntt(dst, destination)]);
    const [srcPeer, dstPeer, srcPaused, dstPaused, srcThreshold, dstThreshold, fromMismatch, toMismatch, outbound, inbound, fee] = await Promise.all([
      from.getPeer(destination.chain), to.getPeer(source.chain), from.isPaused(), to.isPaused(),
      from.getThreshold(), to.getThreshold(), from.verifyAddresses(), to.verifyAddresses(),
      from.getCurrentOutboundCapacity(), to.getCurrentInboundCapacity(source.chain),
      source.chain === "Solana" || source.chain === "Sui" ? wttFee(src) : from.quoteDeliveryPrice(destination.chain, manual),
    ]);
    if (!srcPeer || !dstPeer || !srcPeer.address.address.toUniversalAddress().equals(universal(destination.chain, destination.manager!)) ||
        !dstPeer.address.address.toUniversalAddress().equals(universal(source.chain, source.manager!)) || srcPeer.tokenDecimals !== dstDecimals ||
        dstPeer.tokenDecimals !== srcDecimals || fromMismatch || toMismatch || srcThreshold !== 1 || dstThreshold !== 1) {
      throw new Error("NTT peers or attestation settings do not match the selected route.");
    }
    if (source.chain === "Sui" && fee !== BigInt(0)) throw new Error("This Sui NTT adapter requires a zero message fee.");
    if (srcPaused || dstPaused) throw new Error("This NTT route is paused.");
    const capacityErrors: string[] = [];
    if (normalized.sourceAmount > outbound) {
      const name = wormholeByKey.get(source.chainKey)!.bridgeChain.name;
      capacityErrors.push(`${name} outbound capacity is ${formatUnits(outbound, srcDecimals)} ${source.symbol}. Required: ${formatUnits(normalized.sourceAmount, srcDecimals)} ${source.symbol}.`);
    }
    if (normalized.receiveAmount > inbound) {
      const name = wormholeByKey.get(destination.chainKey)!.bridgeChain.name;
      capacityErrors.push(`${name} inbound capacity is ${formatUnits(inbound, dstDecimals)} ${destination.symbol}. Required: ${formatUnits(normalized.receiveAmount, dstDecimals)} ${destination.symbol}.`);
    }
    if (capacityErrors.length) throw new WormholeCapacityError(capacityErrors.join(" "));
    const nttCapacity = { sourceOutbound: outbound.toString(), destinationInbound: inbound.toString() };
    return { ...normalized, messageFee: fee, nttCapacity };
  }
  const origin = group.origin!;
  const originToken = Wormhole.tokenId(origin.chain, origin.address);
  const [from, to] = await Promise.all([src.getTokenBridge(), dst.getTokenBridge()]);
  const [srcMapped, dstMapped, fee] = await Promise.all([
    source.chain === origin.chain ? Promise.resolve(srcToken) : from.getWrappedAsset(originToken),
    destination.chain === origin.chain ? Promise.resolve(dstToken) : to.getWrappedAsset(originToken),
    wttFee(src),
  ]);
  if (!same(srcMapped.toString(), srcToken.toString()) || !same(dstMapped.toString(), dstToken.toString())) {
    throw new Error("Wormhole wrapped token mapping does not match the selected addresses.");
  }
  if (source.native && !same((await from.getWrappedNative()).toString(), origin.address) ||
      destination.native && !same((await to.getWrappedNative()).toString(), origin.address)) {
    throw new Error("Wormhole native wrapping differs from the selected token.");
  }
  const originAddress = universal(origin.chain, origin.address);
  for (const endpoint of [source, destination]) {
    if (endpoint.chain === origin.chain) continue;
    const bridge = endpoint === source ? from : to;
    const actual = await bridge.getOriginalAsset(toNative(endpoint.chain, endpoint.address));
    if (actual.chain !== origin.chain || actual.address === "native" || !actual.address.toUniversalAddress().equals(originAddress)) throw new Error("Wrapped token origin does not match.");
  }
  if ((source.chain === "Sui" || source.chain === "Aptos") && fee !== BigInt(0)) throw new Error("This Wormhole adapter requires a zero on-chain message fee.");
  return { ...normalized, messageFee: fee, nttCapacity: undefined };
}

export async function getWormholeQuotes(input: unknown): Promise<BridgeQuoteResponse> {
  const r = input as CcipQuoteRequest;
  if (!r || ![r.srcChainKey, r.dstChainKey, r.srcTokenAddress, r.dstTokenAddress, r.srcWalletAddress, r.dstWalletAddress].every(
    value => typeof value === "string" && value.length > 0 && value.length < 251) ||
    typeof r.amount !== "string" || !/^[1-9]\d{0,77}$/.test(r.amount) || BigInt(r.amount) >= BigInt(2) ** BigInt(256)) throw new Error("Invalid Wormhole quote request.");
  const { groups } = await getWormholeCatalog();
  const candidates = groups.flatMap(group => {
    const endpoints = getEndpoints(group, r);
    return endpoints ? [{ group, ...endpoints }] : [];
  });
  if (!candidates.length) throw new Error("No Wormhole route matches these token addresses.");
  const quotes = await Promise.allSettled(candidates.map(async ({ group, source, destination }): Promise<BridgeQuote> => {
    const sender = account(source.chain, r.srcWalletAddress).toString();
    const recipient = account(destination.chain, r.dstWalletAddress).toString();
    const amount = normalizeWormholeAmount(BigInt(r.amount), source.decimals, destination.decimals, group.protocol).sourceAmount;
    const origin = group.protocol === "wtt" ? group.origin : undefined;
    const [verified, wormholeGovernor] = await Promise.all([
      verifyRoute(group, source, destination, amount),
      origin && quoteWormholeGovernor(toChainId(source.chain), toChainId(origin.chain),
        universal(origin.chain, origin.address).toString(), Number(formatUnits(amount, source.decimals))),
    ]);
    const intent: WormholeIntent = {
      protocol: group.protocol, routeId: group.id, srcChainKey: source.chainKey, dstChainKey: destination.chainKey,
      srcTokenAddress: source.address, dstTokenAddress: destination.address, srcWalletAddress: sender, dstWalletAddress: recipient,
      amount: verified.sourceAmount.toString(), receiveAmount: verified.receiveAmount.toString(), messageFee: verified.messageFee.toString(),
    };
    const { nativeCurrency } = wormholeByKey.get(source.chainKey)!.bridgeChain;
    return { id: group.id, provider: "wormhole", wormhole: {
      ...intent, quotedAt: Date.now(), ...(r.amount !== intent.amount ? { requestedAmount: r.amount } : {}),
    }, wormholeGovernor,
      wormholeNttCapacity: verified.nttCapacity,
      srcAmount: intent.amount, dstAmount: intent.receiveAmount, dstAmountMin: intent.receiveAmount,
      routeSteps: [{ type: group.protocol === "ntt" ? "WORMHOLE_NTT" : "WORMHOLE_WTT", srcChainKey: source.chainKey, dstChainKey: destination.chainKey }],
      userSteps: [], fees: [{ type: "WORMHOLE_MESSAGE", description: "Wormhole message fee", chainKey: source.chainKey,
        amount: intent.messageFee, symbol: nativeCurrency.symbol, decimals: nativeCurrency.decimals, address: nativeCurrency.address }],
    };
  }));
  return { quotes: quotes.flatMap(q => q.status === "fulfilled" ? [q.value] : []),
    rejectedQuotes: quotes.flatMap(q => q.status === "rejected" ? [{
      error: q.reason instanceof WormholeCapacityError ? q.reason.message : bridgeQuoteError(q.reason, WORMHOLE_QUOTE_UNAVAILABLE),
      reason: q.reason instanceof WormholeCapacityError ? "ntt_capacity" : undefined,
    }] : []) };
}

async function stepFor(transaction: UnsignedTransaction, payer: string, source: boolean): Promise<TransactionUserStep> {
  const network = wormholeByChain.get(transaction.chain);
  if (!network || transaction.network !== "Mainnet") throw new Error("Wormhole transaction network mismatch.");
  let encoded: TransactionPayload;
  if (transaction instanceof EvmUnsignedTransaction) {
    const tx = transaction.transaction;
    if (tx.chainId !== BigInt(network.chainId) && Number(tx.chainId) !== network.chainId ||
        typeof tx.to !== "string" || !isAddress(tx.to) || !isHex(tx.data) || tx.from && !same(String(tx.from), payer)) throw new Error("Invalid EVM Wormhole transaction.");
    encoded = { to: tx.to, data: tx.data, value: (tx.value ?? BigInt(0)).toString() };
  } else if (transaction instanceof SolanaUnsignedTransaction) {
    const rpc = await wh.getChain("Solana").getRpc();
    const { blockhash, lastValidBlockHeight } = await rpc.getLatestBlockhash("confirmed");
    const tx = transaction.transaction.transaction;
    const payerKey = new PublicKey(payer);
    if (tx instanceof VersionedTransaction && tx.signatures.some(signature => signature.some(byte => byte !== 0))) throw new Error("Unexpected presigned Wormhole transaction.");
    if (tx instanceof VersionedTransaction) tx.message.recentBlockhash = blockhash;
    const versioned = tx instanceof VersionedTransaction ? tx : new VersionedTransaction(new TransactionMessage({
      payerKey, recentBlockhash: blockhash, instructions: tx.instructions,
    }).compileToV0Message());
    if (!versioned.message.staticAccountKeys[0].equals(payerKey) || versioned.message.recentBlockhash !== blockhash) throw new Error("Invalid Solana Wormhole transaction context.");
    if (transaction.transaction.signers?.length) versioned.sign(transaction.transaction.signers);
    encoded = { encoding: "base64", serializedTransaction: Buffer.from(versioned.serialize()).toString("base64"),
      blockhash, lastValidBlockHeight, wormhole: true };
  } else if (transaction instanceof AptosUnsignedTransaction) {
    const tx = transaction.transaction;
    if (!("function" in tx)) throw new Error("Unsupported Aptos Wormhole transaction.");
    const args = (tx.functionArguments ?? []).map((value: unknown) => typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? Array.from(value) : value);
    encoded = { payload: { function: tx.function, typeArguments: tx.typeArguments ?? [], functionArguments: args }, wormhole: true };
  } else if (transaction instanceof SuiUnsignedTransaction) {
    const tx = transaction.transaction;
    tx.setSender(payer);
    encoded = { serializedTransaction: tx.serialize(), wormhole: true };
  } else throw new Error("Unsupported Wormhole wallet transaction.");
  return { type: "TRANSACTION", chainKey: network.chainKey, chainType: network.chainType,
    description: transaction.description || (source ? "Send Wormhole transfer" : "Claim Wormhole transfer"), transaction: { encoded: { ...encoded, wormholeChainId: network.chainId } } };
}

async function approvedSteps(generator: AsyncGenerator<UnsignedTransaction>, payer: string, source: boolean) {
  const steps: TransactionUserStep[] = [];
  for await (const tx of generator) steps.push(await stepFor(tx, payer, source));
  if (steps.length > 12) throw new Error("Wormhole returned too many steps for this wallet.");
  return steps;
}

async function deployedRoute(t: WormholeTransfer) {
  const { groups } = await getWormholeCatalog();
  const group = groups.find(g => g.id === t.routeId && g.protocol === t.protocol);
  const endpoints = group && getEndpoints(group, t);
  if (!group || !endpoints) throw new Error("This Wormhole route is unavailable in the current directory.");
  return { group, ...endpoints };
}

async function transactionState(endpoint: Endpoint, hash: string) {
  const context = await checkedChain(endpoint.chain);
  const platform = CONFIG.Mainnet.chains[endpoint.chain]?.platform;
  if (platform === "Evm") {
    const rpc = await context.getRpc() as Parameters<typeof EvmPlatform.chainFromRpc>[0];
    const receipt = await rpc.getTransactionReceipt(hash);
    return receipt ? receipt.status === 0 ? "failed" : "confirmed" : "pending";
  }
  if (endpoint.chain === "Solana") {
    const rpc = await context.getRpc() as Parameters<typeof SolanaPlatform.chainFromRpc>[0];
    const { value: [status] } = await rpc.getSignatureStatuses([hash], { searchTransactionHistory: true });
    if (status?.err) return "failed";
    return status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized" ? "confirmed" : "pending";
  }
  if (endpoint.chain === "Aptos") {
    const rpc = await context.getRpc() as Parameters<typeof AptosPlatform.chainFromRpc>[0];
    const transaction = await rpc.getTransactionByHash({ transactionHash: hash }).catch((error: { status?: number }) => {
      if (error.status === 404) return null;
      throw error;
    });
    if (!transaction || transaction.type === "pending_transaction") return "pending";
    return "success" in transaction && !transaction.success ? "failed" : "confirmed";
  }
  if (endpoint.chain === "Sui") {
    const rpc = await context.getRpc() as Parameters<typeof SuiPlatform.chainFromRpc>[0];
    const result = await rpc.getTransaction({ digest: hash }).catch((error: { code?: string | number }) => {
      if (error.code === "not_found" || error.code === 5) return null;
      throw error;
    });
    if (result?.FailedTransaction) return "failed";
    return result?.Transaction ? "confirmed" : "pending";
  }
  throw new Error("Unsupported Wormhole transaction network.");
}

function expectedEmitter(source: Endpoint, protocol: string) {
  const address = protocol === "ntt" ? source.transceiver : CONFIG.Mainnet.chains[source.chain]?.contracts.tokenBridge;
  if (!address) return;
  const platform = CONFIG.Mainnet.chains[source.chain]?.platform;
  if (platform === "Evm") return universal(source.chain, address);
  if (source.chain === "Solana") return universal(source.chain, PublicKey.findProgramAddressSync([Buffer.from("emitter")], new PublicKey(address))[0].toBase58());
}

type Proof = { protocol: "wtt"; vaa: ReturnType<typeof deserialize<"TokenBridge:Transfer">> }
  | { protocol: "ntt"; vaa: ReturnType<typeof deserialize<"Ntt:WormholeTransfer">> };

async function findProof(t: WormholeTransfer, route: Awaited<ReturnType<typeof deployedRoute>>) {
  const { group, source, destination } = route;
  if (!t.sourceHash) return { state: t.state };
  const receipt = await transactionState(source, t.sourceHash);
  if (receipt === "failed") return { state: "failed" as const };
  if (receipt !== "confirmed") return { state: "source_pending" as const };
  const context = wh.getChain(source.chain);
  const core = await context.getWormholeCore();
  let messages: Array<{ emitterChain: Chain; emitterAddress: ReturnType<typeof universal>; sequence: bigint; payload: Uint8Array }>;
  if (source.chain === "Solana") {
    const rpc = await context.getRpc() as Parameters<typeof SolanaPlatform.chainFromRpc>[0];
    const transaction = await rpc.getTransaction(t.sourceHash, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!transaction) return { state: "source_pending" as const };
    const shim = wormholeShimMessages(transaction);
    messages = shim.length ? shim : await core.parseMessages(t.sourceHash);
  } else messages = await core.parseMessages(t.sourceHash);
  if (!messages.length) throw new Error("The source transaction has no Wormhole message.");
  const emitter = expectedEmitter(source, t.protocol);
  const recipient = account(destination.chain, t.dstWalletAddress);
  const dst = wh.getChain(destination.chain);
  const precision = Math.min(8, source.decimals, destination.decimals);
  const amount = BigInt(t.amount) / pow10(source.decimals - precision);
  const destinationToken = toNative(destination.chain, destination.native ? group.origin!.address : destination.address);
  const target = t.protocol === "wtt" ? (await dst.getTokenAccount(recipient, destinationToken)).address.toUniversalAddress() : recipient.toUniversalAddress();
  const origin = group.origin;
  const wire = BigInt(t.amount) / pow10(Math.max(0, source.decimals - 8));
  const matchesWttPayload = (p: ReturnType<typeof deserializePayload<"TokenBridge:Transfer">>) =>
    origin && p.fee === BigInt(0) && p.to.chain === destination.chain && p.to.address.equals(target) &&
      p.token.chain === origin.chain && p.token.amount > BigInt(0) && p.token.amount <= wire &&
      p.token.address.equals(universal(origin.chain, origin.address));
  const matchesNttPayload = (p: ReturnType<typeof deserializePayload<"Ntt:WormholeTransfer">>) => {
    const { sender, payload } = p.nttManagerPayload;
    return p.sourceNttManager.equals(universal(source.chain, source.manager!)) &&
      p.recipientNttManager.equals(universal(destination.chain, destination.manager!)) &&
      sender.equals(universal(source.chain, t.srcWalletAddress)) &&
      payload.sourceToken.equals(universal(source.chain, source.address)) &&
      payload.recipientChain === destination.chain && payload.recipientAddress.equals(target) &&
      payload.trimmedAmount.decimals === precision && payload.trimmedAmount.amount === amount;
  };
  let mismatchedProof = false;
  let governorQueued = false;
  for (const published of messages) {
    if (published.emitterChain !== source.chain || emitter && !published.emitterAddress.equals(emitter)) continue;
    const bytes = await wh.getVaaBytes({ chain: published.emitterChain, emitter: published.emitterAddress, sequence: published.sequence }, 0);
    if (!bytes) {
      let matches;
      try {
        matches = t.protocol === "wtt"
          ? matchesWttPayload(deserializePayload("TokenBridge:Transfer", published.payload))
          : matchesNttPayload(deserializePayload("Ntt:WormholeTransfer", published.payload));
      } catch { continue; }
      if (!matches) continue;
      const queued = await isWormholeGovernorQueued(toChainId(source.chain), published.emitterAddress.toString(), published.sequence);
      governorQueued ||= queued ?? t.state === "governor_queued";
      continue;
    }
    if (bytes.length > 16_384) continue;
    mismatchedProof = true;
    const type = t.protocol === "wtt" ? "TokenBridge:Transfer" : "Ntt:WormholeTransfer";
    let decoded: ReturnType<typeof deserialize<typeof type>>;
    try {
      const raw = deserialize("Uint8Array", bytes);
      if (raw.emitterChain !== published.emitterChain || !raw.emitterAddress.equals(published.emitterAddress) ||
          raw.sequence !== published.sequence || !Buffer.from(raw.payload).equals(Buffer.from(published.payload))) continue;
      decoded = deserialize(type, bytes);
    } catch { continue; }
    if (decoded.protocolName === "TokenBridge") {
      const vaa = decoded as ReturnType<typeof deserialize<"TokenBridge:Transfer">>;
      const p = vaa.payload;
      if (!matchesWttPayload(p)) continue;
      const tb = await dst.getTokenBridge();
      const actualReceiveAmount = p.token.amount * pow10(Math.max(0, destination.decimals - 8));
      return { state: await tb.isTransferCompleted(vaa) ? "complete" as const : "claim_ready" as const,
        proof: { protocol: "wtt", vaa } as Proof, actualReceiveAmount: actualReceiveAmount.toString(), destinationDecimals: destination.decimals };
    }
    const vaa = decoded as ReturnType<typeof deserialize<"Ntt:WormholeTransfer">>;
    if (!matchesNttPayload(vaa.payload)) continue;
    const manager = await ntt(dst, destination);
    const [executed, queued] = await Promise.all([
      manager.getIsExecuted(vaa), manager.getInboundQueuedTransfer(source.chain, vaa.payload.nttManagerPayload),
    ]);
    const releaseAt = queued ? queued.rateLimitExpiryTimestamp * 1000 : undefined;
    if (queued) return { state: (releaseAt! > Date.now() ? "claim_queued" : "claim_ready") as "claim_queued" | "claim_ready",
      proof: { protocol: "ntt", vaa } as Proof, releaseAt, queued: true };
    return { state: executed ? "complete" as const : "claim_ready" as const, proof: { protocol: "ntt", vaa } as Proof };
  }
  if (governorQueued) return { state: "governor_queued" as const };
  if (mismatchedProof) throw new Error("The Wormhole proof does not match this transfer's token, amount or recipient.");
  return { state: "source_pending" as const };
}

export async function checkWormholeTransfer(t: WormholeTransfer): Promise<WormholeTransfer> {
  const route = await deployedRoute(t);
  const result = await findProof(t, route);
  // A claim hash remains pending until actual delivery is observed or the wallet
  // confirms failure. A relay/attestation alone is never recorded as delivered.
  if (t.state === "claim_pending" && result.state === "claim_ready" && !result.queued) {
    if (!t.claimHash || await transactionState(route.destination, t.claimHash) !== "failed") return t;
  }
  return { ...t, state: result.state, releaseAt: result.releaseAt,
    claimHash: result.state === "claim_ready" || result.state === "claim_queued" ? undefined : t.claimHash,
    actualReceiveAmount: result.actualReceiveAmount ?? t.actualReceiveAmount,
    destinationDecimals: result.destinationDecimals ?? t.destinationDecimals };
}

export async function prepareWormholeTransfer(t: WormholeTransfer, action: "send" | "claim", rawPayer: unknown) {
  assertWormholeTransfer(t);
  const route = await deployedRoute(t);
  const { group, source, destination } = route;
  if (action === "claim") {
    const result = await findProof(t, route);
    if (result.state === "complete") return { transfer: { ...t, state: "complete" as const }, steps: [] };
    if (result.state !== "claim_ready" || !result.proof) throw new Error("The Wormhole proof is still pending.");
    const dst = await checkedChain(destination.chain), payer = account(destination.chain, rawPayer);
    if (destination.chain === "Solana" && !same(payer.toString(), t.dstWalletAddress)) throw new Error("Connect the recipient's Solana wallet to claim.");
    const proof = result.proof;
    const generator = proof.protocol === "wtt" ? (await dst.getTokenBridge()).redeem(payer, proof.vaa, destination.native === true)
      : result.queued
        ? (await ntt(dst, destination)).completeInboundQueuedTransfer(source.chain, proof.vaa.payload.nttManagerPayload, payer)
        : (await ntt(dst, destination)).redeem([proof.vaa], payer);
    return { transfer: { ...t, state: "claim_ready" as const }, steps: await approvedSteps(generator, payer.toString(), false) };
  }
  if (t.state !== "preparing" || t.sourceHash) throw new Error("Check wallet activity before resubmitting a Wormhole transfer.");
  const ctx = await checkedChain(source.chain);
  const sender = account(source.chain, rawPayer), recipient = account(destination.chain, t.dstWalletAddress);
  if (!same(sender.toString(), t.srcWalletAddress)) throw new Error("The connected Wormhole source wallet changed.");
  const amount = BigInt(t.amount);
  const fresh = await verifyRoute(group, source, destination, amount);
  if (fresh.sourceAmount !== amount || fresh.receiveAmount.toString() !== t.receiveAmount || fresh.messageFee > BigInt(t.messageFee)) {
    throw new Error("Wormhole quote changed. Request a new quote.");
  }
  const dst = wh.getChain(destination.chain);
  const srcToken = source.native ? "native" : toNative(source.chain, source.address);
  const dstToken = toNative(destination.chain, destination.native ? group.origin!.address : destination.address);
  const generator = group.protocol === "wtt"
    ? (await ctx.getTokenBridge()).transfer(sender, await dst.getTokenAccount(recipient, dstToken), srcToken, amount)
    : (await ntt(ctx, source)).transfer(sender, amount, { chain: destination.chain, address: recipient }, manual);
  const steps = await approvedSteps(generator, sender.toString(), true);
  const first = steps[0];
  if (first?.chainType === "EVM" && first.transaction.encoded.data?.startsWith("0x095ea7b3")) {
    const tx = first.transaction.encoded;
    const { args: [spender] } = decodeFunctionData({ abi: erc20Abi, data: tx.data!, });
    if (!tx.to || !same(tx.to, source.address)) throw new Error("Wormhole approval token does not match.");
    const rpc = await ctx.getRpc() as Parameters<typeof EvmPlatform.chainFromRpc>[0];
    const allowanceCall = encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [sender.toString() as Address, spender as Address] });
    if (BigInt(await rpc.call({ to: tx.to, data: allowanceCall })) > BigInt(0)) {
      steps.unshift({ ...first, description: "Reset Wormhole allowance", transaction: { encoded: {
        ...tx, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as Address, BigInt(0)] }),
      } } });
    }
  }
  const final = steps.at(-1);
  if (final?.chainType === "EVM" && BigInt(final.transaction.encoded.value ?? "0") > BigInt(t.messageFee) + (source.native ? amount : BigInt(0))) {
    throw new Error("Wormhole message fee changed. Request a new quote.");
  }
  return { transfer: t, steps };
}
