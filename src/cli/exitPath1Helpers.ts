import type { SpotExchange } from '../cex/baseExchange.ts'
import { isOrderNotFound } from '../cex/errors.ts'
import { MAX_SELL_ORDERS } from '../cex/orders.ts'
import { decimal, raw } from '../core/amounts.ts'
import { serialize } from '../core/concurrency.ts'
import type { Corridor } from '../core/corridors.ts'
import { validBids } from '../core/exitPlanner.ts'
import { clientOid, type LedgerRecord } from '../core/ledger.ts'
import { depositSale } from '../execution/corridor/depositSale.ts'
import { DEFAULT_POLL_TIMEOUT_MS, moveFunds, pollUntil, SPOT_CREDIT_WAIT } from '../execution/corridor/engineHelpers.ts'
import { fetchSuiMarket } from '../execution/corridor/marketPlan.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import type { exitPath1Production } from './exitPath1Production.ts'

const pair = 'SUI-USDT'
const { decimals } = SUI_TOKEN

export async function buyCost(k: SpotExchange, rows: LedgerRecord[], symbol: string) {
    const last = rows.at(-1)!
    const filled = rows.find(r => r.state === 'kucoin_order_filled' && r.reference)?.reference
    const placed = rows.find(r => r.state === 'kucoin_order_placed' && r.reference)?.reference
    const oid = placed ?? clientOid(last.tradeId, 'buy')
    // Contextual adapters need the original client ID to verify an order from an earlier session.
    let buy = null
    if (filled) {
        try {
            buy = k.findOrder ? await k.findOrder(symbol, oid, filled) : await k.getOrder(filled, symbol)
        } catch (error) {
            if (!isOrderNotFound(error)) throw error
        }
    }
    if (!buy && (placed || filled)) buy = await k.getOrderByClientOid(oid, symbol)
    if (buy) {
        if (buy.side !== 'buy' || buy.symbol !== symbol || buy.isActive || (filled && buy.id !== filled)) throw Error('buy_fill_mismatch')
        const spent = Number(buy.dealFunds) + (buy.feeCurrency === 'USDT' ? Number(buy.fee) : 0)
        if (!Number.isFinite(spent) || spent <= 0) throw Error('buy_fill_mismatch')
        return spent
    }
    for (let i = rows.length - 1; i >= 0; i--) {
        const spent = Number(rows[i].knownMovements?.spentUsdt)
        if (Number.isFinite(spent)) return spent
    }
    return last.usd
}

async function existingSale(k: SpotExchange, rows: LedgerRecord[], creditedRaw: bigint) {
    const id = rows[0].tradeId
    const pending = new Set(rows.filter(r => r.state === 'kucoin_sell_submitted').map(r => r.reference))
    const seen = new Set<string>()
    let sold = 0n, netUsdtRaw = 0n
    for (let n = 1; n <= MAX_SELL_ORDERS; n++) {
        const oid = clientOid(id, n === 1 ? 'sell' : 'sell' + n)
        const order = await k.getOrderByClientOid(oid, pair)
        if (!order) break
        if (order.isActive !== false || order.side !== 'sell' || order.symbol !== pair || seen.has(order.id) ||
            (order.clientOid !== undefined && order.clientOid !== oid)) throw Error('sell_fill_mismatch')
        const size = raw(order.dealSize, decimals)
        const net = raw(order.dealFunds, 18) - (order.feeCurrency === 'USDT' ? raw(order.fee, 18) : 0n)
        if (size <= 0n || net <= 0n || sold + size > creditedRaw) throw Error('sell_fill_mismatch')
        seen.add(order.id)
        pending.delete(oid)
        sold += size
        netUsdtRaw += net
    }
    if (pending.size) throw Error('manual_reconcile_required')
    return sold ? { netUsdtRaw, dust: creditedRaw - sold } : undefined
}

