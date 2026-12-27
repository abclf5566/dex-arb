import assert from 'node:assert/strict'
import test from 'node:test'
import { submitSuiReplenishment, liveWithdrawalTerms, type ReplenishContext } from '../src/execution/kucoin-sui/path2Replenish.ts'
import { raw } from '../src/execution/kucoin-sui/amounts.ts'
import type { ExchangePort } from '../src/core/ports.ts'
import type { ReplenishMarket } from '../src/execution/kucoin-sui/suiReplenishPlan.ts'

// gate-sui Path 2 DEEP Stage 3 (cl2-16cb124e0296956ce104): planned SUI terms before the ~2.5 minute deposit wait.
const planned = { withdrawFeeMist: 89_600_000n, withdrawMinMist: 17_337_030n }
const market: ReplenishMarket = { asks: [['0.57', '1000']], entryAsk: 0.57, takerFeeBps: 15, minFunds: 3, lot: 100_000_000n,
    quoteIncrement: 100_000_000_000_000n, withdrawUnit: 10_000_000n, ...planned }
const owner = '0x' + '1'.repeat(64)
type Native = Record<string, unknown>
const base: Native = { chainId: 'sui', isWithdrawEnabled: true, withdrawalMinFee: '0.0896', withdrawalMinSize: '0.01733703' }

// Isolated port: market buy of the snapped funds fills 7.8 SUI gross with a 0.0078 SUI fee.
function harness(reads: Native[], o: { bought?: string } = {}) {
    let calls = 0
    const orders: string[] = [], withdrawals: string[] = []
    const port = {
        singleAccount: true,
        getOrderByClientOid: async () => null,
        placeOrder: async (x: { funds: string }) => { orders.push(x.funds); return { orderId: 'o1' } },
        getOrder: async () => ({ id: 'o1', symbol: 'SUI-USDT', side: 'buy', type: 'market', isActive: false,
            dealSize: o.bought ?? '7.8', dealFunds: orders[0], funds: orders[0], fee: '0.0078', feeCurrency: 'SUI' }),
        innerTransfer: async () => ({ orderId: 'x' }),
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async (x: { amount: string }) => { withdrawals.push(x.amount); return { withdrawalId: 'w1' } },
    } as unknown as ExchangePort
    const ctx = {
        orders: { k: port, id: 'cl2-16cb124e0296956ce104', usd: 4.5, poll: async (read: () => Promise<unknown>) => read(),
            assertCanCommit: () => {}, markPending: () => {}, record: () => {} },
        k: port, market, owner, overlap: () => false, unwindBps: 200,
        publicClients: { fetchKucoinCurrencySui: async () => reads[Math.min(calls++, reads.length - 1)],
            fetchKucoinOrderbook: async () => ({ asks: [['0.57', '1000']], bids: [['0.569', '1000']] }) },
        move: async () => undefined, balance: async () => 0n,
        start: Date.now(), assertLock: () => {}, poll: async (read: () => Promise<unknown>) => read(), record: () => {},
    } as unknown as ReplenishContext
    return { ctx, orders, withdrawals }
}
const funds = raw('4.49713836', 18)
const netBought = 7_792_200_000n

test('Gate USD-pegged withdrawalMinSize drift 0.01733703 -> 0.01752541 passes Path 2 replenishment', async () => {
    const h = harness([{ ...base, withdrawalMinSize: '0.01752541' }])
    const sent = await submitSuiReplenishment(h.ctx, funds)
    assert.equal(h.withdrawals.length, 1)
    assert.equal(sent.expected, netBought / 10_000_000n * 10_000_000n - planned.withdrawFeeMist)
})

test('small withdrawalMinFee drift within 0.02 SUI and a lower live fee pass; receipt uses the live fee', async () => {
    const up = harness([{ ...base, withdrawalMinFee: '0.0950' }])
    assert.equal((await submitSuiReplenishment(up.ctx, funds)).expected, 7_790_000_000n - 95_000_000n)
    const down = harness([{ ...base, withdrawalMinFee: '0.0800' }])
    assert.equal((await submitSuiReplenishment(down.ctx, funds)).expected, 7_790_000_000n - 80_000_000n)
    // Above 0.2 SUI planned fee the 10% band is wider than 0.02 SUI.
    const wide = { withdrawFeeMist: 500_000_000n, withdrawMinMist: planned.withdrawMinMist } as ReplenishMarket
    assert.equal(liveWithdrawalTerms({ withdrawalMinFee: '0.54', withdrawalMinSize: '0.017' }, wide).liveFeeMist, 540_000_000n)
})

test('fee spike beyond both 10% and 0.02 SUI fails closed with withdrawal_terms_changed before buying', async () => {
    const h = harness([{ ...base, withdrawalMinFee: '0.12' }])
    await assert.rejects(submitSuiReplenishment(h.ctx, funds), /withdrawal_terms_changed/)
    assert.equal(h.orders.length, 0)
    assert.equal(h.withdrawals.length, 0)
})

test('withdrawalMinSize above the replenishment withdrawal amount fails closed', async () => {
    const early = harness([{ ...base, withdrawalMinSize: '9' }])
    await assert.rejects(submitSuiReplenishment(early.ctx, funds), /withdrawal_terms_changed/)
    assert.equal(early.orders.length, 0)
    // Min rises above the bought amount only at the pre-withdrawal re-check: never submitted.
    const late = harness([base, { ...base, withdrawalMinSize: '7.85' }])
    await assert.rejects(submitSuiReplenishment(late.ctx, funds), /withdrawal_terms_changed/)
    assert.equal(late.withdrawals.length, 0)
    // Min between 2x planned and the bought amount is still safe and passes.
    const mid = harness([{ ...base, withdrawalMinSize: '1' }])
    assert.equal((await submitSuiReplenishment(mid.ctx, funds)).withdrawalId, 'w1')
})

test('disabled SUI withdrawal, wrong chain, blank or invalid terms still fail closed', async () => {
    for (const native of [{ ...base, isWithdrawEnabled: false }, { ...base, chainId: 'eth' }]) {
        const h = harness([native])
        await assert.rejects(submitSuiReplenishment(h.ctx, funds), /sui_withdraw_disabled/)
        assert.equal(h.orders.length, 0)
    }
    for (const change of [{ withdrawalMinFee: '' }, { withdrawalMinFee: '  ' }, { withdrawalMinFee: 'abc' },
        { withdrawalMinFee: '-0.01' }, { withdrawalMinSize: '' }, { withdrawalMinSize: 'NaN' }, { withdrawalMinSize: '-1' }]) {
        const h = harness([{ ...base, ...change }])
        await assert.rejects(submitSuiReplenishment(h.ctx, funds), /withdrawal_terms_changed/)
        assert.equal(h.orders.length, 0)
    }
    assert.throws(() => liveWithdrawalTerms(undefined, market, 7_000_000_000n), /withdrawal_terms_changed/)
})
