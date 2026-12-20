import { redactErrorMessage, withRedactedErrors } from "./kucoinPrivateClient.ts";
import {Ledger} from '../../ledger/accounting.ts'
import { utimesSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts';
import { SUI_TOKEN } from "../../strategies/kucoin-sui-arb/tokens.ts";
import { SUI_GAS_BUFFER_MIST,
    loadPolicy, assertValidLiveDepositAddress, assertGasReserve, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, guard, verify } from './riskGuard.ts';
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
function decimal(n: bigint, d: number) {
    if (d === 0) return String(n)
    const s = n.toString().padStart(d + 1, '0');
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
}
function raw(value: string, d: number) {
    if (!/^\d+(\.\d+)?$/.test(value))
        throw Error();
    const [whole, f = ''] = value.split('.');
    if (/[1-9]/.test(f.slice(d)))
        throw Error();
    return BigInt(whole + f.padEnd(d, '0').slice(0, d));
}
async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const c = { ...defaults, ...deps.config };
    const atomicDepositPtb=r.atomicDepositPtb??c.atomicDepositPtb===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now(), id = r.tradeId ?? tradeId(path, r.symbol, r.usd, Math.floor(start/60000));
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance))throw Error('test_requires_mocks')
    const policy=deps.testPolicy??loadPolicy()
    if(!dryRun){
        if(!deps.testPolicy && file!==defaults.ledgerPath) throw Error('live_ledger_override_forbidden')
        if(c.kucoinProxyUrl!==defaults.kucoinProxyUrl) throw Error('invalid_proxy')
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
    mkdirSync(dirname(file), { recursive: true });
    const lock = file + ".path" + path + '.lock';
    const existing = statSync(lock, { throwIfNoEntry: false });
    if (existing) {
        if (!existing.isDirectory() || Date.now() - existing.mtimeMs <= 60000)
            throw Error('concurrent_lock');
        rmdirSync(lock);
    }
    try {
        mkdirSync(lock);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST')
            throw Error('concurrent_lock');
        throw Error(redactErrorMessage(err));
    }
    const acquired = statSync(lock);
    function assertLock(){
        if(statSync(lock,{throwIfNoEntry:false})?.ino!==acquired.ino) throw Error('lock_lost')
        const now=new Date()
        utimesSync(lock,now,now)
    }
    let lost=false
    const pulse=setInterval(()=>{try{assertLock()}catch{lost=true}},10000)
    try {
        const plan = await verify(path, r, c, check(), deps.publicClients);
        if(lost)throw Error('lock_lost')
        assertLock()
        const history=check()
        const planned = record('planned', { edgeBps: plan.edge });
        if (dryRun)
            return planned;
        const { t, owner, mid, min, fee, price, coinIn, coinOut, amount, quote } = plan;
        let transferredInput=false
        const backend = deps.sui ?? createSuiAdapter(true)
        const adapter:SuiAdapter={
            build:i=>backend.build(i),
            simulateTransaction:bytes=>backend.simulateTransaction(bytes),
            signAndExecute:async bytes=>{
                assertLock()
                await gas(path===2&&!transferredInput?amount:0n)
                return backend.signAndExecute(bytes)
            }
        }
        const k = deps.kucoin ?? createKucoinPrivateClient({ proxyUrl: c.kucoinProxyUrl, whitelistedSuiAddress: owner });
        const currency = t.kucoinCurrency, d = t.decimals;
        const interval = deps.intervalMs ?? 2000, timeout = deps.timeoutMs ?? 600000;
        let pending = false;
        async function poll<T>(read: () => Promise<T | undefined>) {
            const deadline = Date.now() + timeout;
            do {
                const value = await read();
                if (value !== undefined)
                    return value;
                await delay(interval);
            } while (Date.now() < deadline);
            throw Error();
        }
        async function order(buy: boolean, tokens?: string) {
            const oid = clientOid(id, buy ? 'buy' : 'sell');
            const side = buy ? 'buy' : 'sell', symbol = t.kucoinSymbol;
            const prior = await k.getOrderByClientOid(oid);
            const limit = price * (1 + (buy ? 1 : -1) * c.maxSlippageBps / 10000);
            const { tick, lot } = plan;
            const bound = BigInt((buy ? Math.floor : Math.ceil)(limit * 1e10));
            const cap = (buy ? bound : bound + tick - 1n) / tick * tick;
            if (prior !== null && !prior?.id)
                throw Error();
            const effectiveBudgetRaw = toRawUnits(r.usd, 10 + d) * 10000n / BigInt(10000 + plan.takerFeeBps);
            const size = tokens ?? decimal(effectiveBudgetRaw / cap / lot * lot, d);
            if (cap <= 0n || raw(size, d) <= 0n)
                throw Error();
            pending = true;
            record(buy ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid });
            assertLock()
            const orderId = prior?.id ?? (await k.placeOrder({ clientOid: oid, side, symbol, type: 'limit',
            timeInForce: 'IOC', size, price: decimal(cap, 10) })).orderId;
            const fill = await poll(async () => {
                const x = await k.getOrder(orderId);
                return x.isActive === false ? x : undefined;
            });
            if (fill.id !== orderId || !Number.isFinite(Number(fill.dealFunds)) || (buy &&
            Number(fill.dealFunds) + (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0) > r.usd + 1e-6))
                throw Error();
            if (fill.symbol !== symbol || fill.side !== side || raw(fill.dealSize, d) <= 0n || !(Number(fill.dealFunds) > 0) ||
            !Number.isFinite(Number(fill.fee)) || Number(fill.fee) < 0 || ![currency, 'USDT'].includes(fill.feeCurrency))
                throw Error();
            return fill;
        }
        async function swap(input: bigint, recipient:string=owner) {
            await gas(path===2?input:0n)
            const denominator = amount * 10000n;
            const minOutRaw = (quote.coinOutRaw * input * BigInt(10000 - c.maxSlippageBps) + denominator - 1n) / denominator;
            pending = true;
            record('sui_swap_submitted');
            return executeSui({
                kind: 'swap', owner, recipient, completeRoute:input===amount?quote.completeRoute:undefined, coinIn,
            coinOut, amountRaw: input, minOutRaw, funding: 'addressBalance', protocols: quote.protocols, poolId: quote.poolId
            }, adapter!, true);
        }
        const balance=deps.balance??readBalance
        const gas=async(spend=0n)=>assertGasReserve(await balance(owner,SUI_TOKEN.coinType),spend+SUI_GAS_BUFFER_MIST,policy.reserve)
        async function move(x:Parameters<typeof k.innerTransfer>[0]){
            const available=async()=>raw((await k.getAccounts(x.currency)).find(a=>a.currency===x.currency&&a.type===x.to)?.available??'0',18)
            const required=await available()+raw(x.amount,18)
            assertLock()
            await k.innerTransfer(x)
            for(let i=0;i<4;i++){
                if(await available()>=required)return
                await delay(Math.min(interval,500))
            }
            throw Error('inner_transfer_not_credited')
        }
        async function credit(currency:string,recipient:string,digest:string,output:bigint,decimals:number){
            const deposit=await poll(async()=> (await k.listDeposits(currency,start)).items.find(x=>x.currency===currency&&
                (x.walletTxId===digest||x.walletTxId?.startsWith(digest+':'))&&
                normalizeSuiHexAddress(x.address)===recipient&&x.status==='SUCCESS'))
            if(raw(deposit.amount,decimals)!==output)throw Error('deposit_amount_mismatch')
            return deposit
        }
        async function snapshot(){
            const total=async(sym:string)=>(await k.getAccounts(sym)).filter(a=>a.currency===sym&&['main',
            'trade'].includes(a.type)).reduce((n,a)=>n+raw(a.balance??a.available,18),0n)
            return {...(path===1&&atomicDepositPtb?{kucoinSui:await total('SUI')}:{}),usdt:await total('USDT'),
            token:await total(currency),sui:await balance(owner,SUI_TOKEN.coinType),target:await balance(owner,t.coinType)}
        }
        let before:Awaited<ReturnType<typeof snapshot>>
        const serialize=(x:typeof before)=>Object.fromEntries(Object.entries(x).map(([key,value])=>[key,String(value)]))
        const value=(x:typeof before)=>Number(x.usdt)/1e18+Number(x.sui)*mid/1e9+Number(x.kucoinSui??0n)/1e18*mid
        function account(status:'confirmed'|'failed',txHash:string,balanceBefore:number,balanceAfter:number,gasPaid=0){
            new Ledger({filePath:file+'.accounting.json'}).record({walletId:'sui-test-01',strategyId:'kucoin-sui-arb',
                chain:'sui',baseAsset:'USDT',txHash,balanceBefore,balanceAfter,gasPaid,gasIncludedInBalances:true,status,dryRun:false})
        }
        let loss=-r.usd
        async function settle(reference:string,gasPaid:bigint,usdtDelta:number,suiDelta:bigint){
            const after=await snapshot()
            // Shared balances include the other path during overlapping trades.
            const overlap=inFlight(history).length>0||loadRecords(file).slice(history.length).some(r=>!r.dryRun&&r.path!==path)
            const pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
                Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
            if(Number.isFinite(pnl))loss=Math.min(loss,pnl)
            if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error()
            account('confirmed',reference,value(before),overlap?value(before)+pnl:value(after),Number(gasPaid)*mid/1e9)
            return record('settled',{before:serialize(before),after:serialize(after),reference,realizedUsd:pnl,realizedBps:pnl/r.usd*10000})
        }
        try {
            before=await snapshot()
            await gas(path===2&&!transferredInput?amount:0n)
            if (path === 1) {
                let suiRecipient=owner
                if(atomicDepositPtb){
                    const dest=(await k.getDepositAddress('SUI','sui')).find(x=>x.currency==='SUI'&&x.chain?.toLowerCase()==='sui'&&!x.memo)
                    suiRecipient=assertValidLiveDepositAddress(dest?.address??'',owner)
                }
                const accounts = await k.getAccounts('USDT');
                const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 12);
                const deficit = toRawUnits(r.usd, 12) - available('trade');
                if (deficit > 0n) {
                    if (available('main') < deficit)
                        return record('aborted', { reason: 'insufficient_kucoin_usdt' });
                    pending = true;
                    record('kucoin_transfer_pending');
                    await move({
                        clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 12)
                    });
                }
                const fill = await order(true);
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
            const destination = (await k.getDepositAddress(currency, 'sui')).find(x => x.chain?.toLowerCase() === 'sui' &&
            x.currency === currency && (x.memo == null || x.memo === ''));
            const recipient = assertValidLiveDepositAddress(destination?.address ?? '', owner)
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
            const fill = await order(false, deposit.amount);
            if (raw(fill.dealSize, d) !== result.output || fill.feeCurrency !== 'USDT')
                throw Error();
            return await settle(transfer.digest!,result.gas+transfer.gas,Number(fill.dealFunds)-Number(fill.fee),-amount)
        }
        catch(error) {
            const message=redactErrorMessage(error)
            const reason=['invalid_deposit_address','insufficient_sui_gas_reserve','inner_transfer_not_credited'].includes(message)?message:'execution_failed'
            if(!pending&&reason!=='execution_failed')return record('aborted',{reason})
            const failure=record('manual_reconcile_required',{reason,realizedUsd:loss,realizedBps:loss/r.usd*10000})
            account('failed',id,r.usd,r.usd+loss)
            return failure
        }
    }
    finally {
        clearInterval(pulse)
        if (statSync(lock, { throwIfNoEntry: false })?.ino === acquired.ino)
            rmdirSync(lock);
    }
}
const safeRun = withRedactedErrors(run);
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => safeRun(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => safeRun(2, { ...r }, deps) as Promise<Path2Result>;
