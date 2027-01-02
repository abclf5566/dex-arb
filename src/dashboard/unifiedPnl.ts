import type { LedgerRecord } from '../core/ledger.ts'

export interface CorridorLedger { corridorId: string; rows: LedgerRecord[]; closedLoop?: boolean }
export interface PnlInput { ledgers: CorridorLedger[]; corridorIds?: string[] }

export const OFFSET = 28800000
export const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d
export const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const taipeiDate = (at: number) => new Date(at + OFFSET).toISOString().slice(0, 10)

type Trade = LedgerRecord & { corridorId: string }
type Group = { row: Trade; length: number }

// One file at a time, in append order. The snapshot cache uses the same fold.
export function groupDashboardRows(rows: LedgerRecord[], source: Omit<CorridorLedger, 'rows'>, groups = new Map<string, Group>()) {
    for (const r of rows) {
        if (r.dryRun === true) continue
        const corridorId = source.closedLoop ? r.corridorId || source.corridorId : source.corridorId
        if (!corridorId || !r.tradeId || r.realizedUsd != null && !finite(r.realizedUsd)) throw Error('invalid_dashboard_ledger')
        const key = JSON.stringify([corridorId, r.tradeId])
        const old = groups.get(key)
        const row = { ...r, corridorId, realizedUsd: r.realizedUsd ?? old?.row.realizedUsd }
        groups.delete(key)
        groups.set(key, { row, length: (old?.length ?? 0) + 1 })
    }
    return groups
}

export function unifiedPnl(input: PnlInput, now: number) {
    const auto = new Map<string, Group>(), loops = new Map<string, Group>()
    const ledgers = new Map<string, Trade[]>((input.corridorIds ?? []).map(id => [id, []]))
    // Files arrive in lexical order, so the later filename wins an exact tie.
    for (const source of input.ledgers) {
        if (!source.closedLoop) ledgers.set(source.corridorId, ledgers.get(source.corridorId) ?? [])
        for (const [key, group] of groupDashboardRows(source.rows, source)) {
            const selected = source.closedLoop || /^cl[12]-/.test(group.row.tradeId) ? loops : auto
            const old = selected.get(key)
            if (!old || group.row.at > old.row.at || group.row.at === old.row.at && group.length >= old.length)
                selected.set(key, group)
        }
    }
    const days = new Map<string, number>(), totals = new Map<string, number>(), daily = new Map<string, number>()
    const today = taipeiDate(now)
    let total = 0, closed = 0, count = 0, provisional = 0
    for (const selected of [auto, loops]) for (const [key, { row }] of selected) {
        const { corridorId, state, realizedUsd } = row
        if (!ledgers.has(corridorId)) ledgers.set(corridorId, [])
        // Preserve the display's single latest trade per corridor and id across kinds.
        const other = (selected === auto ? loops : auto).get(key)
        if (!other || row.at > other.row.at || row.at === other.row.at && selected === auto)
            ledgers.get(corridorId)!.push(row)
        const amount = realizedUsd ?? 0
        if (state === 'manual_reconcile_required') {
            count++
            provisional += amount
            continue
        }
        if (state === 'settled' && realizedUsd == null) throw Error('invalid_dashboard_ledger')
        if (state !== 'settled' && state !== 'aborted') continue
        if (selected === loops) { closed += amount; continue }
        const date = taipeiDate(row.at)
        total += amount
        days.set(date, (days.get(date) ?? 0) + amount)
        totals.set(corridorId, (totals.get(corridorId) ?? 0) + amount)
        if (date === today) daily.set(corridorId, (daily.get(corridorId) ?? 0) + amount)
    }
    return { ledgers, days, totals, daily, operations: {
        totalRealizedUsd: round(total), dailyPnlUsd: round(days.get(today) ?? 0), closedLoopRealizedUsd: round(closed),
        manualReconcile: { count, realizedUsd: round(provisional) },
    } }
}
