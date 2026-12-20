import {appendFile, mkdir, rename, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {safeStringify, redactSensitiveData} from '../../rules/ironRules.ts';
import {scanSolana} from './scanner.ts';
import {verifySolanaCandidates, type VerifyOptions} from './sameSlotVerifier.ts';

export interface WatchOptions extends VerifyOptions {
  onCycle?: (summary: unknown) => void;
  once?: boolean;
  durationHours?: number;
  intervalMs?: number;
  maxCycles?: number;
  minTvlUsd?: number;
  verifySameSlot?: boolean;
  outPath?: string;
  summaryPath?: string;
  scanFn?: typeof scanSolana;
  signal?: AbortSignal;
}
const serialize = (data: unknown) => safeStringify(redactSensitiveData(data)) + '\n';
const best = (prev: number|null, n: number|null) =>
  n !== null && Number.isFinite(n) && (prev === null || n > prev) ? n : prev;

export async function runSolanaWatchLoop(options: WatchOptions = {}) {
  const {outPath='/workspace/dex-arb/ledger/solana-watch-loop.jsonl',
    summaryPath='/workspace/dex-arb/ledger/solana-watch-summary.json',
    scanFn=scanSolana, signal, durationHours=3, intervalMs=60000, maxCycles=Infinity} = options;
  const end = Date.now()+durationHours*3600000;
  const startedAt = new Date().toISOString();
  const s = {
    startedAt, updatedAt: startedAt, chain:'solana', readOnly:true, cycles:0, totalPathsScanned:0,
    restPositiveCount:0, verifiedPositiveCount:0, falsePositiveFilteredCount:0, slotLagRejectCount:0,
    bestRestSpreadBpsEver:null as number|null, bestRestNetProfitBpsEver:null as number|null,
    bestVerifiedNetProfitBpsEver:null as number|null, totalCycleFailures:0, consecutiveErrors:0,
    lastCycleSummary:null as unknown
  };
  for (const path of [outPath,summaryPath]) await mkdir(dirname(path),{recursive:true});
  async function flush() {
    s.updatedAt = new Date().toISOString();
    const tmp = summaryPath+'.'+process.pid+'.tmp';
    await writeFile(tmp,serialize(s));
    await rename(tmp,summaryPath);
  }
  while (!signal?.aborted && s.cycles < maxCycles && Date.now()<end) {
    const cycle = ++s.cycles;
    const timestamp = new Date().toISOString();
    const metrics = {
      pathsEvaluated:0, restPositiveCount:0, verifiedPositiveCount:0,
      falsePositiveFilteredCount:0, slotLagRejectCount:0, bestVerifiedNetProfitBps:null as number|null
    };
    let failed = false;
    try {
      const report = await scanFn({minTvlUsd:options.minTvlUsd ?? 10000,txFeeSol:options.txFeeSol});
      const verifications = options.verifySameSlot === false ? [] : await verifySolanaCandidates(report,options);
      metrics.pathsEvaluated = report.pathsEvaluated;
      metrics.restPositiveCount = report.positiveCount;
      s.totalPathsScanned += report.pathsEvaluated;
      s.restPositiveCount += report.positiveCount;
      s.bestRestSpreadBpsEver = best(s.bestRestSpreadBpsEver,report.bestSpreadBps);
      s.bestRestNetProfitBpsEver = best(s.bestRestNetProfitBpsEver,report.bestNetProfitBps);
      failed = report.errors.length > 0 && report.pathsEvaluated === 0;
      for (const v of verifications) {
        if (v.verified === true) metrics.verifiedPositiveCount++;
        if (v.rejectReasons.includes('not_profitable_same_slot')) metrics.falsePositiveFilteredCount++;
        if (v.rejectReasons.includes('slot_lag_exceeded')) metrics.slotLagRejectCount++;
        if (v.rejectReasons.some(r => ['network_error','http_error','invalid_json'].includes(r))) failed = true;
        metrics.bestVerifiedNetProfitBps = best(metrics.bestVerifiedNetProfitBps,v.verifiedNetProfitBps);
        s.bestVerifiedNetProfitBpsEver = best(s.bestVerifiedNetProfitBpsEver,v.verifiedNetProfitBps);
      }
      s.verifiedPositiveCount += metrics.verifiedPositiveCount;
      s.falsePositiveFilteredCount += metrics.falsePositiveFilteredCount;
      s.slotLagRejectCount += metrics.slotLagRejectCount;
      s.lastCycleSummary = {cycle,timestamp,failed,pathsEvaluated:report.pathsEvaluated,
        restPositiveCount:report.positiveCount,errors:report.errors,verifications};
    } catch {
      failed = true;
      s.lastCycleSummary = {cycle,timestamp,failed,error:'scan_failed'};
    }
    if (failed) {
      s.totalCycleFailures++;
      s.consecutiveErrors++;
    } else s.consecutiveErrors = 0;
    await appendFile(outPath,serialize(s.lastCycleSummary));
    await flush();
    options.onCycle?.({cycle,timestamp,failed,...metrics});
    if (options.once || cycle >= maxCycles) break;
    const delay = failed ? Math.min(300000,intervalMs * 2 ** Math.min(8,s.consecutiveErrors)) : intervalMs;
    const remaining = end - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delay,remaining),undefined,{signal}).catch(err => {
      if (!signal?.aborted) throw err;
    });
  }
  await flush();
  return s;
}
