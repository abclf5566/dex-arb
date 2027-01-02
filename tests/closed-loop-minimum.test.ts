import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, writeFileSync } from 'node:fs'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { deep, fixture } from './closedLoopFixture.ts'

test('order notional and SUI withdrawal at best ask raise both legs and the total', async t => {
    const f = fixture(t)
    const api = f.deps.publicClients
    const market = api.fetchKucoinSymbol, network = api.fetchKucoinCurrencySui
    api.fetchKucoinSymbol = async s => ({ ...await market(s), minFunds: '2.1', quoteMinSize: s === 'CETUS-USDT' ? '2.2' : '1' })
    api.fetchKucoinCurrencySui = async c => ({ ...await network(c), withdrawalMinSize: c === 'SUI' ? '1.2' : '0.01' })
    const run = await runClosedLoopTest(f.args, f.deps)
    assert.deepEqual(run.results.map(r => r.usd), [2.2, 1.2 * 2.01])
    assert.equal(run.totalUsd, 2.2 + 1.2 * 2.01)
})

test('target withdrawal raises path one and never reduces an existing request', async t => {
    const f = fixture(t)
    const api = f.deps.publicClients
    const network = api.fetchKucoinCurrencySui
    api.fetchKucoinCurrencySui = async c => ({ ...await network(c), withdrawalMinSize: c === 'CETUS' ? '2.3' : '0.01' })
    for (const usd of [2, 2.5]) {
        const run = await runClosedLoopTest([...f.args, '--mode', 'path1', '--usd', String(usd)], f.deps)
        assert.equal(run.results[0].usd, Math.max(usd, 2.3))
    }
})

test('second leg above cap aborts before either dispatch', async t => {
    const f = fixture(t)
    const api = f.deps.publicClients
    const market = api.fetchKucoinSymbol
    api.fetchKucoinSymbol = async s => ({ ...await market(s), minFunds: s === 'DEEP-USDT' ? '2.51' : '1' })
    await assert.rejects(runClosedLoopTest(f.args, f.deps), /venue_minimum_exceeds_closed_loop_cap/)
    assert.equal(existsSync(f.ledgerPath), false)
})

test('a higher venue minimum cannot resize a resumed trade', async t => {
    const f = fixture(t)
    const tradeId = 'cl2-5e292f18aefc6773181b'
    const base = { corridorId: 'kucoin-sui', tradeId, path: 2, symbol: 'DEEP', assetId: deep.coinType,
        usd: 2, dryRun: false, at: Date.now() }
    writeFileSync(f.ledgerPath, ['planned', 'sui_swap_submitted', 'sui_swap_confirmed', 'sui_deposit_submitted']
        .map(state => JSON.stringify({ ...base, state, reference: 'transfer' }) + '\n').join(''))
    const api = f.deps.publicClients
    const market = api.fetchKucoinSymbol
    api.fetchKucoinSymbol = async s => ({ ...await market(s), minFunds: '8' })
    const run = await runClosedLoopTest([...f.args, '--mode', 'path2', '--execute', '--resume-trade-id', tradeId], {
        ...f.deps, readTx: async () => { throw Error('fixture_receipt_unavailable') }
    })
    assert.equal(run.totalUsd, 2)
    assert.equal(run.results[0].usd, 2)
    assert.equal(run.results[0].tradeId, tradeId)
})
