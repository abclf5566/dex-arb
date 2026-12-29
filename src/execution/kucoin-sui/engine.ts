import { assertTransfers } from './transferGate.ts'
import { serialize as serializeResource } from '../../core/concurrency.ts'
import { session, type MockExchange } from './session.ts'
import { lifecycle } from '../../core/engine.ts'
import { outcomeRecord } from '../../core/outcome.ts'
import { failureOutcome } from './failureOutcome.ts'
import { ledgerFor, type Corridor } from '../../core/corridors.ts'
import { primary } from '../../adapters/index.ts'
import { decimal, raw, floorToLot, validateDepositAmount } from './amounts.ts'
import { PATH2_SUI_BUYBACK_SPIKE_CAP_BPS, unwindSlippageBps } from './unwindSlippage.ts'
import { exitPath1Unwind } from './unwindExit.ts'
import { executeIocBuy, sellCredited } from '../../cex/orders.ts'
import { confirmSuiReturn, liveWithdrawalTerms, submitSuiReplenishment } from './path2Replenish.ts'
import { checkSellFunds } from './marketPlan.ts'
import { acquireAssetLock, reserveSuiCapacity } from './concurrencyGuards.ts'
import { assertClosedLoopPlan, consumeClosedLoopCapability, type ClosedLoopCapability } from './closedLoopCapability.ts'
import { withRedactedErrors } from '../../cex/errors.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import { fundUsdtTrade, matchesWithdrawal, pollUntil, takeSnapshot, serializeSnapshot as serialize,
    executionFailureInfo, moveFunds, matchesDepositDigest,
    type SpotCreditWait, DEFAULT_POLL_TIMEOUT_MS } from './engineHelpers.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST, swapMinOut,
    loadPolicy, path2GasBuffer, assertGasReserve, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, guard, verify } from './riskGuard.ts';
import { loadRecords, tradeId, clientOid, inFlight } from '../../core/ledger.ts';
import { executeSui, pollReceipt, readBalance, readTxReceipt } from './suiSwapAdapter.ts';
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, KucoinSuiExecConfig, SuiAdapter } from './types.ts';
export interface Dependencies {
    corridor?: Corridor; testCapitalCents?: number; sharedWallet?:boolean;
    closedLoop?: ClosedLoopCapability; testPolicy?: ReturnType<typeof loadPolicy>; config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4]; kucoin?: MockExchange; sui?: SuiAdapter; balance?: typeof readBalance;
    readTx?: typeof readTxReceipt; timeoutMs?: number; intervalMs?: number; spotCredit?: SpotCreditWait;
}

