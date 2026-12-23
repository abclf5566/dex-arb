import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { primary } from '../src/adapters/index.ts'
import { advance, assertStage } from '../src/core/rollout.ts'
import { discoverKucoinSuiTargets, validate } from '../src/execution/kucoin-sui/discovery.ts'
import { createKucoinPrivateClient, redactErrorMessage } from '../src/execution/kucoin-sui/kucoinPrivateClient.ts'
import { resolveLiveDepositAddress } from '../src/execution/kucoin-sui/engineHelpers.ts'
import { DIRECT_KUCOIN_PROXY } from '../src/execution/kucoin-sui/socks5Https.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, loadPolicy } from '../src/execution/kucoin-sui/riskGuard.ts'
import { readBalance } from '../src/execution/kucoin-sui/suiChecks.ts'
import { baseLot, raw } from '../src/execution/kucoin-sui/amounts.ts'
import { fetchKucoinSymbol } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

async function probe(symbol: string) {
    assertStage(primary, 'checks')
    validate([symbol])
    const { owner } = loadPolicy()
    const targets = await discoverKucoinSuiTargets({ symbols: [symbol] })
    if (targets.length !== 1) throw Error('target_unavailable')
    const [token] = targets
    let miss: { status: number; code?: string } | undefined
    const proxy = process.env.KUCOIN_PROXY ?? defaults.kucoinProxyUrl
    if (proxy !== defaults.kucoinProxyUrl && proxy !== DIRECT_KUCOIN_PROXY) throw Error('invalid_proxy')
    const client = createKucoinPrivateClient({
        whitelistedSuiAddress: owner, proxyUrl: proxy,
        onLookupMiss(status, code) { miss = { status, code } }
    })
    const [order, accounts, native, info] = await Promise.all([
        client.getOrderByClientOid(randomUUID().replaceAll('-', '')), client.getAccounts('USDT'),
        readBalance(owner, SUI_TOKEN.coinType), fetchKucoinSymbol(token.kucoinSymbol)
    ])
    if (order !== null || !miss || miss.code !== '400100') {
        const code = miss?.code && /^\d{4,9}$/.test(miss.code) ? miss.code : 'unknown'
        throw Error('unverified_order_miss status=' + (miss?.status ?? 'unknown') + ' code=' + code)
    }
    if (native < 0n || !accounts.length || accounts.some(a => a.currency !== 'USDT' || raw(a.available, 18) < 0n))
        throw Error('unverified_balances')
    baseLot(info.baseIncrement, token.decimals)
    baseLot(info.priceIncrement, 10)
    baseLot(info.quoteIncrement, 18)
    if (!info.enableTrading) throw Error('trading_disabled')
    // Existing addresses cannot demonstrate the create contract. Never submit an order or a withdrawal here.
    let created = false
    const address = await resolveLiveDepositAddress({ ...client, createDepositAddress: async (...args) => {
        const result = await client.createDepositAddress(...args)
        created = true
        return result
    } }, symbol, owner)
    if (!created) throw Error('need_unprovisioned_asset')
    const reread = await resolveLiveDepositAddress({ ...client, createDepositAddress: undefined }, symbol, owner)
    if (reread !== address) throw Error('deposit_readback_mismatch')
    const evidence = { symbol, miss, lot: info.baseIncrement, tick: info.priceIncrement, balances: true, created }
    advance(primary, 'contract', evidence, owner)
    console.log(JSON.stringify(evidence))
}

try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        symbol: { type: 'string' }, 'create-address': { type: 'boolean' }
    } })
    const [stage] = positionals
    if (positionals.length !== 1) throw Error('invalid_stage')
    if (stage === 'checks') {
        const cli = process.env.npm_execpath
        if (!cli || spawnSync(process.execPath, [cli, 'run', 'check'], { stdio: 'inherit' }).status !== 0) throw Error('checks_failed')
        advance(primary, 'checks', { passed: true })
    } else if (stage === 'contract' && values.symbol && values['create-address']) await probe(values.symbol)
    else throw Error('invalid_stage_or_missing_consent')
} catch (error) {
    console.error(JSON.stringify({ event: 'rollout_blocked', reason: redactErrorMessage(error) }))
    process.exitCode = 1
}
