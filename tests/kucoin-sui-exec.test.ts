import test from 'node:test';
import assert from 'node:assert/strict';
import { duplexPair, type Duplex } from 'node:stream';
import net, { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import * as exec from '../src/execution/kucoin-sui/index.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts';
const defaults = exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG;
const request = { symbol: 'NAVX', usd: 20, dryRun: false, tradeId: 'test' };
const target = KUCOIN_SUI_TARGETS[0];
const chain = {
    chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
};
const publicClients = {
    fetchKucoinCurrencySui: async () => chain,
    fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1 }),
    fetchKucoinMidPrice: async () => 2,
    fetchKucoinOrderbook: async () => ({ asks: [[.01, 100000]], bids: [[.0099, 100000]] }),
    fetchAftermathQuote: async (input: string) => ({ coinOutRaw: input === SUI_TOKEN.coinType ? 2200000000000n : 11000000000n, protocols: ['Cetus'] })
};
function fixture(first = true, prior = false) {
    const events: string[] = [];
    const ledgerPath = mkdtempSync(tmpdir() + '/exec-') + '/test.jsonl';
    const address = '0x' + '1'.repeat(64);
    let intent: exec.Swap;
    const effects = async () => ({
        success: true, digest: 'digest', gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner: intent.owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner: intent.owner, coinType: SUI_TOKEN.coinType, amount: -1n },
            {
                owner: intent.recipient, coinType: intent.coinOut, amount: intent.kind === 'transfer' ? intent.amountRaw : first ? 11000000000n : 2200000000000n
            }
        ]
    });
    const order = {
        id: 'order', isActive: false, symbol: target.kucoinSymbol, side: first ? 'buy' : 'sell', dealSize: first ? '1990' : '2200', dealFunds: first ? '19.9' : '21.78', fee: '0.02', feeCurrency: 'USDT'
    };
    let reads = 0;
    const deps: exec.Dependencies = {
        config: { ledgerPath, liveTradingEnabled: true }, intervalMs: 0, publicClients,
        balance: async () => { events.push('balance'); return 10n ** 22n + (++reads > 2 ? 1930540999999n : 0n); },
        sui: {
            build: async (x) => {
                intent = x;
                if (first) assert.equal(x.amountRaw, 1930540999999n);
                assert.ok(x.minOutRaw > 0n);
                return { bytes: new Uint8Array([1]), funding: 'addressBalance', onChainMinOutRaw: x.minOutRaw };
            }, simulateTransaction: async () => { events.push('simulate'); return effects(); }, signAndExecute: async () => { events.push(intent.kind); return effects(); }
        },
        kucoin: {
            getAccounts: async () => { events.push('accounts'); return [{ type: 'main', currency: 'USDT', available: '100' }, { type: 'trade', currency: 'USDT', available: '0' }]; },
            innerTransfer: async (x) => { events.push(x.clientOid + ' ' + x.amount); return { orderId: 'transfer' }; },
            getOrderByClientOid: async () => { events.push('lookup'); return prior ? order : null; },
            placeOrder: async (x) => {
                if (x.side === 'buy')
                    assert.ok(Number(x.price) * Number(x.size) * 1.001 <= request.usd);
                events.push(x.side); return { orderId: 'order' }; },
            getOrder: async () => order,
            submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'withdraw' }; },
            listWithdrawals: async () => ({ items: [] }),
            getDepositAddress: async () => [{ currency: 'NAVX', chain: 'SUI', memo: '', address }],
            listDeposits: async () => { events.push('credit'); return { items: [{ walletTxId: 'digest:0', currency: 'NAVX', status: 'SUCCESS', address, amount: '2200' }] }; }
        }
    };
    return { deps, events, ledgerPath };
}
test('RFC1928 remote hostname and payload', async (t) => {
    function handle(s: Duplex) {
        s.once('data', hello => {
            assert.deepEqual([...hello], [5, 1, 0]);
            s.write(Buffer.from([5, 0]));
            s.once('data', packet => {
                assert.ok(Buffer.isBuffer(packet));
                assert.deepEqual([...packet.subarray(0, 5)], [5, 1, 0, 3, 12]);
                assert.equal(packet.subarray(5, -2).toString(), 'test.invalid');
                s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                s.pipe(s);
            });
        });
    }
    const server = createServer(handle);
    let port = 10808;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        port = addr.port;
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EPERM')
            throw e;
        const [client, peer] = duplexPair();
        handle(peer);
        t.mock.method(net, 'connect', () => { queueMicrotask(() => client.emit('connect')); return client; });
    }
    try {
        const socket = await exec.openSocks5Tunnel('socks5h://127.0.0.1:' + port, 'test.invalid');
        socket.resume().write('hello');
        assert.equal(String((await once(socket, 'data'))[0]), 'hello');
        socket.destroy();
    }
    finally {
        server.close();
    }
});
test('v2 signature, redaction and private destination enforcement', async () => {
    const [apiKey, apiSecret, passphrase] = [1, 2, 3].map(n => Buffer.alloc(12, n).toString('hex'));
    const credentials = { apiKey, apiSecret, passphrase };
    const h = exec.signKucoinV2Request(credentials, '123', 'post', '/orders?a=b', '{}');
    const mac = (s: string) => createHmac('sha256', apiSecret).update(s).digest('base64');
    assert.equal(h['KC-API-SIGN'], mac('123POST/orders?a=b{}'));
    assert.equal(h['KC-API-PASSPHRASE'], mac(passphrase));
    assert.equal(exec.redactCredentials(apiKey + apiSecret + passphrase, Object.values(credentials)), '[redacted]'.repeat(3));
    let calls = 0, sent: unknown;
    const client = exec.createKucoinPrivateClient({ credentials, transport: async (method, path, _, body) => {
        sent = { method, path, body: body && JSON.parse(body) };
        calls++; throw Error(apiKey + apiSecret + passphrase); } });
    assert.throws(() => client.submitWithdrawal({ chain: 'sui', address: '0x1', amount: '1', currency: 'NAVX' }));
    assert.equal(calls, 0);
    const address = defaults.whitelistedSuiAddress;
    await assert.rejects(client.submitWithdrawal({ currency: 'NAVX', chain: 'SUI', address, amount: '1' }));
    assert.deepEqual(sent, { method: 'POST', path: '/api/v3/withdrawals', body: {
        currency: 'NAVX', toAddress: address, amount: '1', chain: 'sui',
        withdrawType: 'ADDRESS', isInner: false, feeDeductType: 'INTERNAL'
    } });
    await assert.rejects(client.getAccounts(), { message: 'KuCoin request failed' });
});
test('limits, address, identity, Taipei daily loss and failure streak', () => {
    for (const usd of [20, 100])
        exec.guard({ ...request, usd }, defaults, []);
    for (const usd of [0, NaN, Infinity, 100.01, 150])
        assert.throws(() => exec.guard({ ...request, usd }, defaults, []));
    for (const patch of [{ address: '0x1' }, { coinType: SUI_TOKEN.coinType }, { symbol: 'OTHER' }])
        assert.throws(() => exec.guard({ ...request, ...patch }, defaults, []));
    const row = { ...request, path: 1, at: Date.now(), state: 'failed' } as const;
    assert.throws(() => exec.guard(request, defaults, [row, { ...row, tradeId: 'two' }]));
    assert.throws(() => exec.guard(request, defaults, [{ ...row, state: 'settled', realizedUsd: -5 }]));
    assert.equal(exec.riskStats([{ ...row, at: 16 * 3600000 - 1, realizedUsd: -5 }], 16 * 3600000).dailyPnl, 0);
});
test('chain, depth, withdrawal and edge gates', async () => {
    for (const patch of [{ isDepositEnabled: false }, { isWithdrawEnabled: false }, { contractAddress: SUI_TOKEN.coinType }]) {
        await assert.rejects(exec.verify(1, request, defaults, [], { ...publicClients, fetchKucoinCurrencySui: async () => ({ ...chain, ...patch }) }));
    }
    await assert.rejects(exec.verify(1, { ...request, usd: 1 }, defaults, [], publicClients));
    await assert.rejects(exec.verify(2, request, defaults, [], { ...publicClients, fetchAftermathQuote: async () => ({ coinOutRaw: 1n, protocols: [] }) }));
    await assert.rejects(exec.verify(1, request, defaults, [], { ...publicClients, fetchKucoinOrderbook: async () => ({ asks: [[.005, 10], [.01, 5000]], bids: [] }) }));
});
for (const run of [exec.executePath1, exec.executePath2]) {
    test(run.name + ' dry run and duplicate', async () => {
        const { deps, events } = fixture();
        deps.config!.liveTradingEnabled = false;
        assert.equal((await run(request, deps)).state, 'planned');
        assert.deepEqual(events, []);
        await assert.rejects(run(request, deps));
    });
}
test('live buy, funding, withdrawal, one-unit receipt shortfall and settlement', async () => {
    const { deps, events, ledgerPath } = fixture();
    const result = await exec.executePath1(request, deps);
    assert.equal(result.state, 'settled');
    assert.ok(result.realizedUsd! > 0);
    assert.deepEqual(events, ['accounts', 'test-in-usdt 20', 'lookup', 'buy', 'test-out-tok 1990', 'balance', 'withdraw', 'balance', 'balance', 'simulate', 'swap']);
    assert.deepEqual(exec.loadRecords(ledgerPath).at(-1), result);
});
test('existing order and failed simulation require reconciliation', async () => {
    const { deps, events } = fixture(true, true);
    deps.sui!.simulateTransaction = async () => ({ success: true, balanceChanges: [], gasEffects: { netRaw: 0n } });
    assert.equal((await exec.executePath1(request, deps)).state, 'manual_reconcile_required');
    assert.ok(!events.includes('buy') && !events.includes('swap'));
    await assert.rejects(exec.executePath2({ ...request, tradeId: 'next' }, deps));
});
test('insufficient funds stop before mutation', async () => {
    const { deps } = fixture();
    deps.kucoin!.getAccounts = async () => [];
    assert.equal((await exec.executePath1(request, deps)).reason, 'insufficient_kucoin_usdt');
});
test('live reverse swap, transfer, credit and sell', async () => {
    const { deps, events } = fixture(false);
    assert.equal((await exec.executePath2(request, deps)).state, 'settled');
    assert.deepEqual(events, ['simulate', 'swap', 'simulate', 'transfer', 'credit', 'test-p2-in-tok 2200', 'lookup', 'sell']);
});
