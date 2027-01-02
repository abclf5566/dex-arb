import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import {
    DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, executePath1, executePath2,
    loadRecords, scan, verify, type Dependencies
} from '../src/execution/corridor/index.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { fixture, first, second, cetus, sui, address, owner } from './closedLoopFixture.ts'
import { suiMarket } from './suiSellFixture.ts'

const atomic = { ...first, returnSuiToCex: true }
const closedLoop = (t: TestContext, bid = 0.7) => fixture(t, 3_056_950_444n, '3.05695044', bid)

test('atomic CETUS settles recovered USDT, leaving only the credited sub-lot in main', async t => {
    const { deps, kucoin, adapter, orders, ledgerPath, events } = closedLoop(t)
    const build = t.mock.method(adapter, 'build')
    const transfer = t.mock.method(kucoin, 'innerTransfer')
    const accounts = kucoin.getAccounts
    kucoin.getAccounts = async currency => {
        if (events.includes('sell')) {
            if (currency === 'USDT') return [{ currency, type: 'trade', available: '10.196' }]
            if (currency === 'SUI') return [{ currency, type: 'main', available: '0.05695044' }]
        }
        return accounts(currency)
    }
    const balance = deps.balance
    deps.balance = async (owner, coin) => events.includes('p1') ? (coin === sui ? 9_999_999_999n : 0n) : balance(owner, coin)
    const result = await executePath1(atomic, deps)
    assert.equal(result.state, 'settled', result.detail)
    assert.ok(Math.abs((result.realizedUsd ?? 0) - (0.196 - 4e-9 + 0.05695044 * 2)) < 1e-9)
    const [swap] = build.mock.calls[0].arguments
    assert.deepEqual([swap.coinIn, swap.coinOut, swap.recipient], [cetus.coinType, sui, owner])
    const sent = build.mock.calls[1].arguments[0]
    assert.deepEqual([sent.kind, sent.coinIn, sent.recipient, sent.amountRaw], ['transfer', sui, address, 3_056_950_444n])
    assert.deepEqual(transfer.mock.calls[1].arguments[0], {
        clientOid: 'first-p1-in-sui', currency: 'SUI', from: 'main', to: 'trade', amount: '3'
    })
    assert.deepEqual([...orders.values()].map(x => [x.clientOid, x.symbol, x.side, x.type, x.timeInForce]), [
        ['first-buy', 'CETUS-USDT', 'buy', 'limit', 'IOC'], ['first-sell', 'SUI-USDT', 'sell', 'market', undefined]
    ])
    assert.equal(orders.get('first-sell')?.size, '3')
    assert.deepEqual(loadRecords(ledgerPath).map(r => r.state), [
        'planned', 'kucoin_order_placed', 'kucoin_order_filled', 'kucoin_withdraw_transfer_pending', 'withdrawal_submitted',
        'withdrawal_confirmed_onchain', 'sui_swap_submitted', 'sui_swap_confirmed', 'deposit_transfer_pending',
        'sui_deposit_submitted', 'kucoin_deposit_credited',
        'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'settled'
    ])
})

test('simultaneous SUI and DEEP sells serialize lookup through final poll and account independently', { timeout: 3000 }, async t => {
    const { deps, kucoin, orders } = closedLoop(t)
    const { innerTransfer, getOrder } = kucoin
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    let transfers = 0
    kucoin.innerTransfer = async x => {
        const result = await innerTransfer(x)
        if (x.to === 'trade') {
            if (++transfers === 2) release()
            await ready
        }
        return result
    }
    const trace: string[] = []
    kucoin.getOrderByClientOid = async oid => {
        if (oid !== 'first-buy') trace.push('lookup ' + oid)
        return null
    }
    kucoin.getOrder = async id => {
        if (id !== 'first-buy') {
            await setImmediate()
            trace.push('filled ' + id)
        }
        return getOrder(id)
    }
    const [a, b] = await Promise.all([executePath1(atomic, deps), executePath2({ ...second, returnSuiToCex: true }, deps)])
    assert.deepEqual([a.state, b.state], ['settled', 'settled'])
    assert.deepEqual([...orders.values()].filter(x => x.side === 'sell').map(x => x.symbol).sort(), ['DEEP-USDT', 'SUI-USDT'])
    const ids = trace[0] === 'lookup first-sell' ? ['first-sell', 'second-sell'] : ['second-sell', 'first-sell']
    // A queued sale cannot slip between the Path 2 sale and its buy-back.
    ids.splice(ids.indexOf('second-sell') + 1, 0, 'second-buy-sui')
    assert.deepEqual(trace, ids.flatMap(id => ['lookup ' + id, 'filled ' + id]))
    assert.ok(Math.abs(a.realizedUsd! - ((2.1 - 0.002) - (1.9 + 0.002) + 56_950_438 * 2 / 1e9)) < 1e-12)
    assert.ok(Math.abs(b.realizedUsd! - (2.2 - 0.002 - 1_000_000_002 * 2 / 1e9)) < 1e-12)
})

