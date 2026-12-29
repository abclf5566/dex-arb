import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import type { Dependencies, Order } from '../src/execution/corridor/index.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { suiMarket } from './suiSellFixture.ts'

type Placed = Parameters<KucoinPrivateClient['placeOrder']>[0]
interface LoopOptions {
    suiAsk?: number
    withdrawFee?: string
    withdrawMinSize?: string
    buyFeeCurrency?: 'SUI' | 'USDT'
    keepSuiSymbol?: boolean
    sharedSuiAccounts?: boolean
}

// Adds the Path 2 SUI replenishment leg (SUI-USDT market buy, trade -> main transfer, SUI withdrawal, on-chain receipt)
// and answers post-deposit market sells with a full fill at the fixture's quoted price.
export function withSuiLoop(deps: Dependencies, events: string[], o: LoopOptions = {}) {
    const ask = o.suiAsk ?? 2
    const api = deps.publicClients!
    const { fetchKucoinCurrencySui, fetchKucoinSymbol, fetchKucoinOrderbook } = api
    api.fetchKucoinCurrencySui = async c => c === 'SUI'
        ? { chainId: 'sui', contractAddress: SUI_TOKEN.coinType, precision: 8, withdrawPrecision: 8, isDepositEnabled: true,
            isWithdrawEnabled: true, withdrawalMinFee: o.withdrawFee ?? '0', withdrawalMinSize: o.withdrawMinSize ?? '0.01' }
        : fetchKucoinCurrencySui!(c)
    if (!o.keepSuiSymbol) {
        api.fetchKucoinSymbol = async s => s === 'SUI-USDT' ? suiMarket : fetchKucoinSymbol!(s)
        api.fetchKucoinOrderbook = async s => s === 'SUI-USDT' ? { bids: [[2.02, 1e6]], asks: [[ask, 1e6]] } : fetchKucoinOrderbook!(s)
    }

    const k = deps.kucoin!
    const { placeOrder, getOrder, innerTransfer, submitWithdrawal, listWithdrawals, getAccounts } = k
    const placed = new Map<string, Placed>()
    const returned = new Map<string, { amount: string; remark?: string }>()
    let boughtSui = 0, receivedMist = 0n
    k.placeOrder = async x => {
        const placedResponse = await placeOrder(x)
        // Fixtures reuse one order ID; give the SUI buy-back its own ID so later getOrder overrides can route it.
        const response = x.symbol === 'SUI-USDT' && x.side === 'buy' ? { orderId: x.clientOid } : placedResponse
        placed.set(response.orderId, x)
        if (x.symbol === 'SUI-USDT' && x.side === 'buy') events.push('buy-sui')
        return response
    }
    k.getOrder = async id => {
        const x = placed.get(id)
        if (x?.symbol === 'SUI-USDT' && x.side === 'buy') {
            const gross = Number(x.funds) / ask
            boughtSui = o.buyFeeCurrency === 'SUI' ? gross * 0.999 : gross
            ;(x as { filled?: string }).filled = boughtSui.toFixed(9)
            return { ...x, id, isActive: false, dealSize: gross.toFixed(9), dealFunds: x.funds!, fee: '0.001',
                feeCurrency: o.buyFeeCurrency ?? 'USDT' } as Order
        }
        return getOrder(id)
    }
    k.innerTransfer = async x => {
        if (x.currency === 'SUI' && x.from === 'trade' && x.to === 'main') events.push('xfer-sui')
        return innerTransfer(x)
    }
    k.getAccounts = async (c, type) => c === 'SUI' && events.includes('buy-sui') && !o.sharedSuiAccounts
        ? [{ currency: 'SUI', type: events.includes('xfer-sui') ? 'main' : 'trade', available: String(boughtSui) }]
        : getAccounts(c, type)
    k.submitWithdrawal = async x => {
        const response = await submitWithdrawal(x)
        if (x.currency === 'SUI') {
            const id = 'sui-' + returned.size + '-' + response.withdrawalId
            returned.set(id, { amount: x.amount, remark: x.remark })
            receivedMist += BigInt(Math.round((Number(x.amount) - Number(o.withdrawFee ?? '0')) * 1e9))
            events.push('withdraw-sui')
            return { withdrawalId: id }
        }
        return response
    }
    k.listWithdrawals = async (c, start) => c === 'SUI' && returned.size
        ? { items: [...returned].map(([id, w]) => ({ id, currency: 'SUI', chain: 'sui', status: 'SUCCESS', amount: w.amount,
            remark: w.remark, address: deps.testPolicy?.owner })) }
        : listWithdrawals(c, start)
    const balance = deps.balance!
    deps.balance = async (owner, coin) => coin === SUI_TOKEN.coinType ? await balance(owner, coin) + receivedMist : balance(owner, coin)
    return { placed, received: () => receivedMist, bought: () => boughtSui }
}

type PublicClients = NonNullable<Dependencies['publicClients']>

// Give Path 2 verification a SUI-USDT ask book near the SUI mid price and explicit KuCoin SUI withdrawal settings.
export function withSuiReplenishMarket<T extends PublicClients>(api: T, o: LoopOptions = {}): T {
    const ask = o.suiAsk ?? 2
    const { fetchKucoinCurrencySui, fetchKucoinSymbol, fetchKucoinOrderbook } = api
    return {
        ...api,
        fetchKucoinCurrencySui: async (c: string) => c === 'SUI'
            ? { chainId: 'sui', contractAddress: SUI_TOKEN.coinType, precision: 8, withdrawPrecision: 8, isDepositEnabled: true,
                isWithdrawEnabled: true, withdrawalMinFee: o.withdrawFee ?? '0', withdrawalMinSize: o.withdrawMinSize ?? '0.01' }
            : fetchKucoinCurrencySui!(c),
        fetchKucoinSymbol: async (s: string) => s === 'SUI-USDT' && !o.keepSuiSymbol ? suiMarket : fetchKucoinSymbol!(s),
        fetchKucoinOrderbook: async (s: string) => s === 'SUI-USDT' ? { bids: [[2.02, 1e6]], asks: [[ask, 1e6]] }
            : fetchKucoinOrderbook!(s)
    }
}
