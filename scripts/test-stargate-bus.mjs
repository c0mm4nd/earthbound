import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodePacked, padHex, parseAbiParameters } from "viem";
import { createLoader } from "./helpers/load-ts.mjs";

const load = createLoader();
const { STARGATE_DEPLOYMENTS } = load("stargate-deployments");
const { stargateBusAbi, findStargateBusTicket, findStargateBusGuid, checkStargateBusTransfer, assertStargateBusTransfer } = load("stargate-bus");
const { parseExecutionHistory, recoverExecutionHistory, mergeExecutionHistory } = load("execution-history");
const messaging = STARGATE_DEPLOYMENTS.find(d => d.chainKey === "ethereum").messaging;
const addr = n => `0x${n.toString(16).padStart(40, "0")}`;
const hash = n => padHex(addr(n), { size: 32 });
const transfer = { chainKey: "ethereum", chainId: 1, messaging, dstEid: 30336, assetId: 1, receiver: hash(2), minimumAmountSD: "999", transactionHash: hash(9) };
function rode({ ticketId = 0n, receiver = transfer.receiver, assetId = 1, amount = 1000n, nativeDrop = false, dstEid = transfer.dstEid, emitter = messaging } = {}) {
  return { address: emitter, topics: encodeEventTopics({ abi: stargateBusAbi, eventName: "BusRode" }),
    data: encodeAbiParameters(parseAbiParameters("uint32,uint72,uint80,bytes"), [dstEid, ticketId, 100n, encodePacked(["uint16", "bytes32", "uint64", "bool"], [assetId, receiver, amount, nativeDrop])]) };
}
function driven({ start = 0n, passengers = 2, dstEid = transfer.dstEid, guid = hash(44), emitter = messaging } = {}) {
  return { address: emitter, topics: encodeEventTopics({ abi: stargateBusAbi, eventName: "BusDriven" }),
    data: encodeAbiParameters(parseAbiParameters("uint32,uint72,uint8,bytes32"), [dstEid, start, passengers, guid]) };
}
function client(settings = {}) {
  const ranges = [];
  return { ranges,
    getChainId: async () => settings.chainId ?? 1,
    getTransactionReceipt: async () => ({ status: settings.status ?? "success", transactionHash: transfer.transactionHash, blockNumber: settings.block ?? 10n, blockHash: settings.blockHash ?? hash(10), logs: settings.logs ?? [rode()] }),
    readContract: async () => [20, 100n, 200n, 1, settings.nextTicket ?? 0n],
    getBlockNumber: async () => settings.latest ?? 15n,
    getLogs: async range => { ranges.push(range); return settings.getLogs ? settings.getLogs(range) : [driven()]; },
  };
}

test("Bus receipt resolves ticket zero and exact asset/receiver from the pinned emitter", () => {
  assert.equal(findStargateBusTicket([driven(), rode()], transfer), 0n);
  for (const bad of [rode({ emitter: addr(50) }), rode({ dstEid: 123 }), rode({ assetId: 2 }), rode({ receiver: hash(3) }), rode({ amount: 998n }), rode({ nativeDrop: true })])
    assert.throws(() => findStargateBusTicket([bad], transfer), /no unique matching/);
  assert.throws(() => findStargateBusTicket([rode(), rode()], transfer), /no unique matching/);
  assert.throws(() => findStargateBusTicket([{ ...rode(), data: "0x12" }], transfer), /no unique matching/);
  assert.equal(findStargateBusTicket([rode({ ticketId: 12345678901234567890n })], transfer), 12345678901234567890n);
});

test("Bus departure maps ticket ranges, never another destination or adjacent bus", () => {
  assert.equal(findStargateBusGuid([driven({ start: 4n, passengers: 3 })], transfer, 6n), hash(44));
  for (const bad of [driven({ start: 7n }), driven({ start: 4n, passengers: 2 }), driven({ dstEid: 123 }), driven({ emitter: addr(50) }), driven({ guid: hash(0) })])
    assert.equal(findStargateBusGuid([bad], transfer, 6n), undefined);
});

test("boarding confirmation remains pending and does not invent a GUID or delivery", async () => {
  const rpc = client();
  const result = await checkStargateBusTransfer(transfer, rpc);
  assert.equal(result.phase, "pending");
  assert.equal(result.transferStatus, "BUS_QUEUED");
  assert.equal(result.transfer.ticketId, "0");
  assert.equal(result.explorerUrl, undefined);
  assert.equal(rpc.ranges.length, 0, "do not scan departure logs while still queued");
});

