import { decimal, floorToLot } from './amounts.ts'
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { sellCreditedDetailed, SellIncompleteError } from '../../cex/orders.ts'
import type { OrderContext } from '../../cex/orders.ts'
import type { SellMarket } from '../../core/exitPlanner.ts'

type Level = readonly (string | number)[]

// Expected IOC fill is the base bought from asks at or below the limit, for the planned quote spend.
export function expectedBuyBaseRaw(book: { asks: readonly Level[] }, usd: number, limitPrice: number, decimals: number) {
    const asks = book.asks.filter(level => Array.isArray(level) && Number(level[0]) <= limitPrice)
    let remaining = usd, base = 0
    for (const level of asks) {
        const price = Number(level[0]), size = Number(level[1])
        if (!(price > 0) || !(size > 0)) return 0n
        const fill = Math.min(remaining, price * size)
        base += fill / price
        remaining -= fill
        if (remaining <= usd * Number.EPSILON) break
    }
    return base > 0 ? toRawUnits(base, decimals) : 0n
}

export function path1Withdrawal(filledRaw: bigint, lot: bigint, fee: number, min: number, decimals: number) {
    const bought = floorToLot(filledRaw, lot)
    const net = bought - toRawUnits(fee, decimals)
    return { bought, net, belowMinimum: net <= 0n || net < toRawUnits(min, decimals) }
}

export function belowWithdrawMinimum(filledRaw: bigint, lot: bigint, fee: number, min: number, decimals: number) {
    return path1Withdrawal(filledRaw, lot, fee, min, decimals).belowMinimum
}

export async function sellBackPartialFill(
    orders: OrderContext,
    market: SellMarket & { currency: string; limitPrice: number },
    filledRaw: bigint,
) {
    let netUsdtRaw = 0n
    let remainingRaw = filledRaw
    try {
        const sold = await sellCreditedDetailed(orders, market, filledRaw)
        netUsdtRaw = sold.netUsdtRaw
        remainingRaw = sold.remainingRaw
    } catch (error) {
        if (!(error instanceof SellIncompleteError)) throw error
        netUsdtRaw = error.proceedsRaw
        remainingRaw = error.remainingRaw
    }
    if (remainingRaw > 0n) {
        console.error(JSON.stringify({
            timestamp: Date.now(), event: 'partial_fill_residual_inventory', tradeId: orders.id,
            remainingSize: decimal(remainingRaw, market.decimals),
        }))
    }
    return { netUsdtRaw, remainingRaw }
}

export function partialFillPnl(netUsdtRaw: bigint, spentUsdt: string) {
    return Number(netUsdtRaw) / 1e18 - Number(spentUsdt)
}

