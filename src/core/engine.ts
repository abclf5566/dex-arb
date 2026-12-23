import { acquirePathLock } from './concurrency.ts'
import { exposure, cents, type Corridor } from './corridors.ts'
import { appendTransition, hasManualReconcile, hasTrade, inFlight, latestStates, loadRecords, type LedgerRecord } from './ledger.ts'

type Trade = Pick<LedgerRecord, 'path' | 'tradeId' | 'symbol' | 'usd' | 'dryRun'>
type Plan = { edge: number }
type Lifecycle<T extends Plan> = {
    corridor: Corridor
    file: string
    limit: number
    trade: Trade
    retry: boolean
    validate: (history: LedgerRecord[]) => string
    quote: (rows: LedgerRecord[]) => Promise<T>
    acquireAsset: (plan: T) => () => void
}

export function lifecycle<T extends Plan>(o: Lifecycle<T>) {
    const { trade, corridor, file } = o
    const { tradeId: id, path, dryRun } = trade
    let assetId: string, pending = false, unlock: (() => void) | undefined
    const record = (state: LedgerRecord['state'], extra: Partial<LedgerRecord> = {}) =>
        appendTransition({ ...extra, ...trade, corridorId: corridor.id, assetId, state, at: Date.now() }, file)
    function check() {
        const history = loadRecords(file)
        const last = latestStates(history).get(id)
        if (last?.corridorId && last.corridorId !== corridor.id) throw Error('ledger_corridor_mismatch')
        const resume = !dryRun && o.retry && last?.state === 'planned' && !last.dryRun &&
            last.path === path && last.symbol === trade.symbol && last.usd === trade.usd
        const rows = resume ? history.filter(row => row.tradeId !== id) : history
        const state = exposure(rows, corridor.id)
        if (hasManualReconcile(state.riskRows)) throw Error('manual_reconcile_required')
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(id) || hasTrade(rows, id) || inFlight(state.riskRows, path).length) throw Error('duplicate_or_inflight')
        const asset = o.validate(state.riskRows)
        if (!asset || (assetId && assetId !== asset) || (resume && last.assetId && last.assetId !== asset)) throw Error('identity')
        if (state.blocked.has(asset)) {
            if (inFlight(rows).some(row => row.assetId === asset && row.state === 'planned')) throw Error('asset_inflight')
            throw Error('manual_reconcile_required')
        }
        if (state.paused) throw Error('manual_reconcile_required')
        if (state.used + cents(trade.usd) > o.limit) throw Error('corridor_cap_exceeded')
        assetId = asset
        return { history, rows: state.riskRows }
    }
    const lock = acquirePathLock(file + '.path' + path + '.lock')
    async function plan() {
        const quote = await o.quote(check().rows)
        if (lock.isLost()) throw Error('lock_lost')
        lock.assertLock()
        const bucket = acquirePathLock(file + '.budget.lock')
        try {
            const { history } = check()
            if (!dryRun) unlock = o.acquireAsset(quote)
            return { quote, history, planned: record('planned', { edgeBps: quote.edge }) }
        } finally { bucket.release() }
    }
    function assertCanCommit(newBuy = false) {
        lock.assertLock()
        if (pending && !newBuy) return
        const state = exposure(loadRecords(file), corridor.id, new Set([id]))
        if (state.paused || hasManualReconcile(state.riskRows) || state.blocked.has(assetId)) throw Error('manual_reconcile_required')
    }
    function failure(info: Partial<LedgerRecord>) {
        return record(pending ? 'manual_reconcile_required' : 'aborted', info)
    }
    return { plan, record, assertCanCommit, failure, assertLock: lock.assertLock, markPending: () => { pending = true },
        isPending: () => pending, release: () => { unlock?.(); lock.release() } }
}
