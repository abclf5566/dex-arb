import type { ExchangePort, Order } from '../../core/ports.ts'
import { decimal, raw } from './amounts.ts'
import { matchesWithdrawal, moveFunds } from './engineHelpers.ts'
import { buyWithFunds } from '../../cex/marketOrder.ts'
import type { OrderContext } from '../../cex/iocOrder.ts'
import { clientOid } from '../../core/ledger.ts'
import type { ReplenishMarket } from './suiReplenishPlan.ts'
import { guardMarketBuy } from './unwindSlippage.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { normalizeSuiTxDigest, receivedFromTxReceipt, type TxReceipt, type readBalance } from './suiSwapAdapter.ts'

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
    readTx?: (digest: string) => Promise<TxReceipt | null>
    start: number
    assertLock: () => void
    poll: <T>(read: () => Promise<T | undefined>) => Promise<T>
    record: (state: ReplenishState, extra?: { reference: string }) => void
}

type WithdrawalTerms = { withdrawalMinFee?: unknown; withdrawalMinSize?: unknown } | null | undefined

function termMist(value: unknown) {
    const text = String(value ?? '').trim()
    const n = Number(text)
    return !text || !Number.isFinite(n) || n < 0 ? undefined : toRawUnits(n, 9)
}

// Gate converts USD-pegged SUI withdrawal terms to SUI at the live rate, so small drift is tolerated; disabled,
// wrong-chain, blank or invalid terms and real spikes still fail closed. Returns the live terms for accounting.
export function liveWithdrawalTerms(native: WithdrawalTerms, planned: ReplenishMarket, boundMist?: bigint) {
    const liveFeeMist = termMist(native?.withdrawalMinFee), liveMinMist = termMist(native?.withdrawalMinSize)
    if (liveFeeMist === undefined || liveMinMist === undefined) throw Error('withdrawal_terms_changed')
    const tolerance = planned.withdrawFeeMist / 10n > 20_000_000n ? planned.withdrawFeeMist / 10n : 20_000_000n
    if (liveFeeMist - planned.withdrawFeeMist > tolerance) throw Error('withdrawal_terms_changed')
    // Only a raised minimum is re-judged; an unchanged minimum keeps the planned checks (downstream min-size guard).
    if (liveMinMist > planned.withdrawMinMist && (boundMist === undefined
        ? liveMinMist > planned.withdrawMinMist * 2n : liveMinMist > boundMist)) throw Error('withdrawal_terms_changed')
    return { liveFeeMist, liveMinMist }
}

// Upper estimate of the SUI bought with fundsRaw (18 decimals) at the planned entry ask.
function estimatedBuyMist(fundsRaw: bigint, entryAsk: number) {
    const ask = Number.isFinite(entryAsk) && entryAsk > 0 ? BigInt(Math.ceil(entryAsk * 1e9)) : 0n
    return ask > 0n ? fundsRaw / ask : undefined
}