for (const failure of ['zero', 'partial', 'fee', 'transfer', 'place', 'poll', '400100']) {
    test('atomic SUI sell requires reconciliation on ' + failure, async t => {
        const { deps, kucoin, ledgerPath } = closedLoop(t)
        if (failure === '400100') deps.timeoutMs = 3000 // Include CCXT cold start in this isolated test process.
        const { innerTransfer, placeOrder, getOrder } = kucoin
        let polls = 0
        kucoin.innerTransfer = x => {
            if (failure === 'transfer' && x.currency === 'SUI') throw Error('transfer_failed')
            return innerTransfer(x)
        }
        kucoin.placeOrder = x => {
            if (failure === 'place' && x.symbol === 'SUI-USDT') throw Error('place_failed')
            return placeOrder(x)
        }
        kucoin.getOrder = async id => {
            if (id !== 'first-sell') return getOrder(id)
            polls++
            if (failure === 'poll') throw Error('poll_failed')
            if (failure === '400100') return createKucoinPrivateClient({
                credentials: { apiKey: 'mock-key', apiSecret: 'mock-secret', passphrase: 'mock-pass' },
                transport: async () => ({ status: 400, headers: {}, body: '{"code":"400100","msg":"The order does not exist."}' })
            }).getOrder(id,'SUI-USDT')
            const fill = await getOrder(id)
            if (failure === 'zero') return { ...fill, dealSize: '0', dealFunds: '0', fee: '0' }
            return failure === 'partial' ? { ...fill, dealSize: '2.9' } : { ...fill, feeCurrency: 'SUI' }
        }
        const result = await executePath1(atomic, deps)
        // A zero or partial fill of the first SUI sell is kept and the remainder is resold with a fresh clientOid.
        if (failure === 'zero' || failure === 'partial') {
            assert.equal(result.state, 'settled', result.detail)
            assert.equal(polls, 1)
            const resold = loadRecords(ledgerPath).filter(r => r.state === 'sell_slice_filled')
            assert.ok(resold.length >= 1 && resold[0].reference === 'first-sell', JSON.stringify(resold))
            if (failure === 'zero') assert.ok(resold.some(r => r.reference === 'first-sell2'), JSON.stringify(resold))
            else assert.equal(resold[0].sellSize, '2.9')
            return
        }
        assert.equal(result.state, 'manual_reconcile_required')
        assert.equal(polls, failure === '400100' ? 6 : ['transfer', 'place'].includes(failure) ? 0 : 1)
        assert.equal(loadRecords(ledgerPath).at(-2)?.state, failure === 'transfer' ? 'kucoin_sell_transfer_pending' : 'kucoin_sell_submitted')
        if (failure === 'fee') assert.equal(result.reason, 'sell_fill_mismatch')
        else if (failure !== '400100') assert.equal(result.reason, failure + '_failed')
    })
}

for (const [credit, size] of [['0.09', '0.1'], ['0.15', '0.2']]) {
    test('partial buy scales swap minimum but credited ' + credit + ' SUI cannot meet sell minimum ' + size, async t => {
        const { deps, kucoin, events, ledgerPath } = fixture(t, BigInt(Number(credit) * 1e9), credit, 0.7)
        const api = deps.publicClients
        const symbol = api.fetchKucoinSymbol
        api.fetchKucoinSymbol = async s => s === 'SUI-USDT' ? { ...suiMarket, baseMinSize: size } : symbol(s)
        // The fresh post-withdrawal route is quoted for the actual receipt, so scale the fixture quote with its input.
        api.fetchAftermathQuote = (async (...args: [string, string, bigint]) =>
            ({ coinOutRaw: 3_056_950_444n * args[2] / 1_998_000_000n, protocols: ['Cetus'] })) as typeof api.fetchAftermathQuote
        const getOrder = kucoin.getOrder
        kucoin.getOrder = async id => ({ ...await getOrder(id), dealSize: '0.05', dealFunds: '0.05' })
        deps.balance = async (_, coin) => coin === sui ? 10_000_000_000n : events.includes('withdraw') ? 50_000_000n : 0n
        const result = await executePath1(atomic, deps)
        assert.equal(result.state, 'manual_reconcile_required')
        assert.equal(result.reason, 'sell_size_below_lot')
        assert.equal(loadRecords(ledgerPath).at(-2)?.state, 'kucoin_deposit_credited')
        assert.ok(!events.includes('move-SUI'))
    })
}

