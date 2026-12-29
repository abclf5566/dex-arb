import assert from 'node:assert/strict'
import test from 'node:test'
import { AFTERMATH_FEE_CAP_BPS, verifyEffects } from '../src/execution/kucoin-sui/suiChecks.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import type { Effects, Swap } from '../src/execution/kucoin-sui/types.ts'

const owner = '0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07'
const remote = '0x' + 'b'.repeat(64)
const attacker = '0x' + 'c'.repeat(64)
const feeReceiver = '0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777'
const ika = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA'
const usdc = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

const ikaAmountRaw = 62_627_679_000_000n
const suiOutRaw = 51_523_436_231n
const gas = 1_412_043n

const reverseSwap: Swap = {
    kind: 'swap', owner, recipient: owner, coinIn: ika, coinOut: SUI_TOKEN.coinType,
    amountRaw: ikaAmountRaw, minOutRaw: 51_000_000_000n, funding: 'addressBalance', protocols: ['Cetus', 'Turbos', 'Aftermath']
}

function makeEffects(extra: Effects['balanceChanges'] = []): Effects {
    return {
        success: true, digest: 'sim-ika', gasEffects: { netRaw: gas },
        balanceChanges: [
            { owner, coinType: ika, amount: -ikaAmountRaw },
            { owner, coinType: SUI_TOKEN.coinType, amount: suiOutRaw - gas },
            ...extra
        ]
    }
}

test('Path 1 reverse swap accepts Aftermath fee/dust in non-SUI coinIn within the 100 bps default cap of amountRaw', () => {
    // Exact Gate IKA Path 1 mainnet simulation balanceChanges
    const res = verifyEffects(reverseSwap, makeEffects([{ owner: feeReceiver, coinType: ika, amount: 418_714_955n }]))
    assert.equal(res.output, suiOutRaw)
    assert.equal(res.gas, gas)

    // Exact 100 bps boundary (amount * 100n === amountRaw) passes; +1 raw unit fails
    const maxAllowed = ikaAmountRaw / 100n
    assert.equal(verifyEffects(reverseSwap, makeEffects([{ owner: feeReceiver, coinType: ika, amount: maxAllowed }])).output, suiOutRaw)
    assert.throws(
        () => verifyEffects(reverseSwap, makeEffects([{ owner: feeReceiver, coinType: ika, amount: maxAllowed + 1n }])),
        /invalid effects: unexpected_credit/
    )
})

test('Path 1 reverse swap still rejects coinIn credits to non-Aftermath addresses or unrelated coins', () => {
    assert.throws(
        () => verifyEffects(reverseSwap, makeEffects([{ owner: attacker, coinType: ika, amount: 1n }])),
        /invalid effects: unexpected_credit/
    )
    assert.throws(
        () => verifyEffects(reverseSwap, makeEffects([{ owner: feeReceiver, coinType: usdc, amount: 1n }])),
        /invalid effects: unexpected_credit/
    )
})

test('transfer never allows credits to Aftermath fee receiver', () => {
    const transfer: Swap = {
        kind: 'transfer', owner, recipient: remote, coinIn: SUI_TOKEN.coinType, coinOut: SUI_TOKEN.coinType,
        amountRaw: 1_000_000n, minOutRaw: 1_000_000n, funding: 'addressBalance', protocols: []
    }
    const effects: Effects = {
        success: true, digest: 'sim-tx', gasEffects: { netRaw: gas },
        balanceChanges: [
            { owner, coinType: SUI_TOKEN.coinType, amount: -1_000_000n - gas },
            { owner: remote, coinType: SUI_TOKEN.coinType, amount: 1_000_000n },
            { owner: feeReceiver, coinType: SUI_TOKEN.coinType, amount: 1n }
        ]
    }
    assert.throws(() => verifyEffects(transfer, effects), /invalid effects: unexpected_credit/)
})

test('swap fee cap is configurable and accepts the 66.7 bps Gate TURBOS Aftermath fee by default', () => {
    const fee = suiOutRaw * 667n / 100_000n
    const withFee = makeEffects([{ owner: feeReceiver, coinType: SUI_TOKEN.coinType, amount: fee }])
    assert.equal(verifyEffects(reverseSwap, withFee).output, suiOutRaw)
    assert.equal(AFTERMATH_FEE_CAP_BPS, 100)
    assert.throws(() => verifyEffects(reverseSwap, withFee, 20), /invalid effects: unexpected_credit/)
    assert.throws(() => verifyEffects(reverseSwap, withFee, 10_001), /invalid fee cap bps/)
})
