import { AsyncLocalStorage } from 'node:async_hooks'

export function latencyLogger(write?: (line:string)=>void, capacity=8192, out:NodeJS.WriteStream=process.stdout) {
    const queue = new Map<number,object>()
    let sequence=0, dropped=0, scheduled=false, paused=false
    function schedule() {
        if (scheduled || paused) return
        if (!queue.size) return
        scheduled=true
        process.once('exit',onExit)
        setImmediate(flush)
    }
    function onExit() {
        // Explicit process.exit() skips pending immediates. Best effort only, never wait for drain.
        while (queue.size && !paused) flush(true)
    }
    function flush(exiting=false) {
        process.off('exit',onExit)
        scheduled=false
        const lines:string[]=[]
        if (dropped) {
            lines.push(JSON.stringify({timestamp:Date.now(),event:'latency_dropped',dropped}))
            dropped=0
        }
        for (const [id,row] of queue) {
            queue.delete(id)
            try { lines.push(JSON.stringify(row)) } catch {}
            if (lines.length>=128) break
        }
        try {
            if (write) {
                for (const line of lines) try { write(line) } catch {}
            } else if (lines.length && !out.destroyed) {
                const ignore=()=>{}
                out.once('error',ignore)
                paused=!out.write(lines.join('\n')+'\n',error=>{ if (!error) out.off('error',ignore) })
                if (paused) out.once('drain',()=>{paused=false; schedule()})
            }
        } catch {}
        if (!exiting && queue.size) schedule()
    }
    // Referenced immediates keep the process alive until normal shutdown has drained the queue.
    return (event:string,data:object)=>{
        try {
            if (queue.size>=capacity) {
                queue.delete(queue.keys().next().value!)
                dropped++
            }
            queue.set(sequence++,{timestamp:Date.now(),event,...data})
            schedule()
        } catch {}
    }
}

const stdout=latencyLogger()
const stderr=latencyLogger(undefined,undefined,process.stderr)
const storage=new AsyncLocalStorage<ReturnType<typeof latencyTick> | null>()
let installed:typeof fetch|undefined
export function observeGraphql() {
    if (installed===globalThis.fetch) return
    try {
        const original=globalThis.fetch
        globalThis.fetch=function(this:unknown,...args:Parameters<typeof fetch>) {
            const response=original.apply(this,args)
            try {
                if (!storage.getStore()) return response
                const input=args[0]
                const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
                if (/graphql/i.test(url)) {
                    response.then(r=>countRequest('graphql',r.status),e=>countRequest('graphql',0,e)).catch(()=>{})
                }
            } catch {}
            return response
        }
        installed=globalThis.fetch
    } catch {}
}

export function countRequest(service:'aftermath'|'graphql',status:number,error?:unknown) {
    try {
        const counters=storage.getStore()?.counters
        if (!counters) return
        if (status===429) counters[`${service}429`]++
        else if (status>=500 && status<600) counters[`${service}5xx`]++
        else if (error && /timeout|timed.?out|ETIMEDOUT/i.test(String(error)+' '+String((error as Error).cause)))
            counters[`${service}Timeout`]++
    } catch {}
}

export function latencyTick(corridor:string,venue:string,index:number,sink:false|ReturnType<typeof latencyLogger>=stdout) {
    if (sink) observeGraphql()
    const tickId=corridor+':'+index
    const quotes=new Map<string,number>()
    const counters={aftermath429:0,aftermath5xx:0,aftermathTimeout:0,graphql429:0,graphql5xx:0,graphqlTimeout:0}
    function emit(event:string,data:object) {
        if (sink) try { sink(event,{tickId,venue,corridor,...data}) } catch {}
    }
    const context={
        counters,emit,
        aftermath: { httpCalls: 0, scanWaits: [] as number[] },
        run<T>(fn:()=>T):T { return storage.run(sink?context:null,fn) },
        execQueue(waitMs:number,kind:string) {
            emit('latency_exec_queue',{waitMs,kind})
        },
        selectedBlocked(asset:string,path:number,reason:string) {
            emit('latency_selected_blocked',{asset,path,reason})
        },
        quote(asset:string,symbol:string,path:number,edgeBps:number|null,usd:number) {
            const quotedAt=Date.now()
            quotes.set(asset+':'+path,quotedAt)
            emit('latency_quote',{asset,symbol,path,quotedAt,edgeBps,usd})
        },
        requote(asset:string,path:number,tradeId:string,requoteAt:number,plannedAt:number|null,reason:string|null) {
            emit('latency_requote',{asset,path,tradeId,quotedAt:quotes.get(asset+':'+path)??null,requoteAt,plannedAt,
                result:reason===null?'passed':'blocked',reason})
        }
    }
    return context
}

export const observation=()=>storage.getStore() ?? undefined

export function emitTradeLatency(event:string, {venue,corridor,...data}:{venue:string; corridor:string; [key:string]:unknown}) {
    const tick=storage.getStore()
    if (tick) tick.emit(event,data)
    else if (tick===undefined) stderr(event,{venue,corridor,...data})
}
