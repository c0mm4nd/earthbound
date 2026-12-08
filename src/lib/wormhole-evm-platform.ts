import { nativeChainIds, type Network } from "@wormhole-foundation/sdk-connect";
import { EvmPlatform, type EvmChains } from "@wormhole-foundation/sdk-evm";
import { FetchRequest, isError, JsonRpcProvider, type TransactionRequest } from "ethers6";

class WormholeEvmRpc extends JsonRpcProvider {
  override async call(transaction: TransactionRequest): Promise<string> {
    try {
      return await super.call(transaction);
    } catch (error) {
      if (!isError(error, "CALL_EXCEPTION") || error.data !== null) throw error;
      // Some public RPCs occasionally return an empty call error. Retry the
      // read once after ethers' default 250 ms response cache has expired.
      await new Promise(resolve => setTimeout(resolve, 300));
      return super.call(transaction);
    }
  }
}

export class WormholeEvmPlatform<N extends Network> extends EvmPlatform<N> {
  private readonly rpcs = new Map<EvmChains, JsonRpcProvider>();

  override getRpc<C extends EvmChains>(chain: C) {
    const cached = this.rpcs.get(chain);
    if (cached) return cached;

    const config = this.config[chain];
    if (!config?.rpc) throw new Error(`Wormhole has no RPC configured for ${chain}.`);
    const connection = new FetchRequest(config.rpc);
    for (const [name, value] of Object.entries(config.httpHeaders ?? {})) connection.setHeader(name, value);

    // SDK defaults can merge concurrent NTT reads into a batch beyond the
    // 10-request limit of public Optimism and Unichain endpoints.
    const rpc = new WormholeEvmRpc(connection, nativeChainIds.networkChainToNativeChainId.get(this.network, chain), {
      batchMaxCount: 1,
    });
    this.rpcs.set(chain, rpc);
    return rpc;
  }
}
