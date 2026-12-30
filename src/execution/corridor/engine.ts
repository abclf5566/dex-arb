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
import { executeIocBuy } from '../../cex/orders.ts'
import { belowWithdrawMinimum, expectedBuyBaseRaw, partialFillPnl, sellBackPartialFill } from './path1PartialFill.ts'
import { confirmSuiReturn, submitSuiReplenishment } from './path2Replenish.ts'
import { acquireAssetLock, reserveSuiCapacity } from './concurrencyGuards.ts'
import { assertClosedLoopPlan } from './closedLoopCapability.ts'
import { withRedactedErrors } from '../../cex/errors.ts'
import { fundUsdtTrade, matchesWithdrawal, pollUntil, takeSnapshot,
    executionFailureInfo, moveFunds, matchesDepositDigest, DEFAULT_POLL_TIMEOUT_MS } from './engineHelpers.ts'
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST, swapMinOut, path2GasBuffer, assertGasReserve, guard, verify } from './riskGuard.ts';
import { loadRecords, clientOid, inFlight } from '../../core/ledger.ts';
import { executeSui, pollReceipt, readTxReceipt } from './suiSwapAdapter.ts';
import { resumeChainSpend } from './resumeSpend.ts'
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, SuiAdapter } from './types.ts';
export type { Dependencies }

