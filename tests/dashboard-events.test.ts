import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { corridors } from '../src/core/corridors.ts'
import { appendTransition, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { exportDashboard } from '../scripts/export-dashboard.ts'
import { readSnapshots, watchSnapshot } from '../src/dashboard/watchSnapshot.ts'
import { dashboardOutput } from '../src/dashboard/events.ts'

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'dash-events-'))
    const root = join(dir, 'ledger'), out = join(dir, 'pages', 'status.json')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(root)
    const pending = join(root, 'dashboard.pending')
    const file = join(root, corridors[0].id + '-exec.jsonl')
    const row: LedgerRecord = { at: Date.now(), state: 'planned', tradeId: 'x', symbol: 'TEST', dryRun: false, path: 1, usd: 10 }
    const run = () => exportDashboard(['--out', out, '--ledger-dir', root, '--watch-snapshot'])
    return { root, pending, out, file, row, run }
}

function tick(now: number) {
    return { started: now, ready: true, durationMs: 5000, scanned: 16, trades: 0, idle: true, price: 2,
        funds: { balance: 10_000_000_000n, accounts: [{ currency: 'USDT', type: 'trade' as const, available: '12' }] } }
}

test('snapshot writes retain material changes but only readiness and transfer changes signal', async t => {
    const { root, pending } = fixture(t), c = corridors[0]
    let now = Date.now(), warnings = 0
    const write = watchSnapshot(root, c, { getAccounts: async () => [] }, () => warnings++, () => now)
    const at = () => readSnapshots(root, [c], now).watch.scans[c.id].at
    const check = (expected: boolean) => {
        assert.equal(existsSync(pending), expected)
        if (expected) rmSync(pending)
    }
    const blocks = ['TEST:withdraw', 'TOKEN:deposit']
    await write({ ...tick(now), blocks })
    check(true)
    const first = at()
    for (let i = 0; i < 11; i++) {
        now += 5000
        await write({ ...tick(now), blocks: [...blocks].reverse(), price: 2.004, durationMs: 7000 + i })
        assert.equal(at(), first)
        check(false)
    }
    now += 5000
    await write({ ...tick(now), price: 2.008 })
    assert.equal(at(), now)
    check(false)
    now += 5000
    await write({ ...tick(now), price: 2.01 })
    assert.equal(at(), now)
    check(false)
    await write({ ...tick(now), price: 2.01, blocks: ['TEST:deposit', 'TOKEN:deposit'] })
    check(true)
    await write({ ...tick(now), price: 2.01, blocks: [] })
    check(true)
    await write({ ...tick(now), price: 2.01, ready: false })
    check(true)
    await write({ ...tick(now), price: 2.01, ready: false })
    check(false)
    await write({ ...tick(now), price: 2.01 })
    check(true)
    const updated = tick(now)
    updated.price = 2.01
    updated.funds.accounts[0].available = '12.01'
    now += 1000
    await write(updated)
    assert.equal(at(), now)
    check(false)
    updated.funds.balance++
    now += 1000
    await write(updated)
    assert.equal(at(), now)
    check(false)
    now += 1000
    await write({ ...updated, scanned: 17 })
    assert.equal(readSnapshots(root, [c], now).watch.scans[c.id].scanned, 17)
    check(false)
    assert.equal(warnings, 0)
})

test('only durable live ledger events trigger publishing, coalescing without losing trading transitions', async t => {
    const { root, file, row, pending } = fixture(t)
    const intermediate: LedgerRecord['state'][] = [
        'planned', 'kucoin_transfer_pending', 'kucoin_order_placed', 'kucoin_order_filled', 'kucoin_withdraw_transfer_pending',
        'withdrawal_submitted', 'withdrawal_confirmed_onchain', 'sui_swap_submitted', 'sui_swap_confirmed', 'sui_swap_settled',
        'deposit_transfer_pending', 'deposit_transfer_failed', 'sui_deposit_submitted', 'kucoin_deposit_credited',
        'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'sell_slice_filled', 'kucoin_sui_buy_submitted', 'kucoin_sui_bought',
        'kucoin_sui_transfer_pending', 'unreferenced_deposit_cleared', 'failed'
    ]
    for (const state of intermediate) appendTransition({ ...row, state }, file)
    appendTransition({ ...row, state: 'failed', realizedUsd: Infinity }, file)
    const results: LedgerRecord[] = [
        { ...row, state: 'settled' }, { ...row, state: 'aborted' }, { ...row, state: 'manual_reconcile_required' },
        { ...row, state: 'failed', outcome: 'gas_only' }, { ...row, state: 'failed', realizedUsd: 0 }
    ]
    for (const result of results) appendTransition({ ...result, dryRun: true }, file)
    await delay(20)
    assert.equal(existsSync(pending), false)
    const wait = async () => {
        for (let i = 0; i < 100 && !existsSync(pending); i++) await delay(10)
        assert.ok(existsSync(pending))
    }
    for (const result of results) {
        assert.equal(appendTransition(result, file), result)
        await wait()
        rmSync(pending)
    }
    appendTransition(results[0], file)
    await wait()
    const first = statSync(pending, { bigint: true })
    appendTransition({ ...row, state: 'manual_reconcile_required' }, file)
    await delay(30)
    assert.equal(statSync(pending, { bigint: true }).mtimeNs, first.mtimeNs)
    assert.equal(loadRecords(file).length, intermediate.length + 2 * results.length + 3)
    rmSync(pending)
    appendTransition({ ...row, state: 'settled' }, join(root, 'closed-loop', 'sample.jsonl'))
    await wait()
    assert.equal(readFileSync(pending, 'utf8'), '')
})