async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const c = { ...defaults, ...deps.config };
    let atomicDepositPtb=r.atomicDepositPtb??c.atomicDepositPtb===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now();
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance||deps.corridor && deps.corridor!==primary))throw Error('test_requires_mocks')
    const cap = deps.closedLoop
    if (cap !== undefined) consumeClosedLoopCapability(cap, path, r, file, (deps.corridor??primary).id)
    else if (!dryRun && !deps.testPolicy && file !== ledgerFor(deps.corridor ?? primary)) throw Error('live_ledger_override_forbidden')
    c.proxyUrl = proxyFor((deps.corridor??primary).exchange,deps.config?.proxyUrl)
    const policy = dryRun ? undefined : deps.testPolicy ?? loadPolicy()
    if(!dryRun){
        if(!policy?.enabled||policy.owner!==c.whitelistedSuiAddress) throw Error('live_switches_disabled')
        if(!Number.isFinite(policy.cap)||r.usd>policy.cap&&r.confirmed!==true) throw Error('confirmation_required')
    }
    const profileId = (deps.corridor ?? primary).id
    const bucketKey = profileId === primary.id ? r.symbol : profileId + ':' + r.symbol
    const id = cap?.tradeId ?? r.tradeId ?? tradeId(path, bucketKey, r.usd, Math.floor(start/60000))
    const ctx = session(c, deps, path, r, dryRun, policy)
    const { profile, exchange: k, backend, chain, floor } = ctx
    const balance = chain.balance
    const txReader = deps.readTx ?? (deps.balance ? undefined : readTxReceipt)
    const serializeFunds = <T>(fn:()=>Promise<T>) => serializeResource('funds:' + profile.exchange + ':' + profile.account, fn)
    const action = lifecycle<Awaited<ReturnType<typeof verify>>>({
        corridor: profile, file, limit: ctx.limit, retry: !!r.tradeId,
        trade: { path, tradeId: id, symbol: r.symbol, usd: r.usd, dryRun },
        validate: rows => chain.canonical(guard(r, c, rows, path).target.coinType),
        acquireAsset: plan => acquireAssetLock(plan.owner, plan.t.coinType),
        quote: async rows => {
            if (!dryRun && path === 1 && atomicDepositPtb && await ctx.retain()) atomicDepositPtb = false
            const plan = await verify(path, { ...r, atomicDepositPtb }, c, rows, ctx.marketData, cap?.allowLossTest === true)
            if (cap) assertClosedLoopPlan(cap, plan)
            return plan
        }
    })
    const { record, assertLock, assertCanCommit, markPending } = action
    let releaseCapacity: (() => void) | undefined
    try {
        const { quote: plan, history, planned } = await action.plan()
        if (dryRun || !policy) return planned
        const { t, owner, mid, min, fee, coinIn, coinOut, amount, quote } = plan
        const checkTransfers = async () => {
            const {token,native} = await assertTransfers(ctx.marketData,t,path,atomicDepositPtb)
            if (path===1 && (!String(token.withdrawalMinFee??'').trim() || !String(token.withdrawalMinSize??'').trim()))
                throw Error('withdrawal_terms_changed')
            if (path === 1 && (Number(token.withdrawalMinFee)!==fee || Number(token.withdrawalMinSize)!==min)) throw Error('withdrawal_terms_changed')
            if (path === 2 && plan.replenish) liveWithdrawalTerms(native, plan.replenish, amount)
        }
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
        async function credit(currency:string,recipient:string,digest:string,output:bigint,decimals:number){
            const deposit=await poll(async()=> (await k.listDeposits(currency,start)).items.find(x=>x.currency===currency&&
                matchesDepositDigest(x.walletTxId, digest)&&
                normalizeSuiHexAddress(x.address)===recipient&&x.status==='SUCCESS'))
            return validateDepositAmount(deposit.amount, output, decimals, plan.depositPrecision)
        }
        async function prepareSale(creditedRaw: bigint, market: typeof tokenMarket) {
            const { currency, decimals, lot, minSize, minFunds } = market
            const sellableRaw = floorToLot(creditedRaw, lot)
            if (sellableRaw < lot || sellableRaw < minSize) throw Error('sell_size_below_lot')
            checkSellFunds(sellableRaw, decimals, market.limitPrice, minFunds)
            // Path 2 transfers the whole credit. Atomic Path 1 leaves unsellable SUI in main.
            const tokens = decimal(path === 1 ? sellableRaw : creditedRaw, decimals)
            record('kucoin_sell_transfer_pending')
            await move({ clientOid: clientOid(id, path === 1 ? 'p1-in-sui' : 'p2-in-tok'), currency, from: 'main', to: 'trade', amount: tokens })
            return async () => {
                const netUsdtRaw = await sellCredited(orders, market, sellableRaw)
                return { recovered: Number(netUsdtRaw) / 1e18, netUsdtRaw, dust: creditedRaw - sellableRaw }
            }
        }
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
            let pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
                Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
            // Path 2 closes SUI -> SUI: profit is the confirmed on-chain SUI receipt minus the SUI spent and gas.
            if(loopSuiDelta!==undefined)pnl=Number(loopSuiDelta)*mid/1e9
            if(Number.isFinite(pnl))known.unsettledPnlUsd=String(pnl)
            if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error()
            return record(...outcomeRecord({kind:'settled',realizedUsd:pnl,
                fields:{disposition: path === 2 ? 'replenish_native' : atomicDepositPtb ? 'return_to_cex' : 'retain_native',
                before:serialize(before),after:serialize(after),reference,
                ...(loopSuiDelta!==undefined?{suiDeltaRaw:String(loopSuiDelta)}:{})}},r.usd))
        }
        try {
            before=await snapshot()
            releaseCapacity = reserveSuiCapacity(owner, required, await balance(owner, SUI_TOKEN.coinType), floor)
            if (path === 1) {
                let suiRecipient = atomicDepositPtb ? await k.depositAddress('SUI', owner) : owner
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
                if (net <= 0n || net < toRawUnits(min, d))
                    throw Error();
                const quantity = decimal(bought, d);
                record('kucoin_order_filled', { reference: fill.id });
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
            const result = await swap(amount,atomicDepositPtb?recipient:owner);
            transferredInput=true
            known.spentSuiMist=String(amount); known.receivedRaw=String(inventoryRaw=result.output)
            record('sui_swap_confirmed', { reference: result.digest });
            if (!atomicDepositPtb && result.output < plan.requiredOutputRaw) throw Error('swap_output_below_minimum')
            submittedDigest = undefined // A later transfer failure must not inherit the confirmed swap digest.
            if(!atomicDepositPtb)await gas()
            record('sui_deposit_submitted',atomicDepositPtb?{reference:result.digest}:{})
            const transfer = atomicDepositPtb?{digest:result.digest,gas:0n}:await executeSui({
                kind: 'transfer', owner, recipient, coinIn: coinOut, coinOut, amountRaw: result.output,
                minOutRaw: result.output, protocols: [], funding: 'addressBalance'
            }, adapter, true);
            releaseCapacity?.()
            const deposit=await credit(currency,recipient,transfer.digest!,result.output,d)
            record('kucoin_deposit_credited', { reference: transfer.digest });
            if (!plan.replenish) throw Error('sui_replenish_unavailable')
            const gasPaid = result.gas + transfer.gas
            // Hold the funds mutex from the token sale through the SUI withdrawal so Path 1 cannot spend the intermediate USDT.
            const replenish = {
                orders, k, market: plan.replenish, owner, overlap: overlapping, unwindBps: PATH2_SUI_BUYBACK_SPIKE_CAP_BPS,
                publicClients: ctx.marketData, balance, readTx: txReader, start, assertLock, move,
                poll: <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval),
                record: (state: LedgerRecord['state'], extra?: { reference: string }) => { record(state, extra) }
            }
            const sell = await prepareSale(deposit.creditedRaw, tokenMarket)
            const sent = await serializeFunds(async () => {
                inventoryRaw=undefined
                const sold = await sell()
                known.proceedsUsdt=decimal(sold.netUsdtRaw,18)
                return submitSuiReplenishment(replenish, sold.netUsdtRaw)
            })
            const received = await confirmSuiReturn(replenish, sent)
            return await settle(transfer.digest!, gasPaid, 0, 0n, received - amount - gasPaid)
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
