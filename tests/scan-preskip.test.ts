import { makeTempDir } from './tempDir.ts'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test, { after, before } from 'node:test'
import { loadRecords } from '../src/core/ledger.ts'
import { scan, type ScanReport } from '../src/execution/corridor/watchScanner.ts'
import { tickReport } from '../src/execution/corridor/watchReport.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const target = KUCOIN_SUI_TARGETS[0]
const reserveMist = 500_000_000n
const wallet = (balanceMist: bigint) => ({ balanceMist, reserveMist, readAt: 0 })

// Isolate the default relative ledger so an accidental transition is observable.
const cwd = process.cwd()
const dir = makeTempDir('scan-preskip-')
before(() => process.chdir(dir))
after(() => {
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true })
})

async function run(paths: (1 | 2)[], options: Parameters<typeof scan>[9] = {}, returnSuiToCex = false,
    tokenMin = '1', suiMin = '1', suiFee = '0.2') {
    let quotes = 0
    const api: typeof clients = {
        ...clients,
        fetchKucoinCurrencySui: async symbol => ({
            chainId: 'sui', contractAddress: symbol === 'SUI' ? SUI_TOKEN.coinType : target.coinType,
            isDepositEnabled: true, isWithdrawEnabled: true, withdrawPrecision: 1,
            withdrawalMinSize: symbol === 'SUI' ? suiMin : tokenMin,
            withdrawalMinFee: symbol === 'SUI' ? suiFee : '0.2'
        }),
        fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.0001' }),
        fetchKucoinOrderbook: async () => ({ asks: [[1, 10000]], bids: [[1, 10000]] }),
        fetchKucoinMidPrice: async () => 1,
        fetchAftermathQuote: async (_from, _to, amount) => {
            quotes++
            return { protocols: ['Cetus'], coinOutRaw: amount * 12n / 10n }
        }
    }
    const report = await scan([target], paths, 10, 50, api, new AbortController().signal, new Map(), 1,
        returnSuiToCex, { tierFractions: [1], now: () => 0, ...options })
    return { report, quotes }
}

function skipped(report: ScanReport, reason: 'gas_reserve' | 'min_withdraw') {
    assert.deepEqual(report.preSkipped, { gas_reserve: 0, min_withdraw: 0, [reason]: 1 })
    assert.equal(report.best, undefined)
    assert.deepEqual(report.winnerByPath, {})
    assert.deepEqual(report.trials, [])
    assert.deepEqual(loadRecords(), [])
}

for (const [path, returning, boundary] of [
    [1, false, 600_000_000n],
    [1, true, 700_000_000n],
    [2, false, 10_700_000_000n],
] as const) {
    test('Path ' + path + ' gas boundary, returnSuiToCex=' + returning, async () => {
        const { report, quotes } = await run([path], { wallet: wallet(boundary - 1n) }, returning)
        skipped(report, 'gas_reserve')
        assert.equal(quotes, 0)
        for (const balance of [boundary, boundary + 1n]) {
            const { report } = await run([path], { wallet: wallet(balance) }, returning)
            assert.equal(report.winnerByPath[path]?.usd, 10)
            assert.equal(report.preSkipped.gas_reserve, 0)
        }
    })
}

test('Path 1 rounds the 9.99 token fill to 9.9 before deducting the 0.2 withdrawal fee', async () => {
    const { report, quotes } = await run([1], {}, false, '9.700000001')
    skipped(report, 'min_withdraw')
    assert.equal(quotes, 0)
    for (const min of ['9.7', '9.699999999']) {
        const { report } = await run([1], {}, false, min)
        assert.equal(report.winnerByPath[1]?.usd, 10)
        assert.equal(report.preSkipped.min_withdraw, 0)
    }
})

test('Path 2 compares the rounded 11.9 SUI buy-back with the minimum and strictly exceeds the fee', async () => {
    const { report, quotes } = await run([2], {}, false, '1', '11.900000001')
    skipped(report, 'min_withdraw')
    assert.equal(quotes, 1)
    skipped((await run([2], {}, false, '1', '1', '11.9')).report, 'min_withdraw')
    for (const min of ['11.9', '11.899999999']) {
        const { report } = await run([2], {}, false, '1', min)
        assert.equal(report.winnerByPath[2]?.usd, 10)
        assert.equal(report.preSkipped.min_withdraw, 0)
    }
})

test('parallel paths count rejected tiers on watch_tick and keep the other sizes eligible', async () => {
    const { report, quotes } = await run([1, 2], {
        parallelPaths: true, tierFractions: [0.5, 1], wallet: wallet(6_000_000_000n)
    }, false, '5')
    for (const [case0, case1] of [[1, 10], [2, 5]] as const) assert.equal(report.winnerByPath[case0]?.usd, case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.equal(quotes, 2)
    const tick = tickReport({ report, slots: [], mode: 'live', ready: true, ticks: 1, now: () => 0, tickStart: 0, scanned: 1 })
    assert.deepEqual(tick.preSkipped, { gas_reserve: 1, min_withdraw: 1 })
})

test('missing and expired funding do not cause gas skips', async () => {
    for (const funding of [undefined, wallet(0n)]) {
        const { report } = await run([1, 2], { wallet: funding, now: () => 30_001 })
        assert.equal(report.preSkipped.gas_reserve, 0)
        assert.equal(report.trials.length, 2)
    }
})
