import { floorCents } from './dynamicSizing.ts'

export interface Estimate {
    usd: number
    profit: number
    edge: number
    input: bigint
    output: bigint
}
export interface Curve {
    asset: string
    decimals: number
    venue: string
    path: 1|2
    nativeCapacity?: bigint
    available: number
    price: (usd:number, output?:bigint) => Promise<Estimate|undefined>
    swap: (input:bigint) => Promise<bigint>
}
export type Leg = Estimate & { venue: string }
export type Choice = { asset:string; path:1|2; usd:number; profit:number; edge:number; legs:Leg[] }
function choice(c:Curve, legs:Leg[]):Choice {
    const profit=legs.reduce((s,l)=>s+l.profit,0), usd=legs.reduce((s,l)=>s+l.usd,0)
    return {asset:c.asset,path:c.path,usd,profit,edge:profit/ usd * 10000,legs}
}
// A scanner can seed the ladder with its existing winner. Never quote the base twice.
export async function ladder(base:number, evaluate:(usd:number)=>Promise<Choice|undefined>, seed?:Choice) {
    const trials:Choice[]=[]
    for (const amount of base===100 ? [100,300,500] : [base]) {
        const result=amount===base && seed ? seed : await evaluate(amount)
        if (!result || !Number.isFinite(result.profit)) break
        const previous=trials.at(-1)
        trials.push(result)
        if (result.profit<=0 || result.usd<amount || previous && result.profit<previous.profit) break
    }
    return trials
}
export async function single(c:Curve, amount:number) {
    if (amount>100 && c.available<amount) return
    const available=floorCents(Math.min(c.available, amount))
    if (!(available>0)) return
    const leg=await c.price(available)
    if (leg) return choice(c,[{...leg,venue:c.venue}])
}

// A combined quote bounds the second swap's incremental output. Execution always obtains a fresh second quote.
export async function split(a:Curve,b:Curve,total:number,fraction:number) {
    if (a.path!==2 || b.path!==2 || a.venue===b.venue || a.asset!==b.asset || a.decimals!==b.decimals) return
    const left=floorCents(total*fraction),right=floorCents(total-left)
    if (left<=0 || right<=0 || left>a.available || right>b.available) return
    const [first,second]=await Promise.all([a.price(left),b.price(right)])
    if (!first || !second) return
    if ([a,b].some(c=>c.nativeCapacity!==undefined && c.nativeCapacity < first.input + second.input)) return
    const other=await a.swap(first.input+second.input)-first.output
    if (other<=0n) return
    const adjusted=other<second.output ? await b.price(right,other) : second
    if (!adjusted) return
    return choice(a,[{...first,venue:a.venue},{...adjusted,venue:b.venue}])
}
export function rank(trials:Choice[], threshold:number) {
    return trials.filter(x=>x.profit>0 && x.legs.every(l=>l.profit>0 && l.edge>=threshold))
        .sort((a,b)=>b.profit-a.profit || a.usd-b.usd)
}
export function summary(x:Choice) {
    return {asset:x.asset,path:x.path,usd:x.usd,netUsd:x.profit,edgeBps:x.edge,
        legs:x.legs.map(l=>({venue:l.venue,usd:l.usd,netUsd:l.profit}))}
}

export async function splitTrials(routes:Curve[],base:number,signal:AbortSignal) {
    const trials:Choice[]=[]
    // Group compatible routes first. Preserve both execution orders and the original tie order.
    const groups = new Map<string, Curve[]>()
    const candidates = routes.filter(c => c.path === 2 && c.available > 0)
    const key = (c: Curve) => c.asset + ':' + c.decimals
    for (const c of candidates) {
        const group = groups.get(key(c))
        if (group) group.push(c)
        else groups.set(key(c), [c])
    }
    const pairs = candidates.flatMap(a => groups.get(key(a))!.filter(b => b.venue !== a.venue).map(b => [a, b]))
    let next=0
    async function worker(){
      while(next<pairs.length) {
        const [a,b]=pairs[next++]
        for (const fraction of [0.25,0.5,0.75]) {
            if(signal.aborted) return
            trials.push(...await ladder(base,async usd=>signal.aborted ? undefined : split(a,b,usd,fraction).catch(()=>undefined)))
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(4,pairs.length)},worker))
    return trials
}
