import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LedgerRecord } from '../src/execution/corridor/types.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fixture, request } from './engineFixture.ts'
import { dryPaths } from './dryPaths.ts'
import { isolatedRollout } from './rolloutFixture.ts'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { executePath1, executePath2 } from '../src/execution/corridor/engine.ts'
import { loadPolicy } from '../src/execution/corridor/riskGuard.ts'
import { liveLimits } from '../src/execution/corridor/liveLimits.ts'
import { primary } from '../src/adapters/index.ts'

function setup(t: TestContext, path: 1 | 2, legacy = false) {
    const f = fixture(t, path)
    const paths = dryPaths()
    for (const file of [paths.wallets, paths.executor, paths.rules]) {
        const data = JSON.parse(readFileSync(file, 'utf8'))
        Object.assign(data, { mode: 'live', liveTradingEnabled: true })
        if (legacy) Object.assign(data, { maxAutoExecuteUsdt: 20, overThresholdPolicy: 'require_explicit_user_confirmation' })
        writeFileSync(file, JSON.stringify(data))
    }
    f.deps.testPolicy = loadPolicy(paths)
    const quotes: string[] = []
    f.deps.publicClients!.fetchKucoinOrderbook = async () => {
        quotes.push('book')
        throw Error('fixture_market_reached')
    }
    const execute = async (usd: number): Promise<LedgerRecord> => {
        const forward = (p: 1 | 2) => async (r: Parameters<typeof executePath1>[0], options?: Parameters<typeof executePath1>[1]) => {
            assert.equal(r.dryRun, false)
            assert.equal(Object.hasOwn(r, 'confirmed'), false)
            const deps = { ...f.deps, config: { ...f.deps.config, ...options?.config, ledgerPath: f.ledgerPath } }
            return (p === 1 ? executePath1 : executePath2)(r, deps)
        }
        return await runCli(['--path', String(path), '--symbol', request.symbol, '--usd', String(usd), '--live', '--confirm-live',
            '--proxy', 'direct'], {
            loadPolicy: () => f.deps.testPolicy!,
            executePath1: forward(1) as typeof executePath1,
            executePath2: forward(2) as typeof executePath2,
        }) as LedgerRecord
    }
    return { f, quotes, execute }
}

test('live CLI trades above 20 USDT through 100 USDT without an over-limit confirmation flag', async t => {
    for (const path of [1, 2] as const) for (const usd of [21, 50, 100]) {
        const { f, quotes, execute } = setup(t, path, usd === 50)
        await assert.rejects(execute(usd), /fixture_market_reached/)
        assert.ok(quotes.length > 0, 'trade reached market evaluation')
        f.deps.testPolicy = { ...f.deps.testPolicy!, enabled: false }
        const engine = path === 1 ? executePath1 : executePath2
        await assert.rejects(engine({ ...request, usd, tradeId: 'disabled' }, f.deps), /live_switches_disabled/)
        assert.ok(!f.events.some(e => ['buy', 'sell', 'withdraw', 'swap', 'transfer'].includes(e)))
    }
})

test('live trades above the 100 USDT hard cap remain blocked before any funds move', async t => {
    for (const path of [1, 2] as const) {
        const { f, quotes, execute } = setup(t, path)
        const engine = path === 1 ? executePath1 : executePath2
        const attempts = [() => execute(100.01), () => engine(
            { ...request, usd: 101 }, { ...f.deps, config: { ...f.deps.config, maxTradeUsd: 200 } })]
        for (const attempt of attempts) {
            await assert.rejects(attempt(), /invalid_limits/)
        }
        assert.deepEqual(quotes, [])
        assert.deepEqual(f.events, [])
    }
    const cwd = process.cwd()
    const { f } = setup(t, 1)
    const dir = mkdtempSync(join(tmpdir(), 'upgrade-'))
    const old = process.env.ARB_TOTAL_USD_CENTS
    delete process.env.ARB_TOTAL_USD_CENTS
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    process.chdir(dir)
    try {
        isolatedRollout(t)
        assert.equal(liveLimits(primary, f.deps.testPolicy!, 100).limit, 10000)
        assert.throws(() => liveLimits(primary, f.deps.testPolicy!, 100.01), /invalid_watch_budget/)
    } finally {
        process.chdir(cwd)
        if (old !== undefined) process.env.ARB_TOTAL_USD_CENTS = old
    }
})

test('legacy over-limit flag is accepted, ignored and warns once without bypassing live confirmation', async t => {
    const warnings: string[] = []
    t.mock.method(console, 'error', (line: string) => { warnings.push(String(line)) })
    const { f } = setup(t, 1)
    let calls = 0
    const deps = {
        loadPolicy: () => f.deps.testPolicy!,
        executePath1: async (r: { symbol: string; usd: number }) => {
            calls++
            assert.equal(Object.hasOwn(r, 'confirmed'), false)
            return { ...request, path: 1, state: 'planned', at: Date.now() } as Awaited<ReturnType<typeof executePath1>>
        },
    }
    const args = ['--path', '1', '--symbol', request.symbol, '--usd', '50', '--live', '--confirm-live', '--proxy', 'direct',
        '--confirm-over-limit']
    await assert.rejects(runCli(args.filter(a => a !== '--confirm-live'), deps), /confirmation_required/)
    await runCli(args, deps)
    await runCli(args, deps)
    assert.equal(calls, 2)
    const relevant = warnings.filter(w => w.includes('--confirm-over-limit'))
    assert.equal(relevant.length, 1)
    assert.equal(JSON.parse(relevant[0]).event, 'deprecated_option_ignored')
})
