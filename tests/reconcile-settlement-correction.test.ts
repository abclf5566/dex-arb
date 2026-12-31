import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { main } from '../scripts/reconcile.ts'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lintLedger } from '../scripts/maintenance-gates.ts'
import { loadRecords, riskStats, type LedgerRecord } from '../src/core/ledger.ts'
import type { Order } from '../src/core/ports.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'
import { readDashboardLedger } from '../src/dashboard/ledgerCache.ts'
import type { ReconcilePorts } from '../src/ops/reconcile.ts'
import { correctSettledTrade } from '../src/ops/reconcileCorrection.ts'

const tradeId = 'c3dddabbb68a504161a0b832', oid = tradeId + '-sell', corridorId = 'kucoin-sui'
const assetId = '0x' + 'c'.repeat(64) + '::chirp::CHIRP'
const previous = 2.690189664041995
const sell = { id: '6b35a2a983188b00074966ce', clientOid: oid, symbol: 'SUI-USDT', side: 'sell', isActive: false,
    dealSize: '115.9', size: '115.9', dealFunds: '65.07785', fee: '0.06507785', feeCurrency: 'USDT' }
const buy = { id: 'b1', clientOid: 'buy', symbol: 'CHIRP-USDT', side: 'buy', isActive: false,
    dealSize: '100', dealFunds: '62.148769161038961039', fee: '0.062148769161038961', feeCurrency: 'USDT' }
const input = { orders: { ['SUI:' + oid]: sell.id }, reason: '  verified sale  ' }
const checkPnl = (n: number | null | undefined) => assert.ok(typeof n === 'number' && Math.abs(n - 2.8018542198) < 1e-10)

function setup(t: TestContext, overrides: Partial<LedgerRecord> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'settlement-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'kucoin-sui-exec.jsonl')
    const base = { tradeId, path: overrides.path ?? 1, symbol: 'CHIRP', assetId, corridorId, dryRun: false, usd: 62.15 }
    const events = [
        { state: 'planned' }, { state: 'kucoin_order_placed', reference: 'buy' }, { state: 'kucoin_order_filled', reference: 'b1' },
        { state: 'kucoin_sell_submitted', reference: 'unexecuted' },
        { state: 'settled', realizedUsd: previous, knownMovements: { cexSui: '115.9373' }, reference: 'deposit', ...overrides },
    ]
    const start = Date.now() - 10
    writeFileSync(file, events.map((r, i) => JSON.stringify({ ...base, ...r, at: start + i }) + '\n').join(''))
    const orders = new Map<string, Order>([[oid, { ...sell }], ['buy', buy]])
    const ports: ReconcilePorts = {
        owner: '0x' + 'a'.repeat(64),
        asset: async () => ({ currency: 'CHIRP', market: buy.symbol, coinType: assetId, decimals: 9 }),
        order: async (market, client, id) => {
            if (client === 'buy') assert.deepEqual([market, id], [buy.symbol, buy.id])
            else assert.deepEqual([market, client, id], [sell.symbol, oid, sell.id])
            return orders.get(client) ?? null
        },
        deposits: async () => ({ items: [] }), withdrawals: async () => ({ items: [] }), receipt: async () => null,
        price: async () => assert.fail('dust must not be priced'),
    }
    const run = (confirm = false) => correctSettledTrade(file, tradeId, () => ports, input, confirm)
    return { file, dir, run, orders, ports }
}

