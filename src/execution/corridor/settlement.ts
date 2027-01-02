import { outcomeRecord } from '../../core/outcome.ts'
import { serializeSnapshot as serialize, type takeSnapshot } from './engineHelpers.ts'

type Snapshot = Awaited<ReturnType<typeof takeSnapshot>>
export function settlementPnl(overlap:boolean,before:Snapshot,after:Snapshot,mid:number,gasPaid:bigint,usdtDelta:number,suiDelta:bigint,
    loopSuiDelta?:bigint){
    let pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
        Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
    // Path 2 closes SUI -> SUI: profit is the confirmed on-chain SUI receipt minus the SUI spent and gas.
    if(loopSuiDelta!==undefined)pnl=Number(loopSuiDelta)*mid/1e9
    return pnl
}

export function settledRecord(path:1|2,usd:number,returnSuiToCex:boolean,before:Snapshot,after:Snapshot,pnl:number,reference:string,
    gasPaid: bigint, known: Record<string, string>, loopSuiDelta?:bigint){
    if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error('settlement_invariant_failed')
    const { soldRaw, suiReceivedRaw, spentSuiMist, receivedRaw, swapDigest, depositTransferDigest } = known
    const knownMovements: Record<string, string> | undefined = path === 1 ? { soldRaw, suiReceivedRaw }
        : swapDigest ? { spentSuiMist, receivedRaw, swapDigest, depositTransferDigest, gasPaidMist: String(gasPaid) } : undefined
    return outcomeRecord({kind:'settled',realizedUsd:pnl,
        fields:{disposition: path === 2 ? 'replenish_native' : returnSuiToCex ? 'return_to_cex' : 'retain_native',
        before:serialize(before),after:serialize(after),reference, knownMovements,
        ...(loopSuiDelta!==undefined?{suiDeltaRaw:String(loopSuiDelta)}:{})}},usd)

}
