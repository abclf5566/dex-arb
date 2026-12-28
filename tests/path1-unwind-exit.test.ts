import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { executePath1, loadRecords, type Swap } from '../src/execution/kucoin-sui/index.ts'
import { widenedDexSlippageBps } from '../src/execution/kucoin-sui/unwindExit.ts'
import { fixture, first, sui, address } from './closedLoopFixture.ts'

const entryOut = 3_056_950_444n
const planAmount = 1_998_000_000n
const atomic = { ...first, atomicDepositPtb: true }
type Mode = 'retry-once' | 'split' | 'dead' | 'lock-on-retry'

// Path 1 fixture: swap output follows the fresh quote scaled by input; failures are injected per swap attempt.
function setup(t: TestContext, mode: Mode) {
    const f = fixture(t, entryOut, '3.05695044', 0.7)
    const api = f.deps.publicClients
    const quote = api.fetchAftermathQuote
    let freshCalls = 0
    api.fetchAftermathQuote = (async (...args: [string, string, bigint]) => {
        if (args[1] !== sui || !f.events.includes('withdraw')) return (quote as (...a: unknown[]) => ReturnType<typeof quote>)(...args)
        freshCalls++
        if (mode === 'dead') throw Error('aftermath_route_unavailable')
        if (mode === 'retry-once' && freshCalls === 1) throw Error('aftermath_route_unavailable')
        const out = entryOut * args[2] / planAmount
        return { coinOutRaw: out, protocols: ['Cetus'], completeRoute: { coinOut: { amount: out + 'n' }, tag: 'fresh-' + out } }
    }) as unknown as typeof api.fetchAftermathQuote
    const build = f.adapter.build
    const intents: Swap[] = []
    let swaps = 0
    f.adapter.build = async i => {
        intents.push(i)
        if (i.kind === 'swap') {
            swaps++
            if (mode === 'split' && i.amountRaw > 1_000_000_000n) throw Error('slippage_exceeded')
            if (mode === 'lock-on-retry' && swaps === 2) throw Error('lock_lost')
        }
        return build(i)
    }
    const drift = (e: Awaited<ReturnType<typeof f.adapter.simulateTransaction>>) => {
        const i = intents.at(-1)!
        const rt = i.completeRoute as { tag?: string } | undefined
        if (i.kind !== 'swap' || !rt?.tag) return e
        const out = BigInt(rt.tag.slice(6))
        return { ...e, balanceChanges: e.balanceChanges.map(c => c.coinType === sui && c.owner === i.recipient && c.amount > 0n
            ? { ...c, amount: out } : c) }
    }
    const simulate = f.adapter.simulateTransaction
    f.adapter.simulateTransaction = async b => drift(await simulate(b))
    const sign = f.adapter.signAndExecute
    f.adapter.signAndExecute = async b => drift(await sign(b))
    const deposits = f.kucoin.listDeposits
    f.kucoin.listDeposits = async c => {
        const list = await deposits(c)
        const transfer = intents.filter(i => i.kind === 'transfer').at(-1)
        const total = transfer?.amountRaw ?? 0n
        if (c !== 'SUI' || !total) return list
        return { items: list.items.map(x => ({ ...x, amount: (Number(total) / 1e9).toFixed(9) })) }
    }
    return { ...f, intents, freshCalls: () => freshCalls, swaps: () => swaps }
}

async function slices(run: () => Promise<unknown>) {
    const lines: Record<string, unknown>[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
        try { const row = JSON.parse(String(args[0])); if (row.event === 'unwind_slice') lines.push(row) } catch { /* other stderr */ }
    }
    try { await run() } finally { console.error = original }
    return lines
}

test('widened DEX slippage is bounded between 300 and 500 bps', () => {
    assert.equal(widenedDexSlippageBps(50), 300)
    assert.equal(widenedDexSlippageBps(200), 400)
    assert.equal(widenedDexSlippageBps(400), 500)
})

test('Path 1 full swap quote failure retries once with a fresh quote and widened slippage, then settles', async t => {
    const f = setup(t, 'retry-once')
    let result!: Awaited<ReturnType<typeof executePath1>>
    const logs = await slices(async () => { result = await executePath1(atomic, f.deps) })
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.equal(f.freshCalls(), 2)
    const swaps = f.intents.filter(i => i.kind === 'swap')
    assert.equal(swaps.length, 1)
    const transfers = f.intents.filter(i => i.kind === 'transfer')
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].recipient, address)
    assert.deepEqual(logs.map(l => l.outcome), ['retry', 'filled'])
    assert.equal(logs[1].dexSlippageBps, widenedDexSlippageBps(Number(logs[0].dexSlippageBps)))
    assert.equal(transfers[0].amountRaw, BigInt(String(logs[1].outRaw)))
})

test('Path 1 repeated full-size failure splits into slices, accumulates SUI and gas, and sends one SUI deposit', async t => {
    const f = setup(t, 'split')
    let result!: Awaited<ReturnType<typeof executePath1>>
    const logs = await slices(async () => { result = await executePath1(atomic, f.deps) })
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(logs.map(l => l.outcome), ['retry', 'split', 'filled', 'filled'])
    const filled = logs.filter(l => l.outcome === 'filled')
    assert.equal(filled.length, 2)
    const sold = filled.reduce((s, l) => s + BigInt(String(l.inputRaw)), 0n)
    assert.equal(sold, 1_900_000_000n)
    assert.ok(filled.every(l => BigInt(String(l.inputRaw)) === 950_000_000n))
    const out = filled.reduce((s, l) => s + BigInt(String(l.outRaw)), 0n)
    const transfers = f.intents.filter(i => i.kind === 'transfer')
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].amountRaw, out)
    assert.equal(out, entryOut * 950_000_000n / planAmount * 2n)
    const rows = loadRecords(f.ledgerPath).filter(r => r.tradeId === 'first')
    assert.equal(rows.at(-1)?.state, 'settled')
})

test('Path 1 dead pool exhausts bounded attempts, records sold and remaining amounts, and requires reconciliation', async t => {
    const f = setup(t, 'dead')
    let result!: Awaited<ReturnType<typeof executePath1>>
    const logs = await slices(async () => { result = await executePath1(atomic, f.deps) })
    assert.equal(result.state, 'manual_reconcile_required')
    assert.match(result.detail ?? '', /soldRaw=0 remainingRaw=1900000000 suiReceivedRaw=0/)
    assert.ok(logs.length <= 12, String(logs.length))
    assert.ok(f.freshCalls() <= 12)
    assert.equal(logs.at(-1)?.outcome, 'failed')
    assert.ok(!f.intents.some(i => i.kind === 'transfer'))
    assert.equal(f.swaps(), 0)
})

test('Path 1 lock loss during the unwind retry aborts immediately without further attempts', async t => {
    const f = setup(t, 'lock-on-retry')
    // Make the first full-size attempt fail so the retry is the attempt that loses the lock.
    const build = f.adapter.build
    let n = 0
    f.adapter.build = async i => {
        if (i.kind === 'swap') {
            n++
            throw Error(n === 1 ? 'slippage_exceeded' : 'lock_lost')
        }
        return build(i)
    }
    let result!: Awaited<ReturnType<typeof executePath1>>
    const logs = await slices(async () => { result = await executePath1(atomic, f.deps) })
    assert.equal(result.state, 'manual_reconcile_required')
    assert.match(String(result.detail ?? result.reason), /lock_lost/)
    assert.equal(n, 2)
    assert.ok(!logs.some(l => l.outcome === 'split'))
    assert.ok(!f.intents.some(i => i.kind === 'transfer'))
})
