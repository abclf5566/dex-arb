import assert from 'node:assert/strict'
import test from 'node:test'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { reservedSui } from '../src/execution/kucoin-sui/concurrencyGuards.ts'
import { executePath1, executePath2 } from '../src/execution/kucoin-sui/index.ts'
import { fixture, first, second, owner, sui } from './closedLoopFixture.ts'

for (const atomicDepositPtb of [true, false]) {
    test('Path 2 releases reservedSui after on-chain spend so concurrent Path 1 does not double-deduct, atomic=' + atomicDepositPtb, async t => {
        const f = fixture(t)
        const baseBalance = f.deps.balance
        // Wallet starts at 3.5 SUI; Path 2 spends 1.0 SUI ($2 at mid=$2) -> 2.5 SUI left (free after Path 1 gas = 2.3 >= 2.0 SUI).
        // Without releasing reservedSui (~1.1 SUI) after Path 2's on-chain spend, free = 2.5 - 1.3 = 1.2 < 2.0 SUI -> false retain_native.
        let p2Spent = false
        let paused = false
        let releaseP2Credit!: () => void
        const p2InCredit = new Promise<void>(resolve => {
            const origListDeposits = f.kucoin.listDeposits
            f.kucoin.listDeposits = async (currency, start) => {
                if (currency === 'DEEP' && !paused) {
                    paused = true
                    resolve()
                    await new Promise<void>(r => { releaseP2Credit = r })
                }
                const res = await origListDeposits(currency, start)
                if (currency === 'DEEP' && atomicDepositPtb) {
                    return { items: res.items.map(item => ({ ...item, walletTxId: 'p2' })) }
                }
                return res
            }
        })
        const origSign = f.adapter.signAndExecute
        f.adapter.signAndExecute = async bytes => {
            const res = await origSign(bytes)
            if (res.digest === 'p2') p2Spent = true
            return res
        }
        f.deps.balance = async (a, coin) => {
            const rawBal = await baseBalance(a, coin)
            if (coin !== sui) return rawBal
            return rawBal - 6_500_000_000n - (p2Spent ? 1_000_000_000n : 0n)
        }

        const p2Promise = executePath2({ ...second, atomicDepositPtb }, f.deps)
        await p2InCredit
        assert.equal(reservedSui(owner), 0n, 'reservedSui must be released once Path 2 on-chain spend is confirmed')

        const p1Result = await executePath1({ ...first, atomicDepositPtb: true }, f.deps)
        releaseP2Credit()
        const p2Result = await p2Promise

        assert.equal(p1Result.state, 'settled', p1Result.detail)
        assert.equal(p1Result.disposition, 'return_to_cex')
        assert.equal(p2Result.state, 'settled', p2Result.detail)
        assert.equal(reservedSui(owner), 0n)
    })
}

test('Path 2 holds reservedSui before on-chain spend and releases on pre-spend failure', async t => {
    const f = fixture(t)
    let observedReserved = 0n
    f.kucoin.getDepositAddress = async () => {
        observedReserved = reservedSui(owner)
        throw Error('deposit_address_unavailable')
    }
    const result = await executePath2({ ...second, atomicDepositPtb: true }, f.deps)
    assert.equal(result.state, 'aborted')
    assert.ok(observedReserved > 1_000_000_000n, 'Path 2 must hold reservedSui before on-chain spend')
    assert.equal(reservedSui(owner), 0n, 'Path 2 must release reservedSui on pre-spend abort')
})

test('closed-loop Path 1 forces return_to_cex even when wallet SUI is below refillBelowRaw, while live watch retains', async t => {
    // Low SUI balance: 1.5 SUI (< 2.0 SUI refillBelowRaw, > 0.5 SUI gas reserve + 0.2 SUI tx gas).
    const lowBalance = 1_500_000_000n

    const fLive = fixture(t)
    const liveBaseBalance = fLive.deps.balance
    fLive.deps.balance = async (a, coin) => coin === sui ? lowBalance : liveBaseBalance(a, coin)
    const liveResult = await executePath1({ ...first, atomicDepositPtb: true }, fLive.deps)
    assert.equal(liveResult.state, 'settled', liveResult.detail)
    assert.equal(liveResult.disposition, 'retain_native')

    const fLoop = fixture(t)
    const loopBaseBalance = fLoop.deps.balance
    fLoop.deps.balance = async (a, coin) => coin === sui ? lowBalance : loopBaseBalance(a, coin)
    const loopRun = await runClosedLoopTest([
        ...fLoop.args, '--mode', 'path1', '--symbol', 'CETUS', '--usd', '2', '--atomic-deposit-ptb', '--execute'
    ], fLoop.deps)
    assert.equal(loopRun.exitCode, 0, JSON.stringify(loopRun.results))
    assert.equal(loopRun.results[0].state, 'settled')
    assert.equal(loopRun.results[0].disposition, 'return_to_cex')
})
