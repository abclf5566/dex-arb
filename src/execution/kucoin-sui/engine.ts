import { isKucoinOrderNotFoundError, redactErrorMessage, withRedactedErrors } from "./kucoinPrivateClient.ts";
import { DIRECT_KUCOIN_PROXY } from './socks5Https.ts'
import { decimal, raw, matchesWithdrawal, acquirePathLock, pollUntil, takeSnapshot, serializeSnapshot as serialize,
    assertIocMetadata, validOrderId, trackOrderFills,
    snapshotValueUsd, recordAccounting, moveFunds, orderBounds, resolveLiveDepositAddress, matchesDepositDigest } from './engineHelpers.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST,
    loadPolicy, assertGasReserve, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, guard, verify } from './riskGuard.ts';
import { loadRecords, appendTransition, tradeId, clientOid, inFlight, hasManualReconcile, hasTrade } from './ledger.ts';
import { createKucoinPrivateClient, type KucoinPrivateClient } from './kucoinPrivateClient.ts';
import { createSuiAdapter, executeSui, pollReceipt, readBalance } from './suiSwapAdapter.ts';
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, KucoinSuiExecConfig, SuiAdapter } from './types.ts';
export interface Dependencies {
    testPolicy?: ReturnType<typeof loadPolicy>;
    config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4];
    kucoin?: KucoinPrivateClient;
    sui?: SuiAdapter;
    balance?: typeof readBalance;
    timeoutMs?: number;
    intervalMs?: number;
}
const MAX_GET_ORDER_NOT_FOUND_RETRIES = 5;

