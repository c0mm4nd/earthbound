import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { encoding } from '@wormhole-foundation/sdk-base';
import { PublicKey } from '@solana/web3.js';
import { createLoader } from './helpers/load-ts.mjs';

const load = createLoader();
const { parseWormholeCatalog, mergeWormholeTokens } = load('wormhole-catalog');
const { bindWormholeQuote } = load('wormhole-client');
const { supportsWormholePair, assertWormholeTransfer, normalizeWormholeAmount } = load('wormhole-record');
const { wormholeShimMessages } = load('wormhole-solana-shim');
const { assessWormholeGovernor } = load('wormhole-governor');
const { LARGE_TRANSFER_USD, transferNotionalUsd } = load('transfer-notional');
const { bridgeQuoteError, WORMHOLE_QUOTE_UNAVAILABLE } = load('bridge-quote-error');
const { WormholeEvmPlatform } = load('wormhole-evm-platform');
const eth = '0x8292bb45bf1ee4d140127049757c2e0ff06317ed';
const base = '0x8d58c0c60b8d6b88fa98b291a646db34d0f98258';
const wbtc = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
const solWbtc = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';
const WBTC_VARIANT = '5XZwpPAzz5gAHs2Q4MWjWPkCsWZr7CUC1mVweaPck2JH';
const manager = '0x2a71afb11f4633a2681eaa19a01c47990f67e938';
const transceiver = '0x7b17afd3a51ca042cb70a8a334bc4f171fd74089';
const wallet = '0x1111111111111111111111111111111111111111';
const metadata = {
  eth: { symbol: 'RLUSD', decimals: 18, tokenId: { chain: 'Ethereum', address: eth } },
  base: { symbol: 'RLUSD', decimals: 18, tokenId: { chain: 'Base', address: base } },
};
const deployments = (chain, token) => ({ chain, token, manager, transceiver: [{ type: 'wormhole', address: transceiver }] });
const json = x => JSON.parse(JSON.stringify(x));

