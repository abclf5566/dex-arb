import { corridors } from '../core/corridors.ts'

export const expectedScanned = Object.fromEntries(corridors.map(c => [c.id, c.expectedScanned]))
const ROLLOUT_STAGES = ['checks', 'contract', 'loop'] as const
// Baseline corridors stay required even with unreadable receipts.
export const BASELINE_LOOP_CORRIDORS: readonly string[] = corridors.filter(c => c.baseline).map(c => c.id)

export function receiptStage(text: string | undefined): { stage: string; readable: boolean } {
    try {
        const stage = text && JSON.parse(text)?.stage
        if (ROLLOUT_STAGES.includes(stage)) return { stage, readable: true }
    } catch {}
    return { stage: 'none', readable: false }
}

type CorridorStage = { id: string; stage: string; required: boolean; baseline: boolean }

export function corridorStages(ids: string[], receipts: Record<string, string | undefined>,
    baseline: readonly string[] = BASELINE_LOOP_CORRIDORS): CorridorStage[] {
    return ids.map(id => {
        const { stage } = receiptStage(receipts[id])
        const base = baseline.includes(id)
        return { id, stage, baseline: base, required: base || stage === 'loop' }
    })
}

type WatchEvent = { event?: string; corridor?: string; ready?: boolean; mode?: string
    scanned?: number; activeSlots?: number; reason?: string }
type Expectation = { corridors: string[]; rounds: number; mode: string; scanned: Record<string, number> }

const lastStatus = (events: WatchEvent[], id: string) =>
    events.filter(e => e.corridor === id && ['corridor_skipped','corridor_paused','watch_tick'].includes(e.event ?? '')).at(-1)

export function evaluateStages(events: WatchEvent[], want: Expectation, stages: CorridorStage[]) {
    const fatal: string[] = [], pending: string[] = []
    const ids = [...new Set([...want.corridors, ...Object.keys(want.scanned)])]
    const required = ids.filter(id => stages.some(s => s.id === id && s.required))
    const missing = ids.filter(id => !stages.some(s => s.id === id))
    const streak = new Map<string, number>(), deferred = new Set<string>()
    for (const e of events) {
        const id = e.corridor ?? ''
        const optional = !!id && !stages.some(s => s.id === id && s.required)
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
    if (!required.length && !stages.some(s => !s.required) && !missing.length) fatal.push('no_corridors')
    for (const id of required) if ((streak.get(id) ?? 0) < want.rounds) pending.push('ticks:' + id + ':' + (streak.get(id) ?? 0))
    const optional = [
        ...stages.filter(s => !s.required).map(s => s.id + ': optional (stage=' + s.stage + ') status=' + status(events, s.id, want)),
        ...missing.map(id => id + ': optional (stage=none) status=absent'),
    ]
    return { ok: !fatal.length && !pending.length, fatal, pending, optional, required }
}

function status(events: WatchEvent[], id: string, want: Expectation) {
    const t = lastStatus(events, id)
    if (!t) return 'no_tick'
    if (t.event !== 'watch_tick') return t.event + (t.reason ? ':' + t.reason : '')
    return t.ready === true && t.mode === want.mode ? 'ready scanned=' + (t.scanned ?? 0) : 'not_ready'
}

export function idleScope(stages: CorridorStage[], events: WatchEvent[]) {
    const held = (s: CorridorStage) => ['corridor_skipped', 'corridor_paused'].includes(lastStatus(events, s.id)?.event ?? '')
    const ignored = stages.filter(s => !s.required || held(s))
    return {
        checked: stages.filter(s => !ignored.includes(s)).map(s => s.id),
        optional: ignored.map(s => s.id + ': optional (stage=' + s.stage + ')' + (held(s) ? ' status=held' : '')),
        ignored: ignored.map(s => s.id),
    }
}

const TICK_BLOCKER = /^(no_recent_tick|no_active_slots|active_slots|deferred_scan):(.+)$/
export function idleProblems(blockers: string[], scope: { checked: string[]; ignored: string[] }, stages: CorridorStage[]) {
    return blockers.filter(b => {
        if (b === 'no_corridors') return scope.checked.length > 0 || stages.length === 0
        const m = TICK_BLOCKER.exec(b)
        return !m || scope.checked.includes(m[2])
    })
}

export function corridorRunState(exchange: string, required: boolean, credentialsMissing: boolean) {
    if (credentialsMissing) return { state: 'skipped', reason: exchange + '_credentials_missing' }
    if (!required) return { state: 'paused', reason: 'rollout_required_loop' }
    return { state: 'active', reason: null }
}
