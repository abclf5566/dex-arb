import { withSuiReplenishMarket } from './suiLoopFixture.ts'
import {dryPaths} from './dryPaths.ts'
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as exec from '../src/execution/kucoin-sui/index.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts';
const defaults = exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG;
const request = { symbol: 'NAVX', usd: 20, dryRun: false, tradeId: 'test' };
const target = KUCOIN_SUI_TARGETS[0];
const chain = {
    chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
};
const publicClients = {
    fetchKucoinCurrencySui: async () => chain,
    fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
    fetchKucoinMidPrice: async () => 2,
    fetchKucoinOrderbook: async () => ({ asks: [[.01, 1000], [.010243, 100000]], bids: [[.0099, 100000]] }),
    fetchAftermathQuote: async (input: string) => ({ coinOutRaw: input === SUI_TOKEN.coinType ? 2200000000000n : 10360900000n, protocols: ['Cetus'] })
};
import {computeDynamicSlippage as compute, formatExecutionDiagnostics, parseExecutionDiagnostics}
    from '../src/execution/kucoin-sui/dynamicSlippage.ts'

test('budget and outward tick rounding',()=>{
    for(const [edge,b,k,d] of [[50,35,17,18],[347,242,121,121],[1000,300,150,150]]){
        const p=compute(1,1,120,edge,1n)
        assert.deepEqual([p.extraBudgetBps,p.kucoinExtraBps,p.dexSlippageBps],[b,k,d])
    }
    for(const path of [1,2] as const) for(const edge of [10,50,150,347,1000]) for(const slip of [0,50,120,900]){
        const p=compute(path,.01,slip,edge,7000n)
        const sum=p.kucoinExtraBps+p.dexSlippageBps
        assert.ok(sum<edge && sum<=300 && Math.max(p.kucoinExtraBps,p.dexSlippageBps)<=150)
        const s=path===1?1:-1
        const target=.01*(1+s*slip/10000)*(1+s*p.kucoinExtraBps/10000)
        assert.ok(s*(p.kucoinLimitPrice-target)>=-1e-15)
        assert.equal(Math.round(p.kucoinLimitPrice*1e10)%7000,0)
    }
})
test('closed-loop floor preserves larger budgets and respects both hard caps', () => {
    for (const path of [1, 2] as const) {
        const computeWithFloor = (edge: number, floor?: number) => compute(path, 1, 0, edge, 1n, floor)
        const normal = computeWithFloor(-25)
        assert.deepEqual(normal, computeWithFloor(-25, 0))
        assert.deepEqual([normal.kucoinExtraBps, normal.dexSlippageBps, normal.extraBudgetBps], [0, 0, 0])
        assert.deepEqual(computeWithFloor(347, 50), computeWithFloor(347))
        for (const [floor, leg] of [[50, 50], [200, 150]]) {
            const plan = computeWithFloor(-25, floor)
            assert.deepEqual([plan.kucoinExtraBps, plan.dexSlippageBps, plan.extraBudgetBps], [leg, leg, leg * 2])
        }
    }
})

test('negative edge stays negative with loss opt-in and is rejected by normal verification', async () => {
    const api = withSuiReplenishMarket({ ...publicClients, fetchAftermathQuote: async () => ({ coinOutRaw: 1_900_000_000_000n, protocols: ['Cetus'] }) })
    const config = { ...defaults, maxSlippageBps: 200 }
    await assert.rejects(exec.verify(2, request, config, [], api), /edge_or_slippage edgeBps=-/)
    const plan = await exec.verify(2, request, config, [], api, true)
    assert.ok(plan.edge < 0)
    assert.deepEqual([plan.kucoinExtraBps, plan.dexSlippageBps, plan.extraBudgetBps], [150, 150, 300])
})

