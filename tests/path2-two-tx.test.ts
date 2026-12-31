import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions'
import { fixture, deep, first, address, owner, sui } from './closedLoopFixture.ts'
import { executePath1, executePath2, type Swap, type Effects } from '../src/execution/corridor/index.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import type { TxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { decimal, raw } from '../src/execution/corridor/amounts.ts'
import { buildPtb } from '../src/execution/corridor/suiPtbBuilder.ts'

function setup(t: TestContext, mode: { swapFail?: boolean; transferBeforeSend?: boolean; transferLost?: 'landed' | 'absent' } = {}) {
    const f = fixture(t)
    const chain = new Map<string, TxReceipt>()
    const sent: Swap[] = []
    const built = new Map<string, { intent: Swap; bytes: Uint8Array; digest: string }>()
    let current: { intent: Swap; bytes: Uint8Array; digest: string }
    let sequence = 0
    let extraRecipient = false

    function effects(intent: Swap, digest: string): Effects {
        const transfer = intent.kind === 'transfer'
        const gas = transfer ? 3n : 2n
        return {
            success: true, digest, gasEffects: { netRaw: gas },
            balanceChanges: [
                { owner, coinType: intent.coinIn, amount: -intent.amountRaw },
                { owner, coinType: sui, amount: -gas },
                { owner: intent.recipient, coinType: intent.coinOut,
                    amount: transfer ? intent.amountRaw : intent.coinOut === sui ? 1_100_000_000n : 2_200_000n },
                ...(extraRecipient && transfer ? [{ owner: '0x' + '9'.repeat(64), coinType: intent.coinOut, amount: 1n }] : []),
            ],
        }
    }
    f.adapter.build = async intent => {
        const tx = intent.kind === 'transfer' ? buildPtb(intent) : new Transaction()
        tx.setSender(owner)
        tx.setExpiration({ Epoch: String(++sequence) })
        tx.setGasPrice(1)
        tx.setGasBudget(1000 + ++sequence)
        tx.setGasPayment([])
        const bytes = await tx.build()
        const digest = TransactionDataBuilder.getDigestFromBytes(bytes)
        current = { intent, bytes, digest }
        built.set(digest, current)
        return { bytes, digest, onChainMinOutRaw: intent.minOutRaw, funding: intent.funding }
    }
    const lookup = (bytes: Uint8Array) => built.get(TransactionDataBuilder.getDigestFromBytes(bytes))!
    f.adapter.simulateTransaction = async bytes => {
        current = lookup(bytes)
        if (mode.swapFail && current.intent.kind === 'swap') return { ...effects(current.intent, current.digest), success: false }
        return effects(current.intent, current.digest)
    }
    f.adapter.signAndExecute = async bytes => {
        const tx = lookup(bytes)
        if (tx.intent.kind === 'transfer' && mode.transferBeforeSend) throw Error('unreachable')
        const e = effects(tx.intent, tx.digest)
        sent.push(tx.intent)
        f.events.push(tx.intent.kind === 'transfer' ? 'transfer' : tx.intent.coinIn === sui ? 'p2' : 'p1')
        if (!(tx.intent.kind === 'transfer' && mode.transferLost === 'absent')) {
            chain.set(tx.digest, { status: 'SUCCESS', balanceChanges: e.balanceChanges, gasMist: e.gasEffects.netRaw })
        }
        if (tx.intent.kind === 'transfer' && mode.transferLost) throw Error('connection_lost')
        return e
    }
    if (mode.transferBeforeSend) {
        const sim = f.adapter.simulateTransaction
        f.adapter.simulateTransaction = async bytes => {
            const e = await sim(bytes)
            if (current.intent.kind === 'transfer' && mode.transferBeforeSend) throw Error('transfer_simulation_failed')
            return e
        }
    }
    f.adapter.waitForTransaction = async () => {}
    const deps = { ...f.deps, readTx: async (digest: string) => chain.get(digest) ?? null, config: { ...f.deps.config, returnSuiToCex: false } }
    const depositsSeen: string[] = []
    f.kucoin.listDeposits = async currency => ({ items: [...chain.entries()]
        .filter(([digest]) => built.get(digest)?.intent.kind === 'transfer')
        .filter(([, ] ) => currency === deep.kucoinCurrency || currency === 'SUI')
        .map(([digest]) => {
            depositsSeen.push(digest)
            const intent = built.get(digest)!.intent
            return { currency: intent.coinOut === sui ? 'SUI' : currency!, address, status: 'SUCCESS' as const,
                amount: intent.coinOut === sui ? decimal(intent.amountRaw, 9) : '2.2', walletTxId: digest }
        }) })
    const rows = () => loadRecords(f.ledgerPath)
    const resume = () => executePath2(fSecond, { ...deps, resumeDeposit: true })
    const fSecond = { symbol: 'DEEP', usd: 2, target: deep, dryRun: false, tradeId: 'second' }
    return { f, deps, sent, built, chain, rows, resume, mode, setExtra: (v: boolean) => { extraRecipient = v }, depositsSeen }
}

