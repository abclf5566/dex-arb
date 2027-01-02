import { wrapMock } from './mockFixture.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { executePath1, executePath2, loadRecords } from '../src/execution/corridor/index.ts'
import { failedTxGasOnlyDelta, swapFillFromTxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { MAX_SELL_ORDERS } from '../src/cex/orders.ts'
import { fixture, first, second, sui, owner, address } from './closedLoopFixture.ts'

const TURBOS = '0x5d1f47ea69bb0de31c313d7acf89b890dbb8991ea8e03c6c355171f84bb1ba4a::turbos::TURBOS'
const FEE_RECEIVER = '0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777'
const FAILED = 'BMhLNGCRD5DLwS5R4P6f3RdjLheBQq29zyzeEDGLUfdM'
const GATE_UNWIND = 'CRynWvQD2LiG7GEqr8ynWMn8kWrURXQqUD35FGBH8s1x'

test('receipt parsers reproduce the real TURBOS digests', () => {
    const failed = { status: 'FAILURE', gasMist: -1_872_851n, balanceChanges: [{ owner, coinType: sui, amount: 1_872_851n }] }
    assert.equal(failedTxGasOnlyDelta(failed, owner), 1_872_851n)
    assert.equal(failedTxGasOnlyDelta({ ...failed, balanceChanges: [...failed.balanceChanges,
        { owner, coinType: TURBOS, amount: -1n }] }, owner), undefined)
    const unwind = { status: 'SUCCESS', gasMist: 1_091_152n, balanceChanges: [
        { owner: FEE_RECEIVER, coinType: sui, amount: 176_572_836n },
        { owner, coinType: sui, amount: 26_462_254_817n },
        { owner, coinType: TURBOS, amount: -922_493_818_000_000n }] }
    assert.deepEqual(swapFillFromTxReceipt(unwind, owner, TURBOS, sui),
        { soldRaw: 922_493_818_000_000n, suiReceivedRaw: 26_462_254_817n, gasMist: 1_091_152n })
})

test('Path 2 looks up the failed digest when signed effects lack balance changes', async t => {
    const f = fixture(t)
    wrapMock(f.adapter, 'signAndExecute', sign => async b => {
        const e = await sign(b)
        return { ...e, success: false, digest: FAILED, gasEffects: { netRaw: -1_872_851n }, balanceChanges: [] }
    })
    const readTx = async (d: string) => {
        assert.equal(d, FAILED)
        return { status: 'FAILURE', balanceChanges: [{ owner, coinType: sui, amount: 1_872_851n }] }
    }
    const result = await executePath2({ ...second, returnSuiToCex: true }, { ...f.deps, readTx })
    assert.equal(result.state, 'aborted', JSON.stringify(result))
    assert.deepEqual({ reason: result.reason, detail: result.detail, reference: result.reference }, { reason: 'onchain_tx_failed_gas_only', detail: 'invalid effects: tx_failed', reference: FAILED })
    // Fixture SUI mid is 2 USDT: +0.001872851 SUI rebate = +0.003745702 USDT.
    assert.ok(Math.abs(result.realizedUsd! - 1_872_851 * 2 / 1e9) < 1e-12, String(result.realizedUsd))
    assert.ok(!loadRecords(f.ledgerPath).some(r => r.state === 'manual_reconcile_required'))
})

test('Path 2 re-simulation failure right before signing blocks the signature and aborts without pending', async t => {
    const f = fixture(t)
    const simulate = f.adapter.simulateTransaction
    let sims = 0, signs = 0
    f.adapter.simulateTransaction = async b => {
        const e = await simulate(b)
        return ++sims === 2 ? { ...e, success: false } : e
    }
    wrapMock(f.adapter, 'signAndExecute', sign => async b => { signs++; return sign(b) })
    const result = await executePath2({ ...second, returnSuiToCex: true }, f.deps)
    assert.equal(sims, 2)
    assert.equal(signs, 0)
    assert.equal(result.state, 'aborted', JSON.stringify(result))
    assert.match(String(result.detail ?? result.reason), /simulation_failed_before_sign/)
})

test('Gate Path 1 unwind measures the swap from its own receipt after a wait timeout despite concurrent balance pollution', async t => {
    const f = fixture(t, 3_056_950_444n, '3.05695044', 0.7)
    const sign = f.adapter.signAndExecute
    let sold = 0n
    f.adapter.signAndExecute = async b => {
        const e = await sign(b)
        if (e.digest !== 'p1') return e
        sold = 1n
        return { ...e, digest: GATE_UNWIND, balanceChanges: [...e.balanceChanges,
            { owner: FEE_RECEIVER, coinType: sui, amount: e.balanceChanges.find(c => c.coinType === sui && c.amount > 0n)!.amount }] }
    }
    wrapMock(f.deps, 'balance', balance => async (a, coin) => {
        const v = await balance(a, coin)
        // Concurrent trade drains the shared token balance view after the swap landed.
        return sold && coin !== sui ? 0n : v
    })
    f.adapter.waitForTransaction = async d => { if (d === GATE_UNWIND) throw Error('wait_timeout') }
    const reads: string[] = []
    const deps = { ...f.deps, readTx: async (d: string) => {
        if (d !== GATE_UNWIND) return f.deps.readTx(d)
        reads.push(d)
        return { status: 'SUCCESS', gasMist: 1n, balanceChanges: [
            { owner, coinType: first.target.coinType, amount: -1_900_000_000n },
            { owner, coinType: sui, amount: 3_056_950_443n }] }
    } }
    const result = await executePath1({ ...first, returnSuiToCex: true }, deps)
    assert.equal(result.state, 'settled', JSON.stringify(result))
    assert.ok(reads.includes(GATE_UNWIND))
    assert.ok(f.events.includes('transfer'), 'continues with the SUI return transfer to the CEX')
    const rows = loadRecords(f.ledgerPath).filter(r => r.tradeId === 'first')
    assert.equal(rows.at(-1)?.disposition, 'return_to_cex')
    assert.ok(address)
})

// KuCoin Path 2 TURBOS 41157866dc833dbccd422988: deposited 2,904,848.21, sell #1 size 968,282 filled 936,393.
function turbosSales(f: ReturnType<typeof fixture>, partialFirst: boolean, alwaysPartial: boolean) {
    const { getOrder, placeOrder } = f.kucoin
    const sells: { oid: string; size: string }[] = []
    f.kucoin.placeOrder = async x => {
        const ack = await placeOrder(x)
        if (x.side === 'sell' && x.symbol !== 'SUI-USDT') sells.push({ oid: x.clientOid, size: x.size! })
        // The fixture reuses one order ID; real venues return a distinct ID per order.
        return x.side === 'sell' && x.symbol !== 'SUI-USDT' ? { orderId: x.clientOid } : ack
    }
    f.kucoin.getOrder = async id => {
        const fill = await getOrder(id)
        const n = sells.findIndex(o => o.oid === id)
        if (n < 0) return fill
        const size = Number(sells[n].size)
        if (alwaysPartial || (partialFirst && n === 0)) {
            const dealt = Math.floor(size * (n === 0 ? 0.967 : 0.5) * 1e6) / 1e6
            return { ...fill, dealSize: String(dealt), dealFunds: (dealt * 2).toFixed(8) }
        }
        return { ...fill, dealFunds: (size * 2).toFixed(8) }
    }
    return sells
}

test('Path 2 partial market sell keeps the fill and resells the remainder with fresh clientOids, then buys back SUI', async t => {
    const f = fixture(t)
    const sells = turbosSales(f, true, false)
    const result = await executePath2({ ...second, returnSuiToCex: true }, f.deps)
    assert.equal(result.state, 'settled', JSON.stringify(result))
    assert.ok(sells.length >= 2, JSON.stringify(sells))
    assert.equal(new Set(sells.map(s => s.oid)).size, sells.length, 'each resell uses a fresh clientOid')
    assert.ok(f.events.includes('buy-sui'), 'SUI buyback runs after the token is fully sold')
    const slices = loadRecords(f.ledgerPath).filter(r => r.state === 'sell_slice_filled')
    assert.ok(slices.some(r => Number(r.sellSize) === 936_393 || Number(r.sellSize) < Number(sells[0].size)), JSON.stringify(slices))
})

test('Path 2 partial sells that never complete stop after the bounded resells and record remainder plus proceeds', async t => {
    const f = fixture(t)
    const sells = turbosSales(f, true, true)
    const request = { ...second, returnSuiToCex: true }
    const result = await executePath2(request, f.deps)
    assert.equal(result.state, 'manual_reconcile_required', JSON.stringify(result))
    assert.equal(sells.length, MAX_SELL_ORDERS)
    assert.equal(new Set(sells.map(s => s.oid)).size, sells.length)
    assert.match(result.detail ?? '', /^sell_incomplete remainingRaw=\d+/)
    assert.ok(Number(result.remainingSize) > 0)
    assert.ok(Number(result.netUsdt) > 0)
    assert.ok(result.realizedUsd! > -request.usd, 'realized loss reflects actual proceeds: ' + result.realizedUsd)
    assert.ok(Math.abs(result.realizedUsd! - (Number(result.netUsdt) - request.usd)) < 1e-9)
    assert.ok(!f.events.includes('buy-sui'))
})

test('Path 1 confirmed gas-only swap failure records the cost and preserves the bought inventory', async t => {
    const f = fixture(t)
    wrapMock(f.adapter, 'signAndExecute', sign => async b => {
        const e = await sign(b)
        return { ...e, success: false, digest: FAILED, gasEffects: { netRaw: 1_000n },
            balanceChanges: [{ owner, coinType: sui, amount: -1_000n }] }
    })
    const readTx = async (d: string) => d !== FAILED ? f.deps.readTx(d) : ({ status: 'FAILURE', balanceChanges: [{ owner, coinType: sui, amount: -1_000n }] })
    const result = await executePath1(first, { ...f.deps, readTx })
    assert.equal(result.state, 'aborted', JSON.stringify(result))
    assert.equal(result.outcome, 'gas_only')
    assert.equal(result.reference, FAILED)
    assert.equal(result.realizedUsd, -1_000 * 2 / 1e9)
    assert.equal(result.suiDeltaRaw, '-1000')
    assert.ok(Number(result.knownMovements?.spentUsdt) > 0)
    assert.equal(result.knownMovements?.failedTxGasDeltaMist, '-1000')
    assert.ok(Number(result.remainingSize) > 0)
})

test('Path 1 gas-only deposit failure keeps the completed swap in manual reconciliation', async t => {
    const f = fixture(t, 3_056_950_444n, '3.05695044', 0.7)
    wrapMock(f.adapter, 'signAndExecute', sign => async bytes => {
        const e = await sign(bytes)
        return e.digest === 'transfer' ? { ...e, success: false, balanceChanges: [{ owner, coinType: sui, amount: -1n }] } : e
    })
    const result = await executePath1({ ...first, returnSuiToCex: true }, f.deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(result.reference, 'transfer')
    assert.equal(result.knownMovements?.suiReceivedRaw, '3056950444')
    assert.equal(result.knownMovements?.failedTxGasDeltaMist, '-1')
    assert.equal(result.realizedUsd, undefined)
})
