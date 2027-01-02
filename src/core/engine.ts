import { observation } from './latencyLog.ts'
import { acquirePathLock } from './concurrency.ts'
import { exposure, cents, type Corridor } from './corridors.ts'
import { tradeWallet } from './walletAddress.ts'
import { corridorRevision } from './rollout.ts'
import { appendTransition, hasManualReconcile, hasTrade, inFlight, latestStates, loadRecords, type LedgerRecord } from './ledger.ts'

type Trade = Pick<LedgerRecord, 'path' | 'tradeId' | 'symbol' | 'usd' | 'dryRun'>
type Plan = { edge: number }
type Lifecycle<T extends Plan> = {
    corridor: Corridor
    file: string
    limit: number
    trade: Trade
    retry: boolean
    resumeDeposit?: boolean
    validate: (history: LedgerRecord[]) => string
    quote: (rows: LedgerRecord[]) => Promise<T>
    acquireAsset: (plan: T) => () => void
}

const RESUMABLE = new Set([
    'sui_swap_settled', 'deposit_transfer_pending', 'deposit_transfer_failed',
    'sui_deposit_submitted', 'kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted',
    'sell_slice_filled', 'kucoin_sui_buy_submitted', 'kucoin_sui_bought', 'kucoin_sui_transfer_pending',
    'withdrawal_submitted', 'withdrawal_confirmed_onchain',
])

export function lifecycle<T extends Plan>(o: Lifecycle<T>) {
    const { trade, corridor, file } = o
    const { tradeId: id, path, dryRun } = trade
    let assetId: string, pending = false, unlock: (() => void) | undefined
    let walletId = corridor.wallet
    const record = (state: LedgerRecord['state'], extra: Partial<LedgerRecord> = {}) =>
        appendTransition({ ...extra, ...trade, corridorId: corridor.id, walletId, assetId, state, at: Date.now() }, file)
    function check() {
        const history = loadRecords(file)
        const last = latestStates(history).get(id)
        if (last?.corridorId && last.corridorId !== corridor.id) throw Error('ledger_corridor_mismatch')
        const resume = !dryRun && o.retry && last?.state === 'planned' && !last.dryRun &&
            last.path === path && last.symbol === trade.symbol && last.usd === trade.usd
        const progress = history.filter(row => row.tradeId === id)
        const anchor = last?.state === 'manual_reconcile_required'
            ? [...progress].reverse().find(row => row.state !== 'manual_reconcile_required')
            : last
        const resumeDeposit = !dryRun && o.resumeDeposit === true && path === 2 && !!anchor && (RESUMABLE.has(anchor.state) ||
                (anchor.state === 'sui_swap_confirmed' && anchor.knownMovements?.path2Flow === 'split')) &&
            !anchor.dryRun && anchor.path === 2 && anchor.symbol === trade.symbol && anchor.usd === trade.usd
        if (o.resumeDeposit && (!resumeDeposit || !anchor)) throw Error('resume_state_mismatch')
        const live = progress.filter(row => !row.dryRun)
        if (resume || resumeDeposit) walletId = tradeWallet(live, corridor).walletId
        const rows = resume || resumeDeposit ? history.filter(row => row.tradeId !== id) : history
        const state = exposure(rows, corridor.id)
        if (hasManualReconcile(state.riskRows)) throw Error('manual_reconcile_required')
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(id) || hasTrade(rows, id) || inFlight(state.riskRows, path).length)
            throw Error('duplicate_or_inflight')
        const asset = o.validate(state.riskRows)
        if (resumeDeposit && anchor?.knownMovements && asset &&
            progress.some(row => row.assetId && row.assetId !== asset)) throw Error('identity')
        if (!asset || (assetId && assetId !== asset) || (resume && last.assetId && last.assetId !== asset)) throw Error('identity')
        if (state.blocked.has(asset)) {
            if (inFlight(rows).some(row => row.assetId === asset && row.state === 'planned')) throw Error('asset_inflight')
            throw Error('manual_reconcile_required')
        }
        if (state.paused) throw Error('manual_reconcile_required')
        if (state.used + cents(trade.usd) > o.limit) throw Error('corridor_cap_exceeded')
        assetId = asset
        return { history, rows: state.riskRows, resumeDeposit, firstLive: !dryRun && !live.length }
    }
    const lock = acquirePathLock(file + '.path' + path + '.lock')
    async function plan() {
        const {rows}=check()
        const latency=observation()
        let quote:T
        try { quote=await o.quote(rows) }
        catch (error) {
            try {
                const reason=error instanceof Error ? error.message.match(/^[a-z][a-z0-9_]*\b/)?.[0] : undefined
                latency?.requote(assetId,path,id,Date.now(),null,reason??'quote_failed')
            } catch {}
            throw error
        }
        const requoteAt=Date.now()
        let plannedAt:number|null=null
        try {
            if (lock.isLost()) throw Error('lock_lost')
            lock.assertLock()
            const bucket = acquirePathLock(file + '.budget.lock')
            try {
                const { history, resumeDeposit, firstLive } = check()
                if (!dryRun) unlock = o.acquireAsset(quote)
                const stamp = firstLive ? { corridorRevision: corridorRevision(corridor) } : {}
                const planned = resumeDeposit ? latestStates(history).get(id)! : record('planned', { edgeBps: quote.edge, ...stamp })
                if (!resumeDeposit) plannedAt=planned.at
                return { quote, history, planned, resumeDeposit }
            } finally { bucket.release() }
        } finally { latency?.requote(assetId,path,id,requoteAt,plannedAt,null) }
    }
    function assertCanCommit(newBuy = false) {
        lock.assertLock()
        if (pending && !newBuy) return
        const state = exposure(loadRecords(file), corridor.id, new Set([id]))
        if (state.paused || hasManualReconcile(state.riskRows) || state.blocked.has(assetId)) throw Error('manual_reconcile_required')
    }
    return { plan, record, assertCanCommit, assertLock: lock.assertLock, markPending: () => { pending = true },
        isPending: () => pending, release: () => { unlock?.(); lock.release() } }
}
