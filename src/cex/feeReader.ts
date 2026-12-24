// This worker only accepts fee queries. The watch process retains no dedicated fee credentials.
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads'
import {cachedRead,feeTTL,gateFees,gateTerms,kucoinFees,type TradeRate,type GateTerms} from './feeManager.ts'
import {gateApi,type GateCall} from './gateApi.ts'
type Venue='kucoin'|'gate'
type Query={id:number;venue:Venue;kind:'trade'|'withdraw';symbol:string;single?:boolean}
type Reply=TradeRate|ReturnType<typeof gateTerms>
export function feeService(gate:GateCall|undefined,kucoin:ReturnType<typeof kucoinFees>|undefined) {
    const all=cachedRead(feeTTL.withdraw,async()=>{
        if(!gate)throw Error('gate_fee_disabled')
        const rows=await gate<GateTerms[]>('/wallet/withdraw_status',{},true)
        if(!Array.isArray(rows)||!rows.length)throw Error('gate_fee_missing')
        return rows
    })
    const spot=cachedRead(feeTTL.market,async key=>{
        const tradeExpiresAt=Date.now()+feeTTL.market
        const [venue,symbol]=key.split(':')
        if(venue==='gate' && gate)return {...await gateFees(gate,symbol),tradeExpiresAt}
        if(venue==='kucoin' && kucoin)return {...await kucoin(symbol),tradeExpiresAt}
        throw Error('trade_fee_disabled')
    })
    return async(q:Query)=>{
        if(q.kind==='trade' && /^[A-Z0-9]+-USDT$/.test(q.symbol))return spot(q.venue+':'+q.symbol)
        if(q.kind!=='withdraw'||q.venue!=='gate'||!/^[A-Z0-9]+$/.test(q.symbol))throw Error('invalid_fee_query')
        const rows=(await all('SUI')).filter(r=>r.currency===q.symbol)
        if(rows.length!==1)return {fee:'',min:undefined}
        return gateTerms(rows[0],q.single===true)
    }
}
type Config=Partial<Record<Venue,{apiKey:string;apiSecret:string;passphrase?:string}>>
if(!isMainThread && workerData?.feeReader===true && parentPort) {
    const config:Config=workerData.config
    const read=feeService(config.gate && gateApi(true,undefined,{credentials:config.gate}),
        config.kucoin && kucoinFees({credentials:config.kucoin}))
    parentPort.on('message',async(q:Query)=>{
        try {parentPort!.postMessage({id:q.id,value:await read(q)})}
        catch {parentPort!.postMessage({id:q.id})}
    })
}
const enabled=new Set<Venue>()
let worker:Worker|undefined,seq=0
const pending=new Map<number,(value?:Reply)=>void>()
export function startFeeReader(venues:string[],proxy?:string) {
    const config:Config={}
    const env:Record<string,string>={}
    for(const venue of ['gate','kucoin'] as const) {
        const prefix=venue.toUpperCase()+'_FEE_'
        const apiKey=process.env[prefix+'KEY'],apiSecret=process.env[prefix+'SECRET'],passphrase=process.env[prefix+'PASSPHRASE']
        for(const suffix of ['KEY','SECRET','PASSPHRASE'])delete process.env[prefix+suffix]
        if(!venues.includes(venue)||!(apiKey||apiSecret||passphrase))continue
        if(!apiKey?.trim()||!apiSecret?.trim()||venue==='kucoin'&&!passphrase?.trim())throw Error(venue+'_fee_credentials_incomplete')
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
export function feeReaderEnabled(venue:Venue){return enabled.has(venue)}
function ask(q:Omit<Query,'id'>) {
    return new Promise<Reply>((resolve,reject)=>{
        const id=++seq
        const done=(value?:Reply)=>{
            pending.delete(id)
            clearTimeout(timer)
            if(!pending.size)worker?.unref()
            if(value)resolve(value)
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
export const accountTrade=(venue:Venue,symbol:string)=>ask({venue,kind:'trade',symbol}) as Promise<TradeRate>
export const accountWithdrawal=(symbol:string,single:boolean)=>
    ask({venue:'gate',kind:'withdraw',symbol,single}) as Promise<ReturnType<typeof gateTerms>>
