import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyEffects } from '../src/execution/kucoin-sui/suiChecks.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import type { Swap } from '../src/execution/kucoin-sui/types.ts'

const owner = '0x' + 'a'.repeat(64)
const remote = '0x' + 'b'.repeat(64)
const deep = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP'
const amountRaw = 3_614_675_582n
const gas = 5_698_643n
const dust = 65_582n

const swap = (recipient = owner): Swap => ({
    kind: 'swap', owner, recipient, coinIn: SUI_TOKEN.coinType, coinOut: deep,
    amountRaw, minOutRaw: 211_935_000n, funding: 'addressBalance', protocols: []
})

function effects(intent: Swap, spentIn: bigint, output = 213_000_000n) {
    const changes = [
        { owner, coinType: SUI_TOKEN.coinType, amount: -spentIn - gas },
        { owner, coinType: deep, amount: intent.recipient === owner ? output : 0n },
        { owner: remote, coinType: deep, amount: intent.recipient === owner ? 0n : output }
    ]
    return { success: true, digest: 'sim', gasEffects: { netRaw: gas }, balanceChanges: changes.filter(c => c.amount !== 0n) }
}

test('swap accepts an unspent SUI input dust refund from a DeepBook route', () => {
    for (const recipient of [owner, remote]) {
        const intent = swap(recipient)
        assert.equal(verifyEffects(intent, effects(intent, amountRaw - dust)).output, 213_000_000n)
        assert.equal(verifyEffects(intent, effects(intent, amountRaw)).output, 213_000_000n)
    }
})

test('swap rejects spending more than the input or spending nothing', () => {
    const intent = swap()
    for (const spentIn of [amountRaw + 1n, 0n, -1n])
        assert.throws(() => verifyEffects(intent, effects(intent, spentIn)), /invalid effects/)
})

test('swap dust refund still requires the minimum output', () => {
    const intent = swap()
    assert.throws(() => verifyEffects(intent, effects(intent, amountRaw - dust, intent.minOutRaw - 1n)), /swap_output_below_minimum/)
})

test('transfer still requires the exact input amount', () => {
    const intent: Swap = { ...swap(remote), kind: 'transfer', coinOut: SUI_TOKEN.coinType, minOutRaw: amountRaw }
    const make = (spentIn: bigint) => ({
        success: true, digest: 'sim', gasEffects: { netRaw: gas }, balanceChanges: [
            { owner, coinType: SUI_TOKEN.coinType, amount: -spentIn - gas },
            { owner: remote, coinType: SUI_TOKEN.coinType, amount: amountRaw }
        ]
    })
    assert.equal(verifyEffects(intent, make(amountRaw)).output, amountRaw)
    for (const spentIn of [amountRaw - dust, amountRaw + 1n])
        assert.throws(() => verifyEffects(intent, make(spentIn)), /invalid effects/)
})
