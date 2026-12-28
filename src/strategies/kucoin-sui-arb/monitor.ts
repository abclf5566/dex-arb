import { appendFileSync, mkdirSync, lstatSync, readFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import * as api from './clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, toRawUnits } from './tokens.ts'
import { aggregatePaperLatencySummary, evaluatePath2Settlement, evaluatePath1, evaluatePath2, prepareBuy, takerBps, validateTokenGate } from './calculator.ts'
import type { MonitorOptions, ScanRoundResult, PaperSignalRecord, PaperLatencyCheck } from './types.ts'

const unavailable = () => null
function decimal(value: unknown) {
  return typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) ? Number(value) : NaN
}
async function quote(from: typeof SUI_TOKEN, to: typeof SUI_TOKEN, amount: number) {
  const raw = toRawUnits(amount, from.decimals)
  const result = raw ? await api.fetchAftermathQuote(from.coinType, to.coinType, raw).catch(unavailable) : null
  return {
    amountOut: result ? Number(result.coinOutRaw) / 10 ** to.decimals : 0,
    protocols: result?.protocols ?? []
  }
}
async function scan(options: MonitorOptions, record: (signal: PaperSignalRecord, symbol: string) => void) {
  const [suiPriceUsd, usdcPriceUsd] = await Promise.all(['SUI-USDT', 'USDC-USDT'].map(s => api.fetchKucoinMidPrice(s).catch(unavailable)))
  // Path 2 closes by buying SUI back and withdrawing it, so read the live SUI withdrawal fee and SUI-USDT taker fee once per round.
  const [suiChain, suiInfo] = await Promise.all([api.fetchKucoinCurrencySui('SUI').catch(unavailable),
    api.fetchKucoinSymbol('SUI-USDT').catch(unavailable)])
  const suiWithdrawalFeeSui = suiChain?.isWithdrawEnabled === true ? decimal(suiChain.withdrawalMinFee) : NaN
  const suiBuybackTakerFeeBps = suiInfo?.enableTrading === true ? takerBps(suiInfo) ?? undefined : undefined
  const round: ScanRoundResult = { suiPriceUsd, usdcPriceUsd, path1: [], path2: [] }
  await Promise.all(KUCOIN_SUI_TARGETS.map(async target => {
    const { symbol: token, kucoinSymbol: symbol } = target
    const [chain, info] = await Promise.all([api.fetchKucoinCurrencySui(target.kucoinCurrency).catch(unavailable),
         api.fetchKucoinSymbol(symbol).catch(unavailable)])
    const gate = validateTokenGate(target, chain, info)
    const book = gate.ok ? await api.fetchKucoinOrderbook(symbol).catch(unavailable) : null
    for (const tradeSizeUsd of options.sizes ?? [20, 50, 100]) {
      const common = { token, tradeSizeUsd, gate, suiPriceUsd: suiPriceUsd ?? 0 }
      const forward = gate.ok && suiPriceUsd ? await quote(SUI_TOKEN, target, tradeSizeUsd / suiPriceUsd) : null
      const signal = {
        ...evaluatePath2({ ...common, dexProtocols: forward?.protocols, bids: book?.bids ?? [],
          minEdgeBps: options.minEdgeBps, tokenOutDex: forward?.amountOut ?? 0, suiWithdrawalFeeSui, suiBuybackTakerFeeBps }),
        checkedAt: new Date().toISOString(),
        signalId: randomUUID()
      }
      round.path2.push(signal)
      record(signal, symbol)
      const input = {
        ...common,
        asks: book?.asks ?? [],
        withdrawalMinFeeTokens: decimal(chain?.withdrawalMinFee),
        withdrawalMinSize: decimal(chain?.withdrawalMinSize)
      }
      const buy = prepareBuy(input)
      const reverse = buy.status === 'ok' ? await quote(target, SUI_TOKEN, buy.netTokenToDex) : null
      round.path1.push(evaluatePath1({ ...input, dexProtocols: reverse?.protocols, dexSuiOut: reverse?.amountOut ?? 0 }))
    }
  }))
  return round
}
function paperWriter(path: string) {
  if (!path.endsWith('.jsonl')) throw Error('Expected a paper JSONL path')
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe paper path')
    if (stat.size && !readFileSync(path, 'utf8').startsWith('{"paper":"RM-012B",')) throw Error('Unrelated ledger')
  }
  return (kind: string, row: object) => appendFileSync(path, JSON.stringify({ paper: 'RM-012B', kind, ...row }) + '\n', { flag: 'a' })
}
export async function runPaperMonitor(options: MonitorOptions = {}) {
  const write = paperWriter(options.ledgerPath ?? 'ledger/kucoin-sui-paper.jsonl')
  const rounds: ScanRoundResult[] = []
  const settlements: PaperLatencyCheck[] = []
  const pending: Promise<void>[] = []
  const count = options.rounds ?? 1
  function record(signal: PaperSignalRecord, symbol: string) {
    write('path2', signal)
    if (!signal.triggered) return
    for (const delaySec of options.delaySec ?? [30, 60]) {
      const task = sleep(Math.max(0, Date.parse(signal.checkedAt) + delaySec * 1000 - Date.now())).then(async () => {
        const book = await api.fetchKucoinOrderbook(symbol).catch(unavailable)
        const check = {
          ...evaluatePath2Settlement(signal, book?.bids ?? [], delaySec, new Date().toISOString()),
          signalId: signal.signalId
        }
        settlements.push(check)
        write('settlement', check)
        options.onSettlement?.(check)
      })
      pending.push(task)
      void task.catch(unavailable)
    }
  }
  try {
    for (let i = 0; i < count; i++) {
      if (i) await sleep((options.intervalSec ?? 30) * 1000)
      const round = await scan(options, record)
      rounds.push(round)
      for (const row of round.path1) write('path1', { checkedAt: new Date().toISOString(), ...row })
      options.onRound?.(round)
    }
  } finally {
    const results = await Promise.allSettled(pending)
    const failure = results.find(r => r.status === 'rejected')
    if (failure) throw failure.reason
  }
  const summary = aggregatePaperLatencySummary(rounds.flatMap(r => r.path2), settlements, rounds.flatMap(r => r.path1))
  write('run_summary', summary)
  return { rounds, settlements, summary }
}
