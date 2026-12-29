import { setTimeout as delay } from 'node:timers/promises'
import type { WatchDeps } from './watchTypes.ts'

export function watchSleep(d:WatchDeps,signal:AbortSignal){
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
    return sleep
}

export function tickDeadline(signal:AbortSignal,tickTimeoutMs:number){
    const timeout=new AbortController()
    const abort=AbortSignal.any([signal,timeout.signal])
    const deadline=setTimeout(()=>timeout.abort(Error('tick_timeout')),tickTimeoutMs)
    const expired=new Promise<never>((_,reject)=>abort.addEventListener('abort',()=>reject(abort.reason),{once:true}))
    expired.catch(() => {})
    const bounded=<T>(p:Promise<T>)=>Promise.race([p,expired])
    return {timeout,abort,deadline,bounded}
}