function market(t: TestContext, overrides = {}, bids = [[0.72, 1], [0.7, 2]]) {
    const f = closedLoop(t)
    const source = f.deps.publicClients
    const api = {
        ...clients, ...source,
        fetchKucoinSymbol: async (s: string) => s === 'SUI-USDT' ? { ...suiMarket, feeCategory: 2, ...overrides } : source.fetchKucoinSymbol(s),
        fetchKucoinOrderbook: async (s: string) => s === 'SUI-USDT' ? { bids, asks: [[0.75, 20]] } : source.fetchKucoinOrderbook(s)
    }
    const deps: Dependencies = { ...f.deps, publicClients: api }
    const tick = () => scan([cetus], [1], 2, defaults.minEdgeBps, api, new AbortController().signal, new Map(), 1, true)
    return { ...f, deps, api, tick }
}

test('scanner and verification price three sellable SUI at bid depth less category 2 fee and gas', async t => {
    const { api, tick } = market(t)
    const plan = await verify(1, atomic, defaults, [], api)
    assert.equal(plan.sellableRaw, 3_000_000_000n)
    assert.equal(plan.suiSell?.takerFeeBps, 20)
    assert.equal(plan.edge, ((0.72 + 2 * 0.7) * 0.998 - 0.0035 * 2 - 2) / 2 * 10000)
    assert.equal((await tick()).winnerByPath[1]?.edge, plan.edge)
})

for (const [rule, overrides, error] of [
    ['baseMinSize', { baseMinSize: '3.1' }, /sell_size_below_lot/],
    ['lot', { baseIncrement: '4' }, /sell_size_below_lot/],
    ['minFunds at the IOC limit', { minFunds: '2.11' }, /sell_size_below_min_funds/]
] as const) {
    test('scanner and guard reject insufficient ' + rule + ' before funding', async t => {
        const { api, deps, tick, events, ledgerPath } = market(t, overrides)
        await assert.rejects(executePath1(atomic, deps), error)
        await assert.rejects(verify(1, atomic, defaults, [], api, true), error)
        assert.equal((await tick()).best, undefined)
        assert.deepEqual(events, [])
        assert.deepEqual(loadRecords(ledgerPath), [])
    })
}

test('a positive edge below the production threshold is ranked but never funded', async t => {
    const { deps, tick, events } = market(t, {}, [[0.672, 3]])
    const { best, winnerByPath } = await tick()
    assert.ok(best && best.edge > 0 && best.edge < defaults.minEdgeBps)
    assert.equal(winnerByPath[1], undefined)
    await assert.rejects(executePath1(atomic, deps), /edge_or_slippage/)
    assert.deepEqual(events, [])
})

test('only authorized loss test sells 3 of 3.05695044 SUI with a market order after checking for a valid bid', async t => {
    const f = closedLoop(t, 0.651)
    const args = [...f.args, '--mode', 'path1', '--symbol', 'CETUS', '--usd', '2', '--execute']
    const blocked = await runClosedLoopTest(args, f.deps)
    assert.notEqual(blocked.exitCode, 0)
    assert.deepEqual(f.events, [])
    const allowed = await runClosedLoopTest([...args, '--allow-loss-test'], f.deps)
    assert.equal(allowed.results[0].state, 'settled')
    const sell = [...f.orders.values()].find(x => x.side === 'sell')!
    assert.deepEqual([sell.symbol, sell.size, sell.type, sell.price], ['SUI-USDT', '3', 'market', undefined])
    const plan = await verify(1, atomic, { ...defaults, maxSlippageBps: 200 }, [], f.deps.publicClients, true)
    assert.ok(plan.edge < 0)
    assert.equal(plan.suiSell?.limitPrice, 0.6412)
})
