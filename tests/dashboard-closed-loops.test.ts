import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportDashboard } from '../scripts/export-dashboard.ts'
import { loopPolicy, legacyLoopLedger } from '../src/core/closedLoopCaps.ts'

test('dashboard merges closed-loop ledgers for every exchange without counting duplicates', async t => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'dashboard-loops-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const at = Date.now()
    const trade = (corridorId: string, tradeId: string, realizedUsd: number, path: 1 | 2 = 1, dryRun = false) =>
        ({ tradeId, corridorId, path, symbol: 'DEEP', usd: 2, dryRun, at, state: 'settled', realizedUsd })
    const bitget = [
        trade('bitget-sui', 'cl1-d31fd1470036d4cff9bb', -0.2144),
        trade('bitget-sui', 'cl2-291f9d5191819a078618', -0.2108, 2),
        trade('bitget-sui', 'dry', 100, 1, true),
    ]
    const files = new Map<string, string>()
    fs.mkdirSync(join(dir, 'closed-loop'))
    for (const id of ['kucoin-sui', 'gate-sui', 'bybit-sui', 'bitget-sui']) {
        const rows = id === 'bitget-sui' ? bitget : [trade(id, id + '-loop', 0.5)]
        fs.writeFileSync(join(dir, 'closed-loop', id.replace('-sui', '') + '.jsonl'),
            rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    }
    files.set(legacyLoopLedger('bitget-sui'), [bitget[0], trade('bitget-sui', 'legacy-only', 0.2)]
        .map(r => JSON.stringify(r)).join('\n') + '\n')
    const legacyKucoin: Partial<ReturnType<typeof trade>> = trade('kucoin-sui', 'legacy-kucoin', 0);
    delete legacyKucoin.corridorId;
    files.set(legacyLoopLedger('kucoin-sui'), JSON.stringify(legacyKucoin) + '\n');
    fs.writeFileSync(join(dir, 'bitget-sui-exec.jsonl'), JSON.stringify(bitget[0]) + '\n')
    const original = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', function (...args: Parameters<typeof fs.readFileSync>) {
        const content = typeof args[0] === 'string' ? files.get(args[0]) : undefined
        if (content !== undefined) return args[1] ? content : Buffer.from(content)
        return Reflect.apply(original, fs, args)
    } as typeof fs.readFileSync)
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })

    const out = join(dir, 'status.json')
    const base = await exportDashboard(['--out', out, '--ledger-dir', dir])
    assert.equal(base.operations.corridors.find(c => c.corridorId === 'bitget-sui')?.settledCount, 1)

    const custom = join(dir, 'custom.jsonl')
    fs.writeFileSync(custom, JSON.stringify(trade('bitget-sui', 'custom-loop', 0.1)) + '\n')
    const s = await exportDashboard(['--out', out, '--ledger-dir', dir, '--include-closed-loops',
        '--closed-loop-ledger', custom, '--closed-loop-ledger', loopPolicy('bitget-sui').ledger])
    const b = s.operations.corridors.find(c => c.corridorId === 'bitget-sui')!
    assert.equal(b.settledCount, 4)
    assert.ok(Math.abs(b.totalRealizedUsd - (-0.2144 - 0.2108 + 0.1 + 0.2)) < 1e-6)
    assert.equal(s.operations.corridors.find(c => c.corridorId === 'kucoin-sui')?.settledCount, 2);
    for (const id of ['gate-sui', 'bybit-sui']) {
        const c = s.operations.corridors.find(c => c.corridorId === id)!
        assert.equal(c.settledCount, 1, id)
        assert.equal(c.totalRealizedUsd, 0.5, id)
    }
    assert.match(fs.readFileSync(new URL('../scripts/publish-dashboard.sh', import.meta.url), 'utf8'), /--include-closed-loops/)
})
