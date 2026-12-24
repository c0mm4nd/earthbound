import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as viem from 'viem';
import { createLoader } from './helpers/load-ts.mjs';
import { StrKey } from '@stellar/stellar-sdk';
const payer = '0x1111111111111111111111111111111111111111';
const recipient = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 42));
let allowance = 5n, chainId = 1, localDomain = 0, simulationFails = false, approvalResult = true;
const calls = [], requests = [];
const baseLoad = createLoader(), c = baseLoad('cctp-evm').cctpEvm(0);
const remote = baseLoad('cctp-native-proof').cctpWireMessenger(27);
const client = {
  getChainId: async () => chainId,
  readContract: async ({ functionName }) => ({ localDomain, remoteTokenMessengers: remote, paused: false, localMessageTransmitter: c.transmitter, signatureThreshold: 2n, allowance })[functionName],
  call: async tx => {
    calls.push(tx);
    if (simulationFails) throw Error('simulation failed');
    return tx.data.startsWith('0x095ea7b3') ? { data: viem.encodeFunctionResult({ abi: viem.erc20Abi, functionName: 'approve', result: approvalResult }) } : {};
  },
};
const load = createLoader({
  viem: { ...viem, createPublicClient: () => client },
  './cctp-stellar-monitor': { createCctpStellarMonitor: () => ({ attesters: async () => ({ domain: 27, threshold: 2, enabledAttesters: [] }) }) },
}, { fetch: async url => { requests.push(url); if (url.includes('/fees/')) return Response.json([{ finalityThreshold: 2000, minimumFee: '0' }]); throw Error('Unexpected request'); } });
const { prepareNativeCctp } = load('cctp-native-service');
const t = { sourceDomain: 0, destinationDomain: 27, sender: payer, recipient, amount: '1000000', maxFee: '0', finality: 2000, state: 'preparing' };

test('EVM to Stellar uses one exact approval, then canonical forwarder hook and simulated burn', async () => {
  const replacement = await prepareNativeCctp(t, 'prepare', payer);
  assert.equal(replacement.prerequisite, true);
  assert.equal(viem.decodeFunctionData({ abi: viem.erc20Abi, data: replacement.step.transaction.encoded.data }).args[1], 1000000n);
  allowance = 0n;
  const approve = await prepareNativeCctp(t, 'prepare', payer);
  assert.equal(approve.prerequisite, true);
  assert.equal(viem.decodeFunctionData({ abi: viem.erc20Abi, data: approve.step.transaction.encoded.data }).args[1], 1000000n);
  await assert.rejects(() => prepareNativeCctp(t, 'burn', payer), /approval/);
  allowance = 1000000n;
  const burn = await prepareNativeCctp(t, 'prepare', payer);
  assert.equal(burn.prerequisite, false); assert.equal(burn.step.chainKey, 'ethereum');
  const decoded = viem.decodeFunctionData({ abi: load('cctp-evm').CCTP_ABI, data: burn.step.transaction.encoded.data });
  assert.equal(decoded.functionName, 'depositForBurnWithHook');
  const target = load('cctp-native').cctpMintTarget(27, recipient);
  assert.equal(decoded.args[2], target.mintRecipient); assert.equal(decoded.args[4], target.destinationCaller); assert.equal(decoded.args[7], target.hook);
  assert.equal(calls.length, 3, 'simulate replacement, initial approval and actual burn before signing');
});

test('changed account, network, pending intent and failed simulation stop plans before signing', async () => {
  await assert.rejects(() => prepareNativeCctp(t, 'prepare', '0x2222222222222222222222222222222222222222'), /wallet/);
  await assert.rejects(() => prepareNativeCctp({ ...t, state: 'burn_pending' }, 'prepare', payer), /recovery/);
  chainId = 8453; await assert.rejects(() => prepareNativeCctp(t, 'prepare', payer), /mainnet/); chainId = 1;
  simulationFails = true; await assert.rejects(() => prepareNativeCctp(t, 'prepare', payer), /simulation/); simulationFails = false;
});

test('Arc to Stellar replaces a partial USDC allowance once and rechecks before burning', async () => {
  const arc = { ...t, sourceDomain: 26 };
  const { executeNativeCctp } = load('cctp-native-client');
  const source = load('cctp-evm').cctpEvm(26);
  localDomain = 26; chainId = 5042;
  const hash = '0x' + 'ab'.repeat(32);
  for (const initial of [0n, 328074n, 1000000n, 1000001n]) {
    allowance = initial;
    const actions = [], sent = [];
    await executeNativeCctp(arc, 'burn', payer, {
      assertContext() {}, persist() {},
      request: async (transfer, action) => {
        actions.push(action);
        if (action === 'receipt') return { state: 'confirmed' };
        return prepareNativeCctp(transfer, action, payer);
      },
      send: async step => {
        const { to, data } = step.transaction.encoded;
        assert.equal(data, calls.at(-1).data);
        if (to === source.usdc) {
          const approval = viem.decodeFunctionData({ abi: viem.erc20Abi, data });
          assert.equal(approval.functionName, 'approve');
          assert.equal(approval.args[0].toLowerCase(), source.messenger);
          assert.equal(approval.args[1], 1000000n);
          allowance = approval.args[1];
        } else {
          assert.equal(to, source.messenger);
          assert.equal(viem.decodeFunctionData({ abi: load('cctp-evm').CCTP_ABI, data }).functionName, 'depositForBurnWithHook');
        }
        sent.push(to);
        return hash;
      },
    });
    assert.deepEqual(actions, initial < 1000000n ? ['prepare', 'receipt', 'burn'] : ['prepare']);
    assert.deepEqual(sent, initial < 1000000n ? [source.usdc, source.messenger] : [source.messenger]);
  }
  allowance = 1n;
  await assert.rejects(prepareNativeCctp(arc, 'burn', payer), /approval/);
  approvalResult = false;
  await assert.rejects(prepareNativeCctp(arc, 'prepare', payer), /returned false/);
  approvalResult = true;
  const plan = await prepareNativeCctp(arc, 'prepare', payer);
  plan.step.transaction.encoded.data = load('cctp-evm').cctpApproveTransaction(arc, 0n).data;
  await assert.rejects(executeNativeCctp(arc, 'burn', payer, {
    assertContext() {}, persist() {}, request: async () => plan, send: async () => assert.fail('must not sign a revoke'),
  }), /exact USDC approval/);
});
