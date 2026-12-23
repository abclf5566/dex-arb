import type { ExchangePort } from '../../core/ports.ts'
import { decimal } from './amounts.ts'
import { matchesWithdrawal, moveFunds } from './engineHelpers.ts'
import { executeMarketOrder, marketBuyReceived } from './kucoinMarketOrder.ts'
import type { OrderContext } from './kucoinOrder.ts'
import { clientOid } from './ledger.ts'
import type { ReplenishMarket } from './suiReplenishPlan.ts'
import { guardMarketBuy } from './unwindSlippage.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { readBalance } from './suiSwapAdapter.ts'

type ReplenishState = 'kucoin_sui_buy_submitted' | 'kucoin_sui_bought' | 'kucoin_sui_transfer_pending' | 'withdrawal_submitted' |
    'withdrawal_confirmed_onchain'

export interface ReplenishContext {
    orders: OrderContext
    k: ExchangePort
    market: ReplenishMarket
    owner: string
    overlap: () => boolean
    unwindBps: number
    publicClients?: Parameters<typeof guardMarketBuy>[3]
    move: (x: Parameters<ExchangePort['innerTransfer']>[0]) => ReturnType<typeof moveFunds>
    balance: typeof readBalance
    start: number
    assertLock: () => void
    poll: <T>(read: () => Promise<T | undefined>) => Promise<T>
    record: (state: ReplenishState, extra?: { reference: string }) => void
}

// The caller holds the KuCoin funds mutex from the token sale until this returns the submitted SUI withdrawal.
export async function submitSuiReplenishment(ctx: ReplenishContext, netUsdtRaw: bigint) {
    const { k, market, owner, orders, record } = ctx
    const id = orders.id
    const fundsRaw = netUsdtRaw / market.quoteIncrement * market.quoteIncrement
    const funds = decimal(fundsRaw, 18)
    if (fundsRaw <= 0n || Number(funds) < market.minFunds) throw Error('sui_buyback_below_min_funds')
    async function checkNative() {
        const native = await ctx.publicClients?.fetchKucoinCurrencySui?.('SUI')
        if (native?.chainId?.toLowerCase() !== 'sui' || native.isWithdrawEnabled !== true) throw Error('sui_withdraw_disabled')
        if (!String(native.withdrawalMinFee??'').trim() || toRawUnits(Number(native.withdrawalMinFee),9)!==market.withdrawFeeMist ||
            toRawUnits(Number(native.withdrawalMinSize),9)!==market.withdrawMinMist) throw Error('withdrawal_terms_changed')
    }
    await checkNative()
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
    if (!prior) await checkNative()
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
        if (delta < sent.expected - tolerance) return undefined
        // Never attribute an overlapping Path 1 refill to the Path 2 withdrawal.
        return delta > sent.expected && ctx.overlap() ? sent.expected : delta
    })
    ctx.record('withdrawal_confirmed_onchain', { reference: sent.withdrawalId })
    return received
}