async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const setup = engineSetup(path, r, deps)
    const { c, dryRun, start, file, cap, policy, id } = setup
    let { atomicDepositPtb } = setup
    const ctx = session(c, deps, path, r, dryRun, policy)
    const { profile, exchange: k, backend, chain, floor } = ctx
    const balance = chain.balance
    const txReader = deps.readTx ?? (deps.balance ? undefined : readTxReceipt)
    const serializeFunds = <T>(fn:()=>Promise<T>) => serializeResource('funds:' + profile.exchange + ':' + profile.account, fn)
    const action = lifecycle<Awaited<ReturnType<typeof verify>>>({
        corridor: profile, file, limit: ctx.limit, retry: !!r.tradeId, resumeDeposit: deps.resumeDeposit === true,
        trade: { path, tradeId: id, symbol: r.symbol, usd: r.usd, dryRun },
        validate: rows => chain.canonical(guard(r, c, rows, path).target.coinType),
        acquireAsset: plan => acquireAssetLock(plan.owner, plan.t.coinType),
        quote: async rows => {
            if (!dryRun && path === 1 && atomicDepositPtb && await ctx.retain()) atomicDepositPtb = false
            const plan = await verify(path, { ...r, atomicDepositPtb }, c, rows, ctx.marketData,
                cap?.allowLossTest === true, deps.resumeDeposit === true)
            if (cap) assertClosedLoopPlan(cap, plan)
            return plan
        }
    })
    const { record, assertLock, assertCanCommit, markPending } = action
    let releaseCapacity: (() => void) | undefined
    try {
        const { quote: plan, history, planned, resumeDeposit } = await action.plan()
        if (dryRun || !policy) return planned
        const { t, owner, mid, min, fee, coinIn, coinOut, amount, quote } = plan
        const checkTransfers = transferRecheck(path, plan, ctx.marketData, () => atomicDepositPtb)
        let transferredInput = false
        let submittedDigest: string | undefined
        const adapter:SuiAdapter={
            build:chain.buildAtomic,
            onSubmitted: digest => { submittedDigest = digest },
            waitForTransaction: backend.waitForTransaction?.bind(backend),
            simulateTransaction:bytes=>backend.simulateTransaction(bytes),
            signAndExecute:async bytes=>{
                assertLock()
                await gas()
                if (path === 2) await checkTransfers()
                else if (atomicDepositPtb && (await k.network('SUI'))?.isDepositEnabled!==true) throw Error('sui_deposit_disabled')
                assertCanCommit()
                // Re-simulate right before signing: the checks above take network time, and a PTB that would now abort
                // (e.g. Aftermath min-out balance::split) must never be signed. Failure here is pre-sign, so not pending.
                if ((await backend.simulateTransaction(bytes.slice())).success !== true) throw Error('simulation_failed_before_sign')
                assertCanCommit()
                if (!transferredInput) {
                    markPending();
                    record('sui_swap_submitted');
                }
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
        async function swap(input: bigint, recipient:string=owner) {
            await gas()
            return executeSui({
                kind: 'swap', owner, recipient, completeRoute: input === amount ? quote.completeRoute : undefined, coinIn,
                coinOut, amountRaw: input, minOutRaw: swapMinOut(plan, input),
                funding: 'addressBalance', protocols: quote.protocols, poolId: quote.poolId
            }, adapter, true);
        }
        // Path 1 returning to the CEX sends a swap and a separate SUI deposit transfer.
        const required = path === 1 ? (atomicDepositPtb ? 2n : 1n) * SUI_GAS_BUFFER_MIST : amount + path2GasBuffer(atomicDepositPtb)
        const gas = async () => assertGasReserve(await balance(owner, SUI_TOKEN.coinType), transferredInput ? SUI_GAS_BUFFER_MIST : required, floor)
        const move = (x: Parameters<typeof moveFunds>[3]) => moveFunds(k, assertLock, interval, x, deps.spotCredit)
        const submittedAt = history.filter(row => row.tradeId === id && row.state === 'sui_deposit_submitted').at(-1)?.at
        const depositSince = resumeDeposit && submittedAt ? submittedAt - 3_600_000 : start
        const { credit, prepareSale } = depositSale({ path, k, id, start, depositSince, orders, plan, poll, record, move })
        const trackCexSui = path === 1 && !!atomicDepositPtb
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
            return record(...settledRecord(path,r.usd,atomicDepositPtb,before,after,pnl,reference,loopSuiDelta))
        }
        try {
            before=await snapshot()
            releaseCapacity = reserveSuiCapacity(owner, required, await balance(owner, SUI_TOKEN.coinType), floor)
            if (path === 1) {
                let suiRecipient = atomicDepositPtb ? await k.depositAddress('SUI', owner) : owner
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
                known.spentUsdt=String(Number(fill.dealFunds)+(fill.feeCurrency==='USDT'?Number(fill.fee):0))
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
                const minAcceptedNet = net * 999n / 1000n;
                const delta = await pollReceipt(read, baseline, minAcceptedNet || 1n, timeout, interval);
                record('withdrawal_confirmed_onchain');
                known.receivedRaw=String(inventoryRaw=delta>bought?bought:delta)
                if (atomicDepositPtb && await ctx.retain()) {
                    atomicDepositPtb = false
                    suiRecipient = owner
                }
                // Path 1 always swaps back to the bot wallet; a CEX return is a separate clean SUI transfer.
                // Path 1 sells tokens that already arrived on Sui: fresh route, one widened retry, then bounded slices.
                const result=await exitPath1Unwind({ plan, input: delta>bought?bought:delta, unwindBps, owner, marketData: ctx.marketData,
                    execute: intent => executeSui(intent, adapter, true), ensureGas: gas, assertLock, readToken: read, baseline,
                    readTx: txReader, lastDigest: () => submittedDigest })
                inventoryRaw=0n; known.suiReceivedRaw=String(result.output)
                const spent = Number(fill.dealFunds) + (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0)
                if (!atomicDepositPtb) return await settle(result.digest!, result.gas, -spent, result.output)
                record('sui_swap_confirmed', { reference: result.digest })
                transferredInput = true
                submittedDigest = undefined // A later transfer failure must not inherit the confirmed swap digest.
                await gas()
                record('sui_deposit_submitted')
                const transfer = await executeSui({
                    kind: 'transfer', owner, recipient: suiRecipient, coinIn: SUI_TOKEN.coinType, coinOut: SUI_TOKEN.coinType,
                    amountRaw: result.output, minOutRaw: result.output, protocols: [], funding: 'addressBalance'
                }, adapter, true)
                releaseCapacity?.()
                const deposit = await credit('SUI', suiRecipient, transfer.digest!, result.output, SUI_TOKEN.decimals)
                record('kucoin_deposit_credited', { reference: transfer.digest })
                const suiSell = plan.suiSell
                if (!suiSell) throw Error('missing_sui_sell_plan')
                const sell = await prepareSale(deposit.creditedRaw, {
                    ...suiSell, currency: 'SUI', symbol: 'SUI-USDT', decimals: SUI_TOKEN.decimals
                })
                const { recovered, dust } = await serializeFunds(sell)
                known.proceedsUsdt=String(recovered)
                return await settle(transfer.digest!, result.gas + transfer.gas, recovered - spent, dust)
            }
            const recipient = await k.depositAddress(currency, owner)
            const prior = history.filter(row => row.tradeId === id)
            const submitted = [...prior].reverse().find(row => row.state === 'sui_deposit_submitted')
            const confirmed = [...prior].reverse().find(row => row.state === 'sui_swap_confirmed')
            const resumeDigest = submitted?.reference || confirmed?.reference
            if (resumeDeposit && !resumeDigest) throw Error('resume_digest_missing')
            const chainSpend = resumeDeposit ? await resumeChainSpend(txReader, resumeDigest, owner) : undefined
            const resumeSpent = chainSpend?.spent ?? amount
            const resumeGas = chainSpend?.gas ?? 0n
            const result = resumeDeposit
                ? { digest: resumeDigest, output: 0n, gas: resumeGas }
                : await swap(amount,atomicDepositPtb?recipient:owner);
            if (!resumeDeposit) {
            transferredInput=true
            known.spentSuiMist=String(amount); known.receivedRaw=String(inventoryRaw=result.output)
            record('sui_swap_confirmed', { reference: result.digest });
            if (!atomicDepositPtb && result.output < plan.requiredOutputRaw) throw Error('swap_output_below_minimum')
            submittedDigest = undefined // A later transfer failure must not inherit the confirmed swap digest.
            if(!atomicDepositPtb)await gas()
            record('sui_deposit_submitted',atomicDepositPtb?{reference:result.digest}:{})
            }
            const transfer = resumeDeposit ? { digest: resumeDigest, gas: 0n } : atomicDepositPtb?{digest:result.digest,gas:0n}:await executeSui({
                kind: 'transfer', owner, recipient, coinIn: coinOut, coinOut, amountRaw: result.output,
                minOutRaw: result.output, protocols: [], funding: 'addressBalance'
            }, adapter, true);
            releaseCapacity?.()
            let expectedOutput = result.output
            if (resumeDeposit) {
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
                start: resumeDeposit && submittedAt ? submittedAt - 3_600_000 : start, assertLock, move,
                poll: <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval),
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
        }
        catch(error) {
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
const safeRun = withRedactedErrors(run);
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => safeRun(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => safeRun(2, { ...r }, deps) as Promise<Path2Result>;
