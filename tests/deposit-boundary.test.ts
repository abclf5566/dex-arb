import { withSuiSell } from './suiSellFixture.ts'
import { withSuiReplenishMarket } from './suiLoopFixture.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fixture, request, target } from './engineFixture.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, executePath1, executePath2, scan, swapMinOut, verify } from '../src/execution/corridor/index.ts'
import { expectedDepositRaw, floorToLot, validateDepositAmount } from '../src/execution/corridor/amounts.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const ten = 10_000_000_000n
const config = { ...defaults, liveTradingEnabled: true }
const quote = (coinOutRaw: bigint) => async () => ({ coinOutRaw, protocols: ['Cetus'] })
const market = (baseIncrement?: string) => async () => ({ enableTrading: true, feeCategory: 1, baseIncrement })

async function setup(t: TestContext, path: 1 | 2, actual = ten) {
    const f = fixture(t, path, actual)
    const api = f.deps.publicClients!
    const chain = (await api.fetchKucoinCurrencySui!(target.kucoinCurrency))!
    const sui = { ...chain, contractAddress: SUI_TOKEN.coinType }
    api.fetchKucoinCurrencySui = async asset => ({ ...(asset === 'SUI' ? sui : chain), precision: 8 })
    api.fetchKucoinSymbol = market('1')
    api.fetchKucoinOrderbook = async () => ({ asks: [[.01, 100000]], bids: [[2.02, 100000]] })
    Object.assign(api, withSuiReplenishMarket(api, { suiAsk: 1.7, keepSuiSymbol: true }))
    api.fetchAftermathQuote = quote(ten)
    f.kucoin.getDepositAddress = async currency => [{ currency, address: f.address, chain: 'sui' }]
    const build = t.mock.method(f.sui, 'build')
    return { ...f, api, build, chain, suiChain: sui }
}

test('P2 at +997 bps after SUI replenishment costs rejects a one-raw-unit simulation shortfall that would lose an entire lot', async t => {
    for (const returnSuiToCex of [false, true]) {
        const { deps, api, events, build, assertAborted } = await setup(t, 2, ten - 1n)
        const plan = await verify(2, request, config, [], api)
        assert.equal(Math.round(plan.edge), 997)
        assert.ok(plan.dexSlippageBps >= 0 && plan.dexSlippageBps <= 150)
        assert.equal(plan.sellableRaw, ten)
        assert.equal(plan.requiredOutputRaw, ten)
        const credited = expectedDepositRaw(ten - 1n, target.decimals, plan.depositPrecision)
        assert.equal(credited, 9_999_999_990n)
        assert.equal(floorToLot(credited, plan.lot), 9_000_000_000n)
        const result = await executePath2({ ...request, returnSuiToCex }, deps)
        assertAborted(result)
        assert.equal(build.mock.calls[0].arguments[0].minOutRaw, ten)
        assert.equal(result.reason, 'swap_output_below_minimum')
        assert.deepEqual(events, ['simulate'])
    }
})

test('P2 rounds the approved lot up to the first usable credit unit', async t => {
    const { api } = await setup(t, 2)
    { const suiSymbol = api.fetchKucoinSymbol! as (s?: string) => ReturnType<NonNullable<typeof api.fetchKucoinSymbol>>, base = market('10.000000005'); api.fetchKucoinSymbol = async (s?: string) => s === 'SUI-USDT' ? { ...await suiSymbol(s), baseIncrement: '0.0001', baseMinSize: '0.0001' } : base() }
    api.fetchAftermathQuote = quote(ten + 19n)
    const plan = await verify(2, request, config, [], api)
    assert.equal(plan.sellableRaw, ten + 5n)
    assert.equal(plan.requiredOutputRaw, ten + 10n)
    const sellable = (n: bigint) => floorToLot(expectedDepositRaw(n, target.decimals, plan.depositPrecision), plan.lot)
    assert.equal(sellable(plan.requiredOutputRaw), plan.sellableRaw)
    assert.equal(sellable(plan.requiredOutputRaw - 1n), 0n)
})

test('P2 confirmed output below the approved boundary stays in the wallet, with the swap digest for reconciliation', async t => {
    for (const received of [1n, 999_999_999n, ten - 1n]) {
        const { deps, sui, events, states, build, assertManual } = await setup(t, 2)
        const sign = sui.signAndExecute
        sui.signAndExecute = async bytes => {
            const effects = await sign(bytes)
            effects.balanceChanges.at(-1)!.amount = received
            return effects
        }
        const result = await executePath2({ ...request, returnSuiToCex: false }, deps)
        assertManual(result)
        assert.equal(result.reference, 'digest')
        assert.equal(result.reason, 'swap_output_below_minimum')
        assert.deepEqual(events, ['simulate', 'simulate', 'swap'])
        assert.equal(build.mock.callCount(), 1)
        assert.ok(!states().includes('sui_deposit_submitted'))
    }
})

