import { floorToLot } from './amounts.ts'
import { guardMarketSell, unwindSlippageBps, unwindSwap } from './unwindSlippage.ts'
import { executeIocOrder } from './kucoinOrder.ts'
import { executeMarketOrder, marketSellProceeds } from './kucoinMarketOrder.ts'
import { confirmSuiReturn, submitSuiReplenishment } from './path2Replenish.ts'
import { checkSellFunds } from './marketPlan.ts'
import { acquireAssetLock, reserveSuiCapacity, serializeKucoinFundsMutation as serializeFunds } from './concurrencyGuards.ts'
import { assertClosedLoopPlan, consumeClosedLoopCapability, type ClosedLoopCapability } from './closedLoopCapability.ts'
import { createKucoinPrivateClient, type KucoinPrivateClient, withRedactedErrors } from './kucoinPrivateClient.ts'
import { DIRECT_KUCOIN_PROXY } from './socks5Https.ts'
import { decimal, raw, fundUsdtTrade, matchesWithdrawal, acquirePathLock, pollUntil, takeSnapshot, serializeSnapshot as serialize,
    executionFailureInfo, validateDepositAmount,
    snapshotValueUsd, recordAccounting, moveFunds, resolveLiveDepositAddress, matchesDepositDigest } from './engineHelpers.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST, swapMinOut,
    loadPolicy, path2GasBuffer, assertGasReserve, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, guard, verify } from './riskGuard.ts';
import { loadRecords, appendTransition, tradeId, clientOid, inFlight, hasManualReconcile, hasTrade } from './ledger.ts';
import { createSuiAdapter, executeSui, pollReceipt, readBalance } from './suiSwapAdapter.ts';
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, KucoinSuiExecConfig, SuiAdapter } from './types.ts';
export interface Dependencies {
    closedLoop?: ClosedLoopCapability; testPolicy?: ReturnType<typeof loadPolicy>; config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4]; kucoin?: KucoinPrivateClient; sui?: SuiAdapter; balance?: typeof readBalance;
    timeoutMs?: number; intervalMs?: number;
}

