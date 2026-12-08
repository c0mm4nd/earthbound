import { encodeFunctionData, erc20Abi, formatUnits, isAddress, padHex, parseAbi, type Address, type Hex } from "viem";
import type { BridgeChain, BridgeQuote, BridgeToken, TransactionUserStep } from "./bridge-types";
import { buildCustomOftApprovalTransaction, getLayerZeroV2EndpointId, layerZeroOftV2Abi, type LayerZeroMessagingFee, type LayerZeroOftV2SendParam } from "./custom-oft";
import { hasReceiveGas, type DirectOftQuoteArgs } from "./direct-oft";
import { findStargateRoute, isStargateNativeToken, stargateTokenMatches, type StargateDeployment } from "./stargate-deployments";

export const stargateAbi = parseAbi([
  "function getAddressConfig() view returns ((address feeLib,address planner,address treasurer,address tokenMessaging,address creditMessaging,address lzToken))",
  "function localEid() view returns (uint32)",
  "function oftVersion() view returns (bytes4,uint64)",
  "function stargateType() view returns (uint8)",
  "function status() view returns (uint8)",
  "function sharedDecimals() view returns (uint8)",
  "function poolBalance() view returns (uint256)",
  "function feeToken() view returns (address)",
  "function sendToken((uint32 dstEid,bytes32 to,uint256 amountLD,uint256 minAmountLD,bytes extraOptions,bytes composeMsg,bytes oftCmd),(uint256 nativeFee,uint256 lzTokenFee),address) payable returns ((bytes32 guid,uint64 nonce,(uint256 nativeFee,uint256 lzTokenFee) fee),(uint256 amountSentLD,uint256 amountReceivedLD),(uint72 ticketId,bytes passengerBytes))",
]);

export const stargateMessagingAbi = parseAbi([
  "function peers(uint32) view returns (bytes32)",
  "function assetIds(address) view returns (uint16)",
  "function stargateImpls(uint16) view returns (address)",
  "function enforcedOptions(uint32,uint16) view returns (bytes)",
  "function busQueues(uint32) view returns (uint8 maxNumPassengers,uint80 busFare,uint80 busAndNativeDropFare,uint16 qLength,uint72 nextTicketId)",
  "function queueCapacity() view returns (uint16)",
  "function gasLimits(uint32) view returns (uint128 gasLimit,uint128 nativeDropGasLimit)",
  "function quoteFares(uint32,uint8) view returns (uint256 busFare,uint256 busAndNativeDropFare)",
]);

const sameAddress = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const uint64Max = (BigInt(1) << BigInt(64)) - BigInt(1);

