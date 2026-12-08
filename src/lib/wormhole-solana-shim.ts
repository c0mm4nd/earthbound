import { encoding } from "@wormhole-foundation/sdk-base";
import { UniversalAddress } from "@wormhole-foundation/sdk-definitions";
import type { VersionedTransactionResponse } from "@solana/web3.js";

const SHIM = "EtZMZM22ViKMo4r5y4Anovs3wKQ2owUmDpjygnMMcdEX";
const CORE = "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth";
const POST = Buffer.from("d63264d12622074c", "hex");
const EVENT = Buffer.from("e445a52e51cb9a1d441b8f004d4c8970", "hex");

// The official shim publishes payload bytes in its CPI, and sequence and
// emitter in a self-CPI event. Its reusable Core message account is empty.
export function wormholeShimMessages(receipt: VersionedTransactionResponse) {
  if (!receipt.meta || receipt.meta.err) return [];
  const message = receipt.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: receipt.meta.loadedAddresses });
  const messages: Array<{ emitterChain: "Solana"; emitterAddress: UniversalAddress; sequence: bigint; payload: Uint8Array }> = [];
  for (const group of receipt.meta.innerInstructions ?? []) {
    const outer = message.compiledInstructions[group.index];
    if (!outer) continue;
    const instructions = [
      { programIdIndex: outer.programIdIndex, data: Buffer.from(outer.data) },
      ...group.instructions.map(ix => ({ programIdIndex: ix.programIdIndex, data: Buffer.from(encoding.b58.decode(ix.data)) })),
    ];
    let payload: Uint8Array | undefined;
    let corePublished = false;
    for (const { programIdIndex, data } of instructions) {
      const program = keys.get(programIdIndex)?.toBase58();
      if (program === CORE && payload) corePublished = true;
      if (program !== SHIM) continue;
      if (data.length >= 17 && data.subarray(0, 8).equals(POST)) {
        const length = data.readUInt32LE(13);
        payload = length > 0 && length <= data.length - 17 ? data.subarray(17, 17 + length) : undefined;
        corePublished = false;
      } else if (payload && corePublished && data.length === 60 && data.subarray(0, 16).equals(EVENT)) {
        messages.push({ emitterChain: "Solana", emitterAddress: new UniversalAddress(data.subarray(16, 48)),
          sequence: data.readBigUInt64LE(48), payload });
        payload = undefined;
        corePublished = false;
      }
    }
  }
  return messages;
}