test('atomic P1 scales the SUI minimum to a full IOC fill sized at the limit price', async t => {
    const atomic = { ...request, returnSuiToCex: true }
    const boundary = 10_127_580_000n
    for (const output of [boundary, boundary - 1n]) {
        const { deps, api, chain, order, kucoin, address, events, build, assertManual } = await setup(t, 1, output)
        chain.withdrawalMinFee = '0'
        chain.withdrawalMinSize = '1'
        api.fetchKucoinSymbol = market('0.001')
        api.fetchKucoinOrderbook = async () => ({ asks: [[1, 100]], bids: [[0.99, 100]] })
        // Scale the fixture quote with its input so the fresh post-withdrawal quote matches the actual receipt.
        api.fetchAftermathQuote = (async (...args: [string, string, bigint]) =>
            ({ coinOutRaw: 10_189_800_000n * args[2] / 19_980_000_000n, protocols: ['Cetus'] })) as typeof api.fetchAftermathQuote
        withSuiSell(deps, '0.00000001')
        const plan = await verify(1, atomic, config, [], deps.publicClients!, false)
        assert.equal(plan.amount, 19_980_000_000n)
        assert.equal(plan.requiredOutputRaw, 10_189_800_000n)
        const place = t.mock.method(kucoin, 'placeOrder')
        order.dealSize = '19.858'
        order.dealFunds = '19.858'
        order.fee = '0.019858'
        deps.balance = async (_, type) => {
            if (type === SUI_TOKEN.coinType) return 100_000_000_000n
            return events.includes('withdraw') ? 19_858_000_000n : 0n
        }
        kucoin.listDeposits = async () => ({
            items: [{ currency: 'SUI', address, amount: '10.12758', walletTxId: 'digest:0', status: 'SUCCESS' }]
        })
        const result = await executePath1(atomic, deps)
        assert.equal(place.mock.calls[0].arguments[0].size, order.dealSize)
        const swap = build.mock.calls[0].arguments[0]
        assert.equal(swap.amountRaw, 19_858_000_000n)
        // HF12: the post-withdrawal swap accepts output down to the relaxed unwind floor.
        assert.equal(swap.minOutRaw, 10_189_800_000n * 19_858_000_000n * BigInt(10000 - plan.dexSlippageBps) / (plan.amount * 10000n))
        assert.ok(swap.minOutRaw < boundary)
        if (output === boundary) {
            assert.equal(result.state, 'settled')
        } else {
            // The swap now executes; the fixed fixture credit no longer matches the short output and still needs reconciliation.
            assertManual(result)
            assert.equal(result.reason, 'deposit_amount_mismatch')
            assert.ok(events.includes('simulate'))
        }
    }
})

test('atomic P1 rounds the scaled credit up even when input exceeds the planned net amount', async t => {
    const { api, deps } = await setup(t, 1)
    api.fetchAftermathQuote = quote(11_123_456_789n)
    withSuiSell(deps, '0.00000001')
    const plan = await verify(1, { ...request, returnSuiToCex: true }, config, [], deps.publicClients!)
    assert.equal(swapMinOut(plan, plan.amount - 1n), 11_123_456_780n)
    assert.equal(swapMinOut(plan, plan.amount), 11_123_456_780n)
    assert.equal(swapMinOut(plan, plan.amount + 1n), 11_123_456_781n)
})

test('credit permits full output or the currency floor, rejecting coarser truncation, zero and intermediate remainders', () => {
    const check = (amount: string) => validateDepositAmount(amount, 3_056_950_444n, 9, 8)
    for (const [case0, case1] of [['3.056950444', 3_056_950_444n], ['3.05695044', 3_056_950_440n]] as const) assert.equal(check(case0).creditedRaw, case1, 'case: ' + [case0, case1].map(String).join(', '))
    for (const amount of ['0', '3.05695', '3.05695043', '3.056950441', '3.056950445']) {
        assert.throws(() => check(amount), /deposit_amount_mismatch/)
    }
})

