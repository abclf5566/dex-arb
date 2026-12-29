import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { fixture, deep, address } from './closedLoopFixture.ts'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { loadRecords } from '../src/core/ledger.ts'

const tradeId = 'cl2-5e292f18aefc6773181b'
const digest = 'DCjsVYSBJin1YRQAz49x5c1e2f26DeF1Wui8VMfB5ukG'

test('Path 2 resumes from sui_deposit_submitted without a chain send or a transfer when AIA is already in trade', async t => {
    const f = fixture(t, 171_978_540n, '171.978540')
    const base = {
        corridorId: 'kucoin-sui', tradeId, path: 2 as const, symbol: 'DEEP', usd: 2, dryRun: false,
        assetId: deep.coinType, at: Date.now() - 60_000,
    }
    for (const row of [
        { ...base, state: 'planned' as const },
        { ...base, state: 'sui_swap_submitted' as const },
        { ...base, state: 'sui_swap_confirmed' as const, reference: digest },
        { ...base, state: 'sui_deposit_submitted' as const, reference: digest },
    ]) appendFileSync(f.ledgerPath, JSON.stringify(row) + '\n')
    const transfers: string[] = []
    f.kucoin.getAccounts = async (currency = '', type) => {
        if (currency === 'USDT') return [{ currency, type: 'trade', available: '10' }]
        if (currency === 'SUI') return [{ currency, type: 'main', available: '0' }, { currency, type: 'trade', available: '0' }]
        const rows: { currency: string; type: 'main' | 'trade'; available: string }[] = [
            { currency, type: 'main', available: '0' },
            { currency, type: 'trade', available: '171.978540' },
        ]
        return type ? rows.filter(row => row.type === type) : rows
    }
    f.kucoin.innerTransfer = async x => {
        if (x.from === 'main' && x.to === 'trade') return { orderId: 'bitget-transfer-noop' }
        transfers.push(x.clientOid); f.events.push('move-' + x.currency); return { orderId: x.clientOid }
    }
    f.kucoin.listDeposits = async currency => ({ items: [{
        currency: currency!, address, status: 'SUCCESS', amount: '171.978540', walletTxId: digest,
    }] })
    f.deps.publicClients.fetchKucoinOrderbook = async (symbol?: string) => symbol === 'SUI-USDT'
        ? { asks: [[2.01, 1000]], bids: [[2, 1000]] } : { asks: [[2.1, 1000]], bids: [[2, 1000]] }
    const result = await runClosedLoopTest([
        ...f.args, '--mode', 'path2', '--symbol', 'DEEP', '--usd', '2', '--atomic-deposit-ptb', '--execute',
        '--resume-trade-id', tradeId,
    ], f.deps)
    assert.equal(result.results[0].tradeId, tradeId)
    assert.equal(f.events.some(event => event === 'p2' || event.startsWith('build-')), false)
    assert.equal(transfers.some(id => id.endsWith("p2-in-tok")), false)
    const sells = [...f.orders.values()].filter(order => order.side === 'sell'); 
    assert.equal(sells.length, 1)
    assert.equal(sells[0].size, '171.97854')
    const states = loadRecords(f.ledgerPath).filter(row => row.tradeId === tradeId).map(row => row.state)
    assert.equal(states.filter(state => state === 'sui_deposit_submitted').length, 1)
    assert.equal(states.includes('sui_swap_submitted'), true)
})
