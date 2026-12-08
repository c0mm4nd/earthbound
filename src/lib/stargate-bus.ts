import { decodeEventLog, isAddress, parseAbi, type Hex, type PublicClient } from "viem";
import { STARGATE_DEPLOYMENTS } from "./stargate-deployments";

export const stargateBusAbi = parseAbi([
  "event BusRode(uint32 dstEid,uint72 ticketId,uint80 fare,bytes passenger)",
  "event BusDriven(uint32 dstEid,uint72 startTicketId,uint8 numPassengers,bytes32 guid)",
  "function busQueues(uint32) view returns (uint8 maxNumPassengers,uint80 busFare,uint80 busAndNativeDropFare,uint16 qLength,uint72 nextTicketId)",
]);

// All integer quantities persisted to history are decimal strings.
export type StargateBusTransfer = {
  chainKey: string;
  chainId: number;
  messaging: Hex;
  dstEid: number;
  assetId: number;
  receiver: Hex;
  minimumAmountSD: string;
  transactionHash: Hex;
  ticketId?: string;
  boardingBlock?: string;
  boardingBlockHash?: Hex;
  scanFromBlock?: string;
  guid?: Hex;
};

export function assertStargateBusTransfer(value: unknown): asserts value is StargateBusTransfer {
  const t = value as StargateBusTransfer | undefined;
  const uint = (s: unknown, bits: number) => typeof s === "string" && /^\d{1,78}$/.test(s) && BigInt(s) < BigInt(2) ** BigInt(bits);
  const hash = (s: unknown) => typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
  if (!t || typeof t !== "object" || !Number.isSafeInteger(t.chainId) || typeof t.chainKey !== "string" ||
      typeof t.messaging !== "string" || !isAddress(t.messaging) ||
      !STARGATE_DEPLOYMENTS.some(d => d.chainId === t.chainId && d.chainKey === t.chainKey && d.messaging.toLowerCase() === t.messaging.toLowerCase() && !d.erc20MessagingFee) ||
      !Number.isInteger(t.dstEid) || t.dstEid <= 0 || t.dstEid > 0xffffffff ||
      !Number.isInteger(t.assetId) || t.assetId <= 0 || t.assetId > 0xffff ||
      !hash(t.receiver) || !/^0x0{24}[0-9a-f]{40}$/i.test(t.receiver) || /^0x0{64}$/i.test(t.receiver) ||
      !uint(t.minimumAmountSD, 64) || BigInt(t.minimumAmountSD) === BigInt(0) || !hash(t.transactionHash) ||
      (t.ticketId !== undefined && !uint(t.ticketId, 72)) ||
      (t.boardingBlock !== undefined && !uint(t.boardingBlock, 64)) ||
      (t.scanFromBlock !== undefined && !uint(t.scanFromBlock, 64)) ||
      (t.boardingBlockHash !== undefined && !hash(t.boardingBlockHash)) || (t.guid !== undefined && !hash(t.guid)))
    throw new Error("Invalid Stargate Bus transfer record.");
}

type BusLog = { address: string; data: Hex; topics: readonly Hex[] };

export function findStargateBusTicket(logs: readonly BusLog[], transfer: StargateBusTransfer) {
  const tickets: bigint[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== transfer.messaging.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: stargateBusAbi, eventName: "BusRode", data: log.data, topics: [...log.topics] as [Hex, ...Hex[]] });
      const { dstEid, ticketId, passenger } = event.args;
      // BusCodec: uint16 asset + bytes32 recipient + uint64 amount + bool nativeDrop.
      if (dstEid === transfer.dstEid && passenger.length === 88 &&
          Number(BigInt(`0x${passenger.slice(2, 6)}`)) === transfer.assetId &&
          `0x${passenger.slice(6, 70)}`.toLowerCase() === transfer.receiver.toLowerCase() &&
          BigInt(`0x${passenger.slice(70, 86)}`) >= BigInt(transfer.minimumAmountSD) && passenger.slice(86) === "00") tickets.push(ticketId);
    } catch { /* Other event or malformed log. */ }
  }
  if (tickets.length !== 1) throw new Error("Confirmed transaction has no unique matching Stargate Bus ticket. Check the source transaction before sending again.");
  return tickets[0];
}

