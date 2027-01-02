import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

export function makeNavxMarket({ asks = [[.01, 100000]], output = 11000000000n } = {}) {
    const request = { symbol: 'NAVX', usd: 20, dryRun: false, tradeId: 'test' }
    const target = KUCOIN_SUI_TARGETS[0]
    const chain = {
        chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
    }
    const publicClients = {
        fetchKucoinCurrencySui: async () => chain,
        fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
        fetchKucoinMidPrice: async () => 2,
        fetchKucoinOrderbook: async () => ({ asks, bids: [[.0099, 100000]] }),
        fetchAftermathQuote: async (input: string) => ({ coinOutRaw: input === SUI_TOKEN.coinType ? 2200000000000n : output, protocols: ['Cetus'] })
    }
    return { request, target, chain, publicClients }
}
