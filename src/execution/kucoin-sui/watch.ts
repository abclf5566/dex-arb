import {valid,validate,discoverKucoinSuiTargets} from './discovery.ts'
export {discoverKucoinSuiTargets}
import * as fs from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, normalizeSuiCoinType, SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { evaluatePath1, evaluatePath2, prepareBuy, validateTokenGate } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { verifyTokenIdentity } from '../../rules/ironRules.ts'
import { executePath1, executePath2 } from './engine.ts'
import { createSuiAdapter } from './suiSwapAdapter.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, loadPolicy } from './riskGuard.ts'
import { inFlight, loadRecords, riskStats } from './ledger.ts'
import { redactErrorMessage, withRedactedErrors } from './kucoinPrivateClient.ts'
import type { ResolvedSuiTarget as Target } from './types.ts'

type Symbols = 'ALL' | string[]
type Path = 1 | 2
export interface WatchOptions {
    atomicDepositPtb?: boolean
    intervalSec?: number
    cooldownSec?: number
    refreshTokensMin?: number
    maxTicks?: number
    paths?: Path[]
    symbols?: Symbols
    usd: number
    minEdgeBps: number
    maxSlippageBps: number
    live: boolean
    confirmOverLimit: boolean
    disableCircuitBreaker: boolean
    ledgerPath: string
}
export interface WatchDeps {
    discoverTargets?: (symbols: Symbols) => Promise<Target[]>
    publicClients?: Partial<typeof clients>
    loadPolicy?: typeof loadPolicy
    executePath1?: typeof executePath1
    executePath2?: typeof executePath2
    createSuiAdapter?: typeof createSuiAdapter
    sleep?: (ms:number, signal:AbortSignal) => Promise<void>
    log?: (line:string) => void
    now?: () => number
    registerSignals?: (stop:()=>void) => void | (()=>void)
}
function acquire(file:string){
    fs.mkdirSync(dirname(file),{recursive:true})
    const create=()=>fs.writeFileSync(file,JSON.stringify({pid:process.pid,startedAt:Date.now()}),{flag:'wx'})
    const busy=()=>Error('watch_daemon_already_running')
    try { create() } catch(error){
        if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
        const old=fs.statSync(file)
        let pid:number|undefined
        try { pid=JSON.parse(fs.readFileSync(file,'utf8')).pid } catch { /* incomplete lock */ }
        if(pid && Number.isSafeInteger(pid)&&pid>0){
            try { process.kill(pid,0) } catch(e){
                if((e as NodeJS.ErrnoException).code!=='ESRCH') throw busy()
                pid=undefined
            }
            if(pid) throw busy()
        } else if(Date.now()-old.mtimeMs<60000) throw busy()
        if(fs.statSync(file).ino!==old.ino) throw busy()
        fs.unlinkSync(file)
        create()
    }
    const inode=fs.statSync(file).ino
    const owned=()=>fs.statSync(file,{throwIfNoEntry:false})?.ino===inode
    function pulse(){
        if(!owned()) throw Error('lock_lost')
        const time=new Date()
        fs.utimesSync(file,time,time)
    }
    return {pulse,release(){if(owned()) fs.unlinkSync(file)}}
}
type Candidate={target:Target;path:Path;edge:number}
async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,signal:AbortSignal){
    const suiPriceUsd=await api.fetchKucoinMidPrice('SUI-USDT')
    let best:Candidate|undefined, winner:Candidate|undefined, skippedNoRoute=0
    for(const target of targets){
        if(signal.aborted) break
        const {symbol,coinType,decimals,kucoinSymbol}=target
        const [chain,info,book]=await Promise.all([api.fetchKucoinCurrencySui(symbol),api.fetchKucoinSymbol(kucoinSymbol),api.fetchKucoinOrderbook(kucoinSymbol)])
        const gate=validateTokenGate(target,chain,info)
        if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
        const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,...book,
            withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
        for(const path of paths){
            if(signal.aborted) break
            let edge:number, executable=true
            if(path===1){
                const buy=prepareBuy(input)
                if(buy.status!=='ok'||buy.netTokenToDex<input.withdrawalMinSize) continue
                const quote=await api.fetchAftermathQuote(coinType,SUI_TOKEN.coinType,toRawUnits(buy.netTokenToDex,decimals)).catch(()=>null)
                if(!quote||quote.coinOutRaw<=0n||!quote.protocols.length){ skippedNoRoute++; continue }
                const result=evaluatePath1({...input,dexSuiOut:Number(quote.coinOutRaw)/1e9})
                if(result.status!=='ok') continue
                edge=result.netProfitBpsRoundTripUsdt
                executable=result.executable
            } else {
                const quote=await api.fetchAftermathQuote(SUI_TOKEN.coinType,coinType,toRawUnits(usd/suiPriceUsd,9)).catch(()=>null)
                if(!quote||quote.coinOutRaw<=0n||!quote.protocols.length){ skippedNoRoute++; continue }
                const result=evaluatePath2({...input,tokenOutDex:Number(quote.coinOutRaw)/10**decimals})
                if(result.status!=='ok') continue
                edge=result.netProfitBpsRaw
            }
            if(!Number.isFinite(edge)) continue
            if(!best||edge>best.edge) best={target,path,edge}
            if(executable&&edge>=threshold&&(!winner||edge>winner.edge)) winner={target,path,edge}
        }
    }
    return {winner,best,skippedNoRoute}
}
function signals(stop:()=>void){
    process.on('SIGINT',stop).on('SIGTERM',stop)
    return ()=>{process.off('SIGINT',stop).off('SIGTERM',stop)}
}
export const runWatchLoop=withRedactedErrors(async function watch(o:WatchOptions,d:WatchDeps={}){
    const {intervalSec=10,cooldownSec=30,refreshTokensMin=20,paths=[1,2],symbols='ALL',
        usd,minEdgeBps,maxSlippageBps,live,ledgerPath,maxTicks,disableCircuitBreaker}=o
    if(!Number.isFinite(intervalSec)||intervalSec<5) throw Error('invalid_interval')
    if(!Number.isFinite(cooldownSec)||cooldownSec<0) throw Error('invalid_cooldown')
    if(!Number.isFinite(refreshTokensMin)||refreshTokensMin<=0) throw Error('invalid_refresh_interval')
    if(!Array.isArray(paths)||!paths.length||!paths.every(x=>x===1||x===2)) throw Error('invalid_paths')
    validate(symbols)
    if(!Number.isFinite(usd)||usd<=0||usd>100||maxTicks!==undefined&&(!Number.isSafeInteger(maxTicks)||maxTicks<1)) throw Error('invalid_arguments')
    if(live&&ledgerPath!==defaults.ledgerPath) throw Error('live_ledger_override_forbidden')
    const config={...defaults,atomicDepositPtb:o.atomicDepositPtb===true,liveTradingEnabled:live,minEdgeBps,maxSlippageBps,ledgerPath,disableCircuitBreaker}
    const now=d.now??Date.now
    const log=(event:string,data:object)=>(d.log??console.log)(JSON.stringify({timestamp:now(),event,...data}))
    const controller=new AbortController()
    const {signal}=controller
    const stop=()=>controller.abort()
    async function sleep(seconds:number){
        if(signal.aborted) return
        try {
            if(!d.sleep) return await delay(seconds*1000,undefined,{signal})
            let wake!:()=>void
            const interrupted=new Promise<void>(resolve=>{wake=resolve})
            signal.addEventListener('abort',wake,{once:true})
            try { await Promise.race([interrupted,d.sleep(seconds*1000,signal)]) }
            finally { signal.removeEventListener('abort',wake) }
        } catch(e){ if(!signal.aborted) throw e }
    }
    const decimalsCache=new Map<string,number>()
    const discover=d.discoverTargets??(()=>discoverKucoinSuiTargets({symbols,decimalsCache}))
    let targets:Target[]|undefined,lastRefresh=0,ticks=0,trades=0,errors=0
    const halt=(reason:string)=>({state:'halted',reason,exitCode:2,ticks,trades})
    const lock=acquire(ledgerPath+'.watch.lock')
    let unregister:void|(()=>void)=undefined
    const timer=setInterval(()=>{try{lock.pulse()}catch{stop()}},10000)
    try {
        unregister=(d.registerSignals??signals)(stop)
        while(!signal.aborted&&ticks<(maxTicks??Infinity)){
            lock.pulse()
            try {
                const rows=loadRecords(ledgerPath)
                if(inFlight(rows).length)return halt('manual_reconcile_required')
                if(disableCircuitBreaker!==true){
                    const stats=riskStats(rows,now())
                    if(stats.dailyPnl<=-defaults.maxDailyLossUsd||stats.failures>=defaults.maxConsecutiveFailures) return halt('breaker')
                }
            } catch(e){ return halt(redactErrorMessage(e)) }
            ticks++
            let report
            try {
                if(!targets||now()-lastRefresh>=refreshTokensMin*60000){
                    const next=(await discover(symbols)).filter(t=>valid(t.symbol)&&(symbols==='ALL'||symbols.includes(t.symbol)))
                    const previous=(targets??[]).map(t=>t.symbol), current=next.map(t=>t.symbol)
                    targets=next
                    lastRefresh=now()
                    log('tokens_refreshed',{count:current.length,added:current.filter(s=>!previous.includes(s)),removed:previous.filter(s=>!current.includes(s))})
                }
                if(signal.aborted) break
                report=await scan(targets,paths,usd,minEdgeBps,{...clients,...d.publicClients},signal)
                errors=0
            } catch(e){
                const backoffSec=Math.min(intervalSec*2**(++errors),60)
                log('watch_error',{backoffSec,error:redactErrorMessage(e)})
                await sleep(backoffSec)
                continue
            }
            if(signal.aborted) break
            const {best,winner,skippedNoRoute}=report
            log('watch_tick',{tick:ticks,scanned:targets.length,bestSymbol:best?.target.symbol??null,bestPath:best?.path??null,bestEdgeBps:best?.edge??null,skippedNoRoute})
            if(!winner){
                await sleep(intervalSec)
                continue
            }
            lock.pulse()
            const {target,path}=winner
            const execute=path===1?d.executePath1??executePath1:d.executePath2??executePath2
            let result
            try {
                result=await execute({atomicDepositPtb:config.atomicDepositPtb,symbol:target.symbol,target,usd,confirmed:o.confirmOverLimit,dryRun:!live},
                    {config,sui:(d.createSuiAdapter??createSuiAdapter)(live),publicClients:d.publicClients})
                trades++
            } catch(e){
                const reason=redactErrorMessage(e)
                if(/manual_reconcile_required|duplicate_or_inflight/.test(reason)||!disableCircuitBreaker&&/breaker/.test(reason)) return halt(reason)
                log('execution_error',{reason})
                await sleep(intervalSec)
                continue
            }
            const {state}=result
            const reason=result.reason===undefined?state:redactErrorMessage(Error(result.reason))
            const failed=state==='failed'||state==='manual_reconcile_required'
            if(state==='manual_reconcile_required'||/manual_reconcile_required|duplicate_or_inflight/.test(reason)||!disableCircuitBreaker&&(failed||/breaker/.test(reason))) return {...halt(reason),lastResult:result.reason===undefined?result:{...result,reason}}
            log(failed?'watch_warning':'watch_trade',{state,reason,path,symbol:target.symbol})
            await sleep(state==='planned'||state==='settled'?cooldownSec:intervalSec)
        }
        return {state:'stopped',exitCode:0,ticks,trades}
    } finally {
        clearInterval(timer)
        try { unregister?.() } finally { lock.release() }
    }
})
