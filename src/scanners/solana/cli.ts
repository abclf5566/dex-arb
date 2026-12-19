import { parseArgs } from 'node:util';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { safeStringify } from '../../rules/ironRules.ts';
import { scanSolana } from './scanner.ts';
const { values: v } = parseArgs({
  options: {
    once: { type: 'boolean' }, watch: { type: 'boolean' }, out: { type: 'string' }, 'min-tvl-usd': { type: 'string' }, 'interval-ms': { type: 'string' }, 'max-cycles': { type: 'string' }, 'no-jupiter': { type: 'boolean' }
  }
});
const out = v.out ?? '/workspace/dex-arb/ledger/solana-scans.jsonl';
const interval = Number(v['interval-ms'] ?? 30000);
const cycles = v.watch && !v.once ? Number(v['max-cycles'] ?? Number.MAX_SAFE_INTEGER) : 1;
const minTvlUsd = Number(v['min-tvl-usd'] ?? 10000);
if (!Number.isSafeInteger(cycles) || cycles < 1 || !Number.isFinite(minTvlUsd) || !Number.isInteger(interval) || interval < 1 || interval > 2147483647)
  throw Error('invalid scan options');
await mkdir(dirname(out), { recursive: true });
for (let i = 0; i < cycles; i++) {
  if (i)
    await sleep(interval);
  const report = await scanSolana({ minTvlUsd, includeJupiter: !v['no-jupiter'] });
  await appendFile(out, safeStringify(report) + '\n');
  const { timestamp, durationMs, poolsFetched, pathsEvaluated, positiveCount, bestNetProfitBps, venueStatus, errors } = report;
  console.table([{
      timestamp, durationMs, poolsFetched, pathsEvaluated, positiveCount, bestNetProfitBps, errors: errors.length
    }]);
  console.table(venueStatus);
}
