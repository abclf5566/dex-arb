import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { executeSui, verifyEffects } from '../src/execution/corridor/suiSwapAdapter.ts'
import { SUI_TOKEN, USDC_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import type { Effects, SuiAdapter, Swap } from '../src/execution/corridor/types.ts'

// Mainnet read-only simulation of the CETUS exit on 2026-12-30.
const fixture = JSON.parse(readFileSync(new URL('./fixtures-intermediate-credits.json', import.meta.url), 'utf8'))
const feeReceiver = '0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777'
const third = '0x' + 'c'.repeat(64)
const ns = '0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS'
const usdc = USDC_TOKEN.coinType

function load(extra: { owner: string; coinType: string; amount: bigint }[] = []): { intent: Swap; effects: Effects } {
    const f = structuredClone(fixture.cetus)
    const intent: Swap = { ...f.intent, amountRaw: BigInt(f.intent.amountRaw), minOutRaw: BigInt(f.intent.minOutRaw) }
    const gas = Object.fromEntries(Object.entries(f.effects.gasEffects).map(([k, v]) => [k, BigInt(v as string)]))
    const effects: Effects = {
        ...f.effects, gasEffects: gas as Effects['gasEffects'],
        balanceChanges: [...f.effects.balanceChanges.map((c: Effects['balanceChanges'][number]) =>
            ({ ...c, amount: BigInt(c.amount) })), ...extra],
    }
    return { intent, effects }
}
const owner: string = fixture.cetus.intent.owner
const cetus: string = fixture.cetus.intent.coinIn
const check = (extra: Effects['balanceChanges']) => {
    const { intent, effects } = load(extra)
    return verifyEffects(intent, effects)
}

test('actual CETUS exit accepts the small Aftermath fee paid in intermediate NS', () => {
    const { intent, effects } = load()
    const result = verifyEffects(intent, effects)
    assert.equal(result.output, 139_711_995_663n)
    assert.deepEqual(result.intermediateFees?.map(c => [c.coinType, c.amountRaw]), [[ns, '122794']])
    assert.equal(result.intermediateDust, undefined)
    assert.throws(() => verifyEffects({ ...intent, completeRoute: undefined }, effects), /unexpected_credit/)
})

test('owner USDC dust from an intermediate route passes and is recorded with its USD value', () => {
    const dust = fixture.observedMmtOwnerDust
    const result = check([{ owner, coinType: dust.coinType, amount: BigInt(dust.amount) }])
    assert.equal(result.intermediateDust?.length, 1)
    const credit = result.intermediateDust![0]!
    assert.equal(credit.coinType, usdc)
    assert.equal(credit.amountRaw, '3021')
    assert.ok(Math.abs((credit.estimatedUsd ?? 0) - 0.003021) < 1e-12)
})

test('owner dust above the aggregate 10 bps cap or in a coin outside the route is blocked', () => {
    // About 0.0786 USD is 10 bps of this ~78.6 USD trade.
    assert.doesNotThrow(() => check([{ owner, coinType: usdc, amount: 70_000n }]))
    assert.throws(() => check([{ owner, coinType: usdc, amount: 100_000n }]), /unexpected_owner_credit/)
    assert.throws(() => check([
        { owner, coinType: usdc, amount: 50_000n },
        { owner, coinType: ns, amount: 150_000_000n },
    ]), /unexpected_owner_credit/)
    assert.throws(() => check([{ owner, coinType: '0x' + 'd'.repeat(64) + '::usdc::USDC', amount: 1n }]),
        /unexpected_owner_credit/)
})

test('third-party addresses cannot receive any coin', () => {
    for (const coinType of [usdc, ns, cetus, SUI_TOKEN.coinType])
        assert.throws(() => check([{ owner: third, coinType, amount: 1n }]), /unexpected_credit/)
    const { intent, effects } = load()
    const sui = effects.balanceChanges.find(c => c.owner === owner && c.coinType === SUI_TOKEN.coinType)!
    const delivered = sui.amount + effects.gasEffects.netRaw
    sui.amount = -effects.gasEffects.netRaw
    effects.balanceChanges.push({ owner: third, coinType: SUI_TOKEN.coinType, amount: delivered })
    assert.doesNotThrow(() => verifyEffects({ ...intent, recipient: third }, effects))
    effects.balanceChanges.push({ owner: third, coinType: usdc, amount: 1n })
    assert.throws(() => verifyEffects({ ...intent, recipient: third }, effects), /unexpected_recipient_coin/)
})

test('Aftermath intermediate fees and combined fees above the cap are blocked', () => {
    assert.throws(() => check([{ owner: feeReceiver, coinType: ns, amount: 400_000_000n }]), /unexpected_credit/)
    assert.throws(() => check([{ owner: feeReceiver, coinType: usdc, amount: 790_000n }]), /unexpected_credit/)
    assert.throws(() => check([
        { owner: feeReceiver, coinType: usdc, amount: 450_000n },
        { owner: feeReceiver, coinType: cetus, amount: 22_060_146_400n },
    ]), /unexpected_credit/)
    assert.throws(() => check([
        { owner: feeReceiver, coinType: '0x' + 'd'.repeat(64) + '::usdc::USDC', amount: 1n },
    ]), /unexpected_credit/)
    const { intent, effects } = load()
    assert.throws(() => verifyEffects(intent, effects, 0), /unexpected_credit/)
})

test('transfers still cannot pay the fee receiver and swaps still enforce minimum output', () => {
    const transfer: Swap = {
        kind: 'transfer', owner, recipient: third, coinIn: cetus, coinOut: cetus, amountRaw: 1000n,
        minOutRaw: 1000n, funding: 'addressBalance', protocols: [], completeRoute: fixture.cetus.intent.completeRoute,
    }
    for (const coinType of [cetus, ns, usdc]) {
        assert.throws(() => verifyEffects(transfer, {
            success: true, gasEffects: { netRaw: 1n },
            balanceChanges: [
                { owner, coinType: cetus, amount: -1000n },
                { owner, coinType: SUI_TOKEN.coinType, amount: -1n },
                { owner: third, coinType: cetus, amount: 1000n },
                { owner: feeReceiver, coinType: coinType, amount: 1n },
            ],
        }), /unexpected_credit/)
    }
    const { intent, effects } = load([{ owner, coinType: usdc, amount: 1n }])
    assert.throws(() => verifyEffects({ ...intent, minOutRaw: 139_711_995_664n }, effects), /swap_output_below_minimum/)
})

test('entry swaps apply the same intermediate dust and fee rules', () => {
    const hop = (type: string, amount: bigint) => ({ type, amount: String(amount) + 'n' })
    const a = hop(SUI_TOKEN.coinType, 100_000_000_000n), b = hop(usdc, 50_000_000n), c = hop(cetus, 3_000_000_000_000n)
    const intent: Swap = {
        kind: 'swap', owner, recipient: owner, coinIn: SUI_TOKEN.coinType, coinOut: cetus,
        amountRaw: 100_000_000_000n, minOutRaw: 2_900_000_000_000n, funding: 'addressBalance', protocols: [],
        completeRoute: { coinIn: a, coinOut: c, routes: [{ coinIn: a, coinOut: c,
            paths: [{ coinIn: a, coinOut: b }, { coinIn: b, coinOut: c }] }] },
    }
    const e = (extra: Effects['balanceChanges']): Effects => ({
        success: true, gasEffects: { netRaw: 1n },
        balanceChanges: [{ owner, coinType: SUI_TOKEN.coinType, amount: -100_000_000_001n },
            { owner, coinType: cetus, amount: 3_000_000_000_000n }, ...extra],
    })
    assert.equal(verifyEffects(intent, e([{ owner, coinType: usdc, amount: 10n }])).intermediateDust?.[0]?.amountRaw, '10')
    assert.doesNotThrow(() => verifyEffects(intent, e([{ owner: feeReceiver, coinType: usdc, amount: 500_000n }])))
    assert.throws(() => verifyEffects(intent, e([{ owner: feeReceiver, coinType: usdc, amount: 500_001n }])),
        /unexpected_credit/)
    assert.throws(() => verifyEffects(intent, e([{ owner, coinType: usdc, amount: 50_001n }])), /unexpected_owner_credit/)
})

test('execution verifies the builder fallback route and logs dust before and after execution', async t => {
    const { intent, effects } = load([{ owner, coinType: usdc, amount: 3021n }])
    const logs: string[] = []
    t.mock.method(console, 'error', (line: string) => { logs.push(line) })
    const adapter: SuiAdapter = {
        build: async () => ({ bytes: new Uint8Array([1]), onChainMinOutRaw: intent.minOutRaw,
            funding: 'addressBalance', completeRoute: intent.completeRoute }),
        simulateTransaction: async () => effects,
        // In-memory mock only.
        signAndExecute: async () => effects,
    }
    const result = await executeSui({ ...intent, completeRoute: undefined }, adapter, true)
    assert.equal(result.intermediateDust?.[0]?.amountRaw, '3021')
    const events = logs.map(l => JSON.parse(l)).filter(x => x.event === 'sui_intermediate_credits')
    assert.deepEqual(events.map(x => x.phase), ['simulation', 'executed'])
    for (const event of events) {
        assert.equal(event.intermediateDust[0].coinType, usdc)
        assert.equal(event.intermediateDust[0].amountRaw, '3021')
        assert.equal(event.intermediateDust[0].estimatedUsd, 0.003021)
    }
})
