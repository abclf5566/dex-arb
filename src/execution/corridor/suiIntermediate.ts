import { SUI_TOKEN, USDC_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { normalizeCoinType } from './suiPtbBuilder.ts'
import type { Swap } from './types.ts'

/** Owner refunds of intermediate coins are limited, in total, to 10 bps of the swap. */
export const INTERMEDIATE_DUST_CAP_BPS = 10
export const FRACTION_SCALE = 1_000_000_000n

type Hop = { type?: unknown; amount?: unknown }
type Path = { coinIn?: Hop; coinOut?: Hop }
type Branch = Path & { paths?: Path[] }
type Route = Path & { routes?: Branch[] }

export interface IntermediateCredit {
    coinType: string
    amountRaw: string
    estimatedUsd?: number
    estimatedBps?: number
}

const units = (v: unknown): bigint => {
    if (typeof v === 'bigint') return v >= 0n ? v : 0n
    if (typeof v === 'string' && /^\d+n?$/.test(v)) return BigInt(v.replace(/n$/, ''))
    return 0n
}
const coinOf = (h?: Hop): string | undefined => {
    try { return typeof h?.type === 'string' ? normalizeCoinType(h.type) : undefined }
    catch { return undefined }
}
export const fraction = (amount: bigint, basis: bigint) =>
    basis > 0n ? (amount * FRACTION_SCALE + basis - 1n) / basis : FRACTION_SCALE * 2n

// Value each intermediate coin through the SUI leg of the same quoted branch.
export function intermediateValues(intent: Swap) {
    const values = new Map<string, { raw: bigint; sui: bigint }>()
    let totalSui = 0n
    const none = { values, totalSui }
    if (intent.kind !== 'swap' || !intent.completeRoute || typeof intent.completeRoute !== 'object') return none
    const route = intent.completeRoute as Route
    if (!Array.isArray(route.routes)) return none
    const inCoin = coinOf(route.coinIn), outCoin = coinOf(route.coinOut)
    if (inCoin && !canonicalCoinTypeMatches(inCoin, intent.coinIn)) return none
    if (outCoin && !canonicalCoinTypeMatches(outCoin, intent.coinOut)) return none
    if (units(route.coinIn?.amount) > intent.amountRaw) return none
    for (const branch of route.routes) {
        if (!branch || !Array.isArray(branch.paths)) continue
        const produced = new Map<string, bigint>(), consumed = new Map<string, bigint>()
        for (const path of branch.paths) {
            for (const [map, hop] of [[consumed, path?.coinIn], [produced, path?.coinOut]] as const) {
                const coin = coinOf(hop)
                if (coin) map.set(coin, (map.get(coin) ?? 0n) + units(hop?.amount))
            }
        }
        const suiId = normalizeCoinType(SUI_TOKEN.coinType)
        const branchOut = coinOf(branch.coinOut), branchIn = coinOf(branch.coinIn)
        const sui = canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)
            ? (branchOut === suiId ? units(branch.coinOut?.amount) : 0n)
            : (branchIn === suiId ? units(branch.coinIn?.amount) : 0n)
        totalSui += sui
        for (const coin of new Set([...produced.keys(), ...consumed.keys()])) {
            if (canonicalCoinTypeMatches(coin, intent.coinIn) || canonicalCoinTypeMatches(coin, intent.coinOut) ||
                canonicalCoinTypeMatches(coin, SUI_TOKEN.coinType)) continue
            const a = produced.get(coin) ?? 0n, b = consumed.get(coin) ?? 0n
            const raw = a > b ? a : b
            if (raw <= 0n || sui <= 0n) continue
            const prev = values.get(coin) ?? { raw: 0n, sui: 0n }
            values.set(coin, { raw: prev.raw + raw, sui: prev.sui + sui })
        }
    }
    return { values, totalSui }
}

export function intermediateFraction(
    route: ReturnType<typeof intermediateValues>, coin: string, amount: bigint,
): bigint | undefined {
    const v = route.values.get(normalizeCoinType(coin))
    if (!v || v.raw <= 0n || route.totalSui <= 0n) return undefined
    return fraction(amount * v.sui, v.raw * route.totalSui)
}

export function describeIntermediate(
    route: ReturnType<typeof intermediateValues>, coin: string, amount: bigint, f: bigint,
): IntermediateCredit {
    const id = normalizeCoinType(coin)
    const usdc = normalizeCoinType(USDC_TOKEN.coinType)
    let estimatedUsd: number | undefined
    if (id === usdc) estimatedUsd = Number(amount) / 1e6
    else {
        const usdRoute = route.values.get(usdc)
        const v = route.values.get(id)
        if (usdRoute && v && usdRoute.sui > 0n && v.raw > 0n)
            estimatedUsd = Number(amount) / Number(v.raw) * Number(v.sui) / Number(usdRoute.sui) * Number(usdRoute.raw) / 1e6
    }
    return {
        coinType: id, amountRaw: String(amount),
        ...(estimatedUsd === undefined ? {} : { estimatedUsd }),
        estimatedBps: Number(f) / Number(FRACTION_SCALE) * 10000,
    }
}
