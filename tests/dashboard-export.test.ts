import { withTempDir, restoreAfter } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertNoSecrets, buildDashboardStatus, type DashboardInput } from '../src/dashboard/exportStatus.ts'
import type { LedgerRecord } from '../src/core/ledger.ts'
import { exportDashboard, resolveCommit } from '../scripts/export-dashboard.ts'
// 2026-12-27 12:00:00 UTC+8
const NOW = Date.UTC(2026, 11, 27, 4, 0, 0)
const HOUR = 3600000
const row = (x: Partial<LedgerRecord> & { tradeId: string }): LedgerRecord =>
    ({ path: 1, symbol: 'CETUS', usd: 10, dryRun: false, at: NOW, state: 'settled', ...x })
const lines = (rows: LedgerRecord[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n'
function fixture(): DashboardInput {
    const kucoin: LedgerRecord[] = [
        row({ tradeId: 'k1', at: NOW - 3 * HOUR, state: 'planned' }),
        row({ tradeId: 'k1', at: NOW - 2 * HOUR, realizedUsd: 0.5, realizedBps: 50, edgeBps: 80,
            reference: 'CzPqnUJ9bFE6sevYUX1rKexV3K67Rs1HmocaJPBrwufV',
            disposition: 'return_to_cex',
            after: { usdt: '120500000000000000000', sui: '4500000000', kucoinSui: '2000000000000000000', token: '0', target: '0' } }),
        row({ tradeId: 'k2', path: 2, symbol: 'DEEP', at: NOW - 26 * HOUR, realizedUsd: -0.2, realizedBps: -20,
            after: { usdt: '100000000000000000000', sui: '4000000000', token: '0', target: '0' } }),
        row({ tradeId: 'k3', at: NOW - HOUR, state: 'aborted', reason: 'edge_or_slippage' }),
        row({ tradeId: 'dry', at: NOW - HOUR, dryRun: true, realizedUsd: 99 }),
        row({ tradeId: 'k4', at: NOW - 20 * 24 * HOUR, realizedUsd: 0.1, realizedBps: 10 }),
    ]
    const gate: LedgerRecord[] = [
        row({ tradeId: 'g1', at: NOW - 30 * 60000, state: 'manual_reconcile_required',
            reason: 'deposit timeout api_secret=' + 'abc', detail: 'x' }),
        row({ tradeId: 'g2', at: NOW - 4 * HOUR, state: 'failed', realizedUsd: -0.05, realizedBps: -5,
            after: { usdt: '50000000000000000000', sui: '4400000000', kucoinSui: '1000000000000000000', token: '0', target: '0' } }),
    ]
    return {
        now: NOW, commit: 'abc1234', walletAddress: '0x' + '2b'.repeat(32),
        service: { unit: 'dex-arb-watch.service', active: 'active', subState: 'running', uptimeSec: 3600, rssMb: 120.5 },
        ledgers: [{ corridorId: 'kucoin-sui', rows: kucoin }, { corridorId: 'gate-sui', rows: gate }],
    }
}
test('dashboard aggregates ledger snapshot capital, operations, 14-day series and recent trades', () => {
    const s = buildDashboardStatus(fixture())
    assert.deepEqual({ schemaVersion: s.schemaVersion, generatedAtTaipei: s.generatedAtTaipei, commit: s.commit }, { schemaVersion: 1, generatedAtTaipei: '2026-12-27 12:00:00 UTC+8', commit: 'abc1234' })
    assert.deepEqual(s.service, { unit: 'dex-arb-watch.service', active: 'active', subState: 'running', uptimeSec: 3600, rssMb: 120.5 })
    assert.equal(s.capital.balanceSource, 'ledger')
    assert.deepEqual(s.capital.venues, { kucoin: { usdt: 120.5, sui: 2 }, gate: { usdt: 50, sui: 1 } })
    assert.equal(s.capital.wallet.sui, 4.5)
    assert.equal(s.capital.wallet.address, '0x' + '2b'.repeat(32))
    assert.equal(s.capital.suiPriceUsd, null)
    assert.equal(s.capital.totalUsd, null)
    const o = s.operations
    assert.deepEqual([
        o.manualReconcileRequired, o.inFlightCount, o.settledCount, o.failedCount, o.abortedCount, o.totalRealizedUsd, o.dailyPnlUsd, o.winRatePct, o.avgRealizedBps
    ],
    [
        true, 1, 3, 1, 1, 0.4, 0.5, 66.67, 13.33
    ])
    assert.deepEqual(o.corridors.map(c => [c.corridorId, c.manualReconcileRequired, c.inFlightCount, c.settledCount]),
        [['kucoin-sui', false, 0, 3], ['gate-sui', true, 1, 0]])
    assert.equal(s.dailySeries.length, 14)
    for (const [case0, case1] of [[13, '2026-12-27'], [0, '2026-12-14']] as const) assert.equal(s.dailySeries[case0].date, case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.deepEqual(s.dailySeries[13], { date: '2026-12-27', trades: 4, settled: 1, realizedUsd: 0.5, volumeUsd: 40 })
    assert.deepEqual(s.dailySeries[12], { date: '2026-12-26', trades: 1, settled: 1, realizedUsd: -0.2, volumeUsd: 10 })
    assert.equal(s.dailySeries.reduce((n, d) => n + d.trades, 0), 5)
    assert.deepEqual(s.recentTrades.map(t => t.tradeId), ['g1', 'k3', 'k1', 'g2', 'k2', 'k4'])
    const k1 = s.recentTrades.find(t => t.tradeId === 'k1')!
    assert.deepEqual(k1, {
        tradeId: 'k1', corridorId: 'kucoin-sui', path: 1, symbol: 'CETUS', usd: 10, state: 'settled', disposition: 'return_to_cex',
        at: NOW - 2 * HOUR, realizedUsd: 0.5, realizedBps: 50, edgeBps: 80,
        reference: 'CzPqnUJ9bFE6sevYUX1rKexV3K67Rs1HmocaJPBrwufV', reason: null,
    })
    const g1 = s.recentTrades[0]
    assert.equal(g1.corridorId, 'gate-sui')
    assert.ok(g1.reason && !g1.reason.includes('abc') && g1.reason.length <= 80)
    assert.ok(!JSON.stringify(s).includes('"dry"'))
    assert.deepEqual(Object.keys(s).sort(), ['alerts', 'capital', 'commit', 'dailySeries', 'generatedAt', 'generatedAtTaipei',
        'operations', 'recentTrades', 'schemaVersion', 'service'])
})
test('dashboard prefers live balances and caps recent trades at 50 newest first', () => {
    const input = fixture()
    input.live = { suiPriceUsd: 2, walletSui: 10, venues: { kucoin: { usdt: 200, sui: 3 }, gate: { usdt: 60 } } }
    const s = buildDashboardStatus(input)
    assert.equal(s.capital.balanceSource, 'mixed')
    assert.deepEqual(s.capital.venues, { kucoin: { usdt: 200, sui: 3 }, gate: { usdt: 60, sui: 1 } })
    assert.equal(s.capital.wallet.sui, 10)
    assert.equal(s.capital.totalUsd, 200 + 60 + (3 + 1 + 10) * 2)
    input.live = { suiPriceUsd: 2, walletSui: 10, venues: { kucoin: { usdt: 200, sui: 3 }, gate: { usdt: 60, sui: 0 } } }
    assert.equal(buildDashboardStatus(input).capital.balanceSource, 'live')
    const many = Array.from({ length: 60 }, (_, i) => row({ tradeId: 'm' + i, realizedUsd: 0, at: NOW - i * 60000 }))
    const capped = buildDashboardStatus({ now: NOW, ledgers: [{ corridorId: 'kucoin-sui', rows: many }] })
    assert.equal(capped.recentTrades.length, 50)
    for (const [case0, case1] of [[0, 'm0'], [49, 'm49']] as const) assert.equal(capped.recentTrades[case0].tradeId, case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.equal(capped.operations.manualReconcileRequired, false)
})
test('assertNoSecrets blocks secret values and patterns but allows public addresses and digests', () => {
    const safe = JSON.stringify(buildDashboardStatus(fixture()))
    assert.doesNotThrow(() => assertNoSecrets(safe, [], {}))
    const env = { KUCOIN_API_SECRET: 'fixture-secret-value-123' }
    assert.throws(() => assertNoSecrets('{"x":"fixture-secret-value-123"}', [], env), /dashboard_secret_leak_blocked/)
    assert.throws(() => assertNoSecrets('{"x":"extra-secret-abcdef"}', ['extra-secret-abcdef'], {}), /dashboard_secret_leak_blocked/)
    assert.doesNotThrow(() => assertNoSecrets('{"x":"short"}', [], { GATE_API_KEY: 'short' }))
    assert.throws(() => assertNoSecrets('hook-fixture', [], { DISCORD_WEBHOOK_URL: 'hook-fixture' }), /dashboard_secret_leak/)
    const leaks = [
        ...['discord.com', 'discordapp.com'].map(host => 'https://' + host + '/api/webhooks/fixture'),
        'sui' + 'privkey1' + 'q'.repeat(30),
        '-----BEGIN ' + 'PRIVATE KEY-----',
        'gh' + 'o_' + 'A'.repeat(36),
        'sk' + '-' + 'B'.repeat(32),
        'KC-API-' + 'SIGN',
        'API_KEY' + '=abc',
    ]
    for (const leak of leaks) assert.throws(() => assertNoSecrets(JSON.stringify({ leak }), [], {}), /dashboard_secret_leak_blocked/, leak)
    for (const ok of ['0x' + '2b'.repeat(32), '7zwYZmqdzbfq7jgYUjNcq2voTEFm8MjeMrhnGVhHJhrA', 'sk-short'])
        assert.doesNotThrow(() => assertNoSecrets(JSON.stringify({ ok }), [], {}), ok)
})
test('cached dashboard refresh publishes alert-only changes', async t => {
    const dir = withTempDir('alerts-', t), out = join(dir, 'status.json')
    const args = ['--watch-snapshot', '--out', out, '--ledger-dir', dir]
    assert.deepEqual((await exportDashboard(args)).alerts, { redFlag: false, items: [] })
    const alert = { event: 'reconcile_drift', corridorId: 'all', at: Date.now(), diffUsd: 2 }
    writeFileSync(join(dir, 'watchdog-alerts.jsonl'), JSON.stringify(alert) + '\n')
    await exportDashboard(args)
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).alerts, { redFlag: true, items: [alert] })
})
test('export CLI writes status.json atomically from a fixture ledger without live calls', t => {
    const dir = withTempDir('dashboard-', t)
    const input = fixture()
    for (const l of input.ledgers) writeFileSync(join(dir, l.corridorId + '-exec.jsonl'), lines(l.rows))
    const out = join(dir, 'pages', 'status.json')
    const env = { PATH: process.env.PATH ?? '', HOME: dir }
    const run = (...args: string[]) => runLocal(process.execPath, [resolve('scripts/export-dashboard.ts'), ...args], { cwd: dir, env })
    const ok = run('--out', out, '--ledger-dir', dir)
    assert.equal(ok.status, 0, ok.stderr)
    const s = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(s.schemaVersion, 1)
    assert.deepEqual(s.capital.venues.kucoin, { usdt: 120.5, sui: 2 })
    assert.equal(s.operations.manualReconcileRequired, true)
    assert.equal(s.recentTrades.length, 6)
    assert.deepEqual(readdirSync(join(dir, 'pages')), ['status.json'])
    assert.equal(run('--ledger-dir', dir).status, 1)
    assert.equal(run('--out', out, '--bogus').status, 1)
    assert.ok(existsSync(out))
})
test('export CLI refuses to write when the ledger reason leaks an environment secret', t => {
    const dir = withTempDir('dashboard-', t)
    writeFileSync(join(dir, 'kucoin-sui-exec.jsonl'), lines([
        row({ tradeId: 'leak', state: 'failed', reason: 'boom fixture-gh-token-xyz' })]))
    const out = join(dir, 'status.json')
    const result = runLocal(process.execPath, [resolve('scripts/export-dashboard.ts'), '--out', out, '--ledger-dir', dir],
        { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir, GH_TOKEN: 'fixture-gh-token-xyz' } })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dashboard_secret_leak_blocked/)
    assert.ok(!result.stderr.includes('fixture-gh-token-xyz'))
    assert.equal(existsSync(out), false)
})
test('dashboard page is static, dependency free and renders untrusted text safely', () => {
    const html = readFileSync(resolve('dashboard/index.html'), 'utf8')
    for (const caseValue of [/<script[^>]+src=|<link[^>]+stylesheet|https?:\/\/[^"']*cdn/i, /innerHTML|insertAdjacentHTML|document\.write/] as const) assert.doesNotMatch(html, caseValue, 'case: ' + String(caseValue))
    assert.match(html, /fetch\('\.\/status\.json', \{ cache: 'no-cache' \}/)
})
test('export CLI runs through a symlinked release path such as /opt/dex-arb/current', t => {
    const dir = withTempDir('dashboard-', t)
    const input = fixture()
    for (const l of input.ledgers) writeFileSync(join(dir, l.corridorId + '-exec.jsonl'), lines(l.rows))
    const current = join(dir, 'current')
    symlinkSync(resolve('.'), current, 'dir')
    const out = join(dir, 'status.json')
    const result = runLocal(process.execPath, [join(current, 'scripts/export-dashboard.ts'), '--out', out, '--ledger-dir', dir],
        { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir } })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(out), 'symlink entrypoint must write status.json')
    const s = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(s.schemaVersion, 1)
    assert.deepEqual(s.capital.venues.kucoin, { usdt: 120.5, sui: 2 })
    assert.match(s.commit ?? '', /^[0-9a-f]{7,40}$/)
})
test('resolveCommit falls back to a hex release directory name when git is unavailable', t => {
    const dir = withTempDir('dashboard-', t)
    const short = join(dir, 'd3c0eb0')
    const full = join(dir, '0123456789abcdef0123456789abcdef01234567')
    const plain = join(dir, 'current-release')
    for (const d of [short, full, plain]) mkdirSync(d)
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
        restoreAfter(t, [key])
        delete process.env[key]
    }
    assert.equal(resolveCommit(short), 'd3c0eb0')
    assert.equal(resolveCommit(full), '0123456')
    assert.equal(resolveCommit(plain), null)
    assert.equal(resolveCommit(join(dir, 'missing')), null)
    const link = join(dir, 'current')
    symlinkSync(short, link, 'dir')
    assert.equal(resolveCommit(link), 'd3c0eb0')
    assert.match(resolveCommit() ?? '', /^[0-9a-f]{7,40}$/)
})
test('corridor run state is exported and the dashboard shows it', () => {
    const input = fixture()
    const s = buildDashboardStatus({ ...input, states: { 'gate-sui': { state: 'skipped', reason: 'gate_credentials_missing' } } })
    assert.deepEqual(s.operations.corridors.map(c => [c.corridorId, c.state, c.reason]),
        [['kucoin-sui', 'active', null], ['gate-sui', 'skipped', 'gate_credentials_missing']])
    assert.match(readFileSync(resolve('dashboard/index.html'), 'utf8'), /c\.state/)
})
