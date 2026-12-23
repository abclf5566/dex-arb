import { normalizeSuiCoinType } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts'

import { acquireResource, reserve, reserved, serialize } from '../../core/concurrency.ts'

const wallet = (owner: string) => 'sui:' + normalizeSuiHexAddress(owner)
export function acquireAssetLock(owner: string, coinType: string) {
    const coin = normalizeSuiCoinType(coinType)
    if (!coin) throw Error('identity')
    return acquireResource(wallet(owner) + ':' + coin)
}
export const reservedSui = (owner: string) => reserved(wallet(owner))
export const reserveSuiCapacity = (owner: string, amount: bigint, available: bigint, floor: bigint) =>
    reserve(wallet(owner), amount, available, floor, 'insufficient_sui_gas_reserve')

export const serializeKucoinFundsMutation = <T>(fn: () => Promise<T>) => serialize('funds:kucoin:main', fn)
export const serializeUsdtTradeMutation = serializeKucoinFundsMutation