const verify=()=>exec.verify(1,request,defaults,[],publicClients)
const vwap=20/(1000+10/.010243)
test('verify uses net edge and retains diagnostics through redaction',async()=>{
    const p=await verify()
    assert.equal(Math.round(p.edge),347)
    assert.equal(Math.round(p.slippageBps),120)
    assert.equal(p.kucoinExtraBps,121)
    assert.ok(p.kucoinLimitPrice>=vwap*1.0121)
    await assert.rejects(exec.verify(1,request,{...defaults,minEdgeBps:400},[],publicClients),
        /^Error: edge_or_slippage edgeBps=.* slippageBps=.* effectiveSlippageBps=/)
    await assert.rejects(exec.verify(1,request,defaults,[],{...publicClients,
        fetchKucoinOrderbook:async()=>({asks:[[.01,1],[.012,10000]],bids:[[.009,10000]]})}),/edge_or_slippage/)
})
test('live mocks observe IOC and DEX bounds',async()=>{
    const p=await verify()
    let price=0, reads=0, moved=false
    const swaps:exec.Swap[]=[]
    const ledgerPath=mkdtempSync(tmpdir()+'/dynamic-')+'/test.jsonl'
    await exec.executePath1(request,{
        testPolicy:{...exec.loadPolicy(dryPaths()),enabled:true},
        config:{ledgerPath,liveTradingEnabled:true}, intervalMs:0, timeoutMs:500, publicClients,
        balance:async (_,type)=>type===SUI_TOKEN.coinType?100000000000n:10n**22n+(++reads>2?1890540999999n:0n),
        sui:{
            build:async x=>{swaps.push(x);throw Error('stop after capture')},
            simulateTransaction:async()=>{throw Error()},signAndExecute:async()=>{throw Error()}
        },
        kucoin:{
            getAccounts:async currency=>currency==='NAVX'?[{type:'main',currency,available:moved?'2200':'0'}]:[{type:'trade',currency:'USDT',available:'25'}],
            innerTransfer:async()=>{moved=true;return {orderId:'transfer'}},
            getOrderByClientOid:async()=>null,
            placeOrder:async x=>{price=Number(x.price);return {orderId:'order'}},
            getOrder:async()=>({id:'order',isActive:false,symbol:target.kucoinSymbol,side:'buy',
                dealSize:'1950',dealFunds:'19.9',fee:'0.02',feeCurrency:'USDT'}),
            submitWithdrawal:async()=>({withdrawalId:'withdraw'}),
            listWithdrawals:async()=>({items:[]}),getDepositAddress:async()=>[],listDeposits:async()=>({items:[]})
        }
    })
    assert.equal(price,p.kucoinLimitPrice)
    assert.ok(price>=vwap*(1+p.kucoinExtraBps/10000))
    assert.ok(swaps.length)
    // HF12: the Path 1 unwind keeps the DEX buffer below the fresh quote taken for the actual receipt.
    assert.equal(swaps[0].minOutRaw,p.quote.coinOutRaw*BigInt(10000-p.dexSlippageBps)/10000n)
})
test('watch reports rejection context',async()=>{
    const logs:string[]=[]
    const d={edgeBps:34,slippageBps:120,effectiveSlippageBps:132.25}
    assert.equal(parseExecutionDiagnostics(formatExecutionDiagnostics({...d,edgeBps:NaN})).edgeBps,null)
    await exec.runWatchLoop({ledgerPath:mkdtempSync(tmpdir()+'/watch-')+'/ledger',maxTicks:1,paths:[1],usd:20,
        minEdgeBps:50,maxSlippageBps:50,live:false,confirmOverLimit:false,disableCircuitBreaker:false},{
        discoverTargets:async()=>[target],publicClients,loadPolicy:()=>exec.loadPolicy(dryPaths()),
        executePath1:async()=>{throw Error('edge_or_slippage'+formatExecutionDiagnostics(d))},log:s=>logs.push(s)
    })
    const row=logs.map(s=>JSON.parse(s)).find(x=>x.event==='execution_error')
    assert.equal(row.symbol,'NAVX')
    assert.equal(row.path,1)
    assert.deepEqual([row.edgeBps,row.slippageBps,row.effectiveSlippageBps],Object.values(d))
})
