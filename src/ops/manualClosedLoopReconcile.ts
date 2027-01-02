import { resolve } from 'node:path'
import { acquirePathLock } from '../core/concurrency.ts'
import { tradeWallet } from '../core/walletAddress.ts'
import { appendTransition, isTerminal, loadRecords } from '../core/ledger.ts'
import { assertIsolatedTestLedgerPath } from '../execution/corridor/closedLoopCapability.ts'

// Operator-confirmed closure for an isolated closed-loop ledger. Does not move funds.
export function manualClosedLoopReconcile(file: string, tradeId: string, realizedUsd: string, note: string, confirm = false) {
    assertIsolatedTestLedgerPath(resolve(file))
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(realizedUsd.trim()) || !Number.isFinite(Number(realizedUsd)) || !note.trim())
        throw Error('invalid_manual_reconciliation')
    const rows = loadRecords(file).filter(r => r.tradeId === tradeId && !r.dryRun)
    if (!rows.length) throw Error('trade_not_found')
    const lock = confirm ? acquirePathLock(file + '.path' + rows[0].path + '.lock') : undefined
    try {
        const latest = loadRecords(file).filter(r => r.tradeId === tradeId && !r.dryRun)
        const last = latest.at(-1)!
        if (isTerminal(last) || latest.some(isTerminal)) return { tradeId, status: 'already_closed', record: last }
        if (last.state !== 'manual_reconcile_required') throw Error('manual_reconciliation_requires_manual_state')
        const pnl = Number(realizedUsd)
        const record = {
            path: last.path, tradeId, symbol: last.symbol, usd: last.usd, dryRun: false,
            ...tradeWallet(latest),
            ...(last.assetId ? { assetId: last.assetId } : {}),
            ...(last.reference ? { reference: last.reference } : {}),
            state: 'settled' as const, outcome: 'reconciled' as const, reason: 'manual_reconciled',
            detail: 'manual reconciliation: ' + note.trim(), realizedUsd: pnl, realizedBps: pnl / last.usd * 10000,
            at: Math.max(Date.now(), last.at),
        }
        if (lock) {
            lock.assertLock()
            appendTransition(record, file)
        }
        return { tradeId, status: confirm ? 'written' : 'preview', record }
    } finally { lock?.release() }
}
