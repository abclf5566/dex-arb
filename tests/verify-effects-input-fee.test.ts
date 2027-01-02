import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyEffects } from '../src/execution/corridor/suiChecks.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import type { Effects, Swap } from '../src/execution/corridor/suiChecks.ts'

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

test('Path 1 reverse swap accepts Aftermath fee/dust in non-SUI coinIn without changing the fill', () => {
    // Exact Gate IKA Path 1 mainnet simulation balanceChanges
    const res = verifyEffects(reverseSwap, makeEffects([{ owner: feeReceiver, coinType: ika, amount: 418_714_955n }]))
    assert.deepEqual({ output: res.output, gas: res.gas, spent: res.spent }, { output: suiOutRaw, gas: gas, spent: ikaAmountRaw })
})

test('swap accepts unusual signed gas and large fees while booking the exact input and output', () => {
    for (const netRaw of [-200_000_000n, 200_000_000n]) {
        const effects = makeEffects([
            { owner: feeReceiver, coinType: ika, amount: ikaAmountRaw / 100n + 1n },
            { owner: feeReceiver, coinType: usdc, amount: 1n },
            { owner: attacker, coinType: ika, amount: 1n },
            { owner: feeReceiver, coinType: SUI_TOKEN.coinType, amount: suiOutRaw },
        ])
        effects.gasEffects.netRaw = netRaw
        effects.balanceChanges[1].amount = suiOutRaw - netRaw
        const result = verifyEffects(reverseSwap, effects)
        assert.deepEqual({ output: result.output, spent: result.spent, gas: result.gas }, { output: suiOutRaw, spent: ikaAmountRaw, gas: netRaw })
    }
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
