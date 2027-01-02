import assert from 'node:assert/strict'
import test from 'node:test'
import { executePath1, loadRecords, verifyEffects, buildPtb, type Swap } from '../src/execution/corridor/index.ts'
import { fixture, first, cetus, sui, address, owner } from './closedLoopFixture.ts'

const atomic = { ...first, returnSuiToCex: true }
const states = (ledgerPath: string) => loadRecords(ledgerPath).filter(r => r.tradeId === 'first')

test('Path 1 return_to_cex swaps to the wallet, then sends a clean SUI transfer credited by its own digest', async t => {
    const f = fixture(t, 3_056_950_444n, '3.05695044', 0.7)
    const original = f.adapter.build
    const build = t.mock.method(f.adapter, 'build', async (intent: Swap) => ({
        ...await original(intent), digest: intent.kind === 'transfer' ? 'transfer' : 'p1'
    }))
    const sign = f.adapter.signAndExecute, wait = f.adapter.waitForTransaction!
    const before = () => {
        const last = states(f.ledgerPath).at(-1)!
        return [last.state, last.reference]
    }
    const signing: (string | undefined)[][] = []
    f.adapter.signAndExecute = bytes => { signing.push(before()); return sign(bytes) }
    f.adapter.waitForTransaction = digest => {
        if (digest === 'transfer') assert.deepEqual(before(), ['deposit_transfer_pending', digest])
        return wait(digest)
    }
    const result = await executePath1(atomic, f.deps)
    assert.equal(result.state, 'settled', result.detail)
    assert.equal(result.disposition, 'return_to_cex')
    const intents = build.mock.calls.map(c => c.arguments[0])
    assert.deepEqual(intents.map(i => [i.kind, i.coinIn, i.recipient]), [['swap', cetus.coinType, owner], ['transfer', sui, address]])
    assert.equal(intents[1].amountRaw, 3_056_950_444n)
    assert.equal(intents[1].minOutRaw, 3_056_950_444n)
    const rows = states(f.ledgerPath)
    assert.ok(!rows.some(r => r.state === 'sui_swap_settled'))
    assert.deepEqual(rows.filter(r => r.state === 'deposit_transfer_pending').map(r => r.reference), ['transfer'])
    assert.deepEqual(rows.map(r => r.state).slice(5), [
        'withdrawal_confirmed_onchain', 'sui_swap_submitted', 'sui_swap_confirmed', 'deposit_transfer_pending', 'sui_deposit_submitted',
        'kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'settled'
    ])
    assert.equal(rows.find(r => r.state === 'sui_swap_confirmed')?.reference, 'p1')
    assert.deepEqual(f.events.filter(e => ['p1', 'p2', 'transfer'].includes(e)), ['p1', 'transfer'])
    assert.deepEqual(signing[1], ['deposit_transfer_pending', 'transfer'])
    for (const caseValue of ['sui_deposit_submitted', 'kucoin_deposit_credited'] as const) assert.equal(rows.find(r => r.state === caseValue)?.reference, 'transfer', 'case: ' + String(caseValue))
    assert.equal(result.reference, 'transfer')
    // Both Sui transactions pay 1 mist of gas in the fixture.
    assert.ok(f.events.includes('wait-p1') && f.events.includes('wait-transfer'))
})

test('Path 1 retain_native executes only the swap to the wallet', async t => {
    for (const mode of ['default', 'disabled', 'low']) {
        const f = fixture(t, 3_056_950_444n, '3.05695044', 0.7)
        const build = t.mock.method(f.adapter, 'build')
        const request = mode === 'disabled' ? { ...first, returnSuiToCex: false } : first
        if (mode === 'low') {
            const { balance } = f.deps
            f.deps.balance = async (a, coin) => coin === sui ? 950_000_000n : balance(a, coin)
        }
        const config = { ...f.deps.config, returnSuiToCex: mode !== 'default' }
        const result = await executePath1(request, { ...f.deps, config })
        assert.equal(result.state, 'settled', result.detail)
        assert.equal(result.disposition, 'retain_native')
        assert.deepEqual(build.mock.calls.map(c => [c.arguments[0].kind, c.arguments[0].recipient]), [['swap', owner]])
        assert.deepEqual(f.events.filter(e => ['p1', 'p2', 'transfer'].includes(e)), ['p1'])
        const rows = states(f.ledgerPath)
        for (const state of ['sui_swap_settled', 'deposit_transfer_pending', 'sui_deposit_submitted'])
            assert.ok(!rows.some(r => r.state === state), state)
    }
})

