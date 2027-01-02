import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { walkOrderbookBuyQuote } from '../../core/orderbook.ts'
import type { KucoinSuiExecConfig } from './watchTypes.ts'

// Path 1 unwind after the withdrawal lands: only an empty pool or a >50% collapse vs the entry quote stops the exit.
export const POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS = 5000
// Path 2 SUI buy-back after the token is sold: only an empty book or a >50% ask spike vs the entry ask stops the buy.
export const PATH2_SUI_BUYBACK_SPIKE_CAP_BPS = 5000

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

// Public quote amounts only; written to stderr so CLI stdout stays a single JSON result.
function logUnwindQuote(fields: Record<string, string | number | null>) {
    console.error(JSON.stringify({ timestamp: Date.now(), event: 'unwind_swap_quote', ...fields }))
}

// Fresh live route for the actual receipt; minOut keeps the entry DEX buffer below the fresh quote but never below the unwind floor.
export async function unwindSwap(plan: Parameters<typeof unwindFloor>[0] & { coinIn: string; coinOut: string; dexSlippageBps: number },
    input: bigint, bps: number, overrides: Partial<typeof clients> = {}) {
    const fresh = await ({ ...clients, ...overrides }).fetchAftermathQuote(plan.coinIn, plan.coinOut, input)
    const floor = unwindFloor(plan, input, bps)
    const expected = plan.amount > 0n ? plan.quote.coinOutRaw * input / plan.amount : 0n
    const buffered = fresh.coinOutRaw * BigInt(10000 - plan.dexSlippageBps) / 10000n
    const minOutRaw = buffered > floor ? buffered : floor
    const proceeds = fresh.coinOutRaw >= floor
    logUnwindQuote({
        coinIn: plan.coinIn, coinOut: plan.coinOut, inputRaw: String(input), freshCoinOutRaw: String(fresh.coinOutRaw),
        expectedOutRaw: String(expected), floorRaw: String(floor), minOutRaw: String(minOutRaw),
        entrySlippageBps: expected > 0n ? Math.round(Number(expected - fresh.coinOutRaw) * 1e6 / Number(expected)) / 100 : null,
        capBps: bps, dexSlippageBps: plan.dexSlippageBps, outcome: proceeds ? 'proceed' : 'slippage_exceeded'
    })
    if (!proceeds) throw Error('slippage_exceeded')
    return { completeRoute: fresh.completeRoute, minOutRaw }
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
