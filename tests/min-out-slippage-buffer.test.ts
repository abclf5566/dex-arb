import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fixture, request, target } from './engineFixture.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, swapMinOut, verify } from '../src/execution/kucoin-sui/index.ts'

const lot = 1_000_000_000n
const quoted = 10_050_000_000n
const config = { ...defaults, liveTradingEnabled: true }

async function setup(t: TestContext) {
    const f = fixture(t, 2, quoted)
    const api = f.deps.publicClients!
    const chain = (await api.fetchKucoinCurrencySui!(target.kucoinCurrency))!
    api.fetchKucoinCurrencySui = async () => ({ ...chain, precision: 8 })
    api.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '1', baseMinSize: '1' })
    api.fetchKucoinOrderbook = async () => ({ asks: [[.01, 100000]], bids: [[2.02, 100000]] })
    api.fetchAftermathQuote = async () => ({ coinOutRaw: quoted, protocols: ['Cetus'] })
    return api
}

test('loss-test P2 keeps the full DEX slippage budget below the quoted lot boundary', async t => {
    const api = await setup(t)
    const plan = await verify(2, { ...request, atomicDepositPtb: true }, config, [], api, true)
    assert.equal(plan.lot, lot)
    assert.equal(plan.sellableRaw, 10_000_000_000n)
    assert.equal(plan.dexSlippageBps, config.maxSlippageBps)
    const floor = quoted * BigInt(10000 - plan.dexSlippageBps) / 10000n
    assert.ok(floor < plan.sellableRaw)
    assert.equal(plan.requiredOutputRaw, lot)
    assert.equal(swapMinOut(plan, plan.amount), floor)
})

test('production P2 keeps the quoted lot boundary when losing one lot breaks the edge threshold', async t => {
    const api = await setup(t)
    const plan = await verify(2, { ...request, atomicDepositPtb: true }, config, [], api, false)
    assert.ok(plan.edge > 0)
    assert.equal(plan.requiredOutputRaw, 10_000_000_000n)
    assert.equal(swapMinOut(plan, plan.amount), quoted * BigInt(10000 - plan.dexSlippageBps) / 10000n)
})