test('an hour of healthy five-second ticks causes zero further publish events, JSON rewrites or ledger reparses', async t => {
    const { root, file, row, out, pending, run } = fixture(t)
    let now = Date.UTC(2026, 11, 30, 1)
    t.mock.method(Date, 'now', () => now)
    writeFileSync(file, JSON.stringify({ ...row, at: now, state: 'settled', realizedUsd: 1 }) + '\n')
    let samples = 0
    const writers = corridors.map(c => watchSnapshot(root, c, { getAccounts: async () => { samples++; return [] } },
        () => assert.fail('unexpected warning'), () => now))
    const scan = () => Promise.all(writers.map(write => write({ ...tick(now), durationMs: now % 13673 })))
    await scan()
    const first = await run()
    assert.equal(first.watch?.complete, true)
    const original = readFileSync(out, 'utf8')
    const before = statSync(out, { bigint: true })
    rmSync(pending)
    const parse = t.mock.method(JSON, 'parse')
    for (let i = 1; i <= 720; i++) {
        now += 5000
        await scan()
        if (i % 60 === 0) assert.equal((await run()).generatedAt, first.generatedAt)
        assert.equal(existsSync(pending), false)
    }
    assert.equal(samples, corridors.length * 13)
    assert.equal(statSync(out, { bigint: true }).mtimeNs, before.mtimeNs)
    assert.ok(!parse.mock.calls.some(c => String(c.arguments[0]).includes('"rows":[')))
    parse.mock.restore()
    appendTransition({ ...row, at: now, dryRun: true }, file)
    assert.equal((await run()).generatedAt, first.generatedAt)
    assert.equal(readFileSync(out, 'utf8'), original)
    writeFileSync(out, '{"unexpected":"untrusted"}')
    assert.equal((await run()).operations.settledCount, 1)
    assert.ok(!readFileSync(out, 'utf8').includes('untrusted'))
    now += 120001
    const stale = await run()
    assert.equal(stale.watch?.complete, false)
    assert.equal(stale.capital.totalUsd, null)
    await scan()
    assert.equal(existsSync(pending), false, 'elapsed time alone does not signal')
    assert.equal((await run()).watch?.complete, true)
    now += 86400000
    assert.equal((await run()).operations.dailyPnlUsd, 0)
})

test('material comparison ignores system metrics and tiny price moves but preserves health, release and price events', async t => {
    const { run, root, out } = fixture(t)
    const initial = await run()
    const save = (price: number | null, active: string, version: string, n: number) => {
        const output = dashboardOutput(out, root, [], [n], price)
        if (!output.save) throw Error('comparison expected')
        return output.save({ ...initial, commit: version, service: { ...initial.service, active, uptimeSec: n, rssMb: n },
            capital: { ...initial.capital, suiPriceUsd: price } })
    }
    const first = save(2, 'active', 'v1', 1)
    assert.deepEqual(save(2.009, 'active', 'v1', 2), first)
    assert.equal(save(2.01, 'active', 'v1', 3).capital.suiPriceUsd, 2.01)
    assert.equal(save(2, 'failed', 'v1', 4).service.active, 'failed')
    assert.equal(save(2, 'failed', 'v2', 5).commit, 'v2')
    assert.equal(save(1.99, 'failed', 'v2', 6).capital.suiPriceUsd, 1.99)
    assert.equal(save(null, 'active', 'v2', 7).capital.suiPriceUsd, null)
})

test('systemd coalesces events before starting the publisher', () => {
    const unit = readFileSync('deploy/dex-arb-dashboard.service', 'utf8')
    assert.ok(unit.includes('Environment=DASHBOARD_COALESCE_SEC=30'))
    assert.ok(unit.includes("ExecStartPre=/bin/sh -c 'sleep \"$${DASHBOARD_COALESCE_SEC:-30}\"'"))
    assert.ok(unit.includes('TimeoutStartSec=180'))
})
