import type { Address } from "viem";
import type { BridgeChain, BridgeToken } from "./bridge-types";
import { STARGATE_DEPLOYMENTS } from "./stargate-deployments.generated";
export { STARGATE_DEPLOYMENTS, STARGATE_DEPLOYMENTS_REVISION } from "./stargate-deployments.generated";

export type StargateDeployment = {
  chainKey: string;
  chainId: number;
  asset: "USDC" | "USDT" | "ETH" | "EURC" | "mETH" | "METIS";
  token: Address;
  address: Address;
  messaging: Address;
  type: 0 | 1; // Pool | Hydra OFT
  erc20MessagingFee?: boolean; // EndpointV2Alt (e.g. Tempo)
};

export function isStargateNativeToken(address: string) {
  return /^(0x0{40}|0xe{40})$/i.test(address);
}

export function stargateTokenMatches(deployment: StargateDeployment, address: string) {
  // Metis exposes the same native balance through its ERC-20 system contract.
  // Its StargatePool consumes transferFrom/allowance, not native msg.value.
  if (deployment.chainId === 1088 && deployment.asset === "METIS" &&
      deployment.token.toLowerCase() === "0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000" && isStargateNativeToken(address)) return true;
  return isStargateNativeToken(deployment.token)
    ? isStargateNativeToken(address)
    : deployment.token.toLowerCase() === address.toLowerCase();
}

export function findStargateRoute(srcChain: BridgeChain, dstChain: BridgeChain, srcToken: BridgeToken, dstToken: BridgeToken) {
  if (srcChain.chainType !== "EVM" || dstChain.chainType !== "EVM" || srcChain.chainId === dstChain.chainId) return null;
  const find = (chain: BridgeChain, token: BridgeToken) => token.chainKey === chain.chainKey
    ? STARGATE_DEPLOYMENTS.find(d => d.chainKey === chain.chainKey && d.chainId === chain.chainId && stargateTokenMatches(d, token.address))
    : undefined;
  const source = find(srcChain, srcToken);
  const destination = find(dstChain, dstToken);
  return source && destination && source.asset === destination.asset ? { source, destination } : null;
}
