// The watch process passes dedicated credentials to this worker for fee and network metadata queries only.
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads'
import { cachedRead, feeTTL, type TradeRate, type FeeSource, type CurrencyNetwork } from './feeManager.ts'
import type { NetworkStatus } from './baseExchange.ts'
import type { Credentials } from './ccxtFactory.ts'
import { policyFor, supportedVenue, venueIds, type Venue } from './registry.ts'

type Query={id:number;venue:Venue;kind:keyof FeeSource;symbol:string;single?:boolean}
type Reply=TradeRate | CurrencyNetwork[] | NetworkStatus | null | {fee:string;min?:string}
export function feeService(sources: Partial<Record<Venue, FeeSource>>) {
    const spot=cachedRead(feeTTL.market,async key=>{
        const tradeExpiresAt=Date.now()+feeTTL.market
        const [venue,symbol]=key.split(':')
        const source=supportedVenue(venue) && sources[venue]
        if (!source) throw Error('trade_fee_disabled')
        return {...await source.trade(symbol),tradeExpiresAt}
    })
    return async(q:Query)=>{
        if (!supportedVenue(q.venue) || typeof q.symbol !== 'string') throw Error('invalid_fee_query')
        if(q.kind==='trade' && /^[A-Z0-9]+-USDT$/.test(q.symbol))return spot(q.venue+':'+q.symbol)
        const source = sources[q.venue]
        if (q.kind === 'currencies' && source?.currencies && q.symbol === '') return source.currencies()
        if (q.kind === 'network' && source?.network && /^[A-Z0-9]+$/.test(q.symbol)) return source.network(q.symbol)
        if(q.kind!=='withdraw'||!source?.withdraw||!/^[A-Z0-9]+$/.test(q.symbol))throw Error('invalid_fee_query')
        return source.withdraw(q.symbol,q.single===true)
    }
}
type Config=Partial<Record<Venue, Credentials>>
if(!isMainThread && workerData?.feeReader===true && parentPort) {
    const config:Config=workerData.config
    // Some providers use this module's client functions. Finish loading the module before awaiting their imports.
    const service = Promise.all(venueIds.map(async id => {
        const create = policyFor(id).feeReader
        return [id, config[id] && create ? await create(config[id]).catch(() => undefined) : undefined] as const
    })).then(entries => feeService(Object.fromEntries(entries)))
    parentPort.on('message',async(q:Query)=>{
        try {parentPort!.postMessage({id:q.id,value:await (await service)(q)})}
        catch {parentPort!.postMessage({id:q.id})}
    })
}
const enabled=new Set<Venue>()
let worker:Worker|undefined,seq=0
const pending=new Map<number,(value?:Reply)=>void>()
export function startFeeReader(venues:string[],proxy?:string) {
    const config:Config={}
    const env:Record<string,string>={}
    for(const venue of venueIds) {
        const policy = policyFor(venue)
        if (!policy.feeReader) continue
        const prefix=venue.toUpperCase()+'_FEE_'
        const apiKey=process.env[prefix+'KEY'],apiSecret=process.env[prefix+'SECRET'],passphrase=process.env[prefix+'PASSPHRASE']
        for(const suffix of ['KEY','SECRET','PASSPHRASE'])delete process.env[prefix+suffix]
        if(!venues.includes(venue)||!(apiKey||apiSecret||passphrase))continue
        if(!apiKey?.trim()||!apiSecret?.trim()||policy.passphrase&&!passphrase?.trim())throw Error(venue+'_fee_credentials_incomplete')
        config[venue]={apiKey,apiSecret,passphrase}
        const name=venue.toUpperCase()+'_PROXY'
        if(proxy||process.env[name])env[name]=proxy||process.env[name]!
    }
    if(!Object.keys(config).length)return
    worker=new Worker(new URL(import.meta.url),{workerData:{feeReader:true,config},env,execArgv:[]})
    for(const v of Object.keys(config))enabled.add(v as Venue)
    worker.on('message',({id,value})=>pending.get(id)?.(value))
    const stop=()=>{worker=undefined;for(const done of pending.values())done()}
    worker.on('error',stop)
    worker.on('exit',stop)
    worker.unref()
}
export function feeReaderEnabled(venue:string){return supportedVenue(venue) && enabled.has(venue)}
function ask(q:Omit<Query,'id'>) {
    return new Promise<Reply>((resolve,reject)=>{
        const id=++seq
        const done=(value?:Reply)=>{
            pending.delete(id)
            clearTimeout(timer)
            if(!pending.size)worker?.unref()
            if(value !== undefined)resolve(value)
            else {
                console.error(JSON.stringify({event:'fee_read_failed',venue:q.venue,kind:q.kind,symbol:q.symbol}))
                reject(Error(q.venue+'_'+q.kind+'_fee_unavailable'))
            }
        }
        const timer=setTimeout(done,15000)
        pending.set(id,done)
        worker?.ref()
        if(!worker)return done()
        worker.postMessage({...q,id})
    })
}
export const accountCurrencies=(venue:Venue)=>ask({venue,kind:'currencies',symbol:''}) as Promise<CurrencyNetwork[]>
export const accountNetwork=(venue:Venue,symbol:string)=>ask({venue,kind:'network',symbol}) as Promise<NetworkStatus | null>
export const accountTrade=(venue:Venue,symbol:string)=>ask({venue,kind:'trade',symbol}) as Promise<TradeRate>
export const accountWithdrawal=(venue:Venue,symbol:string,single:boolean)=>
    ask({venue,kind:'withdraw',symbol,single}) as Promise<{fee:string;min?:string}>