const second = { symbol: 'DEEP', usd: 2, target: deep, dryRun: false, tradeId: 'second' }

for (const returnSuiToCex of [false, true]) {
    test('Path 2 swaps to our wallet and separately transfers the actual receipt, return flag=' + returnSuiToCex, async t => {
        const x = setup(t)
        const result = await executePath2({ ...second, returnSuiToCex }, x.deps)
        assert.equal(result.state, 'settled', JSON.stringify(result))
        assert.equal(x.sent.length, 2)
        const [swap, transfer] = x.sent
        assert.equal(swap!.kind, 'swap')
        assert.equal(swap!.recipient, owner)
        const firstBytes = [...x.built.values()].find(b => b.intent === swap)!.bytes
        assert.equal(Buffer.from(firstBytes).includes(Buffer.from(address.slice(2), 'hex')), false)
        assert.equal(transfer!.kind, 'transfer')
        assert.equal(transfer!.recipient, address)
        assert.equal(transfer!.amountRaw, 2_200_000n)

        const entries = [...x.chain.entries()]
        const [swapDigest, transferDigest] = [entries[0]![0], entries[1]![0]]
        assert.notEqual(swapDigest, transferDigest)
        const transferEffects = entries[1]![1]
        assert.deepEqual([...new Set(transferEffects.balanceChanges.filter(c => c.owner !== owner).map(c => c.owner))], [address])
        const commands = TransactionDataBuilder.fromBytes([...x.built.values()].find(b => b.intent === transfer)!.bytes).commands
        assert.equal(commands.filter(c => c.$kind === 'TransferObjects').length, 1)

        const rows = x.rows()
        assert.equal(rows.find(r => r.state === 'sui_swap_settled')?.reference, swapDigest)
        assert.equal(rows.find(r => r.state === 'deposit_transfer_pending')?.reference, transferDigest)
        assert.equal(rows.find(r => r.state === 'sui_deposit_submitted')?.reference, transferDigest)
        assert.equal(rows.find(r => r.state === 'kucoin_deposit_credited')?.reference, transferDigest)
        assert.equal(result.reference, transferDigest)
        assert.equal(result.knownMovements?.gasPaidMist, '5')
        const withdrawn = raw(x.rows().find(r => r.state === 'kucoin_sui_bought')!.reference!, 9)
        assert.equal(result.suiDeltaRaw, String(withdrawn - swap!.amountRaw - 5n))
    })
}

test('Path 2 does not send the deposit transfer when the first swap fails', async t => {
    const x = setup(t, { swapFail: true })
    const result = await executePath2(second, x.deps)
    assert.notEqual(result.state, 'settled')
    assert.equal(x.sent.length, 0)
    assert.equal(x.rows().some(r => r.state === 'deposit_transfer_pending'), false)
})

test('Path 2 blocks a deposit transfer simulation that pays another recipient', async t => {
    const x = setup(t)
    x.setExtra(true)
    const result = await executePath2(second, x.deps)
    assert.equal(result.state, 'deposit_transfer_failed')
    assert.deepEqual(x.sent.map(i => i.kind), ['swap'])
})

