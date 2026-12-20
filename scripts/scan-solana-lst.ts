import { parseArgs } from 'node:util'
import { scanSolanaLstOnce, stringifyScan } from '../src/scanners/solana-lst/scanner.ts'

const {values} = parseArgs({options:{once:{type:'boolean'},sizes:{type:'string'},out:{type:'string'}}})
const result = await scanSolanaLstOnce({sizes:values.sizes?.split(',').map(Number),out:values.out})
console.table(result.rows.map(({target,sizeUsdt,evaluation:e})=>({
  token:target.symbol,sizeUsdt,discountBps:e.discountBps.toFixed(2),
  nativeBps:e.nativeDelayedUnstake.netProfitBps.toFixed(2),
  reversionBps:e.secondaryReversion.netProfitBps.toFixed(2),
  instantBps:e.instantRoundTrip?.netProfitBps.toFixed(2)
})))
console.log(stringifyScan(result))