test("departed ticket links the actual message, without claiming destination delivery", async () => {
  const result = await checkStargateBusTransfer(transfer, client({ nextTicket: 2n }));
  assert.equal(result.transferStatus, "BUS_DEPARTED");
  assert.equal(result.transfer.guid, hash(44));
  assert.equal(result.explorerUrl, `https://layerzeroscan.com/tx/${hash(44)}`);
  assert.match(result.currentStep, /Destination delivery is still pending/);
});

test("long departure searches are bounded and resume after a history reload", async () => {
  const rpc = client({ nextTicket: 2n, latest: 50000n, getLogs: () => [] });
  const first = await checkStargateBusTransfer(transfer, rpc);
  assert.equal(first.phase, "pending");
  assert.equal(first.transferStatus, "BUS_DEPARTED");
  assert.equal(rpc.ranges.length, 8);
  assert.equal(first.transfer.scanFromBlock, "16010");
  for (const r of rpc.ranges) assert.ok(r.toBlock - r.fromBlock < 2000n);
  const secondRpc = client({ nextTicket: 2n, latest: 50000n });
  const second = await checkStargateBusTransfer(JSON.parse(JSON.stringify(first.transfer)), secondRpc);
  assert.equal(secondRpc.ranges[0].fromBlock, 16010n);
  assert.equal(second.transfer.guid, hash(44));
});

test("reorganized boarding resets the ticket and departure scan cursor", async () => {
  const old = { ...transfer, ticketId: "4", boardingBlock: "10", boardingBlockHash: hash(10), scanFromBlock: "16010" };
  const rpc = client({ nextTicket: 6n, block: 11n, blockHash: hash(11), logs: [rode({ ticketId: 5n })], getLogs: () => [driven({ start: 4n })] });
  const result = await checkStargateBusTransfer(old, rpc);
  assert.equal(rpc.ranges[0].fromBlock, 11n);
  assert.equal(result.transfer.ticketId, "5");
  assert.equal(result.transfer.boardingBlockHash, hash(11));
});

test("wrong RPC and absent receipt stay uncertain; reverted boarding is failed", async () => {
  await assert.rejects(checkStargateBusTransfer(transfer, client({ chainId: 2 })), /wrong chain/);
  await assert.rejects(checkStargateBusTransfer(transfer, { ...client(), getTransactionReceipt: async () => { throw Error("receipt not found"); } }), /receipt not found/);
  const failed = await checkStargateBusTransfer(transfer, client({ status: "reverted", logs: [] }));
  assert.equal(failed.phase, "error");
  assert.equal(failed.transferStatus, "FAILED");
  assert.equal(failed.transfer.ticketId, undefined);
});

test("Bus history validates, survives interruptions and remains beyond the usual history limit", () => {
  const base = { id: "bus", quoteId: "q", phase: "running", createdAt: 1, updatedAt: 2, routeLabel: "Bus", srcChainName: "Ethereum", dstChainName: "Flow", srcTokenSymbol: "USDC", dstTokenSymbol: "USDC", srcAmount: "1", expectedDstAmount: "0.999", destinationAddress: addr(2), stargateBus: transfer };
  const records = parseExecutionHistory(JSON.stringify([base]));
  assert.equal(records.length, 1);
  const restored = recoverExecutionHistory(records)[0];
  assert.equal(restored.phase, "pending");
  assert.equal(restored.transferStatus, "CONFIRMATION_PENDING");
  assert.equal(restored.stargateBus.transactionHash, hash(9));
  const many = Array.from({ length: 35 }, (_, i) => ({ ...base, id: `done-${i}`, createdAt: i + 2, stargateBus: undefined, phase: "success" }));
  assert.equal(mergeExecutionHistory(many, [restored]).length, 31);
  for (const bad of [{ chainId: 2 }, { messaging: addr(50) }, { receiver: hash(0) }, { minimumAmountSD: "0" }, { ticketId: "-1" }, { transactionHash: "broken" }, { dstEid: 1.5 }, { scanFromBlock: "junk" }, { assetId: 0 }, { minimumAmountSD: (2n ** 64n).toString() }]) {
    assert.throws(() => assertStargateBusTransfer({ ...transfer, ...bad }), /Invalid/);
    assert.equal(parseExecutionHistory(JSON.stringify([{ ...base, stargateBus: { ...transfer, ...bad } }])).length, 0);
  }
});