test('CHIRP settlement correction appends once and replaces the prior P&L in risk and dashboard readers', async t => {
    const { file, dir, run } = setup(t)
    const before = readFileSync(file)
    assert.equal(readDashboardLedger(dir, file)[0].realizedUsd, previous)
    const preview = await run()
    assert.equal(preview.status, 'preview')
    checkPnl(preview.proposal.realizedUsd)
    assert.equal(preview.proposal.remainingSize, '0.0373')
    assert.deepEqual(readFileSync(file), before)

    const result = await run(true)
    assert.equal(result.status, 'written')
    const after = readFileSync(file)
    assert.deepEqual(after.subarray(0, before.length), before)
    assert.equal(after.subarray(before.length).toString(), JSON.stringify(result.record) + '\n')
    assert.deepEqual(lintLedger(after.toString(), corridorId), [])
    const rows = loadRecords(file), last = rows.at(-1)!
    assert.equal(last.recordType, 'settlement_correction')
    assert.equal(last.correctionReason, 'verified sale')
    assert.deepEqual(last.supersedes, { at: rows[4].at, realizedUsd: previous, state: 'settled', reference: 'deposit' })
    assert.deepEqual(last.knownMovements, {
        usdtDelta: '2.8018542198', netSellUsdt: '65.01277215', soldSui: '115.9', unsoldSuiDust: '0.0373',
        sellOrderId: sell.id, previousRealizedUsd: String(previous),
    })
    checkPnl(riskStats(rows, last.at).dailyPnl)
    const cached = readDashboardLedger(dir, file)
    assert.equal(cached.length, 1)
    checkPnl(cached[0].realizedUsd)
    const dashboard = buildDashboardStatus({ now: last.at, ledgers: [{ corridorId, rows }] })
    assert.equal(dashboard.operations.settledCount, 1)
    assert.equal(dashboard.operations.totalRealizedUsd, 2.801854)
    assert.equal(dashboard.recentTrades.length, 1)
    checkPnl(dashboard.recentTrades[0].realizedUsd)
    const duplicate = await run(true)
    assert.equal(duplicate.status, 'blocked')
    assert.deepEqual(duplicate.blockers, ['duplicate_settlement_correction:' + sell.id])
    assert.deepEqual(readFileSync(file), after)
})

test('invalid SUI sell evidence blocks confirmation without writing', async t => {
    const { file, run, orders } = setup(t)
    const before = readFileSync(file)
    for (const [change, blocker] of [
        [{ dealSize: '0' }, 'order_unfilled:' + oid], [{ dealSize: '115' }, 'order_partially_filled:' + oid],
        [{ isActive: true }, 'order_active:' + oid], [{ clientOid: 'other' }, 'order_mismatch:' + oid],
        [{ feeCurrency: 'OTHER' }, 'unsupported_fee:OTHER'],
    ] as const) {
        orders.set(oid, { ...sell, ...change })
        const result = await run(true)
        assert.equal(result.status, 'blocked')
        assert.equal(result.proposal, null)
        assert.deepEqual(result.blockers, [blocker])
    }
    orders.delete(oid)
    assert.deepEqual((await run()).blockers, ['order_not_found:' + oid])
    assert.deepEqual(readFileSync(file), before)
})

test('only a settled Path 1 trade can be corrected', async t => {
    await assert.rejects(setup(t, { state: 'manual_reconcile_required' }).run(true), /correction_requires_settled/)
    await assert.rejects(setup(t, { path: 2 }).run(true), /correction_requires_path1/)
})

test('SUI fees reduce dust only and raw SUI provides fallback inventory', async t => {
    const { run, orders } = setup(t, { knownMovements: {}, suiDeltaRaw: '115937300000' })
    orders.set(oid, { ...sell, fee: '0.01', feeCurrency: 'SUI' })
    const result = await run()
    assert.equal(result.status, 'preview')
    assert.equal(result.proposal.remainingSize, '0.0273')
    assert.equal(result.proposal.knownMovements?.usdtDelta, '2.8669320698')
})

test('a concurrent ledger append prevents correction and releases the lock', async t => {
    const { file, ports, run } = setup(t)
    const row = loadRecords(file).at(-1)!
    await assert.rejects(correctSettledTrade(file, tradeId, () => {
        appendFileSync(file, JSON.stringify(row) + '\n')
        return ports
    }, input, true), /ledger_changed/)
    assert.equal(loadRecords(file).length, 6)
    assert.equal((await run(true)).status, 'written')
})

test('CLI keeps manual reconciliation isolated and rejects conflicting correction options', async () => {
    const file = 'ledger/kucoin-sui-exec.jsonl'
    for (const [args, expected] of [
        [['--trade-id', tradeId, '--manual-realized-usd', '1', '--note', 'manual'], /production_ledger_forbidden/],
        [['--correct-settled', tradeId, '--note', 'manual'], /invalid_correction_arguments/],
    ] as const) {
        await assert.rejects(main(['--ledger', file, ...args]), expected)
    }
})
