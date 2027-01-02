import { cliInvoked } from '../src/cli/cliInvoked.ts'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { validateAdapters } from '../src/adapters/index.ts'
import { historicalPrice, proxyFor } from '../src/cex/ccxtFactory.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'
import { corridors, ledgerCorridor, ledgerFor } from '../src/core/corridors.ts'
import { loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { loadPolicy } from '../src/execution/corridor/riskGuard.ts'
import { readTxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { manualClosedLoopReconcile } from '../src/ops/manualClosedLoopReconcile.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { correctSettledTrade } from '../src/ops/reconcileCorrection.ts'
import { importArchive } from '../src/ops/archiveImport.ts'
import { reconcile, type ReconcilePorts } from '../src/ops/reconcile.ts'

function connect(r: LedgerRecord, proxy?: string): ReconcilePorts {
    const c = ledgerCorridor(r.corridorId)
    const { owner } = loadPolicy(undefined, { ...c, wallet: r.walletId ?? c.wallet })
    const proxyUrl = proxyFor(c.exchange, proxy)
    const { create, discover } = validateAdapters(c)
    // Private reads need the authenticated client; only read methods leave this function.
    const k = create(c, { owner, proxyUrl, live: true })
    return {
        owner,
        async asset(symbol, assetId) {
            const t = (await discover({ symbols: [symbol], includeSuspended: true, live: true, proxyUrl })).find(x => x.coinType === assetId)
            if (!t) throw Error('target_unavailable')
            return { currency: t.kucoinCurrency, market: t.kucoinSymbol, coinType: t.coinType, decimals: t.decimals }
        },
        order: (market, oid, id) => !id ? k.getOrderByClientOid(oid, market) : k.findOrder ? k.findOrder(market, oid, id) : k.getOrder(id, market),
        deposits: (currency, start) => k.listDeposits(currency, start),
        withdrawals: (currency, start) => k.listWithdrawals(currency, start),
        receipt: readTxReceipt,
        price: (currency, at) => historicalPrice(c.exchange, currency, at),
    }
}

export async function main(argv: string[]) {
    const many = { type: 'string', multiple: true } as const
    const { values: v } = parseArgs({ args: argv, options: {
        'trade-id': { type: 'string' }, ledger: { type: 'string' }, confirm: { type: 'boolean' }, proxy: { type: 'string' },
        order: many, tx: many, withdrawal: many, 'max-dust-usd': { type: 'string' },
        'correct-settled': { type: 'string' }, reason: { type: 'string' },
        'manual-realized-usd': { type: 'string' }, note: { type: 'string' },
        'import-archive': { type: 'string' }, corridor: { type: 'string' }, 'archive-dir': { type: 'string' }, 'dry-run': { type: 'boolean' },
    } })
    if (v['import-archive'] !== undefined) {
        const allowed = ['import-archive', 'corridor', 'ledger', 'archive-dir', 'reason', 'dry-run']
        if (Object.keys(v).some(k => !allowed.includes(k))) throw Error('invalid_archive_import_arguments')
        if (!v.corridor) throw Error('--corridor required for --import-archive')
        const { lintLedger } = await import('./maintenance-gates.ts')
        console.log(JSON.stringify(await importArchive(v['import-archive'], ledgerCorridor(v.corridor), v, lintLedger), null, 2))
        return
    }
    if (v.corridor !== undefined || v['archive-dir'] !== undefined || v['dry-run'])
        throw Error('invalid_reconcile_arguments')
    const correction = v['correct-settled'] !== undefined
    const id = v['correct-settled'] ?? v['trade-id']
    if (correction) {
        if ([v['trade-id'], v['manual-realized-usd'], v.note, v.tx, v.withdrawal, v['max-dust-usd']].some(x => x !== undefined))
            throw Error('invalid_correction_arguments')
        if (!id || !v.reason?.trim() || !v.order?.length)
            throw Error('usage: reconcile --correct-settled <tradeId> --order SUI:<clientOid>=<orderId> --reason "<text>" [--ledger f] [--confirm]')
    }
    if (!id) throw Error('usage: reconcile --trade-id <id> [--ledger f] [--order [CUR:]oid=id] [--tx d] [--withdrawal w] [--confirm]')
    const orders: Record<string, string> = Object.create(null)
    for (const m of v.order ?? []) {
        const [key, value, ...rest] = m.split('=')
        if (!key || !value || rest.length) throw Error('invalid_order_mapping')
        orders[key] = value
    }
    const maxDustUsd = v['max-dust-usd'] === undefined ? undefined : Number(v['max-dust-usd'])
    if (maxDustUsd !== undefined && !(maxDustUsd >= 0 && maxDustUsd <= 1)) throw Error('invalid_max_dust_usd')
    const file = v.ledger ?? [...corridors.map(ledgerFor), ...corridors.map(c => loopPolicy(c.id).ledger)]
        .find(f => loadRecords(f).some(r => r.tradeId === id))
    if (!file) throw Error('trade_not_found')
    if (v['manual-realized-usd'] !== undefined || v.note !== undefined) {
        if (!v.ledger || v['manual-realized-usd'] === undefined || v.note === undefined ||
            v.order || v.tx || v.withdrawal || v['max-dust-usd'] !== undefined) throw Error('invalid_manual_reconciliation')
        console.log(JSON.stringify(manualClosedLoopReconcile(file, id, v['manual-realized-usd'], v.note, v.confirm === true), null, 2))
        return
    }
    const result = correction
        ? await correctSettledTrade(file, id, r => connect(r, v.proxy), { orders, reason: v.reason! }, v.confirm === true)
        : await reconcile(file, id, r => connect(r, v.proxy), { orders, txs: v.tx, withdrawals: v.withdrawal, maxDustUsd }, v.confirm === true)
    console.log(JSON.stringify(result, null, 2))
    if (result.status === 'blocked') process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    cliInvoked('reconcile')
    try { await main(process.argv.slice(2)) }
    catch (error) {
        console.error(JSON.stringify({ event: 'reconcile_failed', reason: redactErrorMessage(error) }))
        process.exitCode = 1
    }
}
