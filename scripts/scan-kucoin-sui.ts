import { parseArgs } from 'node:util'
import { runPaperMonitor } from '../src/strategies/kucoin-sui-arb/index.ts'

const string = { type: 'string' } as const
const { values } = parseArgs({
  options: {
    once: { type: 'boolean' },
    rounds: string,
    'interval-sec': string,
    'delay-sec': string,
    'min-edge-bps': string,
    sizes: string,
    ledger: string
  }
})
function numeric(value: string, min = 0, max = 2147483) {
  const n = Number(value)
  if (!value.trim() || !Number.isFinite(n) || n < min || n > max) throw Error('Invalid numeric argument')
  return n
}
const rounds = numeric(values.rounds ?? '1', 1)
if (!Number.isInteger(rounds)) throw Error('Expected integer rounds')
const { summary } = await runPaperMonitor({

  rounds,
  intervalSec: numeric(values['interval-sec'] ?? '30'),

  delaySec: values['delay-sec']?.split(',').map(v => numeric(v)) ?? (values.once && rounds === 1 ? [] : [30, 60]),

  sizes: values.sizes?.split(',').map(v => numeric(v, Number.MIN_VALUE)),

  minEdgeBps: numeric(values['min-edge-bps'] ?? '50', -Infinity),

  ledgerPath: values.ledger,

  onRound(r) {
    console.log('Path 2 • SUI → token → USDT', { sui: r.suiPriceUsd, usdc: r.usdcPriceUsd })
    console.table(r.path2.map(s => s.status === 'blocked' ? { token: s.token, usd: s.tradeSizeUsd, dex: s.dexProtocols.join(', '), blocked: s.blockReason } : ({
      token: s.token,
      usd: s.tradeSizeUsd,
      rawBps: s.netProfitBpsRaw?.toFixed(2),
      adjustedBps: s.netProfitBpsWithRebalance?.toFixed(2),
      triggered: s.triggered,
      dex: s.dexProtocols.join(', ')
    })))
    console.log('Path 1 • USDT → token → SUI')
    console.table(r.path1.map(s => s.status === 'blocked' ? { token: s.token, usd: s.tradeSizeUsd, dex: s.dexProtocols.join(', '), blocked: s.blockReason } : ({
      token: s.token,
      usd: s.tradeSizeUsd,
      withdrawUsd: s.withdrawalFeeUsd.toFixed(4),
      breakevenBps: s.breakevenSpreadBps.toFixed(2),
      keepBps: s.netProfitBpsKeepSui?.toFixed(2),
      roundTripBps: s.netProfitBpsRoundTripUsdt?.toFixed(2),
      executable: s.executable,
      dex: s.dexProtocols.join(', ')
    })))
  },

  onSettlement(s) { console.log('T+' + s.delaySec + 's', s.token, s.tradeSizeUsd, s.status === 'blocked' ? s.blockReason : { raw: s.realizedNetProfitUsdRaw, adjusted: s.realizedNetProfitUsdWithRebalance }) }

})
console.log('Paper Latency Summary')
console.dir(summary, { depth: null })
