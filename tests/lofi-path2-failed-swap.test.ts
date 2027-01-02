import assert from 'node:assert/strict'
import test from 'node:test'
import fixtureData from './fixtures/lofi-path2-failed-swap.json' with { type: 'json' }
import { executePath2, loadRecords, parseEffects } from '../src/execution/corridor/index.ts'
import { KUCOIN_SUI_TARGETS } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { address, deep, fixture, owner, second, sui } from './closedLoopFixture.ts'

const tx = fixtureData.data.transaction
const { gasSummary } = tx.effects.gasEffects
const failed = parseEffects({
    $kind: 'FailedTransaction',
    FailedTransaction: {
        digest: tx.digest, status: { success: tx.effects.status === 'SUCCESS' },
        effects: { gasUsed: {
            computationCost: String(gasSummary.computationCost), storageCost: String(gasSummary.storageCost),
            storageRebate: String(gasSummary.storageRebate),
        } },
        balanceChanges: tx.effects.balanceChanges.nodes.map(n => ({
            address: n.owner.address, coinType: n.coinType.repr, amount: n.amount,
        })),
    },
})

test('LOFI 4z7G99 closes gas_only from signed effects with stream balance injection and no receipt reader', async t => {
    const f = fixture(t)
    assert.equal(tx.effects.status, 'FAILURE')
    assert.equal(tx.sender.address, owner)
    assert.equal(failed.gasEffects.netRaw, -1_873_066n)
    const target = KUCOIN_SUI_TARGETS.find(t => t.symbol === 'LOFI')!
    const request = { symbol: target.symbol, target, tradeId: 'b586446631f0a7706584f1ff', usd: 2 }
    const api = f.deps.publicClients
    const network = api.fetchKucoinCurrencySui
    api.fetchKucoinCurrencySui = async symbol => symbol === 'LOFI'
        ? { ...await network(symbol), contractAddress: target.coinType } : network(symbol)
    api.fetchAftermathQuote = async () => ({ coinOutRaw: 4_400_000_000n, protocols: ['Cetus'] })
    const simulate = f.adapter.simulateTransaction
    f.adapter.simulateTransaction = async bytes => {
        const e = await simulate(bytes)
        e.balanceChanges.find(c => c.coinType === target.coinType)!.amount = 4_400_000_000n
        return e
    }
    const sign = t.mock.method(f.adapter, 'signAndExecute', async () => failed)
    const result = await executePath2(request, { ...f.deps, streamDispatch: true, sharedWallet: true })
    assert.equal(result.outcome, 'gas_only', JSON.stringify(result))
    assert.equal(result.state, 'aborted')
    assert.equal(result.reference, tx.digest)
    assert.equal(result.suiDeltaRaw, '1873066')
    assert.equal(result.realizedUsd, 1_873_066 * 2 / 1e9)
    assert.equal(sign.mock.callCount(), 1)
    assert.ok(!loadRecords(f.ledgerPath).some(r => r.state === 'manual_reconcile_required' || r.state === 'deposit_transfer_pending'))
})

for (const extra of [
    { owner, coinType: deep.coinType, amount: 1n },
    { owner: address, coinType: sui, amount: -1n },
]) {
    test('failed swap stays manual with an additional change to ' + (extra.owner === owner ? 'another asset' : 'another address'), async t => {
        const f = fixture(t)
        f.adapter.signAndExecute = async () => ({ ...failed, balanceChanges: [...failed.balanceChanges, extra] })
        const result = await executePath2(second, f.deps)
        assert.equal(result.state, 'manual_reconcile_required')
        assert.equal(result.realizedUsd, undefined)
    })
}

test('a confirmed gas-only deposit failure does not close a filled Path 2 swap', async t => {
    const f = fixture(t)
    const sign = f.adapter.signAndExecute
    f.adapter.signAndExecute = async bytes => {
        const e = await sign(bytes)
        return e.digest === 'transfer' ? { ...failed, digest: e.digest } : e
    }
    const result = await executePath2(second, f.deps)
    assert.equal(result.state, 'deposit_transfer_failed')
    assert.equal(result.reference, 'transfer')
    assert.equal(result.knownMovements?.receivedRaw, '2200000')
})
