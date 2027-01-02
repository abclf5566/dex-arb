import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reconcile, type ReconcilePorts } from '../src/ops/reconcile.ts'

const tradeId = 'c3dddabbb68a504161a0b832'
const owner = '0x' + 'a'.repeat(64)
const assetId = '0x' + 'c'.repeat(64) + '::chirp::CHIRP'
const sui = '0x2::sui::SUI'
const arrival = '2'.repeat(44), swap = '3'.repeat(44), deposit = '4'.repeat(44)
const sell = { id: 's1', clientOid: 'sell', symbol: 'SUI-USDT', side: 'sell', isActive: false,
    dealSize: '115.937', dealFunds: '65', fee: '0.065', feeCurrency: 'USDT' }

function setup(t: TestContext, recorded = false, suiPrice = 0.5598) {
    const dir = mkdtempSync(join(tmpdir(), 'chirp-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'kucoin-sui-exec.jsonl')
    const base = { tradeId, path: 1, symbol: 'CHIRP', assetId, corridorId: 'kucoin-sui', dryRun: false, usd: 62.15 }
    const events = [
        { state: 'planned' },
        { state: 'kucoin_order_placed', reference: 'buy' },
        { state: 'kucoin_order_filled', reference: 'b1' },
        { state: 'withdrawal_submitted', reference: 'w1' },
        { state: 'withdrawal_confirmed_onchain' },
        { state: 'sui_swap_submitted' },
        { state: 'sui_swap_confirmed', reference: swap },
        { state: 'sui_deposit_submitted', reference: deposit },
        { state: 'kucoin_deposit_credited', reference: deposit },
        ...(recorded ? [{ state: 'kucoin_sell_submitted', reference: 'sell' }] : []),
        { state: 'manual_reconcile_required', reason: 'execution_failed', detail: '400006' },
    ]
    writeFileSync(file, events.map((e, i) => JSON.stringify({ ...base, ...e, at: 1798600000000 + i }) + '\n').join(''))
    const change = (coinType: string, amount: bigint) => ({ owner, coinType, amount })
    const changes = new Map([
        [arrival, [change(assetId, 100_000_000_000n)]],
        [swap, [change(assetId, -100_000_000_000n), change(sui, 115_937_000_000n)]],
        [deposit, [change(sui, -115_938_000_000n)]],
    ])
    const orders = [{ ...sell, id: 'b1', clientOid: 'buy', symbol: 'CHIRP-USDT', side: 'buy', dealSize: '100', dealFunds: '62.15', fee: '0.06' }]
    const ports: ReconcilePorts = {
        owner,
        asset: async () => ({ currency: 'CHIRP', coinType: assetId, market: 'CHIRP-USDT', decimals: 9 }),
        order: async (market, oid, id) => orders.find(o => o.symbol === market && (id ? o.id === id : o.clientOid === oid)) ?? null,
        withdrawals: async () => ({ items: [{ id: 'w1', status: 'SUCCESS', currency: 'CHIRP', address: owner, walletTxId: arrival, amount: '100' }] }),
        receipt: async d => ({ status: 'SUCCESS', balanceChanges: changes.get(d) ?? [] }),
        deposits: async () => ({ items: [{ currency: 'SUI', walletTxId: deposit, status: 'SUCCESS', amount: '115.937', address: '0x' + 'b'.repeat(64) }] }),
        price: async () => suiPrice,
    }
    const run = (confirm = false, evidence = {}) => reconcile(file, tradeId, () => ports, evidence, confirm)
    return { file, orders, run }
}

test('CHIRP 400006 leaves the SUI deposit open until operator supplies a filled sell', async t => {
    const { file, orders, run } = setup(t)
    const before = readFileSync(file, 'utf8')
    for (const confirm of [false, true]) {
        const r = await run(confirm)
        assert.equal(r.status, confirm ? 'blocked' : 'preview')
        assert.ok('recovery' in r)
        assert.match(r.recovery, /--order SUI:/)
        assert.deepEqual(r.blockers, ['sell_back_pending'])
        assert.equal(r.proposal, null)
        assert.equal(r.estimateUsd, null)
        assert.equal(readFileSync(file, 'utf8'), before)
    }
    orders.push(sell)
    const done = await run(true, { orders: { 'SUI:sell': 's1' } })
    assert.equal(done.status, 'written')
    assert.ok(!('recovery' in done))
    const last = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!)
    assert.equal(last.state, 'settled')
    assert.equal(last.disposition, 'return_to_cex')
    assert.equal(last.realizedUsd, 2.725) // 65 - 62.15 - 0.06 - 0.065, excluding SUI gas
})

test('recorded sells require closed fills with positive size and proceeds and at most dust left', async t => {
    const { orders, run } = setup(t, true)
    for (const [order, extra] of [
        [null, ['order_not_found:sell']],
        [{ ...sell, isActive: true }, ['order_active:sell']],
        [{ ...sell, dealSize: '0', dealFunds: '0' }, []],
        [{ ...sell, dealFunds: '0' }, []],
        [{ ...sell, dealSize: '115.8' }, []],
    ] as const) {
        if (order) orders.push(order)
        const r = await run(true)
        assert.equal(r.status, 'blocked')
        assert.ok('blockers' in r)
        assert.deepEqual(r.blockers, [...extra, 'sell_back_pending'])
        assert.equal(r.estimateUsd, null)
        if (order) orders.pop()
    }
    orders.push({ ...sell, dealSize: '115.9' })
    assert.equal((await run(true, { maxDustUsd: 0.01 })).status, 'blocked')
    const done = await run(true)
    assert.equal(done.status, 'written')
    assert.ok('record' in done)
    assert.equal(done.record.disposition, 'return_to_cex')
    assert.equal(done.record.realizedUsd, 2.725)
})

test('Path 1 blocks settlement above the default exchange SUI dust limit and settles at the limit', async t => {
    const { file, orders, run } = setup(t, true, 0.5)
    const before = readFileSync(file, 'utf8')
    // Of 115.937 SUI credited, 0.101 SUI remains ($0.0505).
    orders.push({ ...sell, dealSize: '115.836' })
    const blocked = await run(true)
    assert.equal(blocked.status, 'blocked')
    assert.ok('blockers' in blocked && blocked.blockers.includes('sell_back_pending'))
    assert.equal(blocked.proposal, null)
    assert.equal(readFileSync(file, 'utf8'), before)

    orders.pop()
    orders.push({ ...sell, dealSize: '115.837' }) // 0.100 SUI remains ($0.05).
    const done = await run(true)
    assert.equal(done.status, 'written')
    assert.equal(JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!).state, 'settled')
})
