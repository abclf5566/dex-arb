import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import * as exec from '../src/execution/kucoin-sui/index.ts'
import { DEFAULT_POLL_TIMEOUT_MS, pollUntil } from '../src/execution/kucoin-sui/engineHelpers.ts'
import { pollReceipt } from '../src/execution/kucoin-sui/suiChecks.ts'
import { acquirePathLock } from '../src/core/concurrency.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { fixture, request } from './engineFixture.ts'

const realNow = Date.now

// Virtual clock: mocked Date.now only moves when a poll read advances it, so 20-minute waits finish instantly.
function virtualClock(t: TestContext) {
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    t.after(() => { Date.now = realNow })
    return (ms: number) => { now += ms }
}

test('default execution poll timeout is 20 minutes', () => {
    assert.equal(DEFAULT_POLL_TIMEOUT_MS, 1_200_000)
})

test('pollUntil timeout throws a non-empty poll_timeout error', async () => {
    await assert.rejects(pollUntil(async () => undefined, 20, 1), /^Error: poll_timeout$/)
})

test('pollReceipt without an explicit timeout waits the 20-minute default', async t => {
    const advance = virtualClock(t)
    const start = Date.now()
    await assert.rejects(pollReceipt(async () => { advance(3000); return 0n }, 0n, 1n, undefined, 0), /receipt timeout/)
    const waited = Date.now() - start
    assert.ok(waited >= 1_200_000 && waited < 1_206_000, 'default receipt wait is 20 minutes, got ' + waited)
})

for (const path of [1, 2] as const) {
    test('Path ' + path + ' default wait survives a 651 s withdrawal and records a non-empty timeout detail', async t => {
        for (const arriveAtMs of [651_000, Infinity]) {
            const advance = virtualClock(t)
            const { deps, kucoin, events } = fixture(t, path)
            delete deps.timeoutMs
            deps.intervalMs = 0
            let submittedAt: number | undefined
            const arrived = () => submittedAt !== undefined && Date.now() - submittedAt >= arriveAtMs
            const submit = kucoin.submitWithdrawal!
            kucoin.submitWithdrawal = async x => {
                if (path === 1 || x.currency === 'SUI') submittedAt ??= Date.now()
                return submit(x)
            }
            const baseBalance = deps.balance!
            deps.balance = async (owner, type) => {
                advance(2000)
                const pending = submittedAt !== undefined && !arrived()
                if (path === 1 && type !== SUI_TOKEN.coinType && events.includes('withdraw') && pending) return 0n
                if (path === 2 && type === SUI_TOKEN.coinType && pending) return 100_000_000_000n
                return baseBalance(owner, type)
            }
            const list = kucoin.listWithdrawals!
            kucoin.listWithdrawals = async (currency, since) => {
                const result = await list(currency, since)
                if (currency !== 'SUI' || submittedAt === undefined) return result
                advance(2000)
                // Keep the fixture's withdrawal ids; only hold the status back until the simulated arrival.
                const items = result.items.map(x => arrived() ? x : { ...x, status: 'PROCESSING' })
                return { ...result, items }
            }
            const result = await (path === 1 ? exec.executePath1 : exec.executePath2)({ ...request, tradeId: 'wait' + path }, deps)
            assert.notEqual(submittedAt, undefined, 'withdrawal was submitted')
            const waited = Date.now() - submittedAt!
            if (arriveAtMs === Infinity) {
                assert.equal(result.state, 'manual_reconcile_required', JSON.stringify(result))
                assert.equal(result.detail, path === 1 ? 'receipt timeout' : 'poll_timeout')
                assert.ok(waited >= 1_200_000, 'waited the full 20 minutes, got ' + waited)
            } else {
                assert.equal(result.state, 'settled', JSON.stringify(result))
                assert.ok(waited >= 651_000 && waited < 700_000, 'confirmed after ~651 s, got ' + waited)
            }
        }
    })
}

test('execution path lock keeps renewing its 60 s lease while a long poll waits', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-renew-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const lockPath = join(dir, 'trades.jsonl.path1.lock')
    const lock = acquirePathLock(lockPath)
    try {
        // Age the lease past its 60 s staleness window; only the 10 s heartbeat can keep it owned.
        const old = new Date(Date.now() - 120_000)
        utimesSync(lockPath, old, old)
        await delay(11_000)
        // Earlier virtual-clock tests may leave Date.now shifted; the lease check needs the real wall clock.
        Date.now = realNow
        const age = realNow() - statSync(lockPath).mtimeMs
        assert.ok(age < 15_000, 'heartbeat refreshed the lock mtime, age ' + age)
        assert.throws(() => acquirePathLock(lockPath), /concurrent_lock/)
        lock.assertLock()
        assert.equal(lock.isLost(), false)
    } finally { lock.release() }
})
