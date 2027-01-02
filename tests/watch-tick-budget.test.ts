import test from 'node:test'
import assert from 'node:assert/strict'
import { tickTimeoutMs } from '../scripts/exec-kucoin-sui.ts'
import { startupDelayMs } from '../scripts/watch.ts'

test('watch tick budget respects explicit seconds and routing defaults', () => {
    for (const [case0, case1] of [[true, 60000], [false, 30000]] as const) assert.equal(tickTimeoutMs(undefined, case0), case1, 'case: ' + [case0, case1].map(String).join(', '))
    for (const routed of [true, false]) assert.equal(tickTimeoutMs('20', routed), 20000)
})

test('corridors start three seconds apart starting immediately', () => {
    assert.deepEqual([0, 1, 2, 3].map(startupDelayMs), [0, 3000, 6000, 9000])
})