async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const c = { ...defaults, ...deps.config };
    const atomicDepositPtb=r.atomicDepositPtb??c.atomicDepositPtb===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now(), id = r.tradeId ?? tradeId(path, r.symbol, r.usd, Math.floor(start/60000));
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance))throw Error('test_requires_mocks')
    if (!dryRun && !deps.testPolicy && file !== defaults.ledgerPath) throw Error('live_ledger_override_forbidden')
    if (c.kucoinProxyUrl !== defaults.kucoinProxyUrl && c.kucoinProxyUrl !== DIRECT_KUCOIN_PROXY) throw Error('invalid_proxy')
    const policy=deps.testPolicy??loadPolicy()
    if(!dryRun){
        if(!policy.enabled||policy.owner!==c.whitelistedSuiAddress) throw Error('live_switches_disabled')
        if(!Number.isFinite(policy.cap)||r.usd>policy.cap&&r.confirmed!==true) throw Error('confirmation_required')
    }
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
    const {assertLock, release, isLost} = acquirePathLock(file + '.path' + path + '.lock')
    try {
        const plan = await verify(path, r, c, check(), deps.publicClients);
        if(isLost())throw Error('lock_lost')
        assertLock()
        const history=check()
        const planned = record('planned', { edgeBps: plan.edge });
        if (dryRun)
            return planned;
        const { t, owner, mid, min, fee, coinIn, coinOut, amount, quote } = plan;
        let transferredInput=false
        const backend = deps.sui ?? createSuiAdapter(true)
        const adapter:SuiAdapter={
            build:i=>backend.build(i),
            simulateTransaction:bytes=>backend.simulateTransaction(bytes),
            signAndExecute:async bytes=>{
                assertLock()
                await gas(path===2&&!transferredInput?amount:0n)
                assertLock()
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
        let pending = false;
        const poll = <T>(read: () => Promise<T | undefined>) => pollUntil(read, timeout, interval)
        async function order(buy: boolean, tokens?: string) {
            const side = buy ? 'buy' : 'sell', symbol = t.kucoinSymbol;
            const oid = clientOid(id, side);
            const prior = await k.getOrderByClientOid(oid);
            if (prior !== null) {
                pending = true;
                assertIocMetadata(prior, oid, symbol, side);
            }
            const {cap, size} = orderBounds(plan.kucoinLimitPrice, buy, 0, plan.tick, plan.lot, r.usd, d, plan.takerFeeBps, tokens)
            assertLock()
            pending = true;
            record(buy ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid });
            const orderId = prior?.id ?? (await k.placeOrder({ clientOid: oid, side, symbol, type: 'limit',
            timeInForce: 'IOC', size, price: decimal(cap, 10) })).orderId;
            if (!validOrderId(orderId)) throw Error('ioc_metadata_mismatch');
            const progress = trackOrderFills(prior, size, d, buy);
            let notFoundCount = 0;
            const fill = await poll(async () => {
                let x;
                try {
                    x = await k.getOrder(orderId);
                } catch (error) {
                    if (!isKucoinOrderNotFoundError(error) || ++notFoundCount > MAX_GET_ORDER_NOT_FOUND_RETRIES) throw error;
                    return undefined;
                }
                notFoundCount = 0;
                assertIocMetadata(x, oid, symbol, side, orderId);
                if (x.isActive === false) return x;
                progress.observe(x);
            });
            if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('ioc_metadata_mismatch');
            const dealSize = progress.finish(fill);
            if (buy && dealSize === 0n) return { orderId, fill: null };
            const funds = Number(fill.dealFunds);
            if (!Number.isFinite(funds) || funds <= 0 ||
                !Number.isFinite(Number(fill.fee)) || ![currency, 'USDT'].includes(fill.feeCurrency))
                throw Error();
            if (buy) {
                const spent = raw(fill.dealFunds, 18) + (fill.feeCurrency === 'USDT' ? raw(fill.fee, 18) : 0n);
                if (spent > toRawUnits(r.usd, 18)) throw Error('buy_budget_exceeded');
            }
            return { orderId, fill };
        }
        async function swap(input: bigint, recipient:string=owner) {
            await gas(path===2?input:0n)
            const denominator = amount * 10000n;
            const minOutRaw = (quote.coinOutRaw * input * BigInt(10000 - plan.dexSlippageBps) + denominator - 1n) / denominator;
            return executeSui({
                kind: 'swap', owner, recipient, completeRoute:input===amount?quote.completeRoute:undefined, coinIn,
            coinOut, amountRaw: input, minOutRaw, funding: 'addressBalance', protocols: quote.protocols, poolId: quote.poolId
            }, adapter!, true);
        }
        const balance=deps.balance??readBalance
        const gas=async(spend=0n)=>assertGasReserve(await balance(owner,SUI_TOKEN.coinType),spend+SUI_GAS_BUFFER_MIST,policy.reserve)
        const move = moveFunds.bind(null, k, assertLock, interval)
        async function credit(currency:string,recipient:string,digest:string,output:bigint,decimals:number){
            const deposit=await poll(async()=> (await k.listDeposits(currency,start)).items.find(x=>x.currency===currency&&
                matchesDepositDigest(x.walletTxId, digest)&&
                normalizeSuiHexAddress(x.address)===recipient&&x.status==='SUCCESS'))
            if(raw(deposit.amount,decimals)!==output)throw Error('deposit_amount_mismatch')
            return deposit
        }
        const snapshot = () => takeSnapshot(k, balance, owner, currency, t.coinType, path === 1 && !!atomicDepositPtb)
        let before:Awaited<ReturnType<typeof snapshot>>
        const value = (x: typeof before) => snapshotValueUsd(x, mid)
        let loss=-r.usd
        async function settle(reference:string,gasPaid:bigint,usdtDelta:number,suiDelta:bigint){
            const after=await snapshot()
            // Shared balances include the other path during overlapping trades.
            const overlap=inFlight(history).length>0||loadRecords(file).slice(history.length).some(r=>!r.dryRun&&r.path!==path)
            const pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
                Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
            if(Number.isFinite(pnl))loss=Math.min(loss,pnl)
            if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error()
            recordAccounting(file,'confirmed',reference,value(before),overlap?value(before)+pnl:value(after),Number(gasPaid)*mid/1e9)
            return record('settled',{before:serialize(before),after:serialize(after),reference,realizedUsd:pnl,realizedBps:pnl/r.usd*10000})
        }
        try {
            before=await snapshot()
            await gas(path===2&&!transferredInput?amount:0n)
            if (path === 1) {
                let suiRecipient=owner
                if(atomicDepositPtb){
                    suiRecipient = await resolveLiveDepositAddress(k, 'SUI', owner)
                }
                const accounts = await k.getAccounts('USDT');
                const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 12);
                const deficit = toRawUnits(r.usd, 12) - available('trade');
                if (deficit > 0n) {
                    if (available('main') < deficit)
                        return record('aborted', { reason: 'insufficient_kucoin_usdt' });
                    await moveFunds(k, () => {
                        assertLock()
                        pending = true;
                        record('kucoin_transfer_pending');
                    }, interval, {
                        clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 12)
                    });
                }
                const { orderId, fill } = await order(true);
                if (!fill) return record('aborted', { reason: 'ioc_unfilled', reference: orderId });
                const bought = raw(fill.dealSize, d) - (fill.feeCurrency === currency ? raw(fill.fee, d) : 0n);
                const net = bought - toRawUnits(fee, d);
                if (net <= 0n || net < toRawUnits(min, d))
                    throw Error();
                const quantity = decimal(bought, d);
                record('kucoin_order_filled', { reference: fill.id });
                record('kucoin_withdraw_transfer_pending');
                await move({ clientOid: clientOid(id, 'out-tok'), currency, from: 'trade', to: 'main', amount: quantity });
                const read = () => (deps.balance ?? readBalance)(owner, t.coinType);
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
                if(atomicDepositPtb){
                    record('sui_swap_confirmed',{reference:result.digest})
                    await credit('SUI',suiRecipient,result.digest!,result.output,9)
                }
                const spent=Number(fill.dealFunds)+(fill.feeCurrency==="USDT"?Number(fill.fee):0)
                return await settle(result.digest!,result.gas,-spent,result.output)
            }
            const recipient = await resolveLiveDepositAddress(k, currency, owner)
            const result = await swap(amount,atomicDepositPtb?recipient:owner);
            transferredInput=true
            record('sui_swap_confirmed', { reference: result.digest });
            if(!atomicDepositPtb)await gas()
            record('sui_deposit_submitted',atomicDepositPtb?{reference:result.digest}:{})
            const transfer = atomicDepositPtb?{digest:result.digest,gas:0n}:await executeSui({
                kind: 'transfer', owner, recipient, coinIn: coinOut, coinOut, amountRaw: result.output,
            minOutRaw: result.output, protocols: [], funding: 'addressBalance'
            }, adapter, true);
            const deposit=await credit(currency,recipient,transfer.digest!,result.output,d)
            record('kucoin_deposit_credited', { reference: transfer.digest });
            record('kucoin_sell_transfer_pending');
            await move({ clientOid: clientOid(id, 'p2-in-tok'), currency, from: 'main', to: 'trade', amount: deposit.amount });
            if (result.output < plan.lot) throw Error('sell_size_below_lot');
            const { fill } = await order(false, deposit.amount);
            if (!fill || fill.feeCurrency !== 'USDT')
                throw Error('sell_fill_mismatch');
            return await settle(transfer.digest!,result.gas+transfer.gas,Number(fill.dealFunds)-Number(fill.fee),-amount)
        }
        catch(error) {
            const message=redactErrorMessage(error)
            const known = ['invalid_deposit_address','deposit_address_missing','insufficient_sui_gas_reserve','inner_transfer_not_credited']
            const reason = known.includes(message) ? message : 'execution_failed'
            const info = message === reason ? {reason} : {reason, detail: message.slice(0, 480)}
            if(!pending)return record('aborted',info)
            const failure=record('manual_reconcile_required',{...info,realizedUsd:loss,realizedBps:loss/r.usd*10000})
            recordAccounting(file,'failed',id,r.usd,r.usd+loss)
            return failure
        }
    }
    finally { release() }
}
const safeRun = withRedactedErrors(run);
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => safeRun(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => safeRun(2, { ...r }, deps) as Promise<Path2Result>;