type Sale = {
    k: SpotExchange
    corridor: Corridor
    rows: LedgerRecord[]
    deps: Parameters<typeof exitPath1Production>[0]['deps']
    marketData: Parameters<typeof fetchSuiMarket>[0]
    record: (state: LedgerRecord['state'], extra?: Partial<LedgerRecord>) => LedgerRecord
    assertLock: () => void
    depositRow: LedgerRecord
    creditRow?: LedgerRecord
    suiRecipient: string
    swapDigest: string
    spentUsdt: number
}

export async function sellAndSettle(x: Sale) {
    const { k, corridor, rows, deps, marketData, record, assertLock, depositRow, creditRow, suiRecipient, swapDigest, spentUsdt } = x
    const { tradeId: id, usd } = rows.at(-1)!
    const transferDigest = depositRow.reference!
    const interval = deps.intervalMs ?? 2000
    const poll = <T>(read: () => Promise<T | undefined>) => pollUntil(read, deps.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS, interval)
    const orders = { k, id, usd, poll, assertCanCommit: assertLock, markPending: assertLock, record }
    const delay = deps.spotCredit?.delayMs ?? SPOT_CREDIT_WAIT.intervalMs
    const attempts = deps.spotCredit?.attempts
    const sale = depositSale({
        path: 1, k, id, start: rows[0].at, depositSince: (depositRow.at ?? rows[0].at) - 3_600_000,
        orders, poll, record, plan: { depositPrecision: creditRow ? undefined : (await marketData.fetchKucoinCurrencySui('SUI'))?.precision },
        move: input => moveFunds(k, assertLock, interval, input, {
            intervalMs: delay, timeoutMs: attempts === undefined ? undefined : Math.max(1, delay) * attempts
        })
    })
    let creditedRaw: bigint
    if (creditRow) {
        if (creditRow.reference !== transferDigest) throw Error('exit_state_mismatch')
        creditedRaw = BigInt(creditRow.knownMovements?.creditedSuiRaw ?? '0')
    } else {
        const expected = BigInt(depositRow.knownMovements?.suiTransferredRaw ?? '0')
        if (expected <= 0n) throw Error('exit_state_mismatch')
        const deposit = await sale.credit('SUI', suiRecipient, transferDigest, expected, decimals)
        creditedRaw = deposit.creditedRaw
        record('kucoin_deposit_credited', { reference: transferDigest, knownMovements: { creditedSuiRaw: String(creditedRaw) } })
    }
    if (creditedRaw <= 0n) throw Error('exit_state_mismatch')
    const { netUsdtRaw, dust } = await serialize('funds:' + corridor.exchange + ':' + corridor.account, async () => {
        const prior = await existingSale(k, rows, creditedRaw)
        if (prior) return prior
        // A pending internal transfer on a two-account venue cannot safely be replayed.
        if (!k.singleAccount && rows.some(r => r.state === 'kucoin_sell_transfer_pending')) throw Error('manual_reconcile_required')
        const { rules, bids } = await fetchSuiMarket(marketData)
        const sell = await sale.prepareSale(creditedRaw, {
            ...rules, limitPrice: validBids(bids)[0][0], currency: 'SUI', symbol: pair, decimals
        })
        return sell()
    })
    if (netUsdtRaw <= 0n) throw Error('sell_fill_mismatch')
    const recovered = Number(netUsdtRaw) / 1e18
    const realizedUsd = recovered - spentUsdt
    const realizedBps = realizedUsd / usd * 10000
    if (!Number.isFinite(realizedBps)) throw Error('sell_fill_mismatch')
    return record('settled', {
        outcome: 'reconciled', disposition: 'return_to_cex', reference: transferDigest, realizedUsd, realizedBps,
        ...(dust > 0n ? { remainingSize: decimal(dust, decimals) } : {}),
        knownMovements: {
            swapDigest, depositTransferDigest: transferDigest, creditedSuiRaw: String(creditedRaw),
            proceedsUsdt: decimal(netUsdtRaw, 18), spentUsdt: String(spentUsdt), unsoldSuiDust: decimal(dust, decimals)
        }
    })
}
