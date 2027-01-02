import test from 'node:test'
import assert from 'node:assert/strict'
import { reserveUsdtCapacity, reservedUsdt } from '../src/execution/corridor/concurrencyGuards.ts'
import { settlementPnl } from '../src/execution/corridor/engineHelpers.ts'

test('reserveUsdtCapacity tracks per-account USDT reservations and blocks overspend', () => {
    const r1 = reserveUsdtCapacity('kucoin', 'main', 60n, 100n)
    for (const [case0, case1] of [['kucoin', 60n], ['gate', 0n]] as const) assert.equal(reservedUsdt(case0, 'main'), case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.throws(() => reserveUsdtCapacity('kucoin', 'main', 50n, 100n), /insufficient_kucoin_usdt/)
    const r2 = reserveUsdtCapacity('kucoin', 'main', 40n, 100n)
    assert.equal(reservedUsdt('kucoin', 'main'), 100n)
    r1()
    assert.equal(reservedUsdt('kucoin', 'main'), 40n)
    r2()
    assert.equal(reservedUsdt('kucoin', 'main'), 0n)
})

test('settlementPnl computes strictly from trade deltas regardless of shared wallet balances', () => {
    assert.equal(settlementPnl(2, 10_000_000n, -10, 6_010_000_000n), 2)
    assert.equal(settlementPnl(2, 10_000_000n, 0, 0n, 500_000_000n), 1)
})
