import { corridors } from '../core/corridors.ts'

export const expectedScanned = Object.fromEntries(corridors.map(c => [c.id, c.expectedScanned]))

type Profile = { id: string; required: boolean }
type WatchEvent = { event?: string; corridor?: string; ready?: boolean; mode?: string
    scanned?: number; activeSlots?: number; reason?: string }
type Expectation = { corridors: Profile[]; rounds: number; mode: string; scanned: Record<string, number> }

const lastStatus = (events: WatchEvent[], id: string) =>
    events.filter(e => e.corridor === id && ['corridor_skipped','corridor_paused','watch_tick'].includes(e.event ?? '')).at(-1)

export function evaluateCorridors(events: WatchEvent[], want: Expectation) {
    const fatal: string[] = [], pending: string[] = []
    const required = want.corridors.filter(c => c.required).map(c => c.id)
    const missing = Object.keys(want.scanned).filter(id => !want.corridors.some(c => c.id === id))
    const streak = new Map<string, number>(), deferred = new Set<string>()
    for (const e of events) {
        const id = e.corridor ?? ''
        const optional = !!id && !required.includes(id)
        if (e.event === 'corridor_skipped' && required.includes(id)) fatal.push('corridor_skipped:' + id + ':' + e.reason)
        if ((e.event === 'corridor_paused' || e.event === 'watch_rejected') && !optional) fatal.push(e.event + ':' + id + ':' + e.reason)
        const rounds = streak.get(id) ?? 0
        if (e.event === 'scan_deferred_active_trade') {
            deferred.add(id)
            streak.set(id, rounds + 1)
        }
        if (e.event !== 'watch_tick') continue
        if (e.mode !== want.mode && !optional) fatal.push('mode:' + id + ':' + e.mode)
        const paired = deferred.delete(id)
        const healthy = paired || (e.activeSlots ?? 0) > 0 || (e.scanned ?? 0) >= Math.max(1, want.scanned[id] ?? 1)
        streak.set(id, e.ready === true && e.mode === want.mode && healthy ? rounds + (paired ? 0 : 1) : 0)
    }
    if (!want.corridors.length) fatal.push('no_corridors')
    for (const id of required) if ((streak.get(id) ?? 0) < want.rounds) pending.push('ticks:' + id + ':' + (streak.get(id) ?? 0))
    const optional = [
        ...want.corridors.filter(s => !s.required).map(s => s.id + ': optional status=' + status(events, s.id, want)),
        ...missing.map(id => id + ': optional status=absent'),
    ]
    return { ok: !fatal.length && !pending.length, fatal, pending, optional, required }
}

function status(events: WatchEvent[], id: string, want: Expectation) {
    const t = lastStatus(events, id)
    if (!t) return 'no_tick'
    if (t.event !== 'watch_tick') return t.event + (t.reason ? ':' + t.reason : '')
    return t.ready === true && t.mode === want.mode ? 'ready scanned=' + (t.scanned ?? 0) : 'not_ready'
}

export function idleScope(profiles: Profile[]) {
    return {
        checked: profiles.filter(c => c.required).map(c => c.id),
        optional: profiles.filter(c => !c.required).map(c => c.id + ': optional'),
    }
}

const TICK_BLOCKER = /^(no_recent_tick|no_active_slots|active_slots|deferred_scan):(.+)$/
export function idleProblems(blockers: string[], scope: ReturnType<typeof idleScope>) {
    return blockers.filter(b => {
        if (b === 'no_corridors') return scope.checked.length > 0 || scope.optional.length === 0
        const m = TICK_BLOCKER.exec(b)
        return !m || scope.checked.includes(m[2])
    })
}