export function findStargateBusGuid(logs: readonly BusLog[], transfer: StargateBusTransfer, ticketId: bigint) {
  for (const log of logs) {
    if (log.address.toLowerCase() !== transfer.messaging.toLowerCase()) continue;
    try {
      const { args } = decodeEventLog({ abi: stargateBusAbi, eventName: "BusDriven", data: log.data, topics: [...log.topics] as [Hex, ...Hex[]] });
      if (args.dstEid === transfer.dstEid && ticketId >= args.startTicketId &&
          ticketId < args.startTicketId + BigInt(args.numPassengers) && !/^0x0{64}$/.test(args.guid)) return args.guid;
    } catch { /* Not a matching departure. */ }
  }
}

type BusClient = Pick<PublicClient, "getChainId" | "getTransactionReceipt" | "readContract" | "getBlockNumber" | "getLogs">;
export async function checkStargateBusTransfer(transfer: StargateBusTransfer, client: BusClient): Promise<{
  transfer: StargateBusTransfer;
  phase: "pending" | "success" | "error";
  transferStatus: "BUS_QUEUED" | "BUS_DEPARTED" | "FAILED";
  currentStep: string;
  explorerUrl?: string;
}> {
  assertStargateBusTransfer(transfer);
  if (await client.getChainId() !== transfer.chainId) throw new Error("Stargate Bus RPC is connected to the wrong chain.");
  const receipt = await client.getTransactionReceipt({ hash: transfer.transactionHash });
  if (receipt.status !== "success") return { transfer, phase: "error", transferStatus: "FAILED", currentStep: "Bus boarding transaction reverted. No ticket was issued." };
  const ticketId = findStargateBusTicket(receipt.logs, transfer);
  const sameBoarding = transfer.ticketId === ticketId.toString() && transfer.boardingBlockHash === receipt.blockHash;
  const next = { ...transfer, ticketId: ticketId.toString(), boardingBlock: receipt.blockNumber.toString(), boardingBlockHash: receipt.blockHash, guid: undefined };
  const queue = await client.readContract({ address: transfer.messaging, abi: stargateBusAbi, functionName: "busQueues", args: [transfer.dstEid] });
  if (queue[4] <= ticketId) return {
    transfer: { ...next, scanFromBlock: receipt.blockNumber.toString() }, phase: "pending", transferStatus: "BUS_QUEUED",
    currentStep: `Bus ticket #${ticketId} is queued. Waiting for batch departure; arrival time is not fixed.`,
  };
  const latest = await client.getBlockNumber();
  let cursor = sameBoarding && transfer.scanFromBlock ? BigInt(transfer.scanFromBlock) : receipt.blockNumber;
  if (cursor < receipt.blockNumber || cursor > latest) cursor = receipt.blockNumber;
  // Bound each check; resume the log scan on the next click for long queues.
  // BusDriven fields are not indexed, so inspect ticket ranges within each log.
  for (let page = 0; page < 8 && cursor <= latest; page++) {
    const end = cursor + BigInt(1999) > latest ? latest : cursor + BigInt(1999);
    const logs = await client.getLogs({ address: transfer.messaging, event: stargateBusAbi[1], fromBlock: cursor, toBlock: end });
    const guid = findStargateBusGuid(logs, transfer, ticketId);
    if (guid) return {
      transfer: { ...next, guid, scanFromBlock: cursor.toString() }, phase: "success", transferStatus: "BUS_DEPARTED",
      currentStep: `Bus ticket #${ticketId} departed. Destination delivery is still pending; track it on LayerZeroScan.`,
      explorerUrl: `https://layerzeroscan.com/tx/${guid}`,
    };
    cursor = end + BigInt(1);
  }
  return {
    transfer: { ...next, scanFromBlock: (cursor > latest ? receipt.blockNumber : cursor).toString() }, phase: "pending", transferStatus: "BUS_DEPARTED",
    currentStep: "Bus departed. Check status again to locate its LayerZero message and track destination delivery.",
  };
}
