import { normalizeSuiCoinType } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { normalizeSuiHexAddress } from '../../core/walletAddress.ts'
import { SUI_GAS_BUFFER_MIST, path2GasBuffer } from './riskGuard.ts'
import { acquireResource, reserve, reserved } from '../../core/concurrency.ts'

const wallet = (owner: string) => 'sui:' + normalizeSuiHexAddress(owner)
const usdtKey = (exchange: string, account: string) => 'usdt:' + exchange + ':' + account
export function acquireAssetLock(owner: string, coinType: string) {
    const coin = normalizeSuiCoinType(coinType)
    if (!coin) throw Error('identity')
    return acquireResource(wallet(owner) + ':' + coin)
}
export function requiredSuiMist(path: 1 | 2, returnSuiToCex: boolean, amount: bigint) {
    return path === 1 ? (returnSuiToCex ? 2n : 1n) * SUI_GAS_BUFFER_MIST : amount + path2GasBuffer()
}
export const reservedSui = (owner: string) => reserved(wallet(owner))
export const reserveSuiCapacity = (owner: string, amount: bigint, available: bigint, floor: bigint) =>
    reserve(wallet(owner), amount, available, floor, 'insufficient_sui_gas_reserve')
export const reservedUsdt = (exchange: string, account: string) => reserved(usdtKey(exchange, account))
export const reserveUsdtCapacity = (exchange: string, account: string, amount: bigint, available: bigint) =>
    reserve(usdtKey(exchange, account), amount, available, 0n, 'insufficient_kucoin_usdt')