// Only pinned official deployments are eligible. API calldata is never a trust
// anchor: Hydra does not use the standard OFT wire format or OFT peer mapping.
export async function buildDirectStargateQuote(args: DirectOftQuoteArgs): Promise<BridgeQuote> {
  const { srcChain, dstChain, srcToken, dstToken, amount, from, to, read } = args;
  const route = findStargateRoute(srcChain, dstChain, srcToken, dstToken);
  if (!route) throw new Error("No registered Stargate V2 route for these assets.");
  const mode = args.stargateMode ?? "taxi";
  if (mode !== "taxi" && mode !== "bus") throw new Error("Unsupported Stargate mode.");
  if (mode === "bus" && route.source.erc20MessagingFee)
    throw new Error("Stargate Bus is not supported from this EndpointV2Alt network. Use Taxi.");
  const srcEid = getLayerZeroV2EndpointId(srcChain.chainKey);
  const dstEid = getLayerZeroV2EndpointId(dstChain.chainKey);
  if (!srcEid || !dstEid || srcEid === dstEid) throw new Error("Invalid Stargate endpoints.");
  if (amount <= BigInt(0)) throw new Error("Invalid transfer amount.");
  if (![from, to].every(address => isAddress(address) && !/^0x0{40}$/i.test(address)))
    throw new Error("Invalid Stargate sender or recipient.");

  const verify = async (chain: BridgeChain, token: BridgeToken, deployment: StargateDeployment, remote: StargateDeployment, eid: number, remoteEid: number) => {
    const native = isStargateNativeToken(deployment.token);
    if (native && (deployment.type !== 0 || deployment.asset !== "ETH" || chain.nativeCurrency.decimals !== 18))
      throw new Error("Unsupported Stargate native pool configuration.");
    const call = <T>(functionName: string) => read<T>({ chain, address: deployment.address, abi: stargateAbi, functionName });
    const [config, localEid, version, type, status, sharedDecimals, actualToken, decimals, approvalRequired, peer, assetId] = await Promise.all([
      call<{ tokenMessaging: Address }>("getAddressConfig"),
      call<number>("localEid"),
      call<readonly [Hex, bigint]>("oftVersion"),
      call<number>("stargateType"),
      call<number>("status"),
      call<number>("sharedDecimals"),
      read<Address>({ chain, address: deployment.address, abi: layerZeroOftV2Abi, functionName: "token" }),
      native ? Promise.resolve(18) : read<number>({ chain, address: deployment.token, abi: erc20Abi, functionName: "decimals" }),
      read<boolean>({ chain, address: deployment.address, abi: layerZeroOftV2Abi, functionName: "approvalRequired" }),
      read<Hex>({ chain, address: deployment.messaging, abi: stargateMessagingAbi, functionName: "peers", args: [remoteEid] }),
      read<number>({ chain, address: deployment.messaging, abi: stargateMessagingAbi, functionName: "assetIds", args: [deployment.address] }),
    ]);
    if (!sameAddress(config.tokenMessaging, deployment.messaging) || localEid !== eid ||
        version[0] !== "0x02e49c2c" || version[1] !== BigInt(0) || type !== deployment.type)
      throw new Error("Stargate deployment configuration changed.");
    if (status !== 1) throw new Error(`Stargate is paused or unavailable on ${chain.shortName ?? chain.chainKey}.`);
    // StargatePoolNative inherits approvalRequired() = true but consumes msg.value,
    // not an ERC-20 allowance. The pinned zero token identity selects that path.
    if (!stargateTokenMatches(deployment, token.address) || !sameAddress(actualToken, deployment.token) || (!native && !approvalRequired))
      throw new Error("Stargate token or approval configuration does not match the selected asset.");
    if (decimals !== token.decimals || sharedDecimals > decimals || sharedDecimals < 0)
      throw new Error("Stargate decimal configuration does not match the selected token.");
    if (!sameAddress(peer, padHex(remote.messaging, { size: 32 })))
      throw new Error("Stargate TokenMessaging peers do not match the selected deployments.");
    if (!assetId) throw new Error("Stargate asset is not registered in TokenMessaging.");
    const implementation = await read<Address>({ chain, address: deployment.messaging, abi: stargateMessagingAbi, functionName: "stargateImpls", args: [assetId] });
    if (!sameAddress(implementation, deployment.address)) throw new Error("Stargate asset mapping does not match the selected deployment.");
    return { decimals, sharedDecimals, assetId, native };
  };
  const [source, destination, options] = await Promise.all([
    verify(srcChain, srcToken, route.source, route.destination, srcEid, dstEid),
    verify(dstChain, dstToken, route.destination, route.source, dstEid, srcEid),
    mode === "taxi" ? read<Hex>({ chain: srcChain, address: route.source.messaging, abi: stargateMessagingAbi, functionName: "enforcedOptions", args: [dstEid, 1] }) : Promise.resolve("0x" as Hex),
  ]);
  if (source.assetId !== destination.assetId || source.sharedDecimals !== destination.sharedDecimals)
    throw new Error("Stargate asset IDs or shared decimals do not match across chains.");
  if (mode === "taxi" && !hasReceiveGas(options)) throw new Error("Stargate Taxi has no supported enforced receive gas option.");
  if (mode === "bus") {
    const call = <T>(functionName: string, params: readonly unknown[] = [dstEid]) => read<T>({ chain: srcChain, address: route.source.messaging, abi: stargateMessagingAbi, functionName, args: params });
    const [queue, capacity, gas] = await Promise.all([
      call<readonly [number, bigint, bigint, number, bigint]>("busQueues"),
      call<number>("queueCapacity", []),
      call<readonly [bigint, bigint]>("gasLimits"),
    ]);
    if (!queue[0] || queue[0] >= capacity || queue[1] <= BigInt(0)) throw new Error("Stargate Bus is not configured for this path.");
    if (queue[3] + 1 >= capacity) throw new Error("Stargate Bus queue is full. Try Taxi or wait for departure.");
    if (gas[0] <= BigInt(0)) throw new Error("Stargate Bus has no configured receive gas.");
    // A ride quote is only a stored fare. Also verify that driving can be quoted
    // with the actual BUS options, messaging library and destination configuration.
    await call<readonly [bigint, bigint]>("quoteFares", [dstEid, 1]);
  }

  const conversion = BigInt(10) ** BigInt(source.decimals - source.sharedDecimals);
  const amountLD = amount / conversion * conversion;
  if (amountLD === BigInt(0) || amountLD / conversion > uint64Max)
    throw new Error("Amount is outside the Stargate shared-decimal limits.");
  const params: LayerZeroOftV2SendParam = {
    dstEid, to: padHex(to as Address, { size: 32 }), amountLD, minAmountLD: BigInt(0),
    // Bus native-drop is enabled by ANY nonempty extraOptions; keep it empty.
    extraOptions: "0x", composeMsg: "0x", oftCmd: mode === "bus" ? "0x01" : "0x",
  };
  const [limits, , receipt] = await read<readonly [
    { minAmountLD: bigint; maxAmountLD: bigint }, unknown[],
    { amountSentLD: bigint; amountReceivedLD: bigint },
  ]>({ chain: srcChain, address: route.source.address, abi: layerZeroOftV2Abi, functionName: "quoteOFT", args: [params], account: from as Address });
  // quoteOFT silently caps to available path credit; never turn a user's request
  // into a partial transfer. Fees/rewards stay in the receipt, not in a wrapper.
  if (amountLD < limits.minAmountLD || amountLD > limits.maxAmountLD || receipt.amountSentLD !== amountLD ||
      receipt.amountReceivedLD <= BigInt(0) || receipt.amountReceivedLD % conversion !== BigInt(0) ||
      receipt.amountReceivedLD / conversion > uint64Max)
    throw new Error("Amount is outside the Stargate transfer limits or available path credit.");
  params.minAmountLD = receipt.amountReceivedLD;
  const dstAmount = receipt.amountReceivedLD / conversion * BigInt(10) ** BigInt(destination.decimals - destination.sharedDecimals);
  const [fee, allowance] = await Promise.all([
    read<LayerZeroMessagingFee>({ chain: srcChain, address: route.source.address, abi: layerZeroOftV2Abi, functionName: "quoteSend", args: [params, false], account: from as Address }),
    source.native ? Promise.resolve(BigInt(0)) : read<bigint>({ chain: srcChain, address: route.source.token, abi: erc20Abi, functionName: "allowance", args: [from, route.source.address] }),
    ...(route.destination.type === 0 ? [(async () => {
      if (destination.native && !args.readNativeBalance)
        throw new Error("Destination Stargate native liquidity cannot be verified.");
      const [poolBalance, balance] = await Promise.all([
        read<bigint>({ chain: dstChain, address: route.destination.address, abi: stargateAbi, functionName: "poolBalance" }),
        destination.native
          ? args.readNativeBalance!(dstChain, route.destination.address)
          : read<bigint>({ chain: dstChain, address: route.destination.token, abi: erc20Abi, functionName: "balanceOf", args: [route.destination.address] }),
      ]);
      if (dstAmount > poolBalance || dstAmount > balance) throw new Error("Destination Stargate pool has insufficient liquidity.");
    })()] : []),
  ]);
  if (fee.lzTokenFee !== BigInt(0)) throw new Error("Stargate route requires unsupported LZ token payment.");
  // EndpointV2Alt collects nativeFee via ERC-20 transferFrom (e.g. Tempo).
  // Bind its immutable fee token into the refreshed execution route identity.
  const feeToken = route.source.erc20MessagingFee
    ? await read<Address>({ chain: srcChain, address: route.source.address, abi: stargateAbi, functionName: "feeToken" })
    : undefined;
  if (feeToken && (!isAddress(feeToken) || isStargateNativeToken(feeToken)))
    throw new Error("Invalid Stargate messaging fee token.");
  const feeTokenInfo = feeToken ? await Promise.all([
    read<number>({ chain: srcChain, address: feeToken, abi: erc20Abi, functionName: "decimals" }),
    read<string>({ chain: srcChain, address: feeToken, abi: erc20Abi, functionName: "symbol" }),
    sameAddress(feeToken, route.source.token) ? Promise.resolve(allowance)
      : read<bigint>({ chain: srcChain, address: feeToken, abi: erc20Abi, functionName: "allowance", args: [from, route.source.address] }),
  ]) : undefined;
  // Hedera contract calldata uses tinybars (8 decimals), whereas Ethereum
  // transaction value uses weibars (18): keep the ABI fee untouched.
  // https://docs.hedera.com/hedera/sdks-and-apis/sdks/smart-contracts/ethereum-transaction
  const nativeFeeValue = fee.nativeFee * (srcChain.chainId === 295 ? BigInt(10) ** BigInt(10) : BigInt(1));
  const userSteps: TransactionUserStep[] = [];
  const add = (description: string, encoded: TransactionUserStep["transaction"]["encoded"]) => userSteps.push({
    type: "TRANSACTION", chainType: "EVM", chainKey: srcChain.chainKey, description,
    transaction: { encoded: { ...encoded, chainId: srcChain.chainId, from } },
  });
  const approve = (token: Address, current: bigint, required: bigint, label: string) => {
    if (current >= required) return;
    if (current > BigInt(0)) add(`Reset ${label} allowance`, buildCustomOftApprovalTransaction(token, route.source.address, BigInt(0)));
    add(`Approve ${label}`, buildCustomOftApprovalTransaction(token, route.source.address, required));
  };
  const sharedFeeToken = feeToken && sameAddress(feeToken, route.source.token);
  if (!source.native) approve(route.source.token, allowance, amountLD + (sharedFeeToken ? fee.nativeFee : BigInt(0)), "Stargate");
  if (feeToken && feeTokenInfo && !sharedFeeToken) approve(feeToken, feeTokenInfo[2], fee.nativeFee, "Stargate messaging fee");
  add(mode === "bus" ? "Join Stargate Bus queue" : "Send directly via Stargate Taxi", {
    to: route.source.address,
    data: encodeFunctionData({ abi: stargateAbi, functionName: "sendToken", args: [params, fee, from as Address] }),
    value: ((feeToken ? BigInt(0) : nativeFeeValue) + (source.native ? amountLD : BigInt(0))).toString(),
  });
  const tokenFee = amountLD - receipt.amountReceivedLD;
  const usd = (value: bigint, decimals: number, price?: number) => price === undefined ? undefined : String(Number(formatUnits(value, decimals)) * price);
  // Includes messaging contracts and asset ID so execution rejects a changed
  // path even if the Stargate token addresses themselves have not changed.
  const meshKey = `stargate-v2:${mode}:${srcEid}:${route.source.address}:${route.source.messaging}:${dstEid}:${route.destination.address}:${route.destination.messaging}:${source.assetId}${feeToken ? `:fee:${feeToken.toLowerCase()}` : ""}`;
  return {
    id: `${meshKey}:${Date.now()}`,
    directOft: { meshKey, nativeFee: fee.nativeFee.toString() },
    stargate: { mode, messaging: route.source.messaging, dstEid, assetId: source.assetId, receiver: params.to, minimumAmountSD: (receipt.amountReceivedLD / conversion).toString() },
    srcAmount: amountLD.toString(), dstAmount: dstAmount.toString(), dstAmountMin: dstAmount.toString(),
    routeSteps: [{ type: mode === "bus" ? "DIRECT_STARGATE_V2_BUS" : "DIRECT_STARGATE_V2", srcChainKey: srcChain.chainKey, dstChainKey: dstChain.chainKey }],
    userSteps,
    fees: [
      { type: "MESSAGING", description: mode === "bus" ? "Stargate Bus fare (source gas extra)" : "LayerZero messaging (source gas extra)",
        amount: (feeToken ? fee.nativeFee : nativeFeeValue).toString(), chainKey: srcChain.chainKey,
        address: feeToken, symbol: feeTokenInfo?.[1] ?? srcChain.nativeCurrency.symbol,
        decimals: feeTokenInfo?.[0] ?? srcChain.nativeCurrency.decimals,
        amountUsd: feeTokenInfo ? usd(fee.nativeFee, feeTokenInfo[0], sharedFeeToken ? srcToken.price?.usd : undefined)
          : usd(nativeFeeValue, srcChain.nativeCurrency.decimals, srcChain.nativeCurrency.price?.usd) },
      ...(tokenFee !== BigInt(0) ? [{ type: "PROTOCOL", includedInAmount: true, description: tokenFee > BigInt(0) ? "Stargate protocol fee" : "Stargate protocol reward",
        amount: tokenFee.toString(), chainKey: srcChain.chainKey, symbol: srcToken.symbol, decimals: source.decimals,
        amountUsd: usd(tokenFee, source.decimals, srcToken.price?.usd) }] : []),
    ],
  };
}
