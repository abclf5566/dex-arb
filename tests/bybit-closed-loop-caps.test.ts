import test from 'node:test'
import assert from 'node:assert/strict'
import { assertLoopClear, parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { checkClosedLoopLimits, createClosedLoopCapability } from '../src/execution/corridor/closedLoopCapability.ts'
import { loopPolicy } from '../src/core/corridors.ts'
import { verifyLoop } from '../src/core/rollout.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { first } from './closedLoopFixture.ts'

const bybit = ['--venue', 'bybit', '--mode', 'both', '--path1-symbol', 'DEEP', '--path2-symbol', 'HAEDAL']

test('Bybit closed-loop allows 6 USDT per leg and 12 USDT for mode both', () => {
    for (const usd of ['5.5', '6']) {
        const parsed = parseClosedLoopArgs([...bybit, '--usd', usd])
        assert.equal(parsed.corridor.id, 'bybit-sui')
        assert.ok(!parsed.sequential)
        assert.deepEqual(parsed.legs.map(l => l.usd), [Number(usd), Number(usd)])
        assert.equal(parsed.totalUsd, 2 * Number(usd))
    }
    for (const caseValue of [12, 6] as const) assert.doesNotThrow(() => checkClosedLoopLimits(6, caseValue, 'bybit-sui'), 'case: ' + String(caseValue))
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
    for (const [case0, case1, case2] of [[6, 12.01, /invalid_total_usd/], [6.01, 12, /invalid_leg_usd/]] as const) assert.throws(() => checkClosedLoopLimits(case0, case1, 'bybit-sui'), case2, 'case: ' + [case0, case1, case2].map(String).join(', '))
})

test('KuCoin and Gate closed-loop caps are unchanged', () => {
    for (const [case0, case1] of [['kucoin-sui', 2.5], ['gate-sui', 5]] as const) assert.partialDeepStrictEqual(loopPolicy(case0), { legUsd: case1, totalUsd: 5 }, 'case: ' + [case0, case1].map(String).join(', '))
    assert.throws(() => parseClosedLoopArgs(['--usd', '5']), /invalid_total_usd/)
    assert.equal(parseClosedLoopArgs(['--usd', '2.5']).totalUsd, 5)
    assert.throws(() => parseClosedLoopArgs(['--usd', '2.51']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs(['--venue', 'kucoin', '--usd', '3']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs(['--path1-usd', '2.5', '--path2-usd', '3']), /invalid_total_usd/)
    const gate = parseClosedLoopArgs(['--venue', 'gate', '--usd', '5'])
    assert.ok(gate.sequential && gate.totalUsd === 10)
    assert.throws(() => parseClosedLoopArgs(['--venue', 'gate', '--usd', '5', '--usd', '5.01']))
    for (const caseValue of ['5.01', '6'] as const) assert.throws(() => parseClosedLoopArgs(['--venue', 'gate', '--usd', caseValue]), 'case: ' + String(caseValue))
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
    for (const [table0, table1, table2, table3] of [['bybit', 'bybit-sui', 6, 6.01], ['gate', 'gate-sui', 5, 5.01], ['kucoin', 'kucoin-sui', 2.5, 2.51]] as const) {
        assert.deepEqual(verifyLoop(corridorFor(table0), rows(table1, table2), ids), { ids }, 'case: ' + [table0, table1, table2, table3].map(String).join(', '))
        assert.throws(() => verifyLoop(corridorFor(table0), rows(table1, table3), ids), /incomplete_loop/, 'case: ' + [table0, table1, table2, table3].map(String).join(', '))
    }
    const gate = corridorFor('gate')
    const evidence = rows(gate.id, 5).map(r => ({ ...r, symbol: 'CETUS' }))
    const one = evidence.filter(r => r.path === 1), two = evidence.filter(r => r.path === 2)
    assert.deepEqual(verifyLoop(gate, evidence, ids), { ids })
    assert.throws(() => verifyLoop(gate, [], ids), /sequential/)
    assert.throws(() => verifyLoop(gate, [one[0], ...two, ...one.slice(1)], ids), /sequential/)
    assert.throws(() => verifyLoop(gate, [...one, ...two.map(r => ({ ...r, usd: 5.01 }))], ids), /incomplete_loop/)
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
