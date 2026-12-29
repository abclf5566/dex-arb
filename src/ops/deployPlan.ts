import { isDeepStrictEqual } from 'node:util'
import { openTrades, type LedgerRecord } from '../core/ledger.ts'

type WatchEvent = { event?: string; corridor?: string; timestamp?: number; ready?: boolean; mode?: string
    scanned?: number; activeSlots?: number; reason?: string }

export function parseEvents(text: string): WatchEvent[] {
    return text.split('\n').flatMap(line => {
        try {
            const e = JSON.parse(line)
            return e && typeof e.event === 'string' ? [e as WatchEvent] : []
        } catch { return [] }
    })
}

type Manifest = { pkg: { dependencies?: object; devDependencies?: object }; lock: string }
// Description and script edits do not affect installed modules.
export function reuseNodeModules(live: Manifest | undefined, next: Manifest) {
    if (!live) return false
    return live.lock === next.lock && isDeepStrictEqual(live.pkg.dependencies ?? {}, next.pkg.dependencies ?? {}) &&
        isDeepStrictEqual(live.pkg.devDependencies ?? {}, next.pkg.devDependencies ?? {})
}

type IdleRule = { corridors: string[]; now: number; quietMs: number; tickMaxAgeMs: number; allowParked?: boolean }
// Under --venue=all activeSlots stays 0, so the ledger and deferred scans decide. Missing data blocks.
export function idleBlockers(ledgers: LedgerRecord[][], events: WatchEvent[], rule: IdleRule) {
    const { now, quietMs, tickMaxAgeMs } = rule
    const out: string[] = []
    if (!rule.corridors.length) out.push('no_corridors')
    for (const rows of ledgers) for (const r of openTrades(rows)) {
        if (rule.allowParked && (r.state === 'manual_reconcile_required' || r.state === 'failed')) continue
        out.push('open_trade:' + r.tradeId + ':' + r.state)
    }
    const latest = new Map<string, WatchEvent>()
    for (const e of events) {
        if (e.event === 'scan_deferred_active_trade' && now - (e.timestamp ?? now) <= quietMs) out.push('deferred_scan:' + e.corridor)
        if (e.event === 'watch_tick') latest.set(e.corridor ?? '', e)
    }
    for (const id of new Set([...rule.corridors, ...latest.keys()])) {
        const e = latest.get(id)
        if (!e || !(now - (e.timestamp ?? -Infinity) <= tickMaxAgeMs)) out.push('no_recent_tick:' + id)
        else if (typeof e.activeSlots !== 'number') out.push('no_active_slots:' + id)
        else if (e.activeSlots > 0) out.push('active_slots:' + id)
    }
    return [...new Set(out)]
}

// Rollback is the way out of an outage, so a stopped or silent service never holds it up.
export function rollbackGate(active: string, corridors: string[], blockers: string[], force: boolean) {
    const silent = blockers.filter(b => b.startsWith('no_recent_tick:'))
    const busy = blockers.filter(b => !b.startsWith('no_recent_tick:') && !b.startsWith('no_active_slots:') && b !== 'no_corridors')
    const down = active !== 'active' ? 'service_' + active : corridors.every(id => silent.includes('no_recent_tick:' + id)) ? 'no_ticks' : ''
    if (force || down) return { wait: [], skipped: busy.length ? (force ? 'forced' : down) + ': ' + busy.join(' ') : '' }
    return { wait: busy, skipped: '' }
}

type Expectation = { corridors: string[]; rounds: number; mode: string; scanned: Record<string, number> }

export function parseScanned(spec: string | undefined, defaults: Record<string, number>): Record<string, number> {
    if (!spec) return defaults
    const out: Record<string, number> = {}
    for (const item of spec.split(',').filter(Boolean)) {
        const m = /^([a-z0-9-]+)[=:]([1-9]\d*)$/.exec(item)
        if (!m) throw Error('invalid_expected_scanned')
        out[m[1]] = Number(m[2])
    }
    return out
}

// Every expected corridor needs a trailing streak of healthy ticks.
export function evaluateTicks(events: WatchEvent[], want: Expectation) {
    const fatal: string[] = [], pending: string[] = []
    const required = [...new Set([...want.corridors, ...Object.keys(want.scanned)])]
    const streak = new Map<string, number>()
    for (const e of events) {
        const id = e.corridor ?? ''
        if (e.event === 'corridor_skipped' && required.includes(id)) fatal.push('corridor_skipped:' + id + ':' + e.reason)
        if (e.event === 'corridor_paused' || e.event === 'watch_rejected') fatal.push(e.event + ':' + id + ':' + e.reason)
        if (e.event !== 'watch_tick') continue
        if (e.mode !== want.mode) fatal.push('mode:' + id + ':' + e.mode)
        const ok = e.ready === true && (e.scanned ?? 0) >= Math.max(1, want.scanned[id] ?? 1)
        streak.set(id, ok ? (streak.get(id) ?? 0) + 1 : 0)
    }
    if (!required.length) fatal.push('no_corridors')
    for (const id of required) if ((streak.get(id) ?? 0) < want.rounds) pending.push('ticks:' + id + ':' + (streak.get(id) ?? 0))
    return { ok: !fatal.length && !pending.length, fatal, pending }
}

type ServiceState = { current: string; pid: number; active: string; restarts: number; cwd: string }
export function evaluateService(s: ServiceState, target: string, oldPid: number) {
    const out: string[] = []
    if (s.current !== target) out.push('current_mismatch')
    if (!(s.pid > 0) || s.pid === oldPid) out.push('pid_unchanged')
    if (s.active !== 'active') out.push('not_active:' + s.active)
    if (s.restarts !== 0) out.push('restarts:' + s.restarts)
    if (s.cwd !== target) out.push('cwd_mismatch')
    return out
}

// The exporter publishes the first seven characters of the release directory name.
export function dashboardProblem(body: string, release: string) {
    let commit: unknown
    try { commit = JSON.parse(body)?.commit } catch { return 'dashboard_status_unreadable' }
    return commit === release.slice(0, 7) ? '' : 'dashboard_commit:' + String(commit)
}

export function checkRelease(sha: string, proof: string, release: string) {
    if (!/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(release)) throw Error('invalid_release_sha')
    let p: { sha?: string; passed?: boolean } | undefined
    try { p = JSON.parse(proof) } catch { /* rejected below */ }
    if (p?.passed !== true || p.sha !== sha) throw Error('invalid_check_proof')
}
