import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as viem from 'viem';
import { createLoader } from './helpers/load-ts.mjs';

const { decodeApproval, normalizeApiApprovals, simulateApproval } = createLoader({ viem })('evm-approval');
const token = '0x1111111111111111111111111111111111111111';
const spender = '0x2222222222222222222222222222222222222222';
const usdt = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const approve = (amount, to = token, address = spender) => ({
  to, data: viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: 'approve', args: [address, amount] }),
});
const tx = encoded => ({ type: 'TRANSACTION', transaction: { encoded }, chainType: 'EVM' });
const send = tx({ to: spender, data: '0x12345678' });
const signature = { type: 'SIGNATURE', chainType: 'EVM' };
const normalize = (steps, current = 1n) => normalizeApiApprovals(steps, token, 100n, async (asset, target) => {
  assert.equal(asset, token);
  assert.equal(target, spender);
  return current;
});
const revert = (reason = '') => new viem.ExecutionRevertedError({ message: reason ? 'execution reverted: ' + reason : 'execution reverted' });
const zeroFirst = revert('ERC20: approve from non-zero to non-zero allowance');
const unexpected = async () => assert.fail('unexpected allowance read or reset');

test('API combines matching zero then positive approvals, caps unlimited amounts and keeps surrounding steps', async () => {
  const unlimited = tx({ ...approve(viem.maxUint256), gasLimit: '98765' });
  const steps = [signature, tx(approve(0n)), unlimited, send];
  const plan = await normalize(steps);
  assert.equal(plan.length, 3);
  assert.equal(plan[0], signature);
  assert.equal(plan[1].transaction.encoded.data, approve(100n).data);
  assert.equal(plan[1].transaction.encoded.gasLimit, undefined);
  assert.equal(plan[2], send);
  assert.equal(decodeApproval(unlimited.transaction.encoded).amount, viem.maxUint256);
  assert.deepEqual(Array.from(await normalize(steps, 100n)), [signature, send]);
  assert.equal((await normalize([tx(approve(90n)), send]))[0].transaction.encoded.data, approve(90n).data);
});

test('API rejects standalone, mismatched and malformed revokes and approvals without a transfer', async () => {
  const reset = tx(approve(0n));
  for (const steps of [
    [reset, send], [reset, signature, tx(approve(10n)), send],
    [reset, tx(approve(10n, token, usdt)), send], [reset, tx(approve(10n, usdt)), send],
    [tx(approve(1n, usdt)), send], [tx(approve(10n))],
    [tx({ ...approve(0n), value: '1' }), send], [tx({ to: token, data: '0x095ea7b3' }), send],
    [tx(approve(10n, token, viem.zeroAddress)), send],
  ]) await assert.rejects(normalize(steps));
});

test('standard and legacy return values allow one exact approval without reset', async () => {
  for (const result of [viem.toHex(1n, { size: 32 }), undefined, '0x']) {
    const calls = [];
    await simulateApproval(1, approve(100n), {
      simulate: async data => { calls.push(data); return result; }, allowance: unexpected, resetAndWait: unexpected,
    });
    assert.deepEqual(calls, [approve(100n).data]);
  }
});

test('reset requires an explicit zero-first error or the mainnet USDT empty revert, then waits and retries', async () => {
  for (const [asset, error] of [[token, zeroFirst], [usdt, revert()], [usdt, revert('0x')]]) {
    const events = [];
    let current = 1n;
    await simulateApproval(1, approve(100n, asset), {
      simulate: async data => {
        const { amount } = decodeApproval({ to: asset, data });
        events.push('simulate ' + amount);
        if (amount && current) throw new viem.BaseError('call failed', { cause: error });
      },
      allowance: async (to, target) => {
        assert.equal(to, asset);
        assert.equal(target, spender);
        events.push('read ' + current);
        return current;
      },
      resetAndWait: async data => {
        assert.equal(data, approve(0n).data);
        events.push('confirmed');
        current = 0n;
      },
    });
    assert.deepEqual(events, ['simulate 100', 'read 1', 'simulate 0', 'confirmed', 'read 0', 'simulate 100']);
  }
});

test('RPC failures, false returns, ambiguous reverts and invalid amounts never request a reset', async () => {
  let resets = 0;
  const check = (chain, input, simulate) => simulateApproval(chain, input, {
    simulate, allowance: async () => 1n, resetAndWait: async () => { resets++; },
  });
  for (const [chain, asset, error] of [
    [1, usdt, Error('RPC timed out')], [1, token, Error(zeroFirst.shortMessage)],
    [1, usdt, revert('paused')], [1, token, revert()], [10, usdt, revert()],
  ]) await assert.rejects(check(chain, approve(100n, asset), async () => { throw error; }), e => e === error);
  await assert.rejects(check(1, approve(100n), async () => viem.zeroHash), /did not return true/);
  for (const amount of [0n, viem.maxUint256]) await assert.rejects(check(1, approve(amount), unexpected), /limited/);
  assert.equal(resets, 0);
});

test('changed allowances, unsuccessful resets and stale reads stop the second approval', async () => {
  for (const scenario of ['zero', 'sufficient', 'simulation failed', 'rejected', 'stale']) {
    let attempts = 0, resets = 0;
    await assert.rejects(simulateApproval(1, approve(100n), {
      simulate: async data => {
        if (data === approve(100n).data) { attempts++; throw zeroFirst; }
        if (scenario === 'simulation failed') throw Error('failed');
      },
      allowance: async () => scenario === 'zero' ? 0n : scenario === 'sufficient' ? 100n : 1n,
      resetAndWait: async () => { resets++; if (scenario === 'rejected') throw Error('rejected'); },
    }));
    assert.equal(attempts, 1);
    assert.equal(resets, ['rejected', 'stale'].includes(scenario) ? 1 : 0);
  }
});
