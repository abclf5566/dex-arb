import { normalizeSuiCoinType } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts'

const assets = new Set<string>()
const reservations = new Map<string, bigint>()

function once(release: () => void) {
    let held = true
    return () => {
        if (!held) return
        held = false
        release()
    }
}

export function acquireAssetLock(owner: string, coinType: string) {
    const coin = normalizeSuiCoinType(coinType)
    if (!coin) throw Error('identity')
    const key = normalizeSuiHexAddress(owner) + ':' + coin
    if (assets.has(key)) throw Error('asset_inflight')
    assets.add(key)
    return once(() => assets.delete(key))
}

export function reserveSuiCapacity(owner: string, requiredMist: bigint, currentBalanceMist: bigint, reserveMist: bigint) {
    const key = normalizeSuiHexAddress(owner)
    const reserved = reservations.get(key) ?? 0n
    if (requiredMist <= 0n || reserveMist < 0n || currentBalanceMist < reserveMist + reserved + requiredMist)
        throw Error('insufficient_sui_gas_reserve')
    reservations.set(key, reserved + requiredMist)
    return once(() => {
        const remaining = reservations.get(key)! - requiredMist
        if (remaining) reservations.set(key, remaining)
        else reservations.delete(key)
    })
}

// A sale or SUI buy-back must not supply the balance increase used to confirm an internal transfer,
// and Path 2 must finish buying SUI back before Path 1 can spend the same KuCoin trade USDT.
let usdtQueue = Promise.resolve()
export function serializeUsdtTradeMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = usdtQueue.then(fn)
    usdtQueue = next.then(() => {}, () => {})
    return next
}
export const serializeKucoinFundsMutation = serializeUsdtTradeMutation