test('failed deposit transfer remains resumable and never repeats the first swap', async t => {
    const x = setup(t, { transferBeforeSend: true })
    const failed = await executePath2(second, x.deps)
    assert.equal(failed.state, 'deposit_transfer_failed')
    assert.equal(failed.remainingSize, '2.2')
    assert.equal(x.rows().some(r => r.state === 'kucoin_deposit_credited'), false)
    x.mode.transferBeforeSend = false
    const resumed = await x.resume()
    assert.equal(resumed.state, 'settled', JSON.stringify(resumed))
    assert.deepEqual(x.sent.map(i => i.kind), ['swap', 'transfer'])
    assert.equal(resumed.knownMovements?.gasPaidMist, '5')
})

for (const lost of ['landed', 'absent'] as const) {
    test('resume checks the second digest after a lost response: ' + lost, async t => {
        const x = setup(t, { transferLost: lost })
        const failed = await executePath2(second, x.deps)
        assert.equal(failed.state, 'deposit_transfer_failed')
        const digest = failed.reference!
        assert.ok(digest)
        delete x.mode.transferLost

        const unavailable = await executePath2(second, { ...x.deps, resumeDeposit: true,
            readTx: async () => { throw Error('rpc_unavailable') } })
        assert.equal(unavailable.state, 'deposit_transfer_failed')
        assert.equal(x.sent.length, 2)

        const resumed = await x.resume()
        assert.equal(resumed.state, 'settled', JSON.stringify(resumed))
        assert.equal(x.sent.filter(i => i.kind === 'swap').length, 1)
        assert.equal(x.sent.filter(i => i.kind === 'transfer').length, lost === 'landed' ? 1 : 2)
        assert.equal(resumed.reference, digest)
        assert.equal([...x.chain.values()].length, 2)
    })
}

test('Path 2 does not credit a deposit that matches only the first swap digest', async t => {
    const x = setup(t)
    x.f.kucoin.listDeposits = async currency => {
        const swapDigest = [...x.chain.keys()][0]!
        return { items: [{ currency: currency!, address, status: 'SUCCESS', amount: '2.2', walletTxId: swapDigest }] }
    }
    const result = await executePath2(second, x.deps)
    assert.notEqual(result.state, 'settled')
    assert.equal(x.rows().some(r => r.state === 'kucoin_deposit_credited'), false)
    assert.equal(x.rows().at(-1)?.state === 'deposit_transfer_failed', false)
})

for (const returnSuiToCex of [false, true]) {
    test('Path 1 keeps its existing disposition, return flag=' + returnSuiToCex, async t => {
        const x = setup(t)
        const result = await executePath1({ ...first, returnSuiToCex }, x.deps)
        assert.equal(result.state, 'settled', JSON.stringify(result))
        assert.equal(result.disposition, returnSuiToCex ? 'return_to_cex' : 'retain_native')
        assert.deepEqual(x.sent.map(i => [i.kind, i.recipient]), returnSuiToCex
            ? [['swap', owner], ['transfer', address]] : [['swap', owner]])
        const rows = x.rows()
        assert.equal(rows.some(r => r.state === 'sui_swap_settled'), false)
        const pending = rows.filter(r => r.state === 'deposit_transfer_pending')
        assert.equal(pending.length, returnSuiToCex ? 1 : 0)
        if (returnSuiToCex) {
            const transfer = pending[0]!
            assert.ok(transfer.reference)
            const submitted = rows[rows.indexOf(transfer) + 1]
            assert.equal(submitted?.state, 'sui_deposit_submitted')
            assert.equal(submitted?.reference, transfer.reference)
        }
    })
}

test('legacy atomic deposit flag is accepted with one warning and performs the split Path 2', async t => {
    const x = setup(t)
    const warnings: string[] = []
    t.mock.method(console, 'error', (line: unknown) => { warnings.push(String(line)) })
    const args = [...x.f.args, '--mode', 'path2', '--symbol', 'DEEP', '--usd', '2', '--atomic-deposit-ptb', '--execute']
    const result = await runClosedLoopTest(args, x.deps)
    assert.equal(result.results[0]?.state, 'settled', JSON.stringify(result.results))
    assert.equal(x.sent[0]?.recipient, owner)
    assert.equal(x.sent[1]?.kind, 'transfer')
    assert.equal(warnings.filter(w => w.includes('deprecated_option_ignored')).length, 1)
    await assert.rejects(runClosedLoopTest([...args, '--unknown-option'], x.deps))
})
