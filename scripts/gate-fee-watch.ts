// Run from repo root: node scripts/gate-fee-watch.ts CETUS,DEEP,CHIRP 50
// Use a dedicated read-only wallet key in GATE_FEE_KEY and GATE_FEE_SECRET.
import { parseArgs } from 'node:util'
import { spawnSync } from 'node:child_process'
import { gateApi, gateMarkets, type GateCall } from '../src/cex/gateApi.ts'
import { isDecimal } from '../src/execution/kucoin-sui/amounts.ts'

export async function snapshot(call:GateCall,symbols:string[],skipped?:string[]) {
    const rows=await call<{currency:string}[]>('/wallet/withdraw_status',{},true)
    const read:GateCall=async <T>(path:string,query?:Record<string,string>,auth?:boolean,body?:object)=>{
        if(!body && auth && path==='/wallet/withdraw_status') {
            const matches=rows.filter(row=>row.currency===query?.currency)
            if(matches.length!==1) throw Error('gate_fee_missing')
            return matches as T
        }
        if(body || auth || path!=='/wallet/currency_chains') throw Error('unexpected_gate_request')
        return call<T>(path,query)
    }
    const {network}=gateMarkets(read,true)
    const fees:Record<string,string>={}
    for(const symbol of new Set(['SUI',...symbols])) {
        try {
            const status=await network(symbol)
            const value=status?.withdrawalMinFee
            if(!status?.isWithdrawEnabled || !isDecimal(value) || !Number.isFinite(Number(value)) || Number(value)<=0)
                throw Error('unsupported_fee')
            fees[symbol]=value
        } catch {
            if(skipped && symbol!=='SUI') { skipped.push(symbol); continue }
            throw Error('gate_fee_unverified_'+symbol)
        }
    }
    return fees
}
export function childEnv(source:NodeJS.ProcessEnv,fees:Record<string,string>) {
    const env={...source}
    for(const key of Object.keys(env)) if(/^GATE_(FEE_|API_|ESTIMATED_FEE_)/i.test(key)) delete env[key]
    for(const [symbol,value] of Object.entries(fees)) env['GATE_ESTIMATED_FEE_'+symbol]=value
    return env
}
const str={type:'string'} as const
const flag={type:'boolean'} as const
export function feeArgs(argv:string[]) {
    const args=argv.filter(a=>a!=='--gate-fees')
    const {values:v}=parseArgs({args,options:{
        venue:str,'dry-run':flag,usd:str,symbols:str,paths:str,'interval-sec':str,concurrency:str,
        'min-edge-bps':str,'max-ticks':str,'atomic-deposit-ptb':flag,'cooldown-sec':str
    },tokens:true})
    const list=v.symbols??'ALL'
    if(!v['dry-run'] || !['gate','all'].includes(v.venue??'') || !args.includes('--venue='+v.venue)
        || !/^[A-Z0-9]+(,[A-Z0-9]+)*$/.test(list) || args.some(a=>a==='--')
        || args.filter(a=>a.startsWith('--venue')).length!==1 || args.filter(a=>a.startsWith('--max-ticks')).length>1
        || !/^([1-9]|10)$/.test(v['max-ticks']??'10')) throw Error('invalid_gate_fee_scan')
    if(!v['max-ticks']) args.push('--max-ticks','10')
    return {list,args}
}
export async function feeWatch(argv:string[]) {
    const {list,args}=feeArgs(argv)
    return run(list,args)
}
async function main() {
    const [list='CETUS,DEEP,CHIRP',usd='50',...extra]=process.argv.slice(2)
    const symbols=list.split(',')
    if(extra.length || symbols.some(s=>!/^[A-Z0-9]+$/.test(s) || s==='ALL') || !isDecimal(usd) || !Number.isFinite(+usd) || +usd<5)
        throw Error('usage: node scripts/gate-fee-watch.ts CETUS,DEEP,CHIRP 50')
    return run(list,['--venue=all','--dry-run','--usd',usd,'--symbols',list,
        '--paths','1,2','--interval-sec','5','--concurrency','6','--min-edge-bps','50','--max-ticks','10','--atomic-deposit-ptb'])
}
async function run(list:string,args:string[]) {
    const {GATE_FEE_KEY:apiKey,GATE_FEE_SECRET:apiSecret}=process.env
    if(!apiKey?.trim() || !apiSecret?.trim()) throw Error('missing GATE_FEE_KEY or GATE_FEE_SECRET')
    const symbols=list==='ALL' ? (await (await import('../src/cex/gate.ts')).discoverGate({includeSuspended:false})
        .catch(()=>{throw Error('gate_discovery_failed')})).map(t=>t.symbol) : list.split(',')
    if(!symbols.length) throw Error('gate_no_active_symbols')
    const skipped:string[]=[]
    const call=gateApi(true,undefined,{credentials:{apiKey,apiSecret}})
    const fees=await snapshot(call,symbols,skipped).catch((e:unknown)=>{
        if(e instanceof Error && /^gate_fee_unverified_[A-Z0-9]+$/.test(e.message)) throw e
        throw Error('gate_fee_read_failed')
    })
    console.log(JSON.stringify({event:'gate_fee_snapshot',source:'wallet/withdraw_status',timestamp:Date.now(),fees,skipped}))
    if(Object.keys(fees).length===1) throw Error('gate_no_verified_token_fees')
    const result=spawnSync(process.execPath,['scripts/watch.ts',...args],
        {env:childEnv(process.env,fees),stdio:'inherit'})
    process.exitCode=result.status??1
}
if(import.meta.main) main().catch((e:Error)=>{console.error(e.message);process.exitCode=1})
