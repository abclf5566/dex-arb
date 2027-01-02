import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withTempDir } from './tempDir.ts'
import { catalog, corridors, primary } from '../src/core/corridors.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'
import {
    checkReconcileDrift, checkUncreditedDeposits, notifyDiscord, readWatchdogAlerts,
    recordAssetSnapshot, startAssetWatchdog, type WatchdogAlert
} from '../src/ops/assetWatchdog.ts'
import { ledgerWritePaths } from '../scripts/maintenance-gates.ts'
import { scanTextForSecrets } from '../scripts/verify-hard-gates.ts'

const now = Date.UTC(2027, 0, 1, 15, 55), day = 86_400_000
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
const snapshotFile = 'asset-snapshots.jsonl', alertFile = 'watchdog-alerts.jsonl'
const env = { DISCORD_WEBHOOK_URL: 'https://example.invalid/test-hook' }
function discord() {
    const posts: RequestInit[] = [], cooldowns = new Map<string, number>()
    const fetchImpl: typeof fetch = async (_, init) => { posts.push(init!); return new Response() }
    const notify = (a: WatchdogAlert) => notifyDiscord(a, { fetchImpl, cooldowns, env, now: () => a.at })
    return { posts, notify, fetchImpl }
}
function balances(dir: string, at: number, patch = {}) {
    mkdirSync(join(dir, '.dashboard'), { recursive: true })
    for (const { id, wallet } of corridors) {
        const second = id === 'mexc-sui'
        writeFileSync(join(dir, '.dashboard', id + '.json'), JSON.stringify({
            at, id, version: 1, ready: true, durationMs: 1, scanned: 10,
            funds: { at, owner: 'owner-' + wallet, usdt: 10, walletSui: second ? 3 : 2 },
            sui: { at, value: 1 }, price: second ? { at, value: 2.123456 } : { at: at - 5, value: 3 },
            ...(id === primary.id && patch),
        }))
    }
}
test('five minute ticks count each owner and open transfer once and use the newest SUI price everywhere', t => {
    const dir = withTempDir('assets-', t), file = join(dir, snapshotFile)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const trade = { at: now, tradeId: 'open', state: 'withdrawal_submitted', usd: 7, dryRun: false }
    writeFileSync(join(dir, primary.id + '-exec.jsonl'), jsonl(trade, { ...trade, state: 'withdrawal_confirmed_onchain' },
        { ...trade, tradeId: 'deposit', state: 'deposit_transfer_pending' },
        { ...trade, tradeId: 'closed' }, { ...trade, tradeId: 'closed', state: 'aborted' },
        { ...trade, tradeId: 'sim', dryRun: true }))
    let at = now - 300_000
    const stop = startAssetWatchdog(dir, () => at)
    at = now
    balances(dir, at)
    t.mock.timers.tick(299_999)
    assert.equal(existsSync(file), false)
    t.mock.timers.tick(1)
    const result = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(result, {
        at, suiPriceUsd: 2.123456, venues: Object.fromEntries(corridors.map(c => [c.exchange, { usdt: 10, sui: 1 }])),
        wallets: [{ address: 'owner-sui-test-01', sui: 2 }, { address: 'owner-sui-mexc-01', sui: 3 }],
        inTransitUsd: 14, totalUsd: 85.2346,
    })
    assert.equal(statSync(file).mode & 0o777, 0o600)
    at += 300_000
    balances(dir, at)
    t.mock.timers.tick(300_000)
    stop()
    t.mock.timers.tick(300_000)
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2)
})
test('a 25-minute trade uses the last balances, newest shared wallet and fresh price plus in-flight assets', t => {
    const dir = withTempDir('busy-', t), at = now - 1_500_000
    balances(dir, now, {
        deferredByTrade: true, fundsEstimated: true, price: undefined,
        funds: { at, owner: 'owner-' + primary.wallet, walletSui: 100, usdt: 11 }, sui: { at, value: 2 },
    })
    writeFileSync(join(dir, primary.id + '-exec.jsonl'), jsonl({
        at, tradeId: 'busy', state: 'withdrawal_submitted', usd: 7, dryRun: false,
    }))
    const row = recordAssetSnapshot(dir, now)
    assert.ok(row)
    assert.equal(row.estimated, true)
    assert.deepEqual(row.estimatedCorridors, [primary.id])
    assert.deepEqual(row.venues[primary.exchange], { usdt: 11, sui: 2 })
    assert.equal(row.inTransitUsd, 7)
    assert.equal(row.totalUsd, 81.358)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, snapshotFile), 'utf8')), row)
})

