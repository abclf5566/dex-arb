import { wrapMock } from './mockFixture.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, first } from './closedLoopFixture.ts'
import { executePath1 } from '../src/execution/corridor/engine.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { raw } from '../src/core/amounts.ts'

test('Path 1 partial fill below the withdrawal minimum is recorded, sold back, and aborted with PnL', async t => {
    const f = fixture(t, 20_000_000_000n)
    f.deps.publicClients.fetchKucoinOrderbook = async (symbol?: string) => symbol === 'SUI-USDT'
        ? { asks: [[2.01, 100000]], bids: [[2, 100000]] } : { asks: [[0.01, 100000]], bids: [[0.009, 100000]] }
    wrapMock(f.deps.publicClients, 'fetchKucoinCurrencySui', currency => async (symbol: string) => ({
        ...await currency(symbol),
        ...(symbol === 'CETUS' ? { withdrawalMinFee: '23', withdrawalMinSize: '46', precision: 8, withdrawPrecision: 8 } : {}),
    }))
    f.kucoin.placeOrder = async x => {
        f.events.push(x.side)
        f.orders.set(x.clientOid, x)
        return { orderId: x.clientOid }
    }
    wrapMock(f.kucoin, 'getOrder', read => async id => {
        const order = f.orders.get(id)
        if (order?.side === 'buy' && order.symbol === 'CETUS-USDT') return {
            ...order, id, isActive: false, dealSize: '30.8929', dealFunds: '0.476', fee: '0', feeCurrency: 'USDT',
        }
        if (order?.side === 'sell' && order.symbol === 'CETUS-USDT') return {
            ...order, id, isActive: false, dealSize: order.size!, dealFunds: '0.47593', fee: '0', feeCurrency: 'USDT',
        }
        return read(id)
    })
    const result = await executePath1({ ...first, usd: 2.5, returnSuiToCex: true }, {
        
        ...f.deps, testPolicy: { enabled: true, owner: f.deps.testPolicy.owner, reserve: 500_000_000n },
    })
    const rows = loadRecords(f.ledgerPath).filter(r => r.tradeId === first.tradeId)
    const states = rows.map(r => r.state)
    assert.ok(states.includes('kucoin_order_filled'), states.join(','))
    assert.equal(result.state, 'aborted')
    assert.equal(result.reason, 'partial_fill_below_withdraw_min')
    assert.ok(Number.isFinite(result.realizedUsd))
    const sells = [...f.orders.values()].filter(o => o.side === 'sell')
    assert.equal(sells.length, 1)
    assert.notEqual(sells[0].clientOid, first.tradeId + '-buy')
    assert.equal(f.events.includes('withdraw'), false)
    assert.ok(rows.every(r => r.reason !== '' && r.detail !== ''))
})

test('Path 1 skips the buy when the expected fill cannot cover the withdrawal minimum', async t => {
    const f = fixture(t, 20_000_000_000n)
    wrapMock(f.deps.publicClients, 'fetchKucoinCurrencySui', currency => async (symbol: string) => ({
        ...await currency(symbol),
        ...(symbol === 'CETUS' ? { withdrawalMinFee: '23', withdrawalMinSize: '46' } : {}),
    }))
    f.deps.publicClients.fetchKucoinOrderbook = async (symbol?: string) => symbol === 'SUI-USDT'
        ? { asks: [[2.01, 100000]], bids: [[2, 100000]] } : { asks: [[0.04, 80], [0.2, 100000]], bids: [[0.039, 100000]] }
    await assert.rejects(executePath1({ ...first, usd: 2.5, returnSuiToCex: true }, f.deps), /withdrawal_min/)
    assert.equal([...f.orders.values()].length, 0)
})

test('empty thrown errors are named at the source', async () => {
    for (const [case0, case1, case2] of [['bad', 8, /invalid_decimal/], ['1.123', 2, /decimal_precision_exceeded/]] as const) assert.throws(() => raw(case0, case1), case2, 'case: ' + [case0, case1, case2].map(String).join(', '))
})

test('expected buy size ignores asks above the IOC limit', async () => {
    const { expectedBuyBaseRaw, belowWithdrawMinimum } = await import('../src/execution/corridor/path1PartialFill.ts')
    const expected = expectedBuyBaseRaw({ asks: [[0.04, 80], [0.2, 100000]] }, 2.5, 0.05, 9)
    assert.equal(expected, 62_500_000_000n)
    assert.equal(belowWithdrawMinimum(expected, 1n, 23, 46, 9), true)
})
