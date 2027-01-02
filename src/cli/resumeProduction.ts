import { corridorFor, primary, validateAdapters } from '../adapters/index.ts'
import { corridors, ledgerFor } from '../core/corridors.ts'
import { isTerminal, latestStates, loadRecords } from '../core/ledger.ts'
import { acquire } from '../core/watchLock.ts'
import { executePath2, type Dependencies } from '../execution/corridor/engine.ts'
import { splitMetadata } from '../execution/corridor/path2Deposit.ts'
import type { KucoinSuiExecConfig } from '../execution/corridor/watchTypes.ts'
import type { WatchDeps } from '../execution/corridor/watchTypes.ts'
import { canonicalCoinTypeMatches } from '../strategies/kucoin-sui-arb/tokens.ts'

export async function resumeProduction(o: {
    id: string; venue?: string; symbol?: string; usd?: string
    config: KucoinSuiExecConfig; deps: WatchDeps
}) {
    const corridor = o.deps.corridor ?? (o.venue !== undefined ? corridorFor(o.venue) : primary)
    const file = o.config.ledgerPath
    const locks: ReturnType<typeof acquire>[] = []
    try {
        for (const c of corridors) {
            const ledger = c.id === corridor.id ? file : ledgerFor(c)
            locks.push(acquire((c.id === corridor.id && o.deps.lockPath) || ledger + '.watch.lock'))
        }
        const rows = loadRecords(file).filter(r => r.tradeId === o.id && (r.corridorId ?? corridor.id) === corridor.id)
        const last = latestStates(rows).get(o.id)
        if (!last || last.dryRun || last.path !== 2 || isTerminal(last) || !splitMetadata(rows) || !last.assetId)
            throw Error('resume_state_mismatch')
        if ((o.symbol !== undefined && o.symbol !== last.symbol) || (o.usd !== undefined && Number(o.usd) !== last.usd))
            throw Error('resume_state_mismatch')
        const targets = o.deps.discoverTargets ? await o.deps.discoverTargets([last.symbol])
            : await validateAdapters(corridor).discover({ symbols: [last.symbol], live: true,
                proxyUrl: o.config.proxyUrl, includeSuspended: true })
        const matches = targets.filter(t => t.symbol === last.symbol && canonicalCoinTypeMatches(t.coinType, last.assetId!))
        if (matches.length !== 1) throw Error('identity')
        const deps: Dependencies = { config: o.config, corridor, execQuoteTimeoutMs: o.deps.execQuoteTimeoutMs,
            resumeDeposit: true, sui: o.deps.createSuiAdapter?.(true), publicClients: o.deps.publicClients }
        return await (o.deps.executePath2 ?? executePath2)({
            symbol: last.symbol, usd: last.usd, target: matches[0], tradeId: o.id, dryRun: false
        }, deps)
    } finally {
        for (const lock of locks.reverse()) lock.release()
    }
}
