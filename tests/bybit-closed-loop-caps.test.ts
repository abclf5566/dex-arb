import test from 'node:test'
import assert from 'node:assert/strict'
import { assertLoopClear, parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { checkClosedLoopLimits, createClosedLoopCapability } from '../src/execution/kucoin-sui/closedLoopCapability.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { verifyLoop } from '../src/core/rollout.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { first } from './closedLoopFixture.ts'

const bybit = ['--venue', 'bybit', '--mode', 'both', '--path1-symbol', 'DEEP', '--path2-symbol', 'HAEDAL']

test('Bybit closed-loop allows 6 USDT per leg and 12 USDT for mode both', () => {
    for (const usd of ['5.5', '6']) {
        const parsed = parseClosedLoopArgs([...bybit, '--usd', usd, '--atomic-deposit-ptb'])
        assert.equal(parsed.corridor.id, 'bybit-sui')
        assert.ok(!parsed.sequential)
        assert.deepEqual(parsed.legs.map(l => l.usd), [Number(usd), Number(usd)])
        assert.equal(parsed.totalUsd, 2 * Number(usd))
    }
    assert.doesNotThrow(() => checkClosedLoopLimits(6, 12, 'bybit-sui'))
    assert.doesNotThrow(() => checkClosedLoopLimits(6, 6, 'bybit-sui'))
    assert.partialDeepStrictEqual(loopPolicy('bybit-sui'), { legUsd: 6, totalUsd: 12 })
    const cap = createClosedLoopCapability({ corridorId: 'bybit-sui', tradeId: 'cl1-bybit', path: 1, symbol: 'DEEP',
        allowLossTest: false, ledgerPath: '/tmp/dex-arb-bybit-cap-test.jsonl', legUsd: 6, totalUsd: 12 })
    assert.equal(cap.legUsd, 6)
})

test('Bybit closed-loop rejects legs above 6 and totals above 12', () => {
    assert.throws(() => parseClosedLoopArgs([...bybit, '--usd', '6.01']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--path1-usd', '6', '--path2-usd', '6.5']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--path1-usd', '6.5', '--path2-usd', '5']), /invalid_leg_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--mode', 'path1', '--symbol', 'DEEP', '--usd', '6.01']), /invalid_leg_usd/)
    assert.throws(() => checkClosedLoopLimits(6, 12.01, 'bybit-sui'), /invalid_total_usd/)
    assert.throws(() => checkClosedLoopLimits(6.01, 12, 'bybit-sui'), /invalid_leg_usd/)
})

test('KuCoin and Gate closed-loop caps are unchanged', () => {
    assert.partialDeepStrictEqual(loopPolicy('kucoin-sui'), { legUsd: 2.5, totalUsd: 5 })
    assert.partialDeepStrictEqual(loopPolicy('gate-sui'), { legUsd: 5, totalUsd: 5 })
    assert.throws(() => loopPolicy('unknown-sui'), /missing_loop_policy/)
    assert.equal(parseClosedLoopArgs(['--usd', '2.5']).totalUsd, 5)
    assert.throws(() => parseClosedLoopArgs(['--usd', '2.51']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs(['--venue', 'kucoin', '--usd', '3']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs(['--path1-usd', '2.5', '--path2-usd', '3']), /invalid_total_usd/)
    const gate = parseClosedLoopArgs(['--venue', 'gate', '--usd', '5'])
    assert.ok(gate.sequential && gate.totalUsd === 10)
    assert.throws(() => parseClosedLoopArgs(['--venue', 'gate', '--usd', '5.01']))
    assert.throws(() => parseClosedLoopArgs(['--venue', 'gate', '--usd', '6']))
})

test('loop evidence accepts Bybit 6 USDT legs and keeps KuCoin and Gate leg caps', () => {
    const flow = {
        1: ['planned', 'kucoin_order_placed', 'kucoin_order_filled', 'kucoin_withdraw_transfer_pending', 'withdrawal_submitted',
            'withdrawal_confirmed_onchain', 'sui_swap_confirmed', 'sui_deposit_submitted', 'kucoin_deposit_credited',
            'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'settled'],
        2: ['planned', 'sui_swap_submitted', 'sui_swap_confirmed', 'sui_deposit_submitted', 'kucoin_deposit_credited',
            'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'kucoin_sui_bought', 'kucoin_sui_transfer_pending',
            'withdrawal_submitted', 'withdrawal_confirmed_onchain', 'settled']
    } as const
    const rows = (corridorId: string, usd: number) => ([1, 2] as const).flatMap(path => flow[path].map(state => ({
        corridorId, dryRun: false, symbol: 'DEEP', assetId: first.target.coinType, usd, before: { sui: '10' },
        after: { sui: '11' }, reference: 'digest', realizedUsd: 0.02, at: 1, path, state, tradeId: 'id' + path
    })))
    const ids = ['id1', 'id2']
    assert.deepEqual(verifyLoop(corridorFor('bybit'), rows('bybit-sui', 6), ids), { ids })
    assert.throws(() => verifyLoop(corridorFor('bybit'), rows('bybit-sui', 6.01), ids), /incomplete_loop/)
    assert.deepEqual(verifyLoop(corridorFor('gate'), rows('gate-sui', 5), ids), { ids })
    assert.throws(() => verifyLoop(corridorFor('gate'), rows('gate-sui', 5.01), ids), /incomplete_loop/)
    assert.deepEqual(verifyLoop(corridorFor('kucoin'), rows('kucoin-sui', 2.5), ids), { ids })
    assert.throws(() => verifyLoop(corridorFor('kucoin'), rows('kucoin-sui', 2.51), ids), /incomplete_loop/)
})

test('Bybit migration keeps unresolved legacy tests blocked without inheriting other corridors', () => {
    const c = corridorFor('bybit')
    const path = loopPolicy(c.id).ledger
    const old = loopPolicy('kucoin-sui').ledger
    assert.notEqual(path, old)
    const pending = { corridorId: c.id, tradeId: 'fixture', at: 1, usd: 5, dryRun: false,
        path: 1, symbol: 'DEEP', state: 'manual_reconcile_required' } as const
    const other = { ...pending, corridorId: 'kucoin-sui' }
    assert.throws(() => assertLoopClear(c, path, undefined, file => file === old ? [other, pending] : []), /unresolved_loop/)
    assert.doesNotThrow(() => assertLoopClear(c, path, undefined, file =>
        file === old ? [other, pending, { ...pending, at: 2, state: 'settled' }] : []))
    assert.throws(() => assertLoopClear(c, path, undefined, file => file === path ? [pending] : []), /unresolved_loop/)
})
