import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

export const targets = KUCOIN_SUI_TARGETS.slice(0, 2)
const [first] = targets
const sui = SUI_TOKEN.coinType
type Quote = typeof clients.fetchAftermathQuote
export const quote: Quote = async (from, to, amount) => ({
    protocols: ['Momentum'], coinOutRaw: amount * ([from, to].includes(first.coinType) ? 12n : 13n) / 10n
})

export function market(fetchAftermathQuote: Quote = quote): typeof clients {
    return {
        ...clients, fetchAftermathQuote,
        fetchKucoinCurrencySui: async symbol => ({
            chainId: 'sui', contractAddress: symbol === 'SUI' ? sui : targets.find(t => t.symbol === symbol)!.coinType,
            isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '0.1', withdrawalMinSize: '1'
        }),
        fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
        fetchKucoinOrderbook: async () => ({ asks: [[1, 10000]], bids: [[1, 10000]] }),
        fetchKucoinMidPrice: async () => 1
    }
}
