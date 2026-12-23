import { decimal } from './amounts.ts'
import { matchesWithdrawal, moveFunds } from './engineHelpers.ts'
import { executeMarketOrder, marketBuyReceived } from './kucoinMarketOrder.ts'
import type { OrderContext } from './kucoinOrder.ts'
import type { KucoinPrivateClient } from './kucoinPrivateClient.ts'
import { clientOid } from './ledger.ts'
import type { ReplenishMarket } from './suiReplenishPlan.ts'
import { guardMarketBuy } from './unwindSlippage.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { readBalance } from './suiSwapAdapter.ts'

type ReplenishState = 'kucoin_sui_buy_submitted' | 'kucoin_sui_bought' | 'kucoin_sui_transfer_pending' | 'withdrawal_submitted' |
    'withdrawal_confirmed_onchain'

export interface ReplenishContext {
    orders: OrderContext
    k: KucoinPrivateClient
    market: ReplenishMarket
    owner: string
    unwindBps: number
    publicClients?: Parameters<typeof guardMarketBuy>[3]
    move: (x: Parameters<KucoinPrivateClient['innerTransfer']>[0]) => ReturnType<typeof moveFunds>
    balance: typeof readBalance
    start: number
    assertLock: () => void
    poll: <T>(read: () => Promise<T | undefined>) => Promise<T>
    overlap: () => boolean
    record: (state: ReplenishState, extra?: { reference: string }) => void
}

// The caller holds the KuCoin funds mutex from the token sale until this returns the submitted SUI withdrawal.
export async function submitSuiReplenishment(ctx: ReplenishContext, netUsdtRaw: bigint) {
    const { k, market, owner, orders, record } = ctx
    const id = orders.id
    const fundsRaw = netUsdtRaw / market.quoteIncrement * market.quoteIncrement
    const funds = decimal(fundsRaw, 18)
    if (fundsRaw <= 0n || Number(funds) < market.minFunds) throw Error('sui_buyback_below_min_funds')
    await guardMarketBuy(Number(funds), market.entryAsk, ctx.unwindBps, ctx.publicClients)
    record('kucoin_sui_buy_submitted', { reference: clientOid(id, 'buy-sui') })
    const { fill } = await executeMarketOrder(orders, { side: 'buy', symbol: 'SUI-USDT', step: 'buy-sui', funds })
    const bought = marketBuyReceived(fill, funds)
    const withdrawRaw = bought / market.withdrawUnit * market.withdrawUnit
    if (withdrawRaw < market.withdrawMinMist || withdrawRaw <= market.withdrawFeeMist) throw Error('sui_withdraw_below_min_size')
    record('kucoin_sui_bought', { reference: decimal(bought, 9) })
    record('kucoin_sui_transfer_pending')
    await ctx.move({ clientOid: clientOid(id, 'xfer-sui'), currency: 'SUI', from: 'trade', to: 'main', amount: decimal(bought, 9) })
    const read = () => ctx.balance(owner, SUI_TOKEN.coinType)
    const baseline = await read()
    const prior = (await k.listWithdrawals('SUI', ctx.start)).items.find(x => x.remark === id || x.clientOid === id)
    if (prior && !matchesWithdrawal(prior, 'SUI', owner, withdrawRaw, 9)) throw Error('withdrawal_mismatch')
    ctx.assertLock()
    const withdrawal = prior ? { withdrawalId: prior.id } : await k.submitWithdrawal({
        currency: 'SUI', address: owner, chain: 'sui', amount: decimal(withdrawRaw, 9), remark: id
    })
    if (typeof withdrawal.withdrawalId !== 'string' || !withdrawal.withdrawalId.trim()) throw Error('withdrawal_mismatch')
    // Persist the withdrawal ID before any polling so a crash can never lead to a second withdrawal.
    record('withdrawal_submitted', { reference: withdrawal.withdrawalId })
    // feeDeductType INTERNAL: the wallet receives the withdrawn amount minus the KuCoin SUI withdrawal fee.
    return { baseline, expected: withdrawRaw - market.withdrawFeeMist, withdrawalId: withdrawal.withdrawalId }
}

// Confirm KuCoin reports SUCCESS and the wallet SUI balance rose by the expected receipt.
export async function confirmSuiReturn(ctx: ReplenishContext, sent: Awaited<ReturnType<typeof submitSuiReplenishment>>) {
    const { market, owner } = ctx
    const tolerance = market.withdrawUnit - 1n
    const received = await ctx.poll(async () => {
        const item = (await ctx.k.listWithdrawals('SUI', ctx.start)).items.find(x => x.id === sent.withdrawalId)
        if (item && ['FAILURE', 'FAILED', 'CANCELLED'].includes(item.status)) throw Error('withdrawal_failed')
        if (item?.status !== 'SUCCESS') return undefined
        const delta = await ctx.balance(owner, SUI_TOKEN.coinType) - sent.baseline
        if (delta >= sent.expected - tolerance) return delta
        // A concurrent Path 1 also spends wallet SUI on gas, so an overlapped receipt uses the confirmed withdrawal amount.
        return ctx.overlap() && delta > 0n ? sent.expected : undefined
    })
    ctx.record('withdrawal_confirmed_onchain', { reference: sent.withdrawalId })
    return received
}
