import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { verifyEffects } from '../src/execution/corridor/suiSwapAdapter.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import type { Effects, Swap } from '../src/execution/corridor/suiChecks.ts'

// Mainnet read-only simulation of the CETUS exit on 2026-12-30.
const fixture = JSON.parse(readFileSync(new URL('./fixtures-intermediate-credits.json', import.meta.url), 'utf8'))
const feeReceiver = '0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777'
const third = '0x' + 'c'.repeat(64)
const ns = '0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS'
const usdc = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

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

test('CETUS exit books the same fill with intermediate fees, owner dust and third-party credits', () => {
    const { intent, effects } = load()
    const result = verifyEffects({ ...intent, completeRoute: undefined }, effects)
    assert.equal(result.output, 139_711_995_663n)
    const dust = fixture.observedMmtOwnerDust
    for (const extra of [
        [{ owner, coinType: dust.coinType, amount: BigInt(dust.amount) }],
        [{ owner, coinType: usdc, amount: 100_000n }, { owner, coinType: ns, amount: 150_000_000n }],
        [{ owner, coinType: '0x' + 'd'.repeat(64) + '::usdc::USDC', amount: 1n }],
        [{ owner: feeReceiver, coinType: ns, amount: 400_000_000n },
            { owner: feeReceiver, coinType: usdc, amount: 790_000n },
            { owner: feeReceiver, coinType: cetus, amount: 22_060_146_400n }],
        [usdc, ns, cetus, SUI_TOKEN.coinType].map(coinType => ({ owner: third, coinType, amount: 1n })),
    ]) {
        const actual = check(extra)
        assert.equal(actual.spent, result.spent)
        assert.equal(actual.output, result.output)
    }
})

test('only the specified recipient’s coinOut counts toward the minimum', () => {
    const { intent, effects } = load([{ owner: third, coinType: usdc, amount: 1n }])
    const remote = { ...intent, recipient: third }
    const credit = { owner: third, coinType: intent.coinOut, amount: intent.minOutRaw }
    effects.balanceChanges.push(credit)
    assert.equal(verifyEffects(remote, effects).output, intent.minOutRaw)
    credit.amount--
    assert.throws(() => verifyEffects(remote, effects), /swap_output_below_minimum/)
})

test('transfers still cannot pay the fee receiver and swaps still enforce minimum output', () => {
    const sui = SUI_TOKEN.coinType
    for (const coinType of [cetus, ns, usdc, sui]) {
        const native = coinType === sui
        const token = native ? sui : cetus
        const amount = native ? 1_000_000n : 1000n, gas = native ? 1_412_043n : 1n
        const transfer: Swap = {
            kind: 'transfer', owner, recipient: third, coinIn: token, coinOut: token,
            amountRaw: amount, minOutRaw: amount, funding: 'addressBalance', protocols: [],
            completeRoute: native ? undefined : fixture.cetus.intent.completeRoute,
        }
        assert.throws(() => verifyEffects(transfer, {
            success: true, digest: native ? 'sim-tx' : undefined, gasEffects: { netRaw: gas },
            balanceChanges: [
                { owner, coinType: token, amount: native ? -amount - gas : -amount },
                ...(native ? [] : [{ owner, coinType: sui, amount: -gas }]),
                { owner: third, coinType: token, amount },
                { owner: feeReceiver, coinType, amount: 1n },
            ],
        }), /invalid effects: unexpected_credit/)
    }
    const { intent, effects } = load([{ owner, coinType: usdc, amount: 1n }])
    assert.throws(() => verifyEffects({ ...intent, minOutRaw: 139_711_995_664n }, effects), /swap_output_below_minimum/)
})

test('entry swap ignores intermediate fees and dust without route metadata', () => {
    const intent: Swap = {
        kind: 'swap', owner, recipient: owner, coinIn: SUI_TOKEN.coinType, coinOut: cetus,
        amountRaw: 100_000_000_000n, minOutRaw: 2_900_000_000_000n, funding: 'addressBalance', protocols: [],
    }
    const result = verifyEffects(intent, {
        success: true, gasEffects: { netRaw: 1n },
        balanceChanges: [{ owner, coinType: SUI_TOKEN.coinType, amount: -100_000_000_001n },
            { owner, coinType: cetus, amount: 3_000_000_000_000n },
            { owner: feeReceiver, coinType: usdc, amount: 500_001n },
            { owner, coinType: usdc, amount: 50_001n }],
    })
    assert.equal(result.output, 3_000_000_000_000n)
    assert.equal(result.spent, intent.amountRaw)
})
