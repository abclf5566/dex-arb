import {parseArgs} from 'node:util';
import {runSolanaWatchLoop} from '../src/scanners/solana/watchLoop.ts';

const str = {type:'string'} as const;
const {values} = parseArgs({options:{
  once:{type:'boolean'}, watch:{type:'boolean'}, 'duration-hours':str, 'interval-ms':str,
  'max-slot-delta':str, 'max-verify':str, 'verify-same-slot':str, 'min-tvl-usd':str,
  'max-cycles':str, out:str, summary:str
}});
function numberFlag(key: keyof typeof values, min=0, integer=true) {
  const value = values[key];
  if (value === undefined) return;
  const n = Number(value);
  if (!String(value).trim() || !Number.isFinite(n) || n < min || (integer && !Number.isSafeInteger(n)))
    throw Error('Invalid --'+key);
  return n;
}
const verify = values['verify-same-slot'] ?? 'true';
if (!['true','false'].includes(verify) || (values.once && values.watch)) throw Error('Invalid watch flags');
const controller = new AbortController();
for (const sig of ['SIGINT','SIGTERM']) process.on(sig,()=>controller.abort());
await runSolanaWatchLoop({
  onCycle: summary => console.log(JSON.stringify(summary)),
  signal:controller.signal, once:values.once ?? !values.watch, durationHours:numberFlag('duration-hours',Number.MIN_VALUE,false),
  intervalMs:numberFlag('interval-ms'), maxSlotDelta:numberFlag('max-slot-delta'),
  maxVerify:numberFlag('max-verify'), verifySameSlot:verify==='true',
  minTvlUsd:numberFlag('min-tvl-usd',0,false), maxCycles:numberFlag('max-cycles',1),
  outPath:values.out, summaryPath:values.summary
});
