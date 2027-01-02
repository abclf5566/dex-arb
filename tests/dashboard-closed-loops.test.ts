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
    assert.equal(base.operations.corridors.find(c => c.corridorId === 'bitget-sui')?.settledCount, 1)

    const custom = join(dir, 'custom.jsonl')
    fs.writeFileSync(custom, JSON.stringify(trade('bitget-sui', 'custom-loop', 0.1)) + '\n')
    const s = await exportDashboard(['--out', out, '--ledger-dir', dir, '--include-closed-loops',
        '--closed-loop-ledger', custom, '--closed-loop-ledger', loopPolicy('bitget-sui', dir).ledger])
    const b = s.operations.corridors.find(c => c.corridorId === 'bitget-sui')!
    assert.equal(b.settledCount, 3)
    assert.ok(Math.abs(b.totalRealizedUsd - (-0.2144 - 0.2108 + 0.1)) < 1e-6)
    for (const id of ['kucoin-sui', 'gate-sui', 'bybit-sui']) {
        const c = s.operations.corridors.find(c => c.corridorId === id)!
        assert.equal(c.settledCount, 1, id)
        assert.equal(c.totalRealizedUsd, 0.5, id)
    }
})
