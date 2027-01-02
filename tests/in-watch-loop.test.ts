import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mockWallets } from './walletFixture.ts'
import { basename, join, resolve } from 'node:path'
import { inTempDir, restoreAfter, withTempDir } from './tempDir.ts'
import { claimLoopRequest, enqueueClosedLoopRequest } from '../src/cli/closedLoopTest.ts'
import { corridorFor, primary } from '../src/adapters/index.ts'
import { ledgerFor } from '../src/core/corridors.ts'
import { loopRequestsDir } from '../src/core/ledger.ts'
import { session } from '../src/execution/corridor/engineSetup.ts'
import { credentialEnv } from '../src/cex/registry.ts'
import { assertLiveAccountBinding, assertValidLiveDepositAddress, corridorConfig, liveLimits } from '../src/execution/corridor/riskGuard.ts'
import { runWatchLoop } from '../src/execution/corridor/watch.ts'
import { KUCOIN_SUI_TARGETS } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { notifyDiscord } from '../src/ops/assetWatchdog.ts'

const owner = '0x' + '1'.repeat(64)
const policy = { enabled: true, owner, reserve: 500_000_000n }
function watchFixture(t: TestContext) {
    inTempDir(t, 'watch-')
    restoreAfter(t, ['CLOSED_LOOP_LEDGER_DIR', 'ARB_TOTAL_USD_CENTS'])
    process.env.CLOSED_LOOP_LEDGER_DIR = resolve('ledger/closed-loop')
    delete process.env.ARB_TOTAL_USD_CENTS
    mockWallets(t, [{ walletId: primary.wallet, enabled: true, chain: 'sui', publicAddress: owner }])
}

test('forced and automated trades use the same watch budget and corridor allocation', t => {
    watchFixture(t)
    const request = { symbol: 'NAVX', usd: 2 }
    const config = corridorConfig(primary, { watchUsd: 100 })
    for (const allowLossTest of [undefined, false, true]) {
        assert.equal(session(config, { allowLossTest }, 1, request, false, policy).limit, 10000)
    }
    process.env.ARB_TOTAL_USD_CENTS = '12000'
    assert.deepEqual(liveLimits(primary, policy, 100), { limit: 3000, normalLimit: 3000, perTradeLimit: 3000, source: 'allocation' })
    assert.equal(session(config, { allowLossTest: true }, 2, request, false, policy).limit, 3000)
})

test('live accounts require an owner and the configured venue key, deposits must be external', t => {
    watchFixture(t)
    const corridor = corridorFor('bybit')
    const { key } = credentialEnv(corridor.exchange)
    restoreAfter(t, [key])
    assert.throws(() => assertLiveAccountBinding(primary, ' '), /missing_account_binding/)
    process.env[key] = ' '
    assert.throws(() => session(corridorConfig(), { corridor }, 2, { symbol: 'NAVX', usd: 2 }, false, policy), /missing_account_binding/)
    process.env[key] = 'fixture-only'
    assert.doesNotThrow(() => assertLiveAccountBinding(corridor, owner))
    for (const address of ['', '0x0', owner, 'bad'])
        assert.throws(() => assertValidLiveDepositAddress(address, owner), /invalid_deposit_address/)
    const external = '0x' + '2'.repeat(64)
    assert.equal(assertValidLiveDepositAddress(external, owner), external)
})

test('claim preserves malformed requests and reports each rejection', t => {
    const ledgerDir = withTempDir('in-watch-loop', t), dir = loopRequestsDir(ledgerDir)
    mkdirSync(dir)
    const corridorId = primary.id
    const invalid = ['{', JSON.stringify({ corridorId: 'wrong', argv: [] }), JSON.stringify({ corridorId, argv: 1 }),
        JSON.stringify({ corridorId, argv: ['--mode', 'unknown'] })]
    const names = invalid.map((_, i) => corridorId + '-' + i + '.json')
    invalid.forEach((body, i) => writeFileSync(join(dir, names[i]), body))
    const reported: string[] = []
    assert.equal(claimLoopRequest(corridorId, ledgerDir, () => true, (name, reason) => {
        assert.ok(reason)
        reported.push(name)
    }), undefined)
    assert.deepEqual(reported, names)
    names.forEach((name, i) => {
        assert.equal(existsSync(join(dir, name)), false)
        assert.equal(readFileSync(join(dir, 'rejected', name), 'utf8'), invalid[i])
    })
})

test('busy paths leave a request queued and running requests cannot be reclaimed', t => {
    watchFixture(t)
    const { requestFile } = enqueueClosedLoopRequest(['--mode', 'path1'])
    assert.equal(claimLoopRequest(primary.id, 'ledger', () => false), undefined)
    assert.ok(existsSync(requestFile))
    const req = claimLoopRequest(primary.id, 'ledger', () => true)
    assert.ok(req)
    assert.equal(req.requestFile, basename(requestFile))
    assert.equal(req.runningPath, join(loopRequestsDir('ledger'), 'running', req.requestFile))
    assert.ok(existsSync(req.runningPath))
    assert.equal(existsSync(requestFile), false)
    assert.equal(claimLoopRequest(primary.id, 'ledger', () => true), undefined)
})