// The caller holds the KuCoin funds mutex from the token sale until this returns the submitted SUI withdrawal.
export async function submitSuiReplenishment(ctx: ReplenishContext, netUsdtRaw: bigint) {
    const { k, market, owner, orders, record } = ctx
    const id = orders.id
    const fundsRaw = netUsdtRaw / market.quoteIncrement * market.quoteIncrement
    const funds = decimal(fundsRaw, 18)
    if (fundsRaw <= 0n || Number(funds) < market.minFunds) throw Error('sui_buyback_below_min_funds')
    async function checkNative(boundMist?: bigint) {
        const native = await ctx.publicClients?.fetchKucoinCurrencySui?.('SUI')
        if (native?.chainId?.toLowerCase() !== 'sui' || native.isWithdrawEnabled !== true) throw Error('sui_withdraw_disabled')
        return liveWithdrawalTerms(native, market, boundMist)
    }
    let live = await checkNative(estimatedBuyMist(fundsRaw, market.entryAsk))
    await guardMarketBuy(Number(funds), market.entryAsk, ctx.unwindBps, ctx.publicClients)
    record('kucoin_sui_buy_submitted', { reference: clientOid(id, 'buy-sui') })
    const fill = await buyWithFunds(orders, 'SUI-USDT', 'buy-sui', funds)
    const bought = marketBuyReceived(fill, funds)
    const withdrawRaw = bought / market.withdrawUnit * market.withdrawUnit
    if (withdrawRaw < live.liveMinMist || withdrawRaw <= live.liveFeeMist) throw Error('sui_withdraw_below_min_size')
    record('kucoin_sui_bought', { reference: decimal(bought, 9) })
    record('kucoin_sui_transfer_pending')
    await ctx.move({ clientOid: clientOid(id, 'xfer-sui'), currency: 'SUI', from: 'trade', to: 'main', amount: decimal(bought, 9) })
    const read = () => ctx.balance(owner, SUI_TOKEN.coinType)
    const baseline = await read()
    const prior = (await k.listWithdrawals('SUI', ctx.start)).items.find(x => x.remark === id || x.clientOid === id)
    if (prior && !matchesWithdrawal(prior, 'SUI', owner, withdrawRaw, 9)) throw Error('withdrawal_mismatch')
    if (!prior) live = await checkNative(withdrawRaw)
    if (withdrawRaw < live.liveMinMist || withdrawRaw <= live.liveFeeMist) throw Error('sui_withdraw_below_min_size')
    ctx.assertLock()
    const withdrawal = prior ? { withdrawalId: prior.id } : await k.submitWithdrawal({
        currency: 'SUI', address: owner, chain: 'sui', amount: decimal(withdrawRaw, 9), remark: id
    })
    if (typeof withdrawal.withdrawalId !== 'string' || !withdrawal.withdrawalId.trim()) throw Error('withdrawal_mismatch')
    // Persist the withdrawal ID before any polling so a crash can never lead to a second withdrawal.
    record('withdrawal_submitted', { reference: withdrawal.withdrawalId })
    // feeDeductType INTERNAL: the wallet receives the withdrawn amount minus the KuCoin SUI withdrawal fee.
    return { baseline, expected: withdrawRaw - live.liveFeeMist, withdrawalId: withdrawal.withdrawalId }
}

// Confirm CEX reports SUCCESS and verify on-chain receipt by walletTxId (immune to concurrent SUI outflows),
// falling back to wallet balance delta only when walletTxId or readTx is unavailable.
export async function confirmSuiReturn(ctx: ReplenishContext, sent: Awaited<ReturnType<typeof submitSuiReplenishment>>) {
    const { market, owner } = ctx
    const tolerance = market.withdrawUnit - 1n
    const minExpected = sent.expected - tolerance
    const received = await ctx.poll(async () => {
        const item = (await ctx.k.listWithdrawals('SUI', ctx.start)).items.find(x => x.id === sent.withdrawalId)
        if (item && ['FAILURE', 'FAILED', 'CANCELLED'].includes(item.status)) throw Error('withdrawal_failed')
        if (item?.status !== 'SUCCESS') return undefined
        const digest = normalizeSuiTxDigest(item.walletTxId)
        if (digest && ctx.readTx) {
            const receipt = await ctx.readTx(digest)
            if (!receipt) return undefined
            const credited = receivedFromTxReceipt(receipt, owner, SUI_TOKEN.coinType)
            if (credited < minExpected) throw Error('withdrawal_tx_shortfall')
            return credited
        }
        const delta = await ctx.balance(owner, SUI_TOKEN.coinType) - sent.baseline
        if (delta < minExpected) return undefined
        // Never attribute an overlapping Path 1 refill to the Path 2 withdrawal.
        return delta > sent.expected && ctx.overlap() ? sent.expected : delta
    })
    ctx.record('withdrawal_confirmed_onchain', { reference: sent.withdrawalId })
    return received
}

// Net SUI received from a market buy spending funds; the fee is deducted only when charged in SUI.
export function marketBuyReceived(fill: Order, funds: string) {
    if (fill.funds !== undefined && raw(fill.funds, 18) !== raw(funds, 18)) throw Error('buy_fill_mismatch')
    if (raw(fill.dealFunds, 18) > raw(funds, 18)) throw Error('buy_budget_exceeded')
    const dealt = raw(fill.dealSize, 9)
    if (dealt <= 0n || raw(fill.dealFunds, 18) <= 0n) throw Error('buy_fill_mismatch')
    if (!['SUI', 'USDT'].includes(fill.feeCurrency)) throw Error('invalid_order_fee')
    const net = dealt - (fill.feeCurrency === 'SUI' ? raw(fill.fee, 9) : 0n)
    if (net <= 0n) throw Error('buy_fill_mismatch')
    return net
}
