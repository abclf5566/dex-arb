import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reconcile, type ReconcilePorts } from '../src/ops/reconcile.ts'
import type { Order } from '../src/core/ports.ts'

const owner = '0x' + '2b'.repeat(32)
const token = '0x' + '11'.repeat(32) + '::aia::AIA'
const tradeId = 'cl2-5e292f18aefc6773181b'

function ledger(corridorId: string, events: object[]) {
    const dir = mkdtempSync(join(tmpdir(), 'buyback-'))
    const file = join(dir, 'ledger.jsonl')
    const base = { tradeId, path: 2, symbol: 'AIA', usd: 2, dryRun: false, corridorId, assetId: token }
    writeFileSync(file, events.map(e => JSON.stringify({ ...base, ...e })).join('\n') + '\n')
    return { dir, file }
}

const buybackEvents = [
    { state: 'planned', at: 1 },
    { state: 'sui_swap_submitted', at: 2 },
    { state: 'sui_swap_confirmed', reference: 'digest', at: 3 },
    { state: 'sui_deposit_submitted', reference: 'digest', at: 4 },
    { state: 'kucoin_deposit_credited', reference: 'digest', at: 5 },
    { state: 'kucoin_sell_transfer_pending', at: 6 },
    { state: 'kucoin_sell_submitted', reference: tradeId + '-sell', at: 7 },
    { state: 'kucoin_sui_buy_submitted', reference: tradeId + '-buy-sui', at: 8 },
    { state: 'kucoin_order_placed', reference: tradeId + '-buy-sui', at: 9 },
    { state: 'manual_reconcile_required', reason: 'execution_failed', detail: 'buy_fill_mismatch', at: 10 },
]

function ports(seen: string[], strictSymbol: boolean): ReconcilePorts {
    const order = (id: string, clientOid: string, side: string, symbol: string, dealSize: string, dealFunds: string): Order => ({
        id, clientOid, side, symbol, dealSize, dealFunds, fee: '0', feeCurrency: 'USDT', isActive: false,
    })
    return {
        owner,
        asset: async () => ({ currency: 'AIA', market: 'AIA-USDT', coinType: token, decimals: 8 }),
        order: async (market, oid) => {
            seen.push(market + ':' + oid)
            if (oid === tradeId + '-sell') {
                if (strictSymbol && market !== 'AIA-USDT') throw Error('bitget_order_mismatch')
                return order('sell-1', oid, 'sell', 'AIA-USDT', '171.97', '6.06')
            }
            if (oid === tradeId + '-buy-sui') {
                if (strictSymbol && market !== 'SUI-USDT') throw Error('bitget_order_mismatch')
                return order('1521959539144933382', oid, 'buy', 'SUI-USDT', '11.00898', '6.063611')
            }
            return null
        },
        deposits: async () => ({ items: [] }),
        withdrawals: async () => ({ items: [] }),
        receipt: async () => null,
        price: async () => 2,
    }
}

test('Bitget Path 2 SUI buyback recorded as kucoin_order_placed is reconciled on SUI-USDT', async t => {
    const { dir, file } = ledger('bitget-sui', buybackEvents)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const seen: string[] = []
    const result = await reconcile(file, tradeId, () => ports(seen, true))
    assert.equal(seen.includes('SUI-USDT:' + tradeId + '-buy-sui'), true)
    assert.equal(seen.some(item => item.startsWith('AIA-USDT:') && item.endsWith('-buy-sui')), false)
    assert.equal((('blockers' in result ? result.blockers : []) ?? []).some(b => b.includes('mismatch')), false)
})

for (const corridorId of ['kucoin-sui', 'gate-sui', 'bybit-sui']) {
    test(corridorId + ' Path 2 buyback reconciliation stays on SUI-USDT', async t => {
        const { dir, file } = ledger(corridorId, buybackEvents)
        t.after(() => rmSync(dir, { recursive: true, force: true }))
        const seen: string[] = []
        const result = await reconcile(file, tradeId, () => ports(seen, false))
        assert.equal(seen.includes('SUI-USDT:' + tradeId + '-buy-sui'), true)
        assert.equal((('blockers' in result ? result.blockers : []) ?? []).some(b => b.includes('mismatch')), false)
    })
}
