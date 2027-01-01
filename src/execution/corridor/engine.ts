import { TransactionDataBuilder } from '@mysten/sui/transactions'
import { transferRecheck } from './transferRecheck.ts'
import { depositSale } from './depositSale.ts'
import { settledRecord, settlementPnl } from './settlement.ts'
import { engineSetup, type Dependencies } from './engineSetup.ts'
import { serialize as serializeResource } from '../../core/concurrency.ts'
import { session } from './session.ts'
import { lifecycle } from '../../core/engine.ts'
import { outcomeRecord } from '../../core/outcome.ts'
import { failureOutcome } from './failureOutcome.ts'
import { decimal, raw, floorToLot } from './amounts.ts'
import { PATH2_SUI_BUYBACK_SPIKE_CAP_BPS, unwindSlippageBps } from './unwindSlippage.ts'
import { exitPath1Unwind } from './unwindExit.ts'
import { isExecQuoteTimeout, simulateSwap } from './execTimeout.ts'
import { retryContext, withPreSignRetry } from './preSignRetry.ts'
import { executeIocBuy } from '../../cex/orders.ts'
import { belowWithdrawMinimum, expectedBuyBaseRaw, partialFillPnl, sellBackPartialFill } from './path1PartialFill.ts'
import { confirmSuiReturn, submitSuiReplenishment } from './path2Replenish.ts'
import { acquireAssetLock, reserveSuiCapacity } from './concurrencyGuards.ts'
import { assertClosedLoopPlan } from './closedLoopCapability.ts'
import { withRedactedErrors } from '../../cex/errors.ts'
import { fundUsdtTrade, matchesWithdrawal, readWithdrawal, pollUntil, takeSnapshot,
    executionFailureInfo, moveFunds, matchesDepositDigest, DEFAULT_POLL_TIMEOUT_MS } from './engineHelpers.ts'
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST, swapMinOut, path2GasBuffer, assertGasReserve, guard, verify } from './riskGuard.ts';
import { loadRecords, clientOid, inFlight } from '../../core/ledger.ts';
import { executeSui, pollReceipt, readTxReceipt } from './suiSwapAdapter.ts';
import { legacyPath2Resume } from './resumeSpend.ts'
import { assertSwapExcludesDeposit, path2Deposit, splitMetadata } from './path2Deposit.ts'
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, SuiAdapter } from './types.ts';
export type { Dependencies }
async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const setup = engineSetup(path, r, deps)
    const { c, execQuoteTimeoutMs: execMs, dryRun, start, file, cap, policy, id } = setup
    let { returnSuiToCex } = setup
    const ctx = session(c, deps, path, r, dryRun, policy)
    const { profile, exchange: k, backend, chain, floor } = ctx, { balance } = chain
    const txReader = deps.readTx ?? (deps.balance ? undefined : readTxReceipt)
    const serializeFunds = <T>(fn:()=>Promise<T>) => serializeResource('funds:' + profile.exchange + ':' + profile.account, fn)
    const action = lifecycle<Awaited<ReturnType<typeof verify>>>({
        corridor: profile, file, limit: ctx.limit, retry: !!r.tradeId, resumeDeposit: deps.resumeDeposit === true,
        trade: { path, tradeId: id, symbol: r.symbol, usd: r.usd, dryRun },
        validate: rows => chain.canonical(guard(r, c, rows, path).target.coinType),
        acquireAsset: plan => acquireAssetLock(plan.owner, plan.t.coinType),
        quote: async (rows): ReturnType<typeof verify> => {
            if (!dryRun && path === 1 && returnSuiToCex && await retain()) returnSuiToCex = false
            const plan = await withPreSignRetry(() => verify(path, { ...r, returnSuiToCex }, c, rows, ctx.marketData,
                cap?.allowLossTest === true, deps.resumeDeposit === true), { ...retry, stage: 'planning',
                shouldRetry: e => !deps.resumeDeposit && isExecQuoteTimeout(e) })
            if (cap) assertClosedLoopPlan(cap, plan)
            return plan
        }
    })
    const { record, assertLock, assertCanCommit, markPending } = action
    const retry = { assertLock, baseDelayMs: deps.preSignRetryDelayMs }
    const retain = () => withPreSignRetry(() => ctx.retain(), { ...retry, stage: 'retain' })
    let releaseCapacity: (() => void) | undefined
    try {
        const { quote: plan, history, planned, resumeDeposit } = await action.plan()
        if (dryRun || !policy) return planned
        const { t, owner, mid, min, fee, coinIn, coinOut, amount, quote } = plan
        if (resumeDeposit && splitMetadata(history.filter(row => row.tradeId === id))) markPending()
        const checkTransfers = transferRecheck(path, plan, ctx.marketData, () => returnSuiToCex)
        let transferredInput = false, signed = false
        let submittedDigest: string | undefined, depositDigest: string | undefined
        let path2: ReturnType<typeof path2Deposit> | undefined
        const adapter:SuiAdapter={
            build:async intent=>{
                const built=await chain.buildAtomic(intent, ctx.marketData.fetchAftermathQuote)
                if (path === 1 && intent.kind === 'transfer') depositDigest = built.digest || TransactionDataBuilder.getDigestFromBytes(built.bytes)
                if(path===2&&intent.kind==='swap'&&path2)assertSwapExcludesDeposit(built.bytes,path2.recipient())
                return built
            },
            onSubmitted: digest => { submittedDigest = digest },
            waitForTransaction: backend.waitForTransaction?.bind(backend),
            simulateTransaction: bytes => transferredInput || resumeDeposit ? backend.simulateTransaction(bytes) : simulateSwap(backend, bytes, execMs),
            signAndExecute:async bytes=>{
                assertLock()
                await gas()
                if (path === 2) await checkTransfers()
                else if (returnSuiToCex && (await k.network('SUI'))?.isDepositEnabled!==true) throw Error('sui_deposit_disabled')
                assertCanCommit()
                // Re-simulate after network checks so a PTB that would now abort is never signed.
                const finalSim = await adapter.simulateTransaction(bytes.slice())
                if (finalSim.success !== true) throw Error('simulation_failed_before_sign')
                path2?.beforeSignCheck(finalSim)
                assertCanCommit()
                if (!transferredInput) {
                    markPending()
                    record('sui_swap_submitted')
                }
                path2?.beforeSign()
                if (depositDigest) record('deposit_transfer_pending', { reference: depositDigest })
                signed = true
                return backend.signAndExecute(bytes)
            }
        }
        const currency = t.kucoinCurrency, d = t.decimals;
        const interval = deps.intervalMs ?? 2000, timeout = deps.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
        const poll = <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval)
        const orders = { k, id, usd: r.usd, poll, assertCanCommit, markPending, record, beforeBuy:checkTransfers }
        const unwindBps = unwindSlippageBps(c)
        const tokenMarket = {
            currency, symbol: t.kucoinSymbol, decimals: d, limitPrice: plan.cexLimitPrice, tick: plan.tick,
            lot: plan.lot, minSize: plan.minSize, minFunds: plan.minFunds, takerFeeBps: plan.takerFeeBps
        }
        const entrySwap = () => withPreSignRetry(async attempt => {
            signed = false
            const completeRoute = attempt === 0 ? quote.completeRoute : (await ctx.marketData.fetchAftermathQuote(coinIn, coinOut, amount)).completeRoute
            await gas()
            return executeSui({
                kind: 'swap', owner, recipient: owner, completeRoute, coinIn, coinOut, amountRaw: amount, minOutRaw: swapMinOut(plan, amount),
                funding: 'addressBalance', protocols: quote.protocols, poolId: quote.poolId
            }, adapter, true)
        }, { ...retry, stage: 'entry_swap', isSigned: () => signed, shouldRetry: () => !signed })
        // Path 1 returning to the CEX sends a swap and a separate SUI deposit transfer.
        const required = path === 1 ? (returnSuiToCex ? 2n : 1n) * SUI_GAS_BUFFER_MIST : amount + path2GasBuffer()
        const gas = async () => assertGasReserve(await balance(owner, SUI_TOKEN.coinType), transferredInput ? SUI_GAS_BUFFER_MIST : required, floor)
        const move = (x: Parameters<typeof moveFunds>[3]) => moveFunds(k, assertLock, interval, x, deps.spotCredit)
        const submittedAt = (path === 2
            ? history.find(row => row.tradeId === id && (row.state === 'sui_deposit_submitted' || row.state === 'deposit_transfer_pending'))
            : history.filter(row => row.tradeId === id && row.state === 'sui_deposit_submitted').at(-1))?.at
        const depositSince = resumeDeposit && submittedAt ? submittedAt - 3_600_000 : start
        const { credit, prepareSale } = depositSale({ path, k, id, start, depositSince, orders, plan, poll, record, move })
        const trackCexSui = path === 1 && !!returnSuiToCex
        const snapshot = () => takeSnapshot(k, balance, owner, currency, t.coinType, trackCexSui)
        let before:Awaited<ReturnType<typeof snapshot>>
        const overlapping = () => deps.sharedWallet || inFlight(history).length > 0 ||
            loadRecords(file).slice(history.length).some(r => !r.dryRun && r.path !== path)
        const known: Record<string, string> = {}; let inventoryRaw: bigint | undefined
        async function settle(reference:string,gasPaid:bigint,usdtDelta:number,suiDelta:bigint,loopSuiDelta?:bigint){
            const after=await snapshot()
            // Shared balances include the other path during overlapping trades.
            const overlap = overlapping()
            const pnl=settlementPnl(overlap,before,after,mid,gasPaid,usdtDelta,suiDelta,loopSuiDelta)
            if(Number.isFinite(pnl))known.unsettledPnlUsd=String(pnl)
            const settled = settledRecord(path,r.usd,returnSuiToCex,before,after,pnl,reference,loopSuiDelta)
            if (path === 2 && path2?.isSplit) settled[1].knownMovements = {
                swapDigest: known.swapDigest!, depositTransferDigest: known.depositTransferDigest!, gasPaidMist: String(gasPaid) }
            return record(...settled)
        }
        try {
            before=await snapshot()
            releaseCapacity = reserveSuiCapacity(owner, required, await balance(owner, SUI_TOKEN.coinType), floor)
            if (path === 1) {
                const suiRecipient = returnSuiToCex ? await k.depositAddress('SUI', owner) : owner
                const book = await k.orderbook(tokenMarket.symbol)
                const expected = expectedBuyBaseRaw(book, r.usd, tokenMarket.limitPrice, d)
                if (belowWithdrawMinimum(expected, plan.withdrawUnit, fee, min, d))
                    return record('aborted', { reason: 'below_withdraw_after_fee', outcome: 'aborted' })
                const buy = await serializeFunds(async () => {
                    await checkTransfers()
                    const funded = await fundUsdtTrade(k, r.usd, id, interval, () => {
                        assertCanCommit()
                        markPending()
                        record('kucoin_transfer_pending')
                    })
                    return funded ? executeIocBuy(orders, tokenMarket) : undefined
                })
                if (!buy) return record('aborted', { reason: 'insufficient_kucoin_usdt' })
                const { orderId, fill } = buy
                if (!fill) return record('aborted', { reason: 'ioc_unfilled', reference: orderId });
                const filled = raw(fill.dealSize, d) - (fill.feeCurrency === currency ? raw(fill.fee, d) : 0n)
                const spent = Number(fill.dealFunds) + (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0)
                known.spentUsdt = String(spent)
                known.boughtRaw=String(inventoryRaw=filled)
                const bought = floorToLot(filled,plan.withdrawUnit)
                const net = bought - toRawUnits(fee, d);
                record('kucoin_order_filled', { reference: fill.id });
                if (net <= 0n || net < toRawUnits(min, d)) {
                    const sold = await sellBackPartialFill(orders, tokenMarket, filled)
                    return record('aborted', {
                        reason: 'partial_fill_below_withdraw_min', outcome: 'aborted',
                        realizedUsd: partialFillPnl(sold.netUsdtRaw, known.spentUsdt ?? '0'),
                        remainingSize: decimal(sold.remainingRaw, d),
                    })
                }
                const quantity = decimal(bought, d);
                record('kucoin_withdraw_transfer_pending');
                await move({ clientOid: clientOid(id, 'out-tok'), currency, from: 'trade', to: 'main', amount: quantity });
                const read = () => balance(owner, t.coinType);
                const baseline = await read();
                const prior=(await k.listWithdrawals(currency,start)).items.find(x=>x.remark===id||x.clientOid===id)
                if (prior && !matchesWithdrawal(prior, currency, owner, bought, d)) throw Error('withdrawal_mismatch');
                if (!prior) await checkTransfers()
                assertLock()
                const withdrawal = prior ? { withdrawalId: prior.id } : await k.submitWithdrawal({
                    currency, address: owner, chain: profile.chain, amount: quantity, remark: id
                })
                if (typeof withdrawal.withdrawalId !== 'string' || !withdrawal.withdrawalId.trim()) throw Error('withdrawal_mismatch')
                record('withdrawal_submitted', { reference: withdrawal.withdrawalId });
                const delta = await pollReceipt(read, baseline, net * 999n / 1000n || 1n, timeout, interval,
                    () => readWithdrawal(k, currency, start, withdrawal.withdrawalId))
                record('withdrawal_confirmed_onchain');
                known.receivedRaw=String(inventoryRaw=delta>bought?bought:delta)
                if (returnSuiToCex && await retain()) returnSuiToCex = false
                const result=await exitPath1Unwind({ plan, input: inventoryRaw, unwindBps, owner, marketData: ctx.marketData,
                    execute: intent => executeSui(intent, adapter, true), assertLock, readToken: read, baseline,
                    ensureGas: () => { signed = false; submittedDigest = undefined; return gas() },
                    isSigned: () => signed, retryDelayMs: deps.preSignRetryDelayMs,
                    readTx: txReader, lastDigest: () => submittedDigest })
                inventoryRaw=0n; known.suiReceivedRaw=String(result.output)
                if (!returnSuiToCex) return await settle(result.digest!, result.gas, -spent, result.output)
                record('sui_swap_confirmed', { reference: result.digest, knownMovements: { suiReceivedRaw: String(result.output) } })
                transferredInput = true
                submittedDigest = undefined // A later transfer failure must not inherit the confirmed swap digest.
                await gas()
                const transfer = await executeSui({
                    kind: 'transfer', owner, recipient: suiRecipient, coinIn: SUI_TOKEN.coinType, coinOut: SUI_TOKEN.coinType,
                    amountRaw: result.output, minOutRaw: result.output, protocols: [], funding: 'addressBalance'
                }, adapter, true)
                record('sui_deposit_submitted', { reference: transfer.digest, knownMovements: { suiTransferredRaw: String(result.output) } })
                releaseCapacity?.()
                const deposit = await credit('SUI', suiRecipient, transfer.digest!, result.output, SUI_TOKEN.decimals)
                record('kucoin_deposit_credited', { reference: transfer.digest })
                if (!plan.suiSell) throw Error('missing_sui_sell_plan')
                const sell = await prepareSale(deposit.creditedRaw, {
                    ...plan.suiSell, currency: 'SUI', symbol: 'SUI-USDT', decimals: SUI_TOKEN.decimals
                })
                const { recovered, dust } = await serializeFunds(sell)
                known.proceedsUsdt=String(recovered)
                return await settle(transfer.digest!, result.gas + transfer.gas, recovered - spent, dust)
            }
            const recipient = await k.depositAddress(currency, owner)
            const prior = history.filter(row => row.tradeId === id)
            path2 = path2Deposit({
                owner, coin: coinOut, recipient, decimals: d, spent: amount,
                adapter, build: chain.buildAtomic, record, readTx: deps.readTx ?? (txReader && ((d: string) => readTxReceipt(d, true))), known,
                setInventory: n => { inventoryRaw = n }, markPending,
            }, prior, resumeDeposit)
            const startTransfer = () => { transferredInput = true; submittedDigest = undefined }
            const { result, transfer, spent: resumeSpent } = resumeDeposit && !path2.isSplit
                ? await legacyPath2Resume(prior, txReader, owner)
                : resumeDeposit ? await path2.resume(startTransfer)
                    : await path2.initial(await entrySwap(), startTransfer)
            releaseCapacity?.()
            let expectedOutput = result.output
            if (resumeDeposit && !path2.isSplit) {
                const found = (await k.listDeposits(currency, submittedAt ? submittedAt - 3_600_000 : start)).items
                    .find(x => x.currency === currency && matchesDepositDigest(x.walletTxId, transfer.digest!))
                if (!found) throw Error('resume_deposit_missing')
                expectedOutput = raw(found.amount, d)
                known.receivedRaw = String(expectedOutput)
            }
            const deposit=await credit(currency,recipient,transfer.digest!,expectedOutput,d)
            record('kucoin_deposit_credited', { reference: transfer.digest });
            if (!plan.replenish) throw Error('sui_replenish_unavailable')
            const gasPaid = result.gas + transfer.gas
            // Hold the funds mutex from the token sale through the SUI withdrawal so Path 1 cannot spend the intermediate USDT.
            const replenish = {
                orders, k, market: plan.replenish, owner, overlap: overlapping, unwindBps: PATH2_SUI_BUYBACK_SPIKE_CAP_BPS,
                publicClients: ctx.marketData, balance, readTx: txReader,
                start: depositSince, assertLock, move, poll,
                record: (state: LedgerRecord['state'], extra?: { reference: string }) => { record(state, extra) }
            }
            const priorSell = resumeDeposit ? await k.getOrderByClientOid(clientOid(id, 'sell'), tokenMarket.symbol) : null
            const sell = priorSell && priorSell.isActive === false && raw(priorSell.dealSize, d) > 0n
                ? undefined : await prepareSale(deposit.creditedRaw, tokenMarket)
            const sent = await serializeFunds(async () => {
                inventoryRaw=undefined
                let netUsdtRaw: bigint
                if (!sell) {
                    let total = 0n
                    for (let n = 1; n <= 6; n++) {
                        const step = n === 1 ? 'sell' : 'sell' + n
                        const found = n === 1 ? priorSell : await k.getOrderByClientOid(clientOid(id, step), tokenMarket.symbol)
                        if (!found || found.isActive !== false) break
                        if (found.feeCurrency !== 'USDT') throw Error('sell_fill_mismatch')
                        total += raw(found.dealFunds, 18) - raw(found.fee, 18)
                    }
                    if (total <= 0n) throw Error('resume_sell_missing')
                    netUsdtRaw = total
                } else {
                    const sold = await sell()
                    netUsdtRaw = sold.netUsdtRaw
                    if (sold.dust > 0n) record('sell_slice_filled', {
                        reference: clientOid(id, 'sell'), remainingSize: decimal(sold.dust, d),
                    })
                }
                known.proceedsUsdt=decimal(netUsdtRaw,18)
                return submitSuiReplenishment(replenish, netUsdtRaw)
            })
            const received = await confirmSuiReturn(replenish, sent)
            return await settle(transfer.digest!, gasPaid, 0, 0n, received - (resumeDeposit ? resumeSpent : amount) - gasPaid)
        } catch(error) {
            const depositFailure = path2?.failure(error)
            if (depositFailure) return record(...depositFailure)
            const info = executionFailureInfo(error)
            const outcome = action.isPending()
                ? await failureOutcome(error, { path, usd: r.usd, mid, owner, decimals: d, info, digest: submittedDigest,
                    readTx: txReader, known, inventoryRaw })
                : { kind: 'aborted' as const, info }
            return record(...outcomeRecord(outcome, r.usd))
        }
    }
    finally { releaseCapacity?.(); action.release() }
}
const safeRun = withRedactedErrors((...args: Parameters<typeof run>) => retryContext.run({}, run, ...args))
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => safeRun(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => safeRun(2, { ...r }, deps) as Promise<Path2Result>;
