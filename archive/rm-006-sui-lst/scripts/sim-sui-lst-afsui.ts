import { appendFile, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fetchRates } from '../src/scanners/sui-lst/onchainRates.ts'
import { prepareQuotes } from '../src/scanners/sui-lst/dexQuotes.ts'
import { AFSUI } from '../src/scanners/sui-lst/tokens.ts'
import { normalizeSuiId, simulateAfsuiBuyAndUnstake, SUI_TEST_01_PUBLIC_ADDRESS } from '../src/execution/sui/afsuiAtomicPtb.ts'

async function main() {
  const { values } = parseArgs({ options: {
    once: { type: 'boolean' },
    sizes: { type: 'string', default: '10,20' },
    sender: { type: 'string', default: SUI_TEST_01_PUBLIC_ADDRESS },
    'slippage-bps': { type: 'string', default: '15' },
    'check-slippage-abort': { type: 'boolean' },
    ledger: { type: 'string', default: 'ledger/sui-lst-afsui-sims.jsonl' },
  } })
  const sender = normalizeSuiId(values.sender)
  const sizes = values.sizes.split(',').map(Number)
  const slippageBps = Number(values['slippage-bps'])
  if (sizes.some(n => !Number.isFinite(n) || n <= 0) || !(slippageBps >= 0 && slippageBps < 10000))
    throw Error('invalid_options')
  const ledger = resolve(values.ledger)
  const target = await realpath(ledger).catch(() => ledger)
  if ([ledger, target].some(path => ['wallets.json', 'rules.json', 'bot.config.json', 'sui-lst-scans.jsonl'].includes(basename(path))))
    throw Error('protected_path')

  const [{ rates }, { quotes, suiPriceUsdc }] = await Promise.all([fetchRates(), prepareQuotes()])
  const rate = rates.get(AFSUI.coinType)
  if (!rate) throw Error('missing_rate')
  const { exchangeRate, epochUnstakeFeeBps } = rate
  if (rate.feeModel !== 'aftermath_rewards') throw Error('invalid_fee_model')
  await mkdir(dirname(ledger), { recursive: true })
  for (const sizeUsdt of sizes) {
    try {
      const amountSuiRaw = BigInt(Math.round(sizeUsdt / suiPriceUsdc * 1e9))
      const offers = await quotes(AFSUI, true, Number(amountSuiRaw) / 1e9)
      const quote = offers.find(q => q.venue === 'Cetus') ?? offers[0]
      if (!quote) throw Error('missing_quote')
      const expectedAfsuiOut = quote.amountOut
      const minAfsuiOutRaw = BigInt(Math.floor(expectedAfsuiOut * (1 - slippageBps / 10000) * 1e9))
      const result = await simulateAfsuiBuyAndUnstake({
        sender, amountSuiRaw, minAfsuiOutRaw, exchangeRate, epochUnstakeFeeBps,
        checkSlippageAbort: values['check-slippage-abort'],
      })
      const record = {
        timestamp: new Date().toISOString(), sizeUsdt, suiPriceUsdc, exchangeRate, epochUnstakeFeeBps, feeModel: rate.feeModel,
        quoteVenue: quote.venue, expectedAfsuiOut, slippageBps, ...result,
      }
      const json = JSON.stringify(record, (_, v) => typeof v === 'bigint' ? String(v) : v)
      console.log(`$${sizeUsdt} | ${quote.venue} quote ${expectedAfsuiOut} afSUI | ${result.ok ? 'estimated net ' + result.actualNetProfitSui + ' SUI' : 'simulation failed'}`)
      console.log(json)
      await appendFile(ledger, json + '\n')
      if (!result.ok || result.slippageGuardCheck?.abortedAsExpected === false) process.exitCode = 1
    } catch {
      console.error(`Could not complete or record $${sizeUsdt} simulation`)
      process.exitCode = 1
    }
  }
}

main().catch(() => {
  console.error('Simulation setup failed. Check options, ledger path and mainnet connectivity.')
  process.exitCode = 1
})
