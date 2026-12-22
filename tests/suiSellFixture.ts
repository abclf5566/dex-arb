import type { Dependencies } from '../src/execution/kucoin-sui/index.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

export const suiMarket = {
    enableTrading: true, feeCategory: 1, baseIncrement: '0.1', baseMinSize: '0.1', priceIncrement: '0.0001', minFunds: '0.1'
}

// Install only on fixtures that send Path 1 output back to KuCoin.
export function withSuiSell(deps: Dependencies, increment = '0.1') {
    const api = deps.publicClients!
    const { fetchKucoinSymbol, fetchKucoinOrderbook, fetchKucoinCurrencySui } = api
    deps.publicClients = {
        ...api,
        fetchKucoinCurrencySui: async c => c === 'SUI'
            ? { ...(await fetchKucoinCurrencySui!(c))!, contractAddress: SUI_TOKEN.coinType, precision: 8 }
            : fetchKucoinCurrencySui!(c),
        fetchKucoinSymbol: async s => s === 'SUI-USDT' ? { ...suiMarket, baseIncrement: increment } : fetchKucoinSymbol!(s),
        fetchKucoinOrderbook: async s => s === 'SUI-USDT' ? { bids: [[2, 100]], asks: [[2.01, 100]] } : fetchKucoinOrderbook!(s)
    }
    const k = deps.kucoin!
    const { getAccounts, innerTransfer, placeOrder, getOrder } = k
    let moved = '0', sold = false
    k.getAccounts = async c => {
        if (c === 'SUI') return [{ currency: c, type: 'trade', available: sold ? '0' : moved }]
        return getAccounts(c)
    }
    k.innerTransfer = async x => {
        if (x.currency === 'SUI') moved = x.amount
        return innerTransfer(x)
    }
    k.placeOrder = async x => {
        const response = await placeOrder(x)
        return x.side === 'sell' ? { orderId: 'sui-sale' } : response
    }
    k.getOrder = async id => {
        if (id !== 'sui-sale') return getOrder(id)
        sold = true
        return { id, symbol: 'SUI-USDT', side: 'sell', isActive: false, dealSize: moved,
            dealFunds: String(Number(moved) * 2), fee: '0.022', feeCurrency: 'USDT' }
    }
}
