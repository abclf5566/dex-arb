import { parseArgs } from 'node:util'
import { runWatchLoop } from '../src/scanners/sui/closedLoop.ts'

const string = { type: 'string' } as const
const { values } = parseArgs({
  args: process.argv.slice(2).flatMap((arg, i, args) => arg === "--verify-ptb" && !["true", "false"].includes(args[i + 1]) ? [arg, "true"] : [arg]),
  options: {
    once: { type: 'boolean' }, watch: { type: 'boolean' }, base: string,
    'interval-ms': string, 'duration-hours': string, 'max-cycles': string,
    'min-tvl-usd': string, 'verify-ptb': string, out: string, summary: string
  }
})
const baseFilter = values.base ?? 'all'
if (baseFilter !== 'all' && baseFilter !== 'sui' && baseFilter !== 'usdc') throw new Error('Invalid base')
if (values.once && values.watch) throw new Error('Choose one mode')
if (!['true', 'false'].includes(values['verify-ptb'] ?? 'true')) throw new Error('Invalid verify-ptb')
function numeric(value: string | undefined, integer = false, minimum = Number.MIN_VALUE) {
  if (value === undefined) return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n < minimum || (integer && !Number.isSafeInteger(n))) throw new Error('Invalid numeric option')
  return n
}
const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
await runWatchLoop({
  signal: controller.signal, once: values.once ?? !values.watch, baseFilter,
  intervalMs: numeric(values['interval-ms'], true), durationHours: numeric(values['duration-hours']),
  maxCycles: numeric(values['max-cycles'], true), minTvlUsd: numeric(values['min-tvl-usd'], false, 0),
  verifyPtbOnEmpty: values['verify-ptb'] !== 'false', outPath: values.out, summaryPath: values.summary,
  onCycle({ timestamp, pathsScanned, positiveEvaluations, candidates, errors }) {
    console.log(JSON.stringify({ timestamp, pathsScanned, positiveEvaluations,
      fundingSimulationsPassed: candidates.filter(c => c.simulation?.ok).length,
      dryRunApproved: candidates.filter(c => !c.probe && c.dryRunApproved).length, errors: errors.length }))
  }
})