for (const path of [1, 2] as const) {
    const run = path === 1 ? executePath1 : executePath2
    test('P' + path + ' checks the receiving chain minimum against the boundary before funding', async t => {
        const { deps, api, events, chain, suiChain, states } = await setup(t, path)
        const atomic = { ...request, returnSuiToCex: path === 1 }
        const boundary = path === 1 ? 11_000_000_000n : ten
        api.fetchAftermathQuote = quote(boundary + (path === 1 ? 9n : 10_000_000n))
        for (const depositMinSize of [null, undefined, Number(boundary) / 1e9, String(boundary / 10n ** 9n) + '.0000000001', '100']) {
            api.fetchKucoinCurrencySui = async asset => asset === 'SUI' ? {
                ...suiChain, precision: 8, withdrawalMinFee: '0', withdrawalMinSize: '0.01',
                depositMinSize: path === 1 ? depositMinSize : '999'
            } : { ...chain, precision: 8, depositMinSize: path === 1 ? '999' : depositMinSize }
            if (typeof depositMinSize === 'string') {
                await assert.rejects(run(atomic, deps), /below_deposit_min_size/)
                await assert.rejects(verify(path, atomic, config, [], api, true), /below_deposit_min_size/)
                if (path === 1) assert.equal((await verify(1, request, config, [], api)).requiredOutputRaw, 0n)
            } else {
                assert.equal((await verify(path, atomic, config, [], api)).requiredOutputRaw, path === 1 && depositMinSize == null ? 10_000_000_000n : boundary)
            }
        }
        assert.deepEqual(events, [])
        assert.deepEqual(states(), [])
    })

    test('P' + path + ' requires a positive exact baseIncrement even under loss opt-in', async t => {
        const { deps, api, events, states } = await setup(t, path)
        for (const increment of [undefined, '', '0', '-1', 'bad', '0.0000000001', '1.00000000000000000001']) {
            { const suiSymbol = api.fetchKucoinSymbol! as (s?: string) => ReturnType<NonNullable<typeof api.fetchKucoinSymbol>>, base = market(increment); api.fetchKucoinSymbol = async (s?: string) => s === 'SUI-USDT' ? { ...await suiSymbol(s), baseIncrement: '0.0001', baseMinSize: '0.0001' } : base() }
            await assert.rejects(run(request, deps), /invalid_increment/)
            await assert.rejects(verify(path, request, config, [], api, true), /invalid_increment/)
        }
        { const suiSymbol = api.fetchKucoinSymbol! as (s?: string) => ReturnType<NonNullable<typeof api.fetchKucoinSymbol>>, base = market('0.0000000010'); api.fetchKucoinSymbol = async (s?: string) => s === 'SUI-USDT' ? { ...await suiSymbol(s), baseIncrement: '0.0001', baseMinSize: '0.0001' } : base() }
        api.fetchAftermathQuote = quote(11_000_000_000n)
        assert.equal((await verify(path, request, config, [], api)).lot, 1n)
        assert.deepEqual(events, [])
        assert.deepEqual(states(), [])
    })
}

test('watch ranks usable credits and lots, sharing one SUI metadata request per tick', async t => {
    const { api, chain, suiChain } = await setup(t, 2)
    const reads: string[] = []
    api.fetchKucoinCurrencySui = async asset => {
        reads.push(asset)
        return asset === 'SUI' ? { ...suiChain, precision: 0, withdrawalMinFee: '0', withdrawalMinSize: '0.01' } : { ...chain, precision: 2 }
    }
    api.fetchKucoinOrderbook = async (s?: string) => s === 'SUI-USDT' ? { asks: [[2.0, 100000]], bids: [[2, 100000]] }
        : { asks: [[.01, 100000]], bids: [[2, 100000]] }
    api.fetchAftermathQuote = quote(10_129_000_000n)
    const tick = (atomic: boolean) => scan([target], [1, 2], 20, 50, { ...clients, ...api }, new AbortController().signal, new Map(), 1, atomic, { tierFractions: [1] })
    const nonAtomic = await tick(false)
    assert.deepEqual(reads, ['SUI', target.kucoinCurrency])
    assert.ok(nonAtomic.winnerByPath[1])
    assert.ok(nonAtomic.bestByPath[2]!.edge < 0)
    assert.equal(nonAtomic.winnerByPath[2], undefined)
    { const suiSymbol = api.fetchKucoinSymbol! as (s?: string) => ReturnType<NonNullable<typeof api.fetchKucoinSymbol>>, base = market('0.01'); api.fetchKucoinSymbol = async (s?: string) => s === 'SUI-USDT' ? { ...await suiSymbol(s), baseIncrement: '0.0001', baseMinSize: '0.0001' } : base() }
    const atomic = await tick(true)
    assert.equal(reads.filter(x => x === 'SUI').length, 2)
    assert.ok(atomic.bestByPath[1]!.edge < 0)
    assert.equal(atomic.winnerByPath[1], undefined)
    const plan = await verify(2, request, config, [], api)
    assert.equal(plan.sellableRaw, 10_120_000_000n)
    assert.equal(atomic.winnerByPath[2]?.edge, plan.edge)
    { const suiSymbol = api.fetchKucoinSymbol! as (s?: string) => ReturnType<NonNullable<typeof api.fetchKucoinSymbol>>, base = market(); api.fetchKucoinSymbol = async (s?: string) => s === 'SUI-USDT' ? { ...await suiSymbol(s), baseIncrement: '0.0001', baseMinSize: '0.0001' } : base() }
    assert.equal((await tick(true)).best, undefined)
})