test('Wormhole RPC keeps concurrent public reads separate and retries an empty revert once', async () => {
  const requests = [];
  let firstCall = true;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    response.setHeader('Content-Type', 'application/json');
    if (Array.isArray(payload)) {
      response.statusCode = 413;
      response.end('{}');
      return;
    }
    const { jsonrpc, id, method } = payload;
    if (method === 'eth_call' && firstCall) {
      firstCall = false;
      response.end(JSON.stringify({ jsonrpc, id, error: { code: 3, message: 'execution reverted' } }));
      return;
    }
    response.end(JSON.stringify({ jsonrpc, id, result: method === 'eth_chainId' ? '0xa' : '0x01' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const platform = new WormholeEvmPlatform('Mainnet', { Optimism: { rpc: `http://127.0.0.1:${server.address().port}` } });
  const rpc = platform.getRpc('Optimism');
  try {
    const count = 12;
    const results = await Promise.all(Array.from({ length: count }, (_, index) => rpc.call({
      to: wbtc,
      data: `0x${index.toString(16).padStart(2, '0')}`,
    })));
    assert.deepEqual(results, Array(count).fill('0x01'));
    assert.ok(requests.every(payload => !Array.isArray(payload)));
    assert.equal(requests.filter(payload => payload.method === 'eth_call').length, count + 1);
  } finally {
    rpc.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('quote errors hide RPC payloads and retain actionable route messages', () => {
  const revert = 'missing revert data (action="call", data=null, reason=null, code=CALL_EXCEPTION, version=6.17.0)';
  assert.equal(bridgeQuoteError(revert, WORMHOLE_QUOTE_UNAVAILABLE), WORMHOLE_QUOTE_UNAVAILABLE);
  assert.equal(bridgeQuoteError(`upstream: ${'x'.repeat(1000)}`, WORMHOLE_QUOTE_UNAVAILABLE), WORMHOLE_QUOTE_UNAVAILABLE);
  const capacity = 'Base inbound capacity is 5000000 RLUSD. Required: 10000000 RLUSD.';
  assert.equal(bridgeQuoteError(capacity, WORMHOLE_QUOTE_UNAVAILABLE), capacity);
});

test('Governor uses the origin asset and sending-chain limits, including the exact large threshold', () => {
  const originAddress = `0x${wbtc.slice(2).padStart(64, '0')}`;
  const tokens = [{ originChainId: 2, originAddress, price: 100_000 }];
  const limits = [{ chainId: 1, remainingAvailableNotional: '400000', bigTransactionSize: '1000000' }];
  const assess = amount => json(assessWormholeGovernor(tokens, limits, 1, 2, originAddress, amount));
  assert.deepEqual(assess(4), { status: 'within_limits', notionalUsd: 400_000 });
  assert.deepEqual(assess(5), { status: 'outflow_limit', notionalUsd: 500_000, limitUsd: 400_000 });
  assert.deepEqual(assess(10), { status: 'large_transfer', notionalUsd: 1_000_000, limitUsd: 1_000_000 });
  assert.equal(assessWormholeGovernor(tokens, limits, 1, 1, originAddress, 10), undefined);
  const badLimit = [{ ...limits[0], remainingAvailableNotional: null }];
  assert.equal(assessWormholeGovernor(tokens, badLimit, 1, 2, originAddress, 5).status, 'unavailable');
});

test('Governor queue lookup preserves the distinction between no hold and unavailable data', async () => {
  let reply = { isEnqueued: true };
  const lookupLoad = createLoader({}, { fetch: async url => {
    assert.match(url, /is_vaa_enqueued\/2\/0x[0-9a-f]+\/42$/);
    return { ok: true, json: async () => reply };
  } });
  const { isWormholeGovernorQueued } = lookupLoad('wormhole-governor');
  const check = () => isWormholeGovernorQueued(2, wbtc, 42n);
  assert.equal(await check(), true);
  reply = { isEnqueued: false };
  assert.equal(await check(), false);
  reply = {};
  assert.equal(await check(), undefined);
});

test('large-transfer review estimates issuer RLUSD without trusting token symbols', () => {
  const amount = (BigInt(LARGE_TRANSFER_USD) * 10n ** 18n).toString();
  const mainnet = { chainKey: 'ethereum', address: eth, decimals: 18, symbol: 'RLUSD' };
  assert.equal(transferNotionalUsd(amount, mainnet), LARGE_TRANSFER_USD);
  assert.equal(transferNotionalUsd(amount, { ...mainnet, address: wallet }), undefined);
  assert.equal(transferNotionalUsd(amount, { ...mainnet, price: { usd: 0.9 } }), 90_000);
});

test('catalog combines official WTT and NTT deployments without routing by ticker', () => {
  const catalog = parseWormholeCatalog(metadata, {},
    { RLUSD: [deployments('Ethereum', eth), deployments('Base', base)] });
  const find = (chainKey, address) => catalog.tokens.find(t => t.chainKey === chainKey && t.address.toLowerCase() === address.toLowerCase());
  const destination = find('solana', solWbtc);
  assert.ok(destination, 'SDK WBTC mapping remains available when the live list omits it');
  assert.ok(supportsWormholePair(find('ethereum', wbtc), destination));
  assert.equal(supportsWormholePair(find('ethereum', wbtc), { ...destination, address: WBTC_VARIANT, wormhole: [] }), false);
  const rlusd = find('ethereum', eth);
  assert.ok(supportsWormholePair(rlusd, find('base', base)));
  assert.equal(supportsWormholePair(rlusd, destination), false);
  const existing = { ...find('base', base), bridgeProviders: ['layerzero'] };
  const result = mergeWormholeTokens([existing], catalog, 'ethereum', eth);
  assert.deepEqual(json(result.map(t => [t.chainKey, t.bridgeProviders])), [['base', ['layerzero', 'wormhole']]]);
});

test('catalog retains route identity when a peer is added', () => {
  const current = { RLUSD: [deployments('Ethereum', eth), deployments('Base', base)] };
  const next = { RLUSD: [...current.RLUSD, deployments('Optimism', base)] };
  const expanded = { ...metadata, opt: { symbol: 'RLUSD', decimals: 18, tokenId: { chain: 'Optimism', address: base } } };
  const group = catalog => catalog.groups.find(x => x.protocol === 'ntt');
  assert.equal(group(parseWormholeCatalog(metadata, {}, current)).id, group(parseWormholeCatalog(expanded, {}, next)).id);
});

const transfer = {
  protocol: 'ntt', routeId: '0x' + 'ab'.repeat(32), srcChainKey: 'ethereum', dstChainKey: 'base',
  srcTokenAddress: eth, dstTokenAddress: base, srcWalletAddress: wallet, dstWalletAddress: wallet,
  amount: '30000000000000000000000', receiveAmount: '30000000000000000000000', messageFee: '0', state: 'preparing',
};
const quote = {
  provider: 'wormhole', wormhole: { ...transfer, quotedAt: Date.now() },
  srcAmount: transfer.amount, dstAmount: transfer.receiveAmount, dstAmountMin: transfer.receiveAmount,
};

test('reviewed quote binds assets, recipient, amount and freshness', () => {
  assert.equal(bindWormholeQuote(quote, transfer, 18, 18).state, 'preparing');
  assert.throws(() => bindWormholeQuote(quote, { ...transfer, dstWalletAddress: eth }, 18, 18), /changed/);
  assert.throws(() => bindWormholeQuote({ ...quote, dstAmount: '1' }, transfer, 18, 18), /changed/);
  assert.throws(() => bindWormholeQuote({ ...quote, wormhole: { ...quote.wormhole, quotedAt: 0 } }, transfer, 18, 18), /expired/);
  assert.throws(() => assertWormholeTransfer({ ...transfer, state: '__proto__' }), /Invalid/);
});

test('WTT and NTT floor source amounts to route precision and reject a zero-unit transfer', () => {
  const requested = 1234567899999999990n;
  for (const protocol of ['wtt', 'ntt']) {
    const amounts = normalizeWormholeAmount(requested, 18, 18, protocol);
    assert.equal(amounts.sourceAmount, 1234567890000000000n);
    assert.equal(amounts.receiveAmount, amounts.sourceAmount);
  }
  const lowerPrecision = normalizeWormholeAmount(requested, 18, 6, 'wtt');
  assert.equal(lowerPrecision.sourceAmount, 1234567000000000000n);
  assert.equal(lowerPrecision.receiveAmount, 1234567n);
  assert.throws(() => normalizeWormholeAmount(9999999999n, 18, 18, 'ntt'), /at least 0\.00000001/);
  assert.throws(() => normalizeWormholeAmount(2n ** 64n, 8, 8, 'ntt'), /exceeds/);
});

test('the original request and the exact floored amount are bound before execution', () => {
  const requested = (BigInt(transfer.amount) + 9999999999n).toString();
  const adjusted = { ...quote, wormhole: { ...quote.wormhole, requestedAmount: requested } };
  const request = { ...transfer, amount: requested };
  const reviewed = bindWormholeQuote(adjusted, request, 18, 18);
  assert.equal(reviewed.amount, transfer.amount);
  assert.equal(reviewed.requestedAmount, undefined);
  assert.throws(() => bindWormholeQuote(adjusted, transfer, 18, 18), /changed/);
  const padding = (BigInt(transfer.amount) + 1n).toString();
  assert.throws(() => bindWormholeQuote({
    ...adjusted, srcAmount: padding, wormhole: { ...adjusted.wormhole, amount: padding },
  }, request, 18, 18), /changed/);
});

test('an uncertain submission is durable before the final signature', async () => {
  const step = { type: 'TRANSACTION', chainKey: 'ethereum', chainType: 'EVM', chainId: 1, transaction: { encoded: { wormholeChainId: 1 } } };
  const shimLoad = createLoader({}, { fetch: async () => Response.json({ transfer, steps: [step, step] }) });
  const { executeWormhole } = shimLoad('wormhole-client');
  const seen = [];
  const execute = error => executeWormhole(transfer, 'send', wallet, step, {
    persist: t => seen.push(t.state), assertContext() {},
    submit: async (_step, _submitted, prerequisite) => {
      seen.push(prerequisite ? 'approval' : 'send');
      if (prerequisite) return 'approval-hash';
      throw error;
    },
  });
  await assert.rejects(() => execute(Error('wallet response timed out')), /timed out/);
  assert.deepEqual(seen, ['approval', 'source_pending', 'send']);
  seen.length = 0;
  await assert.rejects(() => execute(Object.assign(Error('rejected'), { code: 4001 })), /rejected/);
  assert.deepEqual(seen, ['approval', 'source_pending', 'send', 'preparing']);
});

test('Solana shim payload is attributed to a matching Core CPI and event', () => {
  const payload = Buffer.from('9945ff10010203', 'hex');
  const post = Buffer.alloc(17 + payload.length);
  Buffer.from('d63264d12622074c', 'hex').copy(post);
  post.writeUInt32LE(payload.length, 13);
  payload.copy(post, 17);
  const event = Buffer.alloc(60);
  const emitter = new PublicKey(solWbtc);
  Buffer.from('e445a52e51cb9a1d441b8f004d4c8970', 'hex').copy(event);
  emitter.toBuffer().copy(event, 16);
  event.writeBigUInt64LE(123n, 48);
  const keys = [PublicKey.default, new PublicKey('EtZMZM22ViKMo4r5y4Anovs3wKQ2owUmDpjygnMMcdEX'), new PublicKey('worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth')];
  const compiledInstructions = [{ programIdIndex: 0, data: Buffer.alloc(0) }];
  const ix = (programIdIndex, data) => ({ programIdIndex, data: encoding.b58.encode(data) });
  const receipt = {
    transaction: { message: { compiledInstructions, getAccountKeys: () => ({ get: i => keys[i] }) } },
    meta: { err: null, innerInstructions: [{ index: 0, instructions: [ix(1, post), ix(2, Buffer.from([8])), ix(1, event)] }] },
  };
  const [result] = wormholeShimMessages(receipt);
  assert.equal(result.emitterAddress.toString(), '0x' + emitter.toBuffer().toString('hex'));
  assert.equal(result.sequence, 123n);
  assert.deepEqual(result.payload, payload);
  receipt.meta.innerInstructions[0].instructions.splice(1, 1);
  assert.equal(wormholeShimMessages(receipt).length, 0);
});