for (const failure of ['dispatch', 'throw', 'parse', 'budget']) {
    test('watch journals and retains a rejected request on ' + failure, async t => {
        watchFixture(t)
        const target = KUCOIN_SUI_TARGETS[0]
        const chain = { chainId: 'sui', isDepositEnabled: true, isWithdrawEnabled: true,
            withdrawalMinFee: '0', withdrawalMinSize: '1', contractAddress: target.coinType }
        t.mock.method(globalThis, 'fetch', async (url: string) => {
            if (String(url).includes('graphql')) return Response.json({ data: { coinMetadata: { decimals: target.decimals } } })
            const data = String(url).includes('currencies') ? [{ currency: target.symbol, chains: [chain] }]
                : [{ symbol: target.kucoinSymbol, enableTrading: true }]
            return Response.json({ code: '200000', data })
        })
        // Use the live watch queue with a dry-run request so dispatch cannot place any orders.
        const argv = ['--mode', 'path1', '--symbol', target.symbol]
        if (failure === 'throw') argv.push('--resume-trade-id', 'invalid')
        const { requestFile } = enqueueClosedLoopRequest(argv)
        if (failure === 'parse') writeFileSync(requestFile, JSON.stringify({ corridorId: primary.id, argv: null }))
        const name = basename(requestFile), dir = loopRequestsDir('ledger')
        const body = readFileSync(requestFile, 'utf8')
        const logs: string[] = []
        await runWatchLoop({ ledgerPath: ledgerFor(primary), live: true, paths: [1], maxTicks: 1, usd: failure === 'budget' ? 2 : 5,
            minEdgeBps: 50, maxSlippageBps: 50, disableCircuitBreaker: false }, {
            loadPolicy: () => policy, getPoolAvailableUsd: async () => 5, discoverTargets: async () => [],
            log: line => logs.push(line), latency: false,
            publicClients: {
                fetchKucoinCurrencySui: async () => chain,
                fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001', minFunds: '2.25' }),
                fetchKucoinOrderbook: async () => ({ asks: [[1, 1000]], bids: [[1, 1000]] }),
                fetchKucoinMidPrice: async () => { throw Error('quote_failed apiKey=fixture-secret') },
            }
        })
        const events = logs.map(line => JSON.parse(line)).filter(e => e.event === 'loop_request_rejected')
        assert.equal(events.length, 1)
        assert.equal(events[0].corridor, primary.id)
        assert.deepEqual(events[0].paths, failure === 'parse' ? [] : [1])
        assert.equal(events[0].requestFile, name)
        assert.equal(events[0].reason, failure === 'throw' ? 'invalid_resume' :
            failure === 'parse' ? 'invalid_loop_request' : failure === 'budget' ? 'corridor_cap_exceeded' : 'quote_failed [redacted]')
        assert.equal(existsSync(requestFile), false)
        assert.equal(existsSync(join(dir, 'running', name)), false)
        assert.equal(readFileSync(join(dir, 'rejected', name), 'utf8'), body)
    })
}

test('enqueueClosedLoopRequest writes a validated request file inside loop-requests', t => {
    const dir = withTempDir('in-watch-loop', t)
    const ledgerDir = join(dir, 'ledger')
    const out = enqueueClosedLoopRequest(['--venue', 'gate', '--mode', 'path1', '--symbol', 'CETUS', '--usd', '5', '--execute'], ledgerDir)
    assert.equal(out.queued, true)
    assert.equal(out.corridorId, 'gate-sui')
    assert.ok(out.requestFile.startsWith(loopRequestsDir(ledgerDir)))
    assert.equal(existsSync(out.requestFile), true)
    const saved = JSON.parse(readFileSync(out.requestFile, 'utf8'))
    assert.equal(saved.corridorId, 'gate-sui')
    assert.ok(Array.isArray(saved.argv))
})

test('notifyDiscord logs discord_webhook_sent on success without leaking URL', async t => {
    const logs: string[] = []
    // Node sends binary test reports through the same stream under process isolation.
    const write = process.stdout.write.bind(process.stdout)
    t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
        if (typeof chunk !== 'string') return write(chunk)
        logs.push(chunk)
        return true
    })
    try {
        notifyDiscord(
            { event: 'reconcile_drift', corridorId: 'all', at: 1, diffUsd: 2.5 },
            {
                env: { DISCORD_WEBHOOK_URL: 'https://example.invalid/hook/secret-token' },
                cooldowns: new Map(),
                fetchImpl: async () => new Response('ok', { status: 200 }),
            },
        )
        await new Promise(resolve => setImmediate(resolve))
    } finally {
        t.mock.restoreAll()
    }
    assert.doesNotMatch(logs.join(''), /example\.invalid|secret-token/)
    assert.ok(logs.some(l => l.includes('"discord_webhook_sent"') && !l.includes('secret-token')))
})
