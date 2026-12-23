import type { ExchangePort } from '../core/ports.ts'
import * as clients from '../strategies/kucoin-sui-arb/clients.ts'
import type { Corridor } from '../core/corridors.ts'
import type { Connection } from './index.ts'
import { createKucoinPrivateClient, type KucoinPrivateClient } from '../execution/kucoin-sui/kucoinPrivateClient.ts'
import { resolveLiveDepositAddress } from '../execution/kucoin-sui/engineHelpers.ts'
import { quantize } from './precision.ts'
export { quantize }

type Rules = Awaited<ReturnType<typeof clients.fetchKucoinSymbol>>
// Bind the order rules to the same fresh metadata used for the execution plan.
export function kucoin(profile: Corridor, options: Connection, mock?: KucoinPrivateClient, api = clients) {
    if (profile.account !== 'main') throw Error('unsupported_account')
    const k = mock ?? createKucoinPrivateClient({
        proxyUrl: options.proxyUrl, whitelistedSuiAddress: options.owner,
        onLookupMiss: (_, code) => { if (code !== '400100') throw Error('unverified_order_miss') }
    })
    const rules = new Map<string, Rules>()
    const market = async (symbol: string) => {
        const info = await api.fetchKucoinSymbol(symbol)
        if (options.live && (!info.baseIncrement || !info.priceIncrement || !info.quoteIncrement)) throw Error('invalid_increment')
        rules.set(symbol, mock ? { priceIncrement: '0.0000000001', quoteIncrement: '0.0001', ...info } : info)
        return info
    }
    const exchange = {
        orderbook: api.fetchKucoinOrderbook, market, listDeposits: k.listDeposits, listWithdrawals: k.listWithdrawals,
        getAccounts: k.getAccounts, getOrderByClientOid: k.getOrderByClientOid, getOrder: k.getOrder,
        innerTransfer: k.innerTransfer, submitWithdrawal: k.submitWithdrawal,
        depositAddress: (currency, owner) => resolveLiveDepositAddress(k, currency, owner),
        placeOrder: async order => {
            const info = rules.get(order.symbol) ?? await market(order.symbol)
            return k.placeOrder(quantize(order, info))
        }
    } satisfies ExchangePort
    return { ...exchange, network: api.fetchKucoinCurrencySui, mid: api.fetchKucoinMidPrice }
}
