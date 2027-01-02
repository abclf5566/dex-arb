import test from 'node:test'
import assert from 'node:assert/strict'
import { assertLoopClear, parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { loopPolicy } from '../src/core/corridors.ts'
import { corridorFor } from '../src/adapters/index.ts'

const bybit = ['--venue', 'bybit', '--mode', 'both', '--path1-symbol', 'DEEP', '--path2-symbol', 'HAEDAL']

test('Bybit closed-loop allows 6 USDT per leg and 12 USDT for mode both', () => {
    for (const usd of ['5.5', '6']) {
        const parsed = parseClosedLoopArgs([...bybit, '--usd', usd])
        assert.equal(parsed.corridor.id, 'bybit-sui')
        assert.ok(!parsed.sequential)
        assert.deepEqual(parsed.legs.map(l => l.usd), [Number(usd), Number(usd)])
        assert.equal(parsed.totalUsd, 2 * Number(usd))
    }
    assert.partialDeepStrictEqual(loopPolicy('bybit-sui'), { legUsd: 6, totalUsd: 12 })

})

test('Bybit closed-loop rejects legs above 6 and totals above 12', () => {
    assert.throws(() => parseClosedLoopArgs([...bybit, '--usd', '6.01']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--path1-usd', '6', '--path2-usd', '6.5']), /invalid_total_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--path1-usd', '6.5', '--path2-usd', '5']), /invalid_leg_usd/)
    assert.throws(() => parseClosedLoopArgs([...bybit, '--mode', 'path1', '--symbol', 'DEEP', '--usd', '6.01']), /invalid_leg_usd/)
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