test('a busy corridor uses its 25-minute-old price and balances plus the in-flight transfer', t => {
    const dir = withTempDir('busy-price-', t), at = now - 1_500_000
    balances(dir, now, {
        deferredByTrade: true, fundsEstimated: true, price: { at, value: 2 },
        funds: { at, owner: 'owner-' + primary.wallet, walletSui: 3, usdt: 11 }, sui: { at, value: 2 },
    })
    writeFileSync(join(dir, primary.id + '-exec.jsonl'), jsonl({
        at, tradeId: 'busy', state: 'withdrawal_submitted', usd: 7, dryRun: false,
    }))
    const row = recordAssetSnapshot(dir, now, [primary])
    assert.ok(row)
    assert.equal(row.estimated, true)
    assert.deepEqual(row.estimatedCorridors, [primary.id])
    assert.equal(row.suiPriceUsd, 2)
    assert.equal(row.inTransitUsd, 7)
    assert.equal(row.totalUsd, 28)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, snapshotFile), 'utf8')), row)
})

test('a busy corridor without any price skips the snapshot and journals price_missing once', t => {
    const dir = withTempDir('busy-missing-', t), lines: string[] = []
    balances(dir, now, { deferredByTrade: true, price: undefined })
    const log = t.mock.method(process.stdout, 'write', (line: string) => { lines.push(line); return true })
    try {
        assert.equal(recordAssetSnapshot(dir, now, [primary]), null)
    } finally { log.mock.restore() }
    assert.deepEqual(lines, [jsonl({ event: 'asset_snapshot_skipped', reason: 'price_missing', corridor: primary.id, ageMs: null })])
    assert.equal(existsSync(join(dir, snapshotFile)), false)
})

test('each skipped tick journals a single reason, including repeated failures and append exceptions', t => {
    const dir = withTempDir('journal-', t), lines: string[] = []
    t.mock.timers.enable({ apis: ['setInterval'] })
    const log = t.mock.method(process.stdout, 'write', (line: string) => { lines.push(line); return true })
    const stop = startAssetWatchdog(dir, () => now)
    function tick(reason: string, ageMs: number | null = null, corridor = primary.id) {
        t.mock.timers.tick(300_000)
        assert.equal(lines.length, 1)
        const line = lines.pop()!
        assert.match(line, /^[^\n]+\n$/)
        assert.deepEqual(JSON.parse(line), { event: 'asset_snapshot_skipped', reason, corridor, ageMs })
    }
    try {
        tick('dashboard_missing', null, corridors[0].id)
        tick('dashboard_missing', null, corridors[0].id)
        balances(dir, now, { at: now - 120_001, deferredByTrade: true })
        tick('snapshot_stale', 120_001)
        balances(dir, now, { funds: { at: now - 130_000, usdt: 1, walletSui: 1 }, fundsEstimated: true })
        tick('funds_stale', 130_000)
        balances(dir, now, { ready: false })
        tick('not_ready')
        balances(dir, now, { funds: undefined, deferredByTrade: true })
        tick('funds_missing')
        balances(dir, now, { sui: undefined })
        tick('sui_missing')
        writeFileSync(join(dir, '.dashboard', primary.id + '.json'), '{')
        tick('dashboard_unreadable')
        balances(dir, now)
        for (const { id } of corridors) {
            const file = join(dir, '.dashboard', id + '.json')
            const row = JSON.parse(readFileSync(file, 'utf8'))
            row.price.at = now - 123_000
            writeFileSync(file, JSON.stringify(row))
        }
        tick('price_missing', 123_000, 'all')
        balances(dir, now)
        const trades = join(dir, primary.id + '-exec.jsonl')
        writeFileSync(trades, '{')
        tick('exception')
        writeFileSync(trades, '')
        symlinkSync(join(dir, 'target'), join(dir, snapshotFile))
        tick('exception', null, 'all')
    } finally {
        stop()
        log.mock.restore()
    }
})

