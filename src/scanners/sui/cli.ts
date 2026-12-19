import { parseArgs } from 'node:util';
import { mkdir, appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { safeStringify } from '../../rules/ironRules.ts';
import { scan } from './scanner.ts';
const { values: v } = parseArgs({ options: {
        base: { type: "string", default: "all" },
        once: { type: 'boolean' }, watch: { type: 'boolean' }, out: { type: 'string', default: '/workspace/dex-arb/ledger/sui-scans.jsonl' },
        'interval-ms': { type: 'string', default: '30000' }, 'max-cycles': { type: 'string' }, 'min-tvl-usd': { type: 'string', default: '1000' }
    } });
if (v.base !== "all" && v.base !== "usdc" && v.base !== "sui") throw Error("Invalid --base");
const interval = Number(v['interval-ms']), min = Number(v['min-tvl-usd']);
const limit = v.watch ? Number(v['max-cycles'] ?? Infinity) : 1;
if (v.once && v.watch || !Number.isSafeInteger(interval) || interval < 1 || interval > 2147483647 || !(min >= 0 && Number.isFinite(min)) || !(limit > 0 && (!v['max-cycles'] || Number.isSafeInteger(limit))))
    throw Error('Invalid scan options');
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => controller.abort());
await mkdir(dirname(v.out), { recursive: true });
for (let i = 1; i <= limit && !controller.signal.aborted; i++) {
    const report = await scan(min, v.base);
    await appendFile(v.out, safeStringify(report) + '\n');
    console.table([{ cycle: i, routes: report.evaluations.length, positiveEstimates: report.evaluations.filter(e => e.breakdown?.profitable).length, errors: report.errors.length }]);
    for (const error of report.errors.slice(0, 5))
        console.error(error);
    if (i < limit)
        await sleep(interval, undefined, { signal: controller.signal }).catch(() => { });
}
