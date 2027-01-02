import { withSuiReplenishMarket } from './suiLoopFixture.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fixture, request, target } from './engineFixture.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, swapMinOut, verify } from '../src/execution/corridor/index.ts'

const lot = 1_000_000_000n
const quoted = 10_050_000_000n
const config = { ...defaults, liveTradingEnabled: true }

async function setup(t: TestContext, suiAsk = 1.85) {
    const f = fixture(t, 2, quoted)
    const api = f.deps.publicClients!
    const chain = (await api.fetchKucoinCurrencySui!(target.kucoinCurrency))!
    api.fetchKucoinCurrencySui = async () => ({ ...chain, precision: 8 })
    api.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '1', baseMinSize: '1' })
    api.fetchKucoinOrderbook = async () => ({ asks: [[.01, 100000]], bids: [[2.02, 100000]] })
    Object.assign(api, withSuiReplenishMarket(api, { suiAsk, keepSuiSymbol: true }))
    api.fetchAftermathQuote = async () => ({ coinOutRaw: quoted, protocols: ['Cetus'] })
    return api
}

test('loss-test P2 keeps the full DEX slippage budget below the quoted lot boundary', async t => {
    const api = await setup(t)
    const plan = await verify(2, { ...request, returnSuiToCex: true }, config, [], api, true)
    assert.deepEqual({ lot: plan.lot, sellableRaw: plan.sellableRaw, dexSlippageBps: plan.dexSlippageBps }, { lot: lot, sellableRaw: 10_000_000_000n, dexSlippageBps: config.maxSlippageBps })
    const floor = quoted * BigInt(10000 - plan.dexSlippageBps) / 10000n
    assert.ok(floor < plan.sellableRaw)
    assert.equal(plan.requiredOutputRaw, lot)
    assert.equal(swapMinOut(plan, plan.amount), floor)
})

test('production P2 keeps the quoted lot boundary when losing one lot breaks the edge threshold', async t => {
    // A cheaper SUI buy-back keeps the loop edge positive while losing one lot still drops it below the threshold.
    const api = await setup(t, 1.8)
    const plan = await verify(2, { ...request, returnSuiToCex: true }, config, [], api, false)
    assert.ok(plan.edge > 0)
    assert.equal(plan.requiredOutputRaw, 10_000_000_000n)
    // The quoted lot boundary is stricter than the DEX slippage floor, so the swap minimum stays at the boundary.
    assert.ok(quoted * BigInt(10000 - plan.dexSlippageBps) / 10000n < plan.requiredOutputRaw)
    assert.equal(swapMinOut(plan, plan.amount), plan.requiredOutputRaw)
})
