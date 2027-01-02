import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { executePath1, executePath2, loadRecords } from '../src/execution/corridor/index.ts'
import { fundUsdtTrade, moveFunds, SPOT_CREDIT_WAIT } from '../src/execution/corridor/engineHelpers.ts'
import type { ExchangePort } from '../src/core/ports.ts'
import { fixture, first, second } from './closedLoopFixture.ts'

type Account = Awaited<ReturnType<ExchangePort['getAccounts']>>[number]
const spot = (currency: string, available: string, type: 'trade' | 'main' = 'trade'): Account[] => [{ currency, type, available }]
const transfer = (currency: string, amount: string) => ({ clientOid: 'c', currency, from: 'main' as const, to: 'trade' as const, amount })

function singleAccount(getAccounts: () => Promise<Account[]>) {
    const innerTransfer = async () => assert.fail('singleAccount must never inner-transfer')
    return { singleAccount: true, getAccounts, innerTransfer } as unknown as ExchangePort
}

test('spot credit defaults wait 120 s and poll every 4 s', () => {
    assert.deepEqual(SPOT_CREDIT_WAIT, { timeoutMs: 120_000, intervalMs: 4_000 })
})

for (const [venue, type] of [['Gate', 'trade'], ['MEXC', 'main']] as const) {
    test(`${venue} moveFunds polls until the delayed ${type} credit covers the exact raw amount`, async () => {
        const reads = ['0', '7.645734469', '7.64573447']
        let calls = 0
        const k = singleAccount(async () => spot('SUI', reads[Math.min(calls++, reads.length - 1)], type))
        const verified = await moveFunds(k, () => {}, 0, transfer('SUI', '7.64573447'), { timeoutMs: 1000, intervalMs: 1 })
        assert.equal(verified?.available, '7.64573447')
        assert.equal(calls, 3)
    })

    test(`${venue} moveFunds fails with spot_credit_missing when ${type} stays below the required amount`, async () => {
        let calls = 0
        const k = singleAccount(async () => { calls++; return spot('DEEP', '2.199999', type) })
        const started = Date.now()
        await assert.rejects(moveFunds(k, () => {}, 0, transfer('DEEP', '2.2'),
            { timeoutMs: 40, intervalMs: 5 }), /^Error: spot_credit_missing$/)
        assert.ok(calls > 1, 'polled more than once before failing')
        assert.ok(Date.now() - started >= 40)
    })

    test(`${venue} fundUsdtTrade checks ${type} once per request without moving funds`, async () => {
        let reads = 0
        const k = singleAccount(async () => {
            reads++
            return [...spot('SUI', '100'), ...spot('USDT', '10', type)]
        })
        const beforeTransfer = () => assert.fail('unexpected moveFunds call')
        for (const [case0, case1] of [[10, true], [11, false]] as const) assert.equal(await fundUsdtTrade(k, case0, 'buy', 0, beforeTransfer), case1, 'case: ' + [case0, case1].map(String).join(', '))
        assert.equal(reads, 2)
    })
}

test('singleAccount uses trade alone even when main is listed first and could cover the request', async () => {
    const k = singleAccount(async () => [...spot('USDT', '10', 'main'), ...spot('USDT', '4')])
    const verified = await moveFunds(k, () => {}, 0, transfer('USDT', '4'), { timeoutMs: 0 })
    assert.equal(verified?.type, 'trade')
    await assert.rejects(moveFunds(k, () => {}, 0, transfer('USDT', '5'), { timeoutMs: 0 }), /^Error: spot_credit_missing$/)
    assert.equal(await fundUsdtTrade(k, 5, 'buy', 0, () => assert.fail('unexpected moveFunds call')), false)
})

test('singleAccount moveFunds propagates lock loss and read errors instead of spot_credit_missing', async () => {
    const k = { singleAccount: true, getAccounts: async () => spot('SUI', '0') }
    await assert.rejects(moveFunds(k as unknown as ExchangePort, () => { throw Error('lock_lost') }, 0, transfer('SUI', '1'),
        { timeoutMs: 10, intervalMs: 1 }), /lock_lost/)
    const broken = { singleAccount: true, getAccounts: async () => { throw Error('gate_read_failed') } }
    await assert.rejects(moveFunds(broken as unknown as ExchangePort, () => {}, 0, transfer('SUI', '1'),
        { timeoutMs: 10, intervalMs: 1 }), /gate_read_failed/)
})

// Emulate a Gate spot account: one trade balance per currency, credited only after the deposit is reported.
function gateSpot(t: TestContext, path: 1 | 2, credited: string, creditAfterReads: number) {
    const f = fixture(t)
    const k = f.kucoin as KucoinPrivateClient & { singleAccount?: boolean }
    k.singleAccount = true
    const held: Record<string, string> = { USDT: '10', CETUS: '1.9', DEEP: '0', SUI: '0' }
    const depositCurrency = path === 1 ? 'SUI' : 'DEEP'
    let depositSeen = false, creditReads = 0
    const deposits = k.listDeposits
    k.listDeposits = async (currency, start) => {
        if (currency === depositCurrency) depositSeen = true
        return deposits(currency, start)
    }
    k.getAccounts = async (currency = '') => {
        if (currency === depositCurrency && depositSeen && ++creditReads > creditAfterReads) held[currency] = credited
        if (currency === 'SUI' && path === 2 && f.events.includes('buy-sui')) held.SUI = '5'
        return spot(currency, held[currency] ?? '0')
    }
    Object.assign(f.deps, { spotCredit: { timeoutMs: 300, intervalMs: 2 } })
    return { ...f, creditReads: () => creditReads, k }
}

for (const path of [1, 2] as const) {
    const run = path === 1
        ? (deps: Parameters<typeof executePath1>[1]) => executePath1({ ...first, returnSuiToCex: true }, deps)
        : (deps: Parameters<typeof executePath2>[1]) => executePath2({ ...second, returnSuiToCex: true }, deps)
    const sold = path === 1 ? 'SUI-USDT' : 'DEEP-USDT'

    test('Path ' + path + ': singleAccount waits for the delayed spot credit after deposit, then sells', async t => {
        const credited = path === 1 ? '1.1' : '2.2'
        const g = gateSpot(t, path, credited, 3)
        const result = await run(g.deps)
        assert.equal(result.state, 'settled', result.reason + ' ' + result.detail)
        assert.ok(g.creditReads() > 3, 'kept polling while the spot credit was missing')
        assert.ok([...g.orders.values()].some(x => x.symbol === sold && x.side === 'sell'))
        assert.ok(!g.events.some(e => e.startsWith('move-')), 'singleAccount never inner-transfers')
    })

    test('Path ' + path + ': singleAccount fails closed with spot_credit_missing when the credit never arrives', async t => {
        const g = gateSpot(t, path, '0', Infinity)
        const result = await run(g.deps)
        assert.equal(result.state, 'manual_reconcile_required')
        assert.equal(result.reason, 'spot_credit_missing')
        assert.ok(g.creditReads() > 1, 'polled more than once before failing')
        assert.ok(![...g.orders.values()].some(x => x.side === 'sell'), 'never sold without the credit')
        assert.ok(loadRecords(g.ledgerPath).some(r => r.state === 'kucoin_deposit_credited'))
    })
}
