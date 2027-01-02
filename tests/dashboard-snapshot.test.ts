import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import { spawn } from 'node:child_process'
import fs, { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { corridors } from '../src/core/corridors.ts'
import { credentialNames } from '../src/cex/registry.ts'
import { readSnapshots, watchSnapshot } from '../src/dashboard/watchSnapshot.ts'
import { readDashboardLedger } from '../src/dashboard/ledgerCache.ts'
import { exportDashboard } from '../scripts/export-dashboard.ts'

const [one, two] = corridors
const tick = (started: number) => ({
    started, ready: true, durationMs: 987, scanned: 11, idle: true, trades: 0, price: 2,
    funds: { balance: 4_000_000_000n, accounts: [
        { type: 'trade' as const, currency: 'USDT', available: '80', balance: '85' },
        { type: 'main' as const, currency: 'USDT', available: '5' },
    ] },
})
const account = { type: 'trade' as const, currency: 'SUI', available: '1', balance: '3' }

test('watch reuses scan totals including locked funds, rate-limits SUI, and refreshes after trades', async t => {
    const dir = withTempDir('dashboard-snap-', t)
    let now = Date.now(), calls = 0, warnings = 0
    const write = watchSnapshot(dir, one, { getAccounts: async currency => {
        calls++
        assert.equal(currency, 'SUI')
        return [account]
    } }, () => warnings++, () => now)
    const read = () => readSnapshots(dir, [one], now)
    await write({ ...tick(now), idle: false })
    await write({ ...tick(now), ready: false })
    assert.equal(calls, 0)
    assert.equal(read().watch.complete, false)
    await write(tick(now))
    assert.equal(calls, 1)
    assert.equal(read().watch.complete, true)
    assert.deepEqual(read().live, { walletSui: 4, suiPriceUsd: 2, venues: { [one.exchange]: { usdt: 90, sui: 3 } } })
    now += 299999
    await write(tick(now))
    assert.equal(calls, 1)
    now++
    await write(tick(now))
    assert.equal(calls, 2)
    await write({ ...tick(now), trades: 1, funds: undefined })
    assert.deepEqual(read().watch.missing, [])
    await write({ ...tick(now), trades: 1 })
    assert.equal(calls, 3)
    assert.equal(warnings, 0)
    assert.equal(read().watch.complete, true)
    now += 120001
    assert.equal(read().watch.complete, false)
    assert.deepEqual(read().live.venues, {})
})

test('late SUI replies never overwrite a newer trade and sampling errors back off without aborting watch', async t => {
    const dir = withTempDir('dashboard-snap-', t)
    let now = Date.now(), calls = 0, warnings = 0
    let finish!: (rows: typeof account[]) => void
    const pending = new Promise<typeof account[]>(resolve => { finish = resolve })
    const write = watchSnapshot(dir, one, { getAccounts: async () => {
        if (++calls === 1) return pending
        throw Error('unavailable')
    } }, () => warnings++, () => now)
    const first = write(tick(now))
    await write({ ...tick(now), trades: 1 })
    assert.equal(calls, 1)
    finish([account])
    await first
    assert.equal(readSnapshots(dir, [one], now).watch.complete, false)
    await write({ ...tick(now), trades: 1 })
    for (const [table0, table1] of [[2, 1], [3, 2]] as const) {
        await write({ ...tick(now), trades: 1 })
        assert.equal(calls, table0, 'case: ' + [table0, table1].map(String).join(', '))
        assert.equal(warnings, table1, 'case: ' + [table0, table1].map(String).join(', '))
        now += 60001
    }
    const blocked = join(dir, 'not-directory')
    writeFileSync(blocked, 'fixture')
    await watchSnapshot(blocked, one, { getAccounts: async () => [] }, () => warnings++, () => now)({ ...tick(now), idle: false })
    assert.equal(warnings, 3)
})

test('only recent numeric samples with matching ids are accepted and the shared wallet counts once', async t => {
    const dir = withTempDir('dashboard-snap-', t), now = Date.now()
    const data = { version: 1, at: now, ready: true, scanned: 4, durationMs: 9000, internal: 'not-public',
        funds: { at: now, walletSui: 5, usdt: 7 }, price: { at: now, value: 4 }, sui: { at: now, value: 3 } }
    const save = (obj: object) => writeFileSync(join(dir, '.dashboard', two.id + '.json'), JSON.stringify(obj))
    mkdirSync(join(dir, '.dashboard'))
    writeFileSync(join(dir, '.dashboard', one.id + '.json'), JSON.stringify({ ...data, id: one.id }))
    const read = () => readSnapshots(dir, [one, two], now)
    for (const bad of [{ id: one.id }, { at: now + 1 }, { funds: { at: now, walletSui: 5, usdt: '7' } },
        { sui: { at: now - 600001, value: 42 } }, { version: 0 }]) {
        save({ ...data, id: two.id, ...bad })
        assert.deepEqual(read().watch.missing, [two.id])
    }
    save({ ...data, id: two.id, funds: { at: now - 500, walletSui: 111, usdt: 1 }, price: { at: now - 10, value: 88 } })
    assert.equal(read().live.walletSui, 5)
    assert.equal(read().live.suiPriceUsd, 4)
    assert.equal(read().watch.oldest, now - 500)
    assert.equal(read().watch.complete, true)
    assert.ok(!JSON.stringify(read()).includes('not-public'))
})

test('snapshot export uses no CCXT, Sui SDK or network and never presents partial capital as a total', async t => {
    const dir = withTempDir('dashboard-snap-', t), out = join(dir, 'status.json')
    const fixture = join(dir, 'wallets.json')
    writeFileSync(fixture, JSON.stringify({ wallets: [
        { walletId: 'sui-test-01', chain: 'sui', enabled: true, publicAddress: '0x' + 'ab'.repeat(32) },
        { walletId: 'sui-mexc-01', chain: 'sui', enabled: true, publicAddress: '0x' + 'cd'.repeat(32) },
    ] }))
    const read = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) =>
        Reflect.apply(read, fs, [path instanceof URL && path.pathname.split('/').at(-1) === 'wallets.json' ? fixture : path, ...args]))
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })

    const args = ['--out', out, '--ledger-dir', dir, '--watch-snapshot']
    mkdirSync(join(dir, 'rollout'))
    for (const c of corridors) {
        writeFileSync(join(dir, 'rollout', c.id + '.json'), JSON.stringify({ stage: 'loop' }))
        await watchSnapshot(dir, c, { getAccounts: async () => [account] }, () => {})(tick(Date.now()))
    }
    const code = [
        "import fs from 'node:fs'",
        "import { registerHooks, syncBuiltinESMExports } from 'node:module'",
        "const read = fs.readFileSync",
        `fs.readFileSync = (path, ...args) => read(path instanceof URL && path.pathname.split('/').at(-1) === 'wallets.json' ? process.argv[1] : path, ...args)`,
        "syncBuiltinESMExports()",
        "registerHooks({resolve(s,c,next){if(s==='ccxt'||s.startsWith('@mysten/'))process.exit(21);return next(s,c)}})",
        "globalThis.fetch=()=>process.exit(22)",
        "const { exportDashboard } = await import('./scripts/export-dashboard.ts')",
        "await exportDashboard(process.argv.slice(2))",
    ].join('\n')
    const env = { PATH: process.env.PATH, HOME: dir, ...Object.fromEntries(credentialNames.map(k => [k, 'fixture-only-credential'])) }
    const run = runLocal(process.execPath, ['--input-type=module', '--eval', code, fixture, ...args], { env })
    assert.equal(run.status, 0, run.stderr)
    const result = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(result.watch.complete, true)
    assert.equal(result.capital.totalUsd, 2 * 8 + (90 + 6) * corridors.length)
    const local = await exportDashboard(args)
    assert.equal(local.capital.totalUsd, result.capital.totalUsd)
    assert.ok(local.operations.corridors.every(c => c.state === 'active'))
    const inFlight = join(dir, one.id + '-exec.jsonl')
    writeFileSync(inFlight, JSON.stringify({ tradeId: 'pending', state: 'planned', dryRun: false, at: Date.now() }) + '\n')
    assert.equal((await exportDashboard(args)).capital.totalUsd, null)
    rmSync(inFlight)
    for (const c of corridors) writeFileSync(join(dir, '.dashboard', c.id + '.json'), '{')
    const partial = await exportDashboard([...args.slice(0, -1), '--live-balances'])
    assert.equal(partial.watch?.complete, false)
    assert.equal(partial.capital.totalUsd, null)
    assert.equal(partial.capital.balanceSource, 'unavailable')
})

