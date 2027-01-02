import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { exportDashboard } from '../scripts/export-dashboard.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'

test('dashboard merges closed-loop ledgers for every exchange without counting duplicates', async t => {
    const dir = withTempDir('dashboard-loops-', t)
    const at = Date.now()
    const trade = (corridorId: string, tradeId: string, realizedUsd: number, path: 1 | 2 = 1, dryRun = false) =>
        ({ tradeId, corridorId, path, symbol: 'DEEP', usd: 2, dryRun, at, state: 'settled', realizedUsd })
    const bitget = [
        trade('bitget-sui', 'cl1-d31fd1470036d4cff9bb', -0.2144),
        trade('bitget-sui', 'cl2-291f9d5191819a078618', -0.2108, 2),
        trade('bitget-sui', 'dry', 100, 1, true),
    ]
    fs.mkdirSync(join(dir, 'closed-loop'))
    for (const id of ['kucoin-sui', 'gate-sui', 'bybit-sui', 'bitget-sui']) {
        const rows = id === 'bitget-sui' ? bitget : [trade(id, id + '-loop', 0.5)]
        fs.writeFileSync(join(dir, 'closed-loop', id.replace('-sui', '') + '.jsonl'),
            rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    }
    fs.writeFileSync(join(dir, 'bitget-sui-exec.jsonl'), JSON.stringify(bitget[0]) + '\n')

    const out = join(dir, 'status.json')
    const base = await exportDashboard(['--out', out, '--ledger-dir', dir])
    assert.equal(base.operations.corridors.find(c => c.corridorId === 'bitget-sui')?.settledCount, 2)

    const custom = join(dir, 'custom.jsonl')
    fs.writeFileSync(custom, JSON.stringify(trade('bitget-sui', 'custom-loop', 0.1)) + '\n')
    const s = await exportDashboard(['--out', out, '--ledger-dir', dir, '--include-closed-loops',
        '--closed-loop-ledger', custom, '--closed-loop-ledger', loopPolicy('bitget-sui', dir).ledger])
    const b = s.operations.corridors.find(c => c.corridorId === 'bitget-sui')!
    assert.equal(b.settledCount, 3)
    assert.equal(b.totalRealizedUsd, 0)
    assert.equal(s.operations.closedLoopRealizedUsd, 1.1748)
    for (const id of ['kucoin-sui', 'gate-sui', 'bybit-sui']) {
        const c = s.operations.corridors.find(c => c.corridorId === id)!
        assert.equal(c.settledCount, 1, id)
        assert.equal(c.totalRealizedUsd, 0, id)
    }
})

test('unified P&L uses live write order and separates automatic, closed-loop and provisional amounts', async t => {
    const dir = withTempDir('dashboard-pnl-', t), at = Date.UTC(2026, 11, 30, 16)
    t.mock.method(Date, 'now', () => at)
    const args = ['--ledger-dir', dir, '--out', join(dir, 'status.json')]
    const row = (tradeId: string, realizedUsd: number | null, state = 'settled', extra = {}) =>
        JSON.stringify({ tradeId, realizedUsd, state, at, dryRun: false, ...extra }) + '\n'
    const root = join(dir, 'gate-sui-exec.jsonl')
    fs.writeFileSync(root, row('same', 10) + row('same', 2, 'settled', { recordType: 'settlement_correction', at: at - 1 })
        + row('zero', 9) + row('cost', -0.3, 'aborted') + row('refund', 0.1, 'aborted')
        + row('manual', -4, 'manual_reconcile_required') + row('cl1-a', 99, 'settled', { at: at - 1 }) + row('cl2-b', 3))
    fs.writeFileSync(join(dir, 'old1-sui-exec.jsonl'), row('same', 1, 'settled', { corridorId: 'gate-sui' }))
    await exportDashboard([...args, '--watch-snapshot'])
    fs.appendFileSync(root, row('same', null) + row('same', 100, 'failed', { dryRun: true }) + row('zero', 0))
    fs.mkdirSync(join(dir, 'closed-loop'))
    fs.writeFileSync(join(dir, 'closed-loop', 'gate.jsonl'), row('cl1-a', 5) + row('other', 6)
        + row('manual', 1, 'manual_reconcile_required') + row('dry', 100, 'settled', { dryRun: true }))
    for (const flags of [['--watch-snapshot'], []]) {
        const { operations: o, dailySeries } = await exportDashboard([...args, ...flags])
        assert.equal(o.totalRealizedUsd, 2.8)
        assert.equal(o.dailyPnlUsd, 2.8)
        assert.equal(dailySeries.at(-1)?.realizedUsd, 2.8)
        assert.equal(o.corridors.find(c => c.corridorId === 'gate-sui')?.totalRealizedUsd, 1.8)
        assert.equal(o.closedLoopRealizedUsd, 14)
        assert.deepEqual(o.manualReconcile, { count: 2, realizedUsd: -3 })
    }
})
