import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { walkOrderbookBuyQuote, walkOrderbookSellBase } from '../../strategies/kucoin-sui-arb/calculator.ts'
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

// Before the market sell, the fresh bid book must absorb the whole size at or above the crash floor below the entry best bid.
export async function guardMarketSell(symbol: string, size: number, entryBid: number, bps: number,
    overrides: Partial<typeof clients> = {}) {
    const book = await ({ ...clients, ...overrides }).fetchKucoinOrderbook(symbol)
    const bids = book?.bids
    const bid = Number(bids?.[0]?.[0])
    if (!Array.isArray(bids) || !bids.length || !(bid > 0)) throw Error('unwind_book_empty')
    const floor = entryBid * (1 - bps / 10000)
    if (!(entryBid > 0) || !(size > 0) || bid < floor) throw Error('unwind_price_crash')
    const sweep = walkOrderbookSellBase(bids.filter(level => Number(level[0]) >= floor), size)
    if (!sweep.ok || sweep.vwapPrice < floor) throw Error('unwind_price_crash')
    return sweep.vwapPrice
}

// Before the Path 2 SUI buy-back, the fresh ask book must fill the funds within the spike ceiling above the entry best ask.
export async function guardMarketBuy(funds: number, entryAsk: number, bps: number, overrides: Partial<typeof clients> = {}) {
    const book = await ({ ...clients, ...overrides }).fetchKucoinOrderbook('SUI-USDT')
    const asks = book?.asks
    const ask = Number(asks?.[0]?.[0])
    if (!Array.isArray(asks) || !asks.length || !(ask > 0)) throw Error('unwind_book_empty')
    const ceiling = entryAsk * (1 + bps / 10000)
    if (!(entryAsk > 0) || !(funds > 0) || ask > ceiling) throw Error('unwind_price_crash')
    const sweep = walkOrderbookBuyQuote(asks.filter(level => Number(level[0]) <= ceiling), funds)
    if (!sweep.ok || sweep.vwapPrice > ceiling) throw Error('unwind_price_crash')
    return sweep.vwapPrice
}
