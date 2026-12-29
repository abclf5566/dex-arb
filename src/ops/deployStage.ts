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

// Required corridors keep the previous rule exactly. Optional corridors (stage below loop) never fail or hold
// verification, but each is reported as "<id>: optional (stage=<x|none>) status=<...>".
export function evaluateStages(events: WatchEvent[], want: Expectation, stages: CorridorStage[]) {
    const fatal: string[] = [], pending: string[] = []
    const required = [...new Set([...want.corridors, ...Object.keys(want.scanned)])].filter(id => stages.find(s => s.id === id)?.required ?? true)
    const streak = new Map<string, number>()
    for (const e of events) {
        const id = e.corridor ?? ''
        const optional = stages.some(s => s.id === id && !s.required)
        if (e.event === 'corridor_skipped' && required.includes(id)) fatal.push('corridor_skipped:' + id + ':' + e.reason)
        if ((e.event === 'corridor_paused' || e.event === 'watch_rejected') && !optional) fatal.push(e.event + ':' + id + ':' + e.reason)
        if (e.event !== 'watch_tick') continue
        if (e.mode !== want.mode && !optional) fatal.push('mode:' + id + ':' + e.mode)
        const ok = e.ready === true && (e.scanned ?? 0) >= Math.max(1, want.scanned[id] ?? 1)
        streak.set(id, ok ? (streak.get(id) ?? 0) + 1 : 0)
    }
    if (!required.length && !stages.some(s => !s.required)) fatal.push('no_corridors')
    for (const id of required) if ((streak.get(id) ?? 0) < want.rounds) pending.push('ticks:' + id + ':' + (streak.get(id) ?? 0))
    const optional = stages.filter(s => !s.required).map(s => s.id + ': optional (stage=' + s.stage + ') status=' + optionalStatus(events, s.id, want))
    return { ok: !fatal.length && !pending.length, fatal, pending, optional, required }
}

function optionalStatus(events: WatchEvent[], id: string, want: Expectation) {
    const mine = events.filter(e => e.corridor === id)
    const last = mine.filter(e => e.event === 'corridor_skipped' || e.event === 'corridor_paused').at(-1)
    const ticks = mine.filter(e => e.event === 'watch_tick')
    if (last && (!ticks.length || mine.lastIndexOf(last) > mine.lastIndexOf(ticks.at(-1)!)))
        return last.event + (last.reason ? ':' + last.reason : '')
    if (!ticks.length) return 'no_tick'
    const t = ticks.at(-1)!
    return t.ready === true && t.mode === want.mode ? 'ready scanned=' + (t.scanned ?? 0) : 'not_ready'
}
