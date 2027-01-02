import type { Levels } from './ports.ts'
import { walkOrderbookSellBase } from './orderbook.ts'

export const maxSells = 3
export type SellMarket = { symbol: string; decimals: number; lot: bigint; minSize: bigint; minFunds: number; floorPrice?: number; tick?: bigint }

function positive(value: unknown) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) return false
    return Number.isFinite(Number(value)) && Number(value) > 0
}

export function validBids(bids: Levels) {
    const levels = Array.isArray(bids) ? bids.filter(row => Array.isArray(row) && row.length === 2 && positive(row[0]) && positive(row[1]))
        .map(([p, q]) => [Number(p), Number(q)]).sort(([a], [b]) => b - a) : []
    if (!levels.length) throw Error('unwind_book_empty')
    return levels
}

// Impact against the latest best bid sizes the order without imposing a price floor.
export function nextSell(levels: number[][], remaining: bigint, market: SellMarket, slots: number) {
    const { lot, decimals, minSize, minFunds } = market
    if (remaining <= 0n || lot <= 0n || remaining % lot || slots < 1) throw Error('invalid_sell_plan')
    if (slots === 1) return remaining
    const target = Number(remaining) / 10 ** decimals
    const floor = levels[0][0] * 0.98
    const sale = walkOrderbookSellBase(levels, target)
    if (sale.ok && sale.vwapPrice >= floor * (1 - 1e-14)) return remaining
    const closeDepth = levels.reduce((sum, [p, q]) => p >= floor ? sum + q : sum, 0)

    // Prefer visible size within 2%. Avoid creating a remainder below the venue's size or notional minimum.
    const unit = Number(lot) / 10 ** decimals
    const lots = remaining / lot
    const minLots = (minSize + lot - 1n) / lot
    const costLots = Math.max(1, Math.ceil(minFunds / (floor * unit)))
    if (!Number.isFinite(costLots) || costLots > Number(lots)) return remaining
    const minimum = minLots > BigInt(costLots) ? minLots : BigInt(costLots)
    if (lots < 2n * minimum) return remaining
    const even = lots / BigInt(slots)
    let slice = BigInt(Math.floor(Math.min(target, closeDepth) / unit))
    if (slice < even) slice = even
    if (slice < minimum) slice = minimum
    return (slice > lots - minimum ? lots - minimum : slice) * lot
}
