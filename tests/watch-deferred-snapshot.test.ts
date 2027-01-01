import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { corridors } from '../src/core/corridors.ts'
import { readSnapshots, watchSnapshot } from '../src/dashboard/watchSnapshot.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'

const [one, two] = corridors
const start = 1_800_000_000_000
async function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'watch-deferred-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    let now = start, calls = 0
    const write = watchSnapshot(dir, one, { getAccounts: async () => [
        { type: 'trade', currency: 'SUI', available: String(++calls) }
    ] }, () => {}, () => now)
    const tick = { ready: true, scanned: 8, durationMs: 500, idle: true, trades: 0, price: 2, blocks: ['ABC:deposit'],
        funds: { balance: 1000000000n, accounts: [{ type: 'trade' as const, currency: 'USDT', available: '10' }] } }
    const send = (age: number, overrides: Partial<Parameters<typeof write>[0]>) => {
        now = start + age
        return write({ ...tick, started: now, ...overrides })
    }
    await send(0, {})
    const defer = (age: number, idle = false) => send(age, {
        deferred: true, idle, ready: false, scanned: 0, durationMs: 2, blocks: [], funds: undefined, price: undefined
    })
    const raw = () => JSON.parse(readFileSync(join(dir, '.dashboard', one.id + '.json'), 'utf8'))
    return { send, defer, raw, read: (age: number, profiles = [one]) => readSnapshots(dir, profiles, start + age) }
}

test('deferred heartbeats preserve scan and sample times until each TTL expires', async t => {
    const { defer, raw, read } = await fixture(t)
    const original = raw()
    await defer(60000, true)
    assert.deepEqual(raw(), { ...original, at: start + 60000 })
    await defer(120000)
    assert.deepEqual(raw(), { ...original, at: start + 120000, deferredByTrade: true })
    assert.deepEqual(read(120000).watch.missing, [])
    await defer(120001)
    assert.deepEqual(read(120001).watch.missing, [one.id])
    assert.equal(raw().funds, undefined)
    assert.equal(raw().price, undefined)
    await defer(600000)
    assert.deepEqual(read(600000).live.venues, { [one.exchange]: { sui: 1 } })
    await defer(600001)
    assert.equal(raw().sui, undefined)
    assert.deepEqual(read(600001).watch.missing, [one.id])
})

test('skipped idle scan preserves scan data and price while refreshing funds and sampling SUI', async t => {
    const { send, defer, raw, read } = await fixture(t)
    const original = raw()
    await defer(1000)
    const started = start + 59000
    await send(60000, {
        deferred: true, started, scanned: 0, durationMs: 2, blocks: [], price: undefined,
        funds: { balance: 3000000000n, accounts: [{ type: 'trade', currency: 'USDT', available: '20' }] }
    })
    assert.deepEqual(raw(), {
        ...original, at: start + 60000,
        funds: { at: started, usdt: 20, walletSui: 3 },
        sui: { at: start + 60000, value: 2 }
    })
    const { watch } = read(120001)
    assert.deepEqual(watch.missing, [])
    assert.equal(watch.complete, false)
})

test('trade start, deferral and completion retain balances until the next idle sample', async t => {
    const { send, defer, raw, read } = await fixture(t)
    const original = raw()
    await send(1000, { idle: false })
    assert.equal(raw().deferredByTrade, true)
    await defer(61000)
    assert.equal(read(61000).watch.complete, true)
    await send(62000, { trades: 1, funds: undefined })
    assert.deepEqual(read(62000).watch.deferredByTrade, [])
    assert.deepEqual(raw().funds, original.funds)
    assert.deepEqual(raw().sui, original.sui)
    await send(63000, { trades: 1 })
    assert.deepEqual(raw().sui, { at: start + 63000, value: 2 })
})

test('incomplete valuation distinguishes pre-ledger execution from stale or mixed missing watchers', async t => {
    const { defer, read } = await fixture(t)
    const html = readFileSync('dashboard/index.html', 'utf8')
    const source = html.slice(html.indexOf('    var src = { live:'), html.indexOf('    renderCapital(s.capital)'))
    const display = Function('s', '$', 'taipei', source + '\nreturn source.textContent')
    await defer(120001)
    function label(age: number, profiles = [one], inFlightCount = 0) {
        const status = buildDashboardStatus({ ledgers: [], ...read(age, profiles) })
        assert.equal(status.operations.inFlightCount, 0)
        assert.equal(status.capital.totalUsd, null)
        status.operations.inFlightCount = inFlightCount
        return display(status, () => ({}), String)
    }
    assert.match(label(120001), /交易在途，暫停估值/)
    assert.match(label(120001, [one, two]), /資料過期或不足/)
    assert.match(label(240002), /資料過期或不足/)
    assert.match(label(240002, [one], 1), /交易在途，暫停估值/)
})