test('dashboard cache projects the original reason from a wrapped ledger row', t => {
    const dir = withTempDir('dashboard-snap-', t), file = join(dir, one.id + '-exec.jsonl')
    writeFileSync(file, JSON.stringify({ tradeId: 'old', state: 'manual_reconcile_required', dryRun: false,
        reason: 'execution_failed', detail: 'unwind_balance_mismatch soldRaw=42' }) + '\n')
    for (let i = 0; i < 2; i++)
        assert.equal(readDashboardLedger(dir, file)[0].reason, 'unwind_balance_mismatch')
})

test('ledger projection resumes appends, rejects partial lines and rebuilds after corruption, rotation and truncation', async t => {
    const dir = withTempDir('dashboard-snap-', t), file = join(dir, one.id + '-exec.jsonl'), out = join(dir, 'status.json')
    const read = () => readDashboardLedger(dir, file)
    const event = (tradeId: string, state: string, dryRun = false) => JSON.stringify({
        tradeId, state, dryRun, realizedUsd: 0, at: Date.now(), symbol: 'X', path: 1, usd: 7, before: { private: 'not-public' },
    }) + '\n'
    assert.deepEqual(read(), [])
    writeFileSync(file, event('a', 'planned').repeat(3000))
    assert.equal(read().length, 1)
    const folder = join(dir, '.dashboard'), cache = join(folder, readdirSync(folder)[0])
    assert.ok(!readFileSync(cache, 'utf8').includes('not-public'))
    appendFileSync(file, event('a', 'settled') + event('a', 'failed', true) + event('b', 'planned'))
    const parse = t.mock.method(JSON, 'parse')
    const args = ['--out', out, '--ledger-dir', dir, '--watch-snapshot']
    const s = await exportDashboard(args)
    const events = () => parse.mock.calls.filter(c => String(c.arguments[0]).startsWith('{"tradeId"')).length
    assert.equal(events(), 3)
    await exportDashboard(args)
    assert.equal(events(), 3)
    parse.mock.restore()
    assert.equal(s.operations.settledCount, 1)
    assert.equal(s.operations.inFlightCount, 1)
    const previous = readFileSync(out), cached = readFileSync(cache)
    appendFileSync(file, event('b', 'manual_reconcile_required').trimEnd())
    await assert.rejects(exportDashboard(args), /incomplete ledger/)
    assert.deepEqual(readFileSync(out), previous)
    assert.deepEqual(readFileSync(cache), cached)
    appendFileSync(file, '\n')
    assert.equal((await exportDashboard(args)).operations.manualReconcileRequired, true)
    writeFileSync(cache, 'corrupt')
    assert.equal(read().length, 2)
    writeFileSync(file, event('new', 'settled'))
    assert.deepEqual(read().map(x => x.tradeId), ['new'])
    renameSync(file, file + '.old')
    writeFileSync(file, event('replacement', 'aborted'))
    assert.deepEqual(read().map(x => x.tradeId), ['replacement'])
    rmSync(file)
    assert.deepEqual(read(), [])
})

