import {parseExecutionDiagnostics} from "./dynamicSlippage.ts"
import {valid,validate,discoverKucoinSuiTargets} from './discovery.ts'
export {discoverKucoinSuiTargets}
import * as fs from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { executePath1, executePath2 } from './engine.ts'
import { createSuiAdapter } from './suiSwapAdapter.ts'
import { DIRECT_KUCOIN_PROXY } from './socks5Https.ts'
import { availableSuiSwapMist, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, loadPolicy } from './riskGuard.ts'
import {scan} from './watchScanner.ts'
import {readBalance} from './suiSwapAdapter.ts'
import {createKucoinPrivateClient} from './kucoinPrivateClient.ts'
import { hasManualReconcile,tradeId,inFlight, loadRecords, riskStats } from './ledger.ts'
import { redactErrorMessage, withRedactedErrors } from './kucoinPrivateClient.ts'
import type { ResolvedSuiTarget as Target } from './types.ts'

type Symbols = 'ALL' | string[]
type Path = 1 | 2
export interface WatchOptions {
    kucoinProxyUrl?: string
    concurrency?:number
    tickTimeoutMs?:number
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
    lockPath?:string
    getPoolAvailableUsd?:(path:Path,price:number)=>Promise<number>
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
    const kucoinProxyUrl = o.kucoinProxyUrl ?? defaults.kucoinProxyUrl
    if (kucoinProxyUrl !== defaults.kucoinProxyUrl && kucoinProxyUrl !== DIRECT_KUCOIN_PROXY) throw Error('invalid_proxy')
    const config={...defaults,kucoinProxyUrl,atomicDepositPtb:o.atomicDepositPtb===true,liveTradingEnabled:live,
        minEdgeBps,maxSlippageBps,ledgerPath,disableCircuitBreaker}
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
    const {concurrency=6,tickTimeoutMs=30000}=o
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>12)throw Error('invalid_concurrency')
    if(!Number.isFinite(tickTimeoutMs)||tickTimeoutMs<=0)throw Error('invalid_tick_timeout')
    const cache=new Map() as Parameters<typeof scan>[6]
    const available=d.getPoolAvailableUsd??(async(path:Path,price:number)=>{
        if(!live)return usd
        const policy=(d.loadPolicy??loadPolicy)()
        if(path===2)return Number(availableSuiSwapMist(await readBalance(policy.owner,SUI_TOKEN.coinType),policy.reserve,config.atomicDepositPtb))*price/1e9
        const client=createKucoinPrivateClient({proxyUrl:config.kucoinProxyUrl,whitelistedSuiAddress:policy.owner})
        return (await client.getAccounts('USDT')).filter(a=>a.currency==='USDT'&&['main','trade'].includes(a.type))
            .reduce((n,a)=>n+Number(a.available),0)
    })
    type Slot={active?:Promise<void>;tradeId?:string;symbol?:string;reservedUsd:number;cooldownUntil:number}
    const slots:Slot[]=[1,2].map(()=>({reservedUsd:0,cooldownUntil:0}))
    let haltReason:string|undefined,lastResult:Awaited<ReturnType<typeof executePath1>>|Awaited<ReturnType<typeof executePath2>>|undefined
    function halt(reason:string){haltReason??=reason;stop()}
    function check(){
        const rows=loadRecords(ledgerPath)
        if(hasManualReconcile(rows)||inFlight(rows).some(r=>!slots.some(s=>s.tradeId===r.tradeId)))return halt('manual_reconcile_required')
        if(!disableCircuitBreaker){
            const stats=riskStats(rows,now(),{ignoreActiveInFlight:true})
            if(stats.dailyPnl<=-defaults.maxDailyLossUsd||stats.failures>=defaults.maxConsecutiveFailures)halt('breaker')
        }
    }
    const lock=acquire(d.lockPath??ledgerPath+'.watch.lock')
    let unregister:void|(()=>void)=undefined
    const timer=setInterval(()=>{try{lock.pulse()}catch{halt('lock_lost')}},10000)
    try {
        unregister=(d.registerSignals??signals)(stop)
        while(!signal.aborted&&ticks<(maxTicks??Infinity)){
            const tickStart=now()
            try{lock.pulse();check()}catch(e){halt(redactErrorMessage(e))}
            if(signal.aborted)break
            ticks++
            const timeout=new AbortController()
            const abort=AbortSignal.any([signal,timeout.signal])
            const deadline=setTimeout(()=>timeout.abort(Error('tick_timeout')),tickTimeoutMs)
            const expired=new Promise<never>((_,reject)=>abort.addEventListener('abort',()=>reject(abort.reason),{once:true}))
            expired.catch(() => {})
            const bounded=<T>(p:Promise<T>)=>Promise.race([p,expired])
            let report:Awaited<ReturnType<typeof scan>>|undefined
            let period=intervalSec
            try {
                // While a live trade is in flight and no slot can dispatch, skip KuCoin scanning to leave rate-limit headroom.
            const activeSlots=slots.filter(s=>s.active).length
            const dispatchable=paths.some(p=>!slots[p-1].active&&slots[p-1].cooldownUntil<=now())
            if(targets&&activeSlots>0&&!dispatchable) log('scan_deferred_active_trade',{tick:ticks,activeSlots})
            else {
            if(!targets||now()-lastRefresh>=refreshTokensMin*60000){
                    const next=(await bounded(discover(symbols))).filter(t=>valid(t.symbol)&&(symbols==='ALL'||symbols.includes(t.symbol)))
                    const previous=(targets??[]).map(t=>t.symbol), current=next.map(t=>t.symbol)
                    targets=next
                    cache.clear()
                    lastRefresh=now()
                    log('tokens_refreshed',{count:current.length,added:current.filter(s=>!previous.includes(s)),
            removed:previous.filter(s=>!current.includes(s))})
                }
                const workers=activeSlots>0?Math.min(concurrency,2):concurrency
            report=await bounded(scan(targets,paths,usd,minEdgeBps,{...clients,...d.publicClients},abort,cache,workers,config.atomicDepositPtb))
            }
                errors=0
                const used=new Set<string>()
                for(const {target,path} of Object.values(report?.winnerByPath??{}).sort((a,b)=>b.edge-a.edge)){
                    const slot=slots[path-1],symbol=target.symbol
                    if(abort.aborted||slot.active||slot.cooldownUntil>now()||used.has(symbol)||slots.some(s=>s.symbol===symbol))continue
                    const pool=await bounded(available(path,report!.suiPriceUsd))
                    const size=Math.floor(Math.min(usd,pool-slot.reservedUsd)*100)/100
                    if(!Number.isFinite(pool)||size<Math.min(5,usd)){log('watch_skip_balance',{path,symbol});continue}
                    check()
                    if(abort.aborted)break
                    lock.pulse()
                    const id=tradeId(path,symbol,size,Date.now())
                    used.add(symbol)
                    Object.assign(slot,{tradeId:id,symbol,reservedUsd:size})
                    const execute=path===1?d.executePath1??executePath1:d.executePath2??executePath2
                    slot.active=(async()=>{
                        const request={tradeId:id,atomicDepositPtb:config.atomicDepositPtb,symbol,target,usd:size,confirmed:o.confirmOverLimit,dryRun:!live}
                        const result=await execute(request,{config,sui:(d.createSuiAdapter??createSuiAdapter)(live),publicClients:d.publicClients})
                        trades++
                        const {state}=result
                        const reason=result.reason===undefined?state:redactErrorMessage(Error(result.reason))
                        const failed=state==='failed'||state==='manual_reconcile_required'
                        if(state==='manual_reconcile_required'||/manual_reconcile_required|duplicate_or_inflight/.test(reason)
                            ||!disableCircuitBreaker&&(failed||/breaker/.test(reason))){
                            lastResult=result.reason===undefined?result:{...result,reason}
                            halt(state==='manual_reconcile_required'?state:reason)
                        }
                        slot.cooldownUntil=now()+cooldownSec*1000
                        log(failed?'watch_warning':'watch_trade',{state,reason,path,symbol,...(result.detail !== undefined ? {detail:result.detail} : {})})
                    })().catch(e=>{
                        const reason=redactErrorMessage(e)
                        if(/manual_reconcile_required|duplicate_or_inflight/.test(reason)||!disableCircuitBreaker&&/breaker/.test(reason))halt(reason)
                        log('execution_error',{reason,path,symbol,...parseExecutionDiagnostics(reason)})
                    }).finally(()=>{
                        delete slot.active
                        delete slot.symbol
                        delete slot.tradeId
                        slot.reservedUsd=0
                    })
                }
            } catch(e){
                period=Math.min(intervalSec*2**(++errors),60)
                if(!signal.aborted)log('watch_error',{backoffSec:period,error:redactErrorMessage(e)})
            } finally {
                clearTimeout(deadline)
                timeout.abort()
                const best=report?.best
                log('watch_tick',{tick:ticks,durationMs:now()-tickStart,scanned:report?targets?.length:0,bestSymbol:best?.target.symbol??null,
                    bestPath:best?.path??null,bestEdgeBps:best?.edge??null,skippedNoRoute:report?.skippedNoRoute??0,
                    activeSlots:slots.filter(s=>s.active).length,reservedUsd:slots.reduce((n,s)=>n+s.reservedUsd,0),
                    cacheHits:report?.cacheHits??0,cacheMisses:report?.cacheMisses??0})
            }
            if(ticks<(maxTicks??Infinity))await sleep(Math.max(0,period*1000-(now()-tickStart))/1000)
        }
    } finally {
        await Promise.allSettled(slots.map(s=>s.active))
        clearInterval(timer)
        try { unregister?.() } finally { lock.release() }
    }
    if(haltReason)return {state:'halted',reason:haltReason,exitCode:2,ticks,trades,lastResult}
    return {state:'stopped',exitCode:0,ticks,trades}
})