for (const stage of ['pre-broadcast', 'post-broadcast'] as const) {
    test('Path 1 transfer failure ' + stage + ' requires reconciliation without reusing the swap digest', async t => {
        const f = fixture(t, 3_056_950_444n, '3.05695044', 0.7)
        const build = f.adapter.build, wait = f.adapter.waitForTransaction!
        let transfers = 0
        f.adapter.build = async i => {
            if (i.kind === 'transfer') {
                transfers++
                if (stage === 'pre-broadcast') throw Error('transfer_build_failed')
            }
            return build(i)
        }
        f.adapter.waitForTransaction = async id => {
            if (stage === 'post-broadcast' && id === 'transfer') throw Error('transfer_wait_timeout')
            return wait(id)
        }
        const result = await executePath1(atomic, f.deps)
        assert.equal(result.state, 'manual_reconcile_required')
        assert.equal(result.reference, stage === 'pre-broadcast' ? undefined : 'transfer')
        assert.notEqual(result.reference, 'p1')
        const rows = states(f.ledgerPath)
        assert.ok(!rows.some(r => r.state === 'sui_deposit_submitted'))
        const pending = rows.filter(r => r.state === 'deposit_transfer_pending')
        if (stage === 'pre-broadcast') {
            assert.equal(pending.length, 0)
            assert.equal(rows.at(-2)?.state, 'sui_swap_confirmed')
        } else {
            assert.equal(pending.length, 1)
            assert.ok(pending[0].reference)
        }
        assert.equal(transfers, 1)
        assert.ok(!f.events.includes('sell'))
        // An unresolved transfer blocks any new trade instead of resending.
        await assert.rejects(executePath1({ ...atomic, tradeId: 'again' }, f.deps), /manual_reconcile_required/)
        assert.equal(transfers, 1)
    })
}

const deposit: Swap = {
    owner: '0x1', recipient: '0x3', kind: 'transfer', funding: 'addressBalance', protocols: [],
    coinIn: sui, coinOut: sui, amountRaw: 3_056_950_444n, minOutRaw: 3_056_950_444n
}

test('SUI deposit transfer PTB only splits the amount and transfers it to the CEX address', () => {
    for (const fromGas of [false, true]) {
        const { commands } = buildPtb(deposit, [], '', '', fromGas).getData()
        const names = commands.map(c => c.SplitCoins ? 'SplitCoins' : c.TransferObjects ? 'TransferObjects' : c.MoveCall?.function)
        assert.deepEqual(names, fromGas
            ? ['SplitCoins', 'into_balance', 'from_balance', 'TransferObjects']
            : ['redeem_funds', 'from_balance', 'TransferObjects'])
        const target = commands.at(-1)!.TransferObjects
        assert.ok(target)
    }
    const coinFunded = buildPtb(deposit, ['0x9']).getData().commands
    assert.equal(coinFunded[0].SplitCoins?.coin.$kind, 'Input')
})

test('SUI deposit transfer effects require exact recipient credit and owner spend of amount plus gas', () => {
    const gas = 2_000_000n, amount = deposit.amountRaw
    const effects = (ownerDelta: bigint, received: bigint, extra: { owner: string; coinType: string; amount: bigint }[] = []) => ({
        success: true, digest: 'deposit', gasEffects: { netRaw: gas },
        balanceChanges: [
            { owner: '0x1', coinType: sui, amount: ownerDelta },
            { owner: '0x3', coinType: sui, amount: received },
            ...extra
        ]
    })
    const verified = verifyEffects(deposit, effects(-(amount + gas), amount))
    assert.equal(verified.output, amount)
    assert.equal(verified.gas, gas)
    for (const bad of [
        effects(-(amount + gas) - 1n, amount),
        effects(-(amount + gas) + 1n, amount),
        effects(-(amount + gas), amount - 1n),
        effects(-(amount + gas), amount + 1n),
        effects(-(amount + gas), amount, [{ owner: '0x4', coinType: sui, amount: 1n }])
    ]) assert.throws(() => verifyEffects(deposit, bad), /invalid effects/)
})
