import { bind, validateAdapters } from '../src/adapters/index.ts'
import type { SpotExchange } from '../src/cex/baseExchange.ts'
import { hasCredentials, proxyFor } from '../src/cex/ccxtFactory.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'
import { corridors } from '../src/core/corridors.ts'
import type { ResolvedSuiTarget } from '../src/execution/corridor/discovery.ts'
import { canonicalCoinTypeMatches, normalizeSuiCoinType } from '../src/strategies/kucoin-sui-arb/tokens.ts'

export async function probeTarget(exchange: Pick<SpotExchange, 'market' | 'network'>, target: ResolvedSuiTarget) {
    const { symbol, decimals } = target
    const coinType = normalizeSuiCoinType(target.coinType)
    if (!coinType || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw Error('invalid_asset')
    const market = await exchange.market(target.kucoinSymbol)
    const network = await exchange.network(target.kucoinCurrency)
    const matched = network?.chainId.toLowerCase() === 'sui' && canonicalCoinTypeMatches(coinType, network.contractAddress)
    const unavailable = 'not_exposed_by_adapter'
    return {
        symbol, coinType, decimals, normalized: coinType === target.coinType, matched,
        baseIncrement: market.baseIncrement, priceIncrement: market.priceIncrement, quoteIncrement: market.quoteIncrement,
        baseMinSize: market.baseMinSize, quoteMinSize: market.quoteMinSize, minFunds: market.minFunds,
        makerFeeRate: market.makerFeeRate, takerFeeRate: market.takerFeeRate, takerFeeBps: market.takerFeeBps,
        tradeSource: market.tradeSource, withdrawalMinFee: network?.withdrawalMinFee, withdrawalSource: network?.withdrawalSource,
        withdrawalMinSize: network?.withdrawalMinSize, withdrawFeeRate: network?.withdrawFeeRate,
        isDepositEnabled: network?.isDepositEnabled, isWithdrawEnabled: network?.isWithdrawEnabled,
        confirmations: null, confirmationsReason: unavailable, withdrawRiskControl: null, withdrawRiskControlReason: unavailable
    }
}

if (import.meta.main) try {
    const [flag, id, extra] = process.argv.slice(2)
    if (flag !== '--venue' || !id || extra !== undefined) throw Error('usage: probe-venue --venue <id>')
    const c = corridors.find(c => c.id === id) ?? corridors.find(c => c.exchange === id)
    if (!c) throw Error('unsupported_adapter')
    if (!hasCredentials(c.exchange)) throw Error(c.exchange + '_credentials_missing')
    const options = { live: false, proxyUrl: proxyFor(c.exchange), owner: '' }
    const { exchange } = bind(c, options)
    const targets = []
    for (const target of await validateAdapters(c).discover({ ...options, includeSuspended: true })) {
        try { targets.push(await probeTarget(exchange, target)) }
        catch (error) {
            const { symbol, coinType, decimals } = target
            targets.push({ symbol, coinType, decimals, matched: false, error: redactErrorMessage(error) })
        }
    }
    console.log(JSON.stringify({ corridor: c.id, targets }, (_, v) => typeof v === 'string' ? redactErrorMessage(v) : v ?? null))
    if (!targets.length || targets.some(t => !t.matched)) process.exitCode = 1
} catch (error) {
    console.error(JSON.stringify({ error: redactErrorMessage(error) }))
    process.exitCode = 1
}
