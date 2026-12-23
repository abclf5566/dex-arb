import { canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import type { ResolvedSuiTarget } from './types.ts'

export async function assertTransfers(api: typeof clients, target: ResolvedSuiTarget, path: 1|2, returning: boolean) {
    const [token, native] = await Promise.all([
        api.fetchKucoinCurrencySui(target.kucoinCurrency),
        path === 2 || returning ? api.fetchKucoinCurrencySui('SUI') : undefined
    ])
    if (token?.chainId?.toLowerCase() !== 'sui' || !canonicalCoinTypeMatches(token.contractAddress,target.coinType))
        throw Error('token_gate')
    if (token.isDepositEnabled !== true || token.isWithdrawEnabled !== true) throw Error('token_transfer_disabled')
    if (path === 2 || returning) {
        if (native?.chainId?.toLowerCase() !== 'sui' || (path === 1 ? native.isDepositEnabled : native.isWithdrawEnabled) !== true)
            throw Error(path === 1 ? 'sui_deposit_disabled' : 'sui_withdraw_disabled')
    }
    return {token,native}
}
