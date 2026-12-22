import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import type { KucoinSuiExecConfig } from './types.ts'

// Coins already withdrawn to Sui or credited on KuCoin must be unwound; only an extreme drop still fails closed.
export const POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS = 200

export function unwindSlippageBps(c: KucoinSuiExecConfig) {
    const bps = c.unwindSlippageBps ?? POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS
    if (!Number.isInteger(bps) || bps < 1 || bps > POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS) throw Error('invalid_limits')
    return bps
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b

// Lowest Sui output accepted for the Path 1 unwind swap, measured against the scaled entry quote.
export function unwindFloor(plan: { amount: bigint; minimumOutputRaw: bigint; quote: { coinOutRaw: bigint } }, input: bigint, bps: number) {
    const relaxed = plan.quote.coinOutRaw * input * BigInt(10000 - bps) / (plan.amount * 10000n)
    const sellable = ceilDiv(plan.minimumOutputRaw * input, plan.amount)
    return relaxed > sellable ? relaxed : sellable
}

// Fresh live route for the actual receipt; minOut keeps the entry DEX buffer below the fresh quote but never below the unwind floor.
export async function unwindSwap(plan: Parameters<typeof unwindFloor>[0] & { coinIn: string; coinOut: string; dexSlippageBps: number },
    input: bigint, bps: number, overrides: Partial<typeof clients> = {}) {
    const fresh = await ({ ...clients, ...overrides }).fetchAftermathQuote(plan.coinIn, plan.coinOut, input)
    const floor = unwindFloor(plan, input, bps)
    if (fresh.coinOutRaw < floor) throw Error('slippage_exceeded')
    const buffered = fresh.coinOutRaw * BigInt(10000 - plan.dexSlippageBps) / 10000n
    return { completeRoute: fresh.completeRoute, minOutRaw: buffered > floor ? buffered : floor }
}

// After the deposit is credited, sell at the planned limit unless the fresh best bid fell below it.
export async function unwindSellLimit(market: { symbol: string; limitPrice: number; tick: bigint }, entryBid: number,
    bps: number, overrides: Partial<typeof clients> = {}) {
    const book = await ({ ...clients, ...overrides }).fetchKucoinOrderbook(market.symbol)
    const bid = Number(book?.bids?.[0]?.[0])
    if (!Array.isArray(book?.bids) || !book.bids.length || !(bid > 0)) throw Error('unwind_book_empty')
    if (bid >= market.limitPrice) return market.limitPrice
    if (!(entryBid > 0) || bid < entryBid * (1 - bps / 10000)) throw Error('unwind_price_crash')
    const tick = market.tick > 0n ? market.tick : 1n
    const scaled = bid * (1 - bps / 10000) * 1e10
    const limit = Number(BigInt(Math.floor(scaled)) / tick * tick) / 1e10
    if (!(limit > 0)) throw Error('unwind_price_crash')
    return limit
}
