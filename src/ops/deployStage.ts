// Deploy verification judges each corridor by its rollout receipt (ledger/rollout/<corridor>.json, field "stage").
const ROLLOUT_STAGES = ['checks', 'contract', 'loop'] as const
// Live corridors that predate stage-aware verification. They stay required even if their receipt cannot be read,
// so a missing or unreadable ledger can never turn a trading corridor into an optional one.
export const BASELINE_LOOP_CORRIDORS: readonly string[] = ['kucoin-sui', 'gate-sui', 'bybit-sui']

type StageRead = { stage: string; readable: boolean }

// Missing, unreadable or malformed receipts count as "none".
export function receiptStage(text: string | undefined): StageRead {
    if (text === undefined) return { stage: 'none', readable: false }
    try {
        const stage = JSON.parse(text)?.stage
        return typeof stage === 'string' && (ROLLOUT_STAGES as readonly string[]).includes(stage)
            ? { stage, readable: true } : { stage: 'none', readable: false }
    } catch { return { stage: 'none', readable: false } }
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

type WatchEvent = { event?: string; corridor?: string; ready?: boolean; mode?: string; scanned?: number; reason?: string }
type Expectation = { corridors: string[]; rounds: number; mode: string; scanned: Record<string, number> }

// A corridor the checked release does not ship (for example bitget-sui on an older release) is optional there.
const absent = (stages: CorridorStage[], want: Expectation) =>
    [...new Set([...want.corridors, ...Object.keys(want.scanned)])].filter(id => !stages.some(s => s.id === id))
// Only a corridor present in the checked release and required by its receipt must pass.
const requiredIds = (stages: CorridorStage[], want: Expectation) =>
    [...new Set([...want.corridors, ...Object.keys(want.scanned)])].filter(id => stages.some(s => s.id === id && s.required))
// An event without a corridor (watch_rejected) is never optional.
const optionalEvent = (stages: CorridorStage[], id: string) => !!id && !stages.some(s => s.id === id && s.required)

// The latest skip or pause of this corridor is newer than its latest tick (or it never ticked).
function held(events: WatchEvent[], id: string) {
    const mine = events.filter(e => e.corridor === id)
    const last = mine.filter(e => e.event === 'corridor_skipped' || e.event === 'corridor_paused').at(-1)
    const ticks = mine.filter(e => e.event === 'watch_tick')
    return !!last && (!ticks.length || mine.lastIndexOf(last) > mine.lastIndexOf(ticks.at(-1)!))
}

// Required corridors keep the previous rule exactly. Optional corridors (stage below loop, or absent from the
// release) never fail or hold verification, but each is reported as "<id>: optional (stage=<x|none>) status=<...>".
export function evaluateStages(events: WatchEvent[], want: Expectation, stages: CorridorStage[]) {
    const fatal: string[] = [], pending: string[] = []
    const required = requiredIds(stages, want)
    const streak = new Map<string, number>()
    for (const e of events) {
        const id = e.corridor ?? ''
        const optional = optionalEvent(stages, id)
        if (e.event === 'corridor_skipped' && required.includes(id)) fatal.push('corridor_skipped:' + id + ':' + e.reason)
        if ((e.event === 'corridor_paused' || e.event === 'watch_rejected') && !optional) fatal.push(e.event + ':' + id + ':' + e.reason)
        if (e.event !== 'watch_tick') continue
        if (e.mode !== want.mode && !optional) fatal.push('mode:' + id + ':' + e.mode)
        const ok = e.ready === true && (e.scanned ?? 0) >= Math.max(1, want.scanned[id] ?? 1)
        streak.set(id, ok ? (streak.get(id) ?? 0) + 1 : 0)
    }
    const missing = absent(stages, want)
    if (!required.length && !stages.some(s => !s.required) && !missing.length) fatal.push('no_corridors')
    for (const id of required) if ((streak.get(id) ?? 0) < want.rounds) pending.push('ticks:' + id + ':' + (streak.get(id) ?? 0))
    const optional = [
        ...stages.filter(s => !s.required).map(s => s.id + ': optional (stage=' + s.stage + ') status=' + optionalStatus(events, s.id, want)),
        ...missing.map(id => id + ': optional (stage=none) status=absent'),
    ]
    return { ok: !fatal.length && !pending.length, fatal, pending, optional, required }
}

function optionalStatus(events: WatchEvent[], id: string, want: Expectation) {
    if (held(events, id)) {
        const last = events.filter(e => e.corridor === id && (e.event === 'corridor_skipped' || e.event === 'corridor_paused')).at(-1)!
        return last.event + (last.reason ? ':' + last.reason : '')
    }
    const ticks = events.filter(e => e.corridor === id && e.event === 'watch_tick')
    if (!ticks.length) return 'no_tick'
    const t = ticks.at(-1)!
    return t.ready === true && t.mode === want.mode ? 'ready scanned=' + (t.scanned ?? 0) : 'not_ready'
}

// Idle and tick checks look only at required corridors that are not currently skipped or paused.
// Optional corridors stay listed so the output still shows them.
export function idleScope(stages: CorridorStage[], events: WatchEvent[]) {
    const ignored = stages.filter(s => !s.required || held(events, s.id))
    return {
        checked: stages.filter(s => !ignored.includes(s)).map(s => s.id),
        optional: ignored.map(s => s.id + ': optional (stage=' + s.stage + ')' + (held(events, s.id) ? ' status=held' : '')),
        ignored: ignored.map(s => s.id),
    }
}

const TICK_BLOCKER = /^(no_recent_tick|no_active_slots|active_slots|deferred_scan):(.+)$/
// Drops tick and deferred-scan blockers of corridors outside the checked set, including corridors the release lacks.
export function idleProblems(blockers: string[], scope: { checked: string[]; ignored: string[] }, stages: CorridorStage[]) {
    return blockers.filter(b => {
        if (b === 'no_corridors') return scope.checked.length > 0 || stages.length === 0
        const m = TICK_BLOCKER.exec(b)
        return !m || scope.checked.includes(m[2])
    })
}

// Dashboard state. Only fixed reason codes are returned, never credential or env values.
export function corridorRunState(exchange: string, required: boolean, credentialsMissing: boolean) {
    if (credentialsMissing) return { state: 'skipped', reason: exchange + '_credentials_missing' }
    if (!required) return { state: 'paused', reason: 'rollout_required_loop' }
    return { state: 'active', reason: null }
}