test('estimated snapshots cannot be either endpoint of a drift check', t => {
    const dir = withTempDir('estimated-', t), file = join(dir, snapshotFile)
    const base = { at: now - 1000, totalUsd: 100 }
    const estimate = { at: now - 2000, totalUsd: 50, estimated: true }
    writeFileSync(file, jsonl(estimate, base, { ...estimate, at: now }))
    assert.equal(checkReconcileDrift(dir, now).status, 'insufficient_snapshots')
    writeFileSync(file, jsonl(estimate, base, { ...base, at: now - 1 }, { ...estimate, at: now }))
    const result = checkReconcileDrift(dir, now)
    assert.equal(result.status, 'ok')
    assert.equal(result.fromAt, base.at)
    assert.equal(result.toAt, now - 1)
    assert.equal(existsSync(join(dir, alertFile)), false)
})

test('Taipei midnight defers drift until a complete sample, then checks once that day', t => {
    const dir = withTempDir('midnight-', t)
    t.mock.timers.enable({ apis: ['setInterval'] })
    t.mock.method(globalThis, 'fetch', async () => new Response())
    let at = now
    balances(dir, at)
    recordAssetSnapshot(dir, at)
    const stop = startAssetWatchdog(dir, () => at)
    at += 300_000
    t.mock.timers.tick(300_000)
    assert.equal(existsSync(join(dir, alertFile)), false)
    for (const value of [20, 40]) {
        at += 300_000
        balances(dir, at, { sui: { at, value } })
        t.mock.timers.tick(300_000)
    }
    stop()
    const { items } = readWatchdogAlerts(dir, at)
    assert.equal(items.length, 1)
    assert.equal(items[0].event, 'reconcile_drift')
    assert.equal(items[0].at, now + 600_000)
})
test('missing, failed, invalid and stale samples skip snapshots and writes cannot follow symlinks', t => {
    const dir = withTempDir('stale-', t)
    assert.equal(recordAssetSnapshot(dir, now), null)
    for (const patch of [{ ready: false }, { funds: undefined }, { sui: { at: now, value: -1 } }, { at: now - 120_001 }]) {
        balances(dir, now, patch)
        assert.equal(recordAssetSnapshot(dir, now), null)
    }
    const file = join(dir, snapshotFile), target = join(dir, 'target')
    assert.equal(existsSync(file), false)
    balances(dir, now)
    symlinkSync(target, file)
    assert.throws(() => recordAssetSnapshot(dir, now))
    assert.equal(existsSync(target), false)
})
test('daily drift uses cumulative automatic and closed-loop realized changes at both boundaries', t => {
    const dir = withTempDir('drift-', t), file = join(dir, snapshotFile)
    const { posts, notify } = discord()
    const base = { at: now - day, totalUsd: 100 }
    const trade = { state: 'settled', tradeId: 'a', at: base.at, realizedUsd: 3 }
    writeFileSync(file, 'invalid\n' + jsonl(base, { at: now, totalUsd: null }))
    assert.deepEqual(checkReconcileDrift(dir, now), { status: 'insufficient_snapshots' })
    writeFileSync(join(dir, 'gate-sui-exec.jsonl'), jsonl(trade, { ...trade, at: now, realizedUsd: 4 },
        { ...trade, tradeId: 'manual', state: 'manual_reconcile_required', at: now, realizedUsd: -10 },
        { ...trade, tradeId: 'future', at: now + 1 }))
    mkdirSync(join(dir, 'closed-loop'))
    writeFileSync(join(dir, 'closed-loop', 'gate.jsonl'), jsonl({ ...trade, tradeId: 'cl2-b', at: now, realizedUsd: 0.5 }))
    const history = [{ at: base.at - 1, totalUsd: 0 }, base, { at: now - 1000, totalUsd: 99 }]
    writeFileSync(file, jsonl(...history, { at: now, totalUsd: 102.5 }))
    const details = { fromAt: base.at, toAt: now, pnlDeltaUsd: 1.5 }
    assert.deepEqual(checkReconcileDrift(dir, now, { notify }), { status: 'ok', ...details, assetDeltaUsd: 2.5, diffUsd: 1 })
    writeFileSync(file, jsonl(...history, { at: now, totalUsd: 98 }))
    assert.equal(checkReconcileDrift(dir, now, { dryRun: true, notify }).status, 'drift')
    assert.equal(existsSync(join(dir, alertFile)), false)
    assert.equal(checkReconcileDrift(dir, now, { notify }).status, 'drift')
    const alerts = readWatchdogAlerts(dir, now)
    assert.deepEqual(alerts.items, [{ event: 'reconcile_drift', at: now, corridorId: 'all', ...details,
        assetDeltaUsd: -2, diffUsd: -3.5, amount: '-3.5' }])
    assert.equal(buildDashboardStatus({ ledgers: [], alerts }).alerts.redFlag, true)
    assert.equal(readWatchdogAlerts(dir, now + day + 1).redFlag, false)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].method, 'POST')
    assert.match(JSON.parse(String(posts[0].body)).content, /reconcile_drift.*all.*-3\.5/)
})
test('per-venue timeout is strict, rejects invalid settings and deduplicates by trade and digest beyond the last 50', t => {
    const dir = withTempDir('credit-', t), file = join(dir, primary.id + '-exec.jsonl')
    const { posts, notify } = discord()
    assert.deepEqual(Object.fromEntries(corridors.map(c => [c.exchange, c.depositCreditTimeoutMin])),
        { kucoin: 30, bybit: 10, mexc: 10, gate: 15, bitget: 15 })
    writeFileSync(join(dir, primary.id + '.json'), JSON.stringify({ ...primary, depositCreditTimeoutMin: 0 }))
    assert.throws(() => catalog(dir), /invalid_corridor/)
    const row = { at: now - 1_800_000, tradeId: 'pending', state: 'sui_deposit_submitted', reference: 'tx', usd: 3,
        knownMovements: { depositAddress: 'dest', depositAmount: '4.12' } }
    writeFileSync(file, jsonl(row))
    assert.deepEqual(checkUncreditedDeposits(dir, now, { notify }), [])
    const expected = { event: 'deposit_uncredited', at: now + 1, corridorId: primary.id, tradeId: row.tradeId,
        address: 'dest', txDigest: 'tx', amount: '4.12' }
    assert.deepEqual(checkUncreditedDeposits(dir, now + 1, { dryRun: true, notify }), [expected])
    assert.equal(existsSync(join(dir, alertFile)), false)
    assert.deepEqual(checkUncreditedDeposits(dir, now + 1, { notify }), [expected])
    assert.deepEqual(readWatchdogAlerts(dir, now + 1), { redFlag: true, items: [expected] })
    assert.equal(posts.length, 1)
    assert.equal(posts[0].method, 'POST')
    assert.ok(posts[0].signal instanceof AbortSignal)
    assert.match(JSON.parse(String(posts[0].body)).content, /deposit_uncredited.*kucoin-sui.*tx.*4\.12/)
    writeFileSync(join(dir, alertFile), jsonl(...Array(50).fill({ ...expected, tradeId: 'other' })), { flag: 'a' })
    assert.equal(readWatchdogAlerts(dir, now + 2).items.length, 50)
    assert.deepEqual(checkUncreditedDeposits(dir, now + 2, { notify }), [])
    writeFileSync(file, jsonl({ ...row, state: 'deposit_transfer_pending', reference: 'tx2', knownMovements: { recipient: 'new' } }))
    assert.deepEqual(checkUncreditedDeposits(dir, now + 2, { notify }),
        [{ ...expected, at: now + 2, txDigest: 'tx2', address: 'new', amount: '3' }])
    assert.equal(posts.length, 2)
})
test('Discord skips unset hooks, cools down each key and redacts both HTTP failures and thrown errors', async t => {
    const { posts, notify, fetchImpl } = discord()
    const logs: string[] = []
    t.mock.method(process.stderr, 'write', (s: string) => { logs.push(s); return true })
    try {
        const a: WatchdogAlert = { event: 'deposit_uncredited', corridorId: primary.id, txDigest: 'd', at: 0, amount: '1' }
        notifyDiscord(a, { env: {}, fetchImpl })
        assert.equal(posts.length, 0)
        notify(a)
        notify({ ...a, at: 1_799_999 })
        assert.equal(posts.length, 1)
        notify({ ...a, corridorId: 'gate-sui' })
        notify({ ...a, at: 1_800_000 })
        assert.equal(posts.length, 3)
        assert.equal(logs.length, 0)
        notifyDiscord(a, { env, cooldowns: new Map(), fetchImpl: () => { throw Error(env.DISCORD_WEBHOOK_URL) } })
        notifyDiscord(a, { env, cooldowns: new Map(), fetchImpl: async () => new Response(null, { status: 500 }) })
        await new Promise(resolve => setImmediate(resolve))
    } finally {
        t.mock.restoreAll()
    }
    assert.equal(logs.length, 2)
    for (const log of logs) {
        assert.ok(!log.includes(env.DISCORD_WEBHOOK_URL))
        assert.deepEqual(JSON.parse(log), { event: 'discord_webhook_failed' })
    }
})
test('ledger gate checks production literals and flags and secret gate covers both Discord hosts', () => {
    for (const path of ['~/x.jsonl', '/tmp/x.jsonl', '/var/tmp/x.jsonl', '$HOME/x.jsonl', 'ledger/../x.jsonl', 'outside/y']) {
        assert.equal(ledgerWritePaths({ 'scripts/run.sh': 'node watch --ledger=' + path }).length, 1)
        assert.equal(ledgerWritePaths({ 'config/x.json': JSON.stringify({ ledgerPath: path }) }).length, 1)
    }
    for (const caseValue of ["appendTransition(row, '/tmp/a.jsonl')", "const defaultLedger = 'shared/ledger/a.jsonl'"] as const) assert.equal(ledgerWritePaths({ 'src/x.ts': caseValue }).length, 1, 'case: ' + String(caseValue))
    assert.equal(ledgerWritePaths({ 'deploy/x.service': 'ExecStart=node watch --ledger /tmp/out' }).length, 1)
    assert.deepEqual(ledgerWritePaths({ 'tests/a.ts': '--ledger ~/bad', 'deploy/x': '--ledger shared/ledger/a.jsonl' }), [])
    assert.deepEqual(ledgerWritePaths({
        'scripts/parser.ts': "if (arg.startsWith('--ledger=')) return arg.slice('--ledger='.length)" }), [])
    for (const host of ['discord.com', 'discordapp.com']) {
        const url = 'https://' + host + '/api/webhooks/fixture'
        assert.deepEqual(scanTextForSecrets(url, 'test'), [{ file: 'test', line: 1, rule: 'discord-webhook' }])
    }
})