async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const c = { ...defaults, ...deps.config };
    const atomicDepositPtb=r.atomicDepositPtb??c.atomicDepositPtb===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now();
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance))throw Error('test_requires_mocks')
    const cap = deps.closedLoop
    if (cap !== undefined) consumeClosedLoopCapability(cap, path, r, file)
    else if (!dryRun && !deps.testPolicy && file !== defaults.ledgerPath) throw Error('live_ledger_override_forbidden')
    if (c.kucoinProxyUrl !== defaults.kucoinProxyUrl && c.kucoinProxyUrl !== DIRECT_KUCOIN_PROXY) throw Error('invalid_proxy')
    const policy = dryRun ? undefined : deps.testPolicy ?? loadPolicy()
    if(!dryRun){
        if(!policy?.enabled||policy.owner!==c.whitelistedSuiAddress) throw Error('live_switches_disabled')
        if(!Number.isFinite(policy.cap)||r.usd>policy.cap&&r.confirmed!==true) throw Error('confirmation_required')
    }
    const id = cap?.tradeId ?? r.tradeId ?? tradeId(path, r.symbol, r.usd, Math.floor(start/60000));
    const base = { path, tradeId: id, symbol: r.symbol, usd: r.usd, dryRun };
    const record = (state: LedgerRecord['state'], extra: Partial<LedgerRecord> = {}) => appendTransition({ ...base, state, at: Date.now(), ...extra }, file);
    function check() {
        const history = loadRecords(file);
        const last = [...history].reverse().find(row => row.tradeId === id);
        const resume = !dryRun && r.tradeId && last?.state === 'planned' && !last.dryRun &&
            last.path === path && last.symbol === r.symbol && last.usd === r.usd;
        const rows = resume ? history.filter(row => row.tradeId !== id) : history;
        if (hasManualReconcile(rows)) throw Error('manual_reconcile_required');
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(id) || hasTrade(rows, id) || inFlight(rows, path).length) throw Error('duplicate_or_inflight');
        guard(r, c, rows, path);
        return rows;
    }
    let releaseAsset: (() => void) | undefined, releaseCapacity: (() => void) | undefined
    const {assertLock, release, isLost} = acquirePathLock(file + '.path' + path + '.lock')
    try {
        const plan = await verify(path, r, c, check(), deps.publicClients, cap?.allowLossTest === true);
        if (cap) assertClosedLoopPlan(cap, plan)
        if(isLost())throw Error('lock_lost')
        assertLock()
        const history=check()
        if (!dryRun) releaseAsset = acquireAssetLock(plan.owner, plan.t.coinType)
        const planned = record('planned', { edgeBps: plan.edge });
        if (dryRun || !policy) return planned;
        const { t, owner, mid, min, fee, coinIn, coinOut, amount, quote } = plan;
        let transferredInput=false, pending=false
        let submittedDigest: string | undefined
        function assertCanCommit(newBuy = false) {
            assertLock()
            if ((!pending || newBuy) && hasManualReconcile(loadRecords(file))) throw Error('manual_reconcile_required')
        }
        const backend = deps.sui ?? createSuiAdapter(true)
        const adapter:SuiAdapter={
            build:i=>backend.build(i),
            onSubmitted: digest => { submittedDigest = digest },
            waitForTransaction: backend.waitForTransaction?.bind(backend),
            simulateTransaction:bytes=>backend.simulateTransaction(bytes),
            signAndExecute:async bytes=>{
                assertLock()
                await gas()
                assertCanCommit()
                if (!transferredInput) {
                    pending = true;
                    record('sui_swap_submitted');
                }
                return backend.signAndExecute(bytes)
            }
        }
        const k = deps.kucoin ?? createKucoinPrivateClient({ proxyUrl: c.kucoinProxyUrl, whitelistedSuiAddress: owner });
        const currency = t.kucoinCurrency, d = t.decimals;
        const interval = deps.intervalMs ?? 2000, timeout = deps.timeoutMs ?? 600000;
        const poll = <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval)
        const orders = { k, id, usd: r.usd, poll, assertCanCommit, markPending: () => { pending = true }, record }
        const unwindBps = unwindSlippageBps(c)
        const tokenMarket = {
            currency, symbol: t.kucoinSymbol, decimals: d, limitPrice: plan.kucoinLimitPrice, tick: plan.tick,
            lot: plan.lot, minSize: plan.minSize, minFunds: plan.minFunds, takerFeeBps: plan.takerFeeBps
        }
        async function swap(input: bigint, recipient:string=owner) {
            await gas()
            // Path 1 sells tokens that already arrived on Sui: quote a fresh route with the relaxed unwind floor.
            const unwind = path === 1 ? await unwindSwap(plan, input, unwindBps, deps.publicClients) : undefined
            return executeSui({
                kind: 'swap', owner, recipient, completeRoute: unwind ? unwind.completeRoute
                    : input === amount ? quote.completeRoute : undefined, coinIn,
                coinOut, amountRaw: input, minOutRaw: unwind ? unwind.minOutRaw : swapMinOut(plan, input),
                funding: 'addressBalance', protocols: quote.protocols, poolId: quote.poolId
            }, adapter, true);
        }
        const balance=deps.balance??readBalance
        const required = path === 1 ? SUI_GAS_BUFFER_MIST : amount + path2GasBuffer(atomicDepositPtb)
        const gas = async () => assertGasReserve(await balance(owner, SUI_TOKEN.coinType), transferredInput ? SUI_GAS_BUFFER_MIST : required, policy.reserve)
        const move = moveFunds.bind(null, k, assertLock, interval)
        async function credit(currency:string,recipient:string,digest:string,output:bigint,decimals:number){
            const deposit=await poll(async()=> (await k.listDeposits(currency,start)).items.find(x=>x.currency===currency&&
                matchesDepositDigest(x.walletTxId, digest)&&
                normalizeSuiHexAddress(x.address)===recipient&&x.status==='SUCCESS'))
            return validateDepositAmount(deposit.amount, output, decimals, plan.depositPrecision)
        }
        async function sellDeposit(creditedRaw: bigint, market: typeof tokenMarket, entryBid: number) {
            const { currency, decimals, lot, minSize, minFunds } = market
            const sellableRaw = floorToLot(creditedRaw, lot)
            if (sellableRaw < lot || sellableRaw < minSize) throw Error('sell_size_below_lot')
            checkSellFunds(sellableRaw, decimals, market.limitPrice, minFunds)
            // Path 2 transfers the whole credit. Atomic Path 1 leaves unsellable SUI in main.
            const tokens = decimal(path === 1 ? sellableRaw : creditedRaw, decimals)
            record('kucoin_sell_transfer_pending')
            await move({ clientOid: clientOid(id, path === 1 ? 'p1-in-sui' : 'p2-in-tok'), currency, from: 'main', to: 'trade', amount: tokens })
            const netUsdtRaw = await serializeFunds(async () => {
                await guardMarketSell(market.symbol, Number(sellableRaw) / 10 ** decimals, entryBid, unwindBps, deps.publicClients)
                const size = decimal(sellableRaw, decimals)
                const { fill } = await executeMarketOrder(orders, { ...market, side: 'sell', step: 'sell', size })
                return marketSellProceeds(fill, size, decimals)
            })
            return { recovered: Number(netUsdtRaw) / 1e18, netUsdtRaw, dust: creditedRaw - sellableRaw }
        }
        const snapshot = () => takeSnapshot(k, balance, owner, currency, t.coinType, path === 1 && !!atomicDepositPtb)
        let before:Awaited<ReturnType<typeof snapshot>>
        const value = (x: typeof before) => snapshotValueUsd(x, mid)
        let loss=-r.usd
        async function settle(reference:string,gasPaid:bigint,usdtDelta:number,suiDelta:bigint,loopSuiDelta?:bigint){
            const after=await snapshot()
            // Shared balances include the other path during overlapping trades.
            const overlap=inFlight(history).length>0||loadRecords(file).slice(history.length).some(r=>!r.dryRun&&r.path!==path)
            let pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
                Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
            // Path 2 closes SUI -> SUI: profit is the confirmed on-chain SUI receipt minus the SUI spent and gas.
            if(loopSuiDelta!==undefined)pnl=Number(loopSuiDelta)*mid/1e9
            if(Number.isFinite(pnl))loss=Math.min(loss,pnl)
            if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error()
            recordAccounting(file,'confirmed',reference,value(before),overlap?value(before)+pnl:value(after),Number(gasPaid)*mid/1e9)
            return record('settled',{before:serialize(before),after:serialize(after),reference,realizedUsd:pnl,realizedBps:pnl/r.usd*10000,
                ...(loopSuiDelta!==undefined?{suiDeltaRaw:String(loopSuiDelta)}:{})})
        }
        try {
            before=await snapshot()
            releaseCapacity = reserveSuiCapacity(owner, required, await balance(owner, SUI_TOKEN.coinType), policy.reserve)
            if (path === 1) {
                const suiRecipient = atomicDepositPtb ? await resolveLiveDepositAddress(k, 'SUI', owner) : owner
                const buy = await serializeFunds(async () => {
                    const funded = await fundUsdtTrade(k, r.usd, id, interval, () => {
                        assertCanCommit()
                        pending = true
                        record('kucoin_transfer_pending')
                    })
                    return funded ? executeIocOrder(orders, { ...tokenMarket, side: 'buy' }) : undefined
                })
                if (!buy) return record('aborted', { reason: 'insufficient_kucoin_usdt' })
                const { orderId, fill } = buy
                if (!fill) return record('aborted', { reason: 'ioc_unfilled', reference: orderId });
                const bought = raw(fill.dealSize, d) - (fill.feeCurrency === currency ? raw(fill.fee, d) : 0n);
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
                assertLock()
                const withdrawal = prior?{withdrawalId:prior.id}:await k.submitWithdrawal({ currency, address: owner,
            chain: 'sui', amount: quantity, remark:id });
                record('withdrawal_submitted', { reference: withdrawal.withdrawalId });
                const minAcceptedNet = net * 999n / 1000n;
                const delta = await pollReceipt(read, baseline, minAcceptedNet || 1n, timeout, interval);
                record('withdrawal_confirmed_onchain');
                const result=await swap(delta>bought?bought:delta,suiRecipient)
                const spent = Number(fill.dealFunds) + (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0)
                if (!atomicDepositPtb) return await settle(result.digest!, result.gas, -spent, result.output)
                record('sui_swap_confirmed', { reference: result.digest })
                const deposit = await credit('SUI', suiRecipient, result.digest!, result.output, SUI_TOKEN.decimals)
                record('kucoin_deposit_credited', { reference: result.digest })
                const suiSell = plan.suiSell
                if (!suiSell) throw Error('missing_sui_sell_plan')
                const { recovered, dust } = await sellDeposit(deposit.creditedRaw, {
                    ...suiSell, currency: 'SUI', symbol: 'SUI-USDT', decimals: SUI_TOKEN.decimals
                }, plan.suiSellPrice ?? suiSell.limitPrice)
                return await settle(result.digest!, result.gas, recovered - spent, dust)
            }
            const recipient = await resolveLiveDepositAddress(k, currency, owner)
            const result = await swap(amount,atomicDepositPtb?recipient:owner);
            transferredInput=true
            record('sui_swap_confirmed', { reference: result.digest });
            if (!atomicDepositPtb && result.output < plan.requiredOutputRaw) throw Error('swap_output_below_minimum')
            submittedDigest = undefined // A later transfer failure must not inherit the confirmed swap digest.
            if(!atomicDepositPtb)await gas()
            record('sui_deposit_submitted',atomicDepositPtb?{reference:result.digest}:{})
            const transfer = atomicDepositPtb?{digest:result.digest,gas:0n}:await executeSui({
                kind: 'transfer', owner, recipient, coinIn: coinOut, coinOut, amountRaw: result.output,
            minOutRaw: result.output, protocols: [], funding: 'addressBalance'
            }, adapter, true);
            const deposit=await credit(currency,recipient,transfer.digest!,result.output,d)
            record('kucoin_deposit_credited', { reference: transfer.digest });
            if (!plan.replenish) throw Error('sui_replenish_unavailable')
            const gasPaid = result.gas + transfer.gas
            // Hold the funds mutex from the token sale through the SUI withdrawal so Path 1 cannot spend the intermediate USDT.
            const replenish = {
                orders, k, market: plan.replenish, owner, unwindBps, publicClients: deps.publicClients, balance, start, assertLock, move,
                poll: <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval),
                overlap: () => inFlight(history).length > 0 || loadRecords(file).slice(history.length).some(row => !row.dryRun && row.path !== path),
                record: (state: Parameters<typeof appendTransition>[0]['state'], extra?: { reference: string }) => { record(state, extra) }
            }
            const sold = await sellDeposit(deposit.creditedRaw, tokenMarket, plan.price)
            const sent = await serializeFunds(async () => submitSuiReplenishment(replenish, sold.netUsdtRaw))
            const received = await confirmSuiReturn(replenish, sent)
            return await settle(transfer.digest!, gasPaid, 0, 0n, received - amount - gasPaid)
        }
        catch(error) {
            const info = executionFailureInfo(error)
            if(!pending)return record('aborted',info)
            const failure = record('manual_reconcile_required', {
                ...info, reference: submittedDigest, realizedUsd: loss, realizedBps: loss / r.usd * 10000
            })
            recordAccounting(file,'failed',id,r.usd,r.usd+loss)
            return failure
        }
    }
    finally { releaseCapacity?.(); releaseAsset?.(); release() }
}
const safeRun = withRedactedErrors(run);
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => safeRun(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => safeRun(2, { ...r }, deps) as Promise<Path2Result>;