test('local follow refreshes the private JSON after an append without publishing', async t => {
    const dir = withTempDir('dashboard-snap-', t), out = join(dir, 'private', 'status.json')
    const child = spawn(process.execPath, ['scripts/export-dashboard.ts', '--follow', '--out', out, '--ledger-dir', dir],
        { env: { PATH: process.env.PATH, HOME: dir }, stdio: 'ignore' })
    t.after(() => { child.kill() })
    async function waitForCount(count: number) {
        for (let i = 0; i < 100; i++) {
            assert.equal(child.exitCode, null)
            try {
                const s = JSON.parse(readFileSync(out, 'utf8'))
                if (s.watch && s.operations.settledCount === count) return
            } catch { /* first write pending */ }
            await sleep(100)
        }
        assert.fail('local dashboard did not refresh')
    }
    await waitForCount(0)
    writeFileSync(join(dir, one.id + '-exec.jsonl'), JSON.stringify({
        tradeId: 'fixture', dryRun: false, state: 'settled', realizedUsd: 0, at: Date.now(), path: 1, usd: 1, symbol: 'X',
    }) + '\n')
    await waitForCount(1)
    assert.deepEqual(readdirSync(join(dir, 'private')), ['status.json'])
})

test('cached and offline exports agree on live trades across multiple ledgers and Taipei days', async t => {
    const dir = withTempDir('dashboard-snap-', t), out = join(dir, 'status.json'), loops = join(dir, 'custom.jsonl')
    const args = ['--out', out, '--ledger-dir', dir, '--closed-loop-ledger', loops]
    const at = Date.now() - 2000
    const entry = (corridorId: string, age: number, realizedUsd: number, dryRun = false) => JSON.stringify({
        tradeId: 'same', path: 1, usd: 2, symbol: '測試', corridorId, at: at - age, realizedUsd, dryRun, state: 'settled',
    }) + '\n'
    writeFileSync(join(dir, one.id + '-exec.jsonl'), entry(one.id, 100, 1))
    writeFileSync(loops, entry(one.id, 0, 2) + entry(two.id, 86400000, 3) + entry(two.id, 0, 4, true))
    const expected = await exportDashboard(args)
    assert.equal(expected.operations.totalRealizedUsd, 1)
    assert.equal(expected.operations.closedLoopRealizedUsd, 5)
    for (let i = 0; i < 2; i++) {
        const status = await exportDashboard([...args, '--watch-snapshot'])
        assert.deepEqual(status.operations, expected.operations)
        assert.deepEqual(status.dailySeries, expected.dailySeries)
        assert.deepEqual(status.recentTrades, expected.recentTrades)
    }
})
