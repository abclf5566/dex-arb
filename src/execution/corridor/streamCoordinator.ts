import type { latencyTick } from '../../core/latencyLog.ts'
import type { PriorityLimiter } from '../../core/priorityLimiter.ts'
import { rank, splitTrials, summary, type Choice, type Leg } from '../../core/routing.ts'
import type { Route, ScanQuotes } from './watchScanner.ts'

const DEFAULT_COORDINATOR_WAIT_MS = 400
const MIN_COORDINATOR_WAIT_MS = 300
const MAX_COORDINATOR_WAIT_MS = 500
const MAX_QUOTE_AGE_MS = 1500

export function coordinatorWait(waitMs = DEFAULT_COORDINATOR_WAIT_MS) {
    if (!Number.isFinite(waitMs) || waitMs < MIN_COORDINATOR_WAIT_MS || waitMs > MAX_COORDINATOR_WAIT_MS)
        throw Error('invalid_coordinator_wait')
    return waitMs
}

type Reservation = { ok: true; tradeId: string; release: () => void }
export type StreamAssetSubmission = {
    venue: string; tickId: string; asset: string; symbol: string; quotedAt: number
    routes: Route[]; trials: Choice[]; usd: number; threshold: number; remaining: number
    signal: AbortSignal
    latency?: ReturnType<typeof latencyTick>
    log: (event: string, data: object) => void
    eligible: (path: 1 | 2, usd: number) => boolean
    tryReserve: (choice: Choice, leg: Leg) => Reservation | { ok: false; reason: string }
    execute: (choice: Choice, leg: Leg, tradeId: string) => Promise<boolean>
}
type Entry = StreamAssetSubmission & { submittedAt: number; timestamps: Map<1 | 2, number> }
type Bucket = { items: Map<string, Entry>; resolve: () => void; pending: Promise<void>; timer?: ReturnType<typeof setTimeout> }
type Options = {
    waitMs?: number; maxQuoteAgeMs?: number; now?: () => number; limiter?: PriorityLimiter; splitTrialsFn?: typeof splitTrials
}

function merge(previous: Entry | undefined, item: StreamAssetSubmission, submittedAt: number): Entry {
    const timestamps = previous?.timestamps ?? new Map<1 | 2, number>()
    const paths = new Set([...item.routes, ...item.trials].map(x => x.path))
    for (const path of paths) {
        if (item.quotedAt < (timestamps.get(path) ?? -Infinity)) paths.delete(path)
        else timestamps.set(path, item.quotedAt)
    }
    const updated = !previous || item.quotedAt >= previous.quotedAt ? { ...item, submittedAt } : previous
    function combine<T extends { path: 1 | 2 }>(old: T[] = [], incoming: T[]) {
        return [...old.filter(x => !paths.has(x.path)), ...incoming.filter(x => paths.has(x.path))]
    }
    return { ...updated, timestamps, routes: combine(previous?.routes, item.routes), trials: combine(previous?.trials, item.trials) }
}

export function streamCoordinator(count: number, options: Options = {}) {
    const waitMs = coordinatorWait(options.waitMs)
    const { maxQuoteAgeMs = MAX_QUOTE_AGE_MS, now = Date.now, splitTrialsFn = splitTrials } = options
    const active = new Map<string, Promise<void>>()
    const assets = new Set<string>()
    const knownVenues = new Set<string>()
    const venueTicks = new Map<string, { tickId: string; remainingAssets: Set<string>; round?: number; quotes?: ScanQuotes }>()
    const buckets = new Map<string, Bucket>()
    const comparing = new Set<Bucket>()
    let stopping = false

    function canReport(asset: string, bucket: Bucket) {
        if (count <= 1) return false
        if (knownVenues.size < count) return true
        for (const venue of knownVenues) {
            if (bucket.items.has(venue) || active.has(venue)) continue
            const tick = venueTicks.get(venue)
            if (!tick || tick.remainingAssets.has(asset)) return true
        }
        return false
    }

    function hasCandidate(bucket: Bucket) {
        for (const { trials, threshold, usd } of bucket.items.values()) {
            if (trials.some(t => t.profit > 0 && t.edge >= threshold && t.usd <= usd)) return true
        }
        return false
    }

    function available(item: StreamAssetSubmission) {
        if (stopping || item.signal.aborted) return false
        const reason = active.has(item.venue) ? 'venue_busy' : now() - item.quotedAt > maxQuoteAgeMs ? 'stale_quote' : undefined
        if (!reason) return true
        const trial = item.trials.find(t => t.edge >= item.threshold && t.usd <= item.usd)
        if (trial) item.latency?.selectedBlocked(item.asset, trial.path, reason)
        return false
    }

    async function compareAsset(asset: string, entries: Entry[]) {
        const current = entries.filter(available)
        if (!current.length) return
        const coordinatorStartedAt = now(), batchVenues = current.map(r => r.venue)
        for (const { latency, submittedAt } of current) {
            latency?.emit('latency_coordinator', { submittedAt, coordinatorStartedAt,
                coordinatorWaitMs: coordinatorStartedAt - submittedAt, batchVenues, asset })
        }
        const { usd, threshold, log } = current[0]
        const peers = new Map(current.map(item => [item.venue, item]))
        const qualified = current.filter(item => item.trials.some(t => t.path === 2 && t.edge >= threshold &&
            t.usd <= usd && t.usd <= item.remaining && item.eligible(2, t.usd)))
        const splits = qualified.length < 2 ? [] : await splitTrialsFn(current.flatMap(r => r.routes), usd,
            AbortSignal.any(current.map(r => r.signal)))
        const sorted = rank([...current.flatMap(r => r.trials), ...splits], threshold)

        // From the first claim check through publication of all busy venues, never yield to another comparison.
        if (stopping || !sorted.length) return
        if (assets.has(asset)) {
            peers.get(sorted[0].legs[0].venue)?.latency?.selectedBlocked(asset, sorted[0].path, 'asset_inflight')
            return
        }
        candidates: for (const choice of sorted) {
            const { path, legs } = choice
            for (const leg of legs) {
                const peer = peers.get(leg.venue)!
                const reason = peer.signal.aborted ? 'stopped' : active.has(leg.venue) ? 'venue_busy'
                    : now() - (peer.timestamps.get(path) ?? peer.quotedAt) > maxQuoteAgeMs ? 'stale_quote'
                    : choice.usd > usd || leg.usd > peer.remaining ? 'insufficient_budget'
                    : !peer.eligible(path, choice.usd) ? 'cooldown' : undefined
                if (reason) {
                    peer.latency?.selectedBlocked(asset, path, reason)
                    continue candidates
                }
            }
            const reserved: Reservation[] = []
            const release = () => {
                for (const r of reserved) {
                    try { r.release() } catch { log('route_aborted', { reason: 'reservation_release_failed' }) }
                }
            }
            try {
                for (const leg of legs) {
                    const peer = peers.get(leg.venue)!
                    const result = peer.tryReserve(choice, leg)
                    if (!result.ok) {
                        release()
                        peer.latency?.selectedBlocked(asset, path, result.reason)
                        continue candidates
                    }
                    reserved.push(result)
                }
            } catch (error) {
                release()
                throw error
            }
            assets.add(choice.asset)
            let releaseLimiter: (() => void) | undefined
            try { releaseLimiter = options.limiter?.beginExecution(choice.asset) }
            catch (error) {
                assets.delete(choice.asset)
                release()
                throw error
            }
            const task = Promise.resolve().then(async () => {
                for (const [i, leg] of legs.entries()) {
                    const peer = peers.get(leg.venue)!
                    if (peer.signal.aborted || !await peer.execute(choice, leg, reserved[i].tradeId)) {
                        log('route_aborted', { venue: leg.venue, reason: 'leg_not_settled' })
                        break
                    }
                }
            }).catch(() => log('route_aborted', { reason: 'execution_failed' })).finally(() => {
                try {
                    release()
                    releaseLimiter?.()
                } finally {
                    assets.delete(choice.asset)
                    for (const leg of legs) active.delete(leg.venue)
                }
            })
            for (const leg of legs) active.set(leg.venue, task)
            log('route_comparison', { asset, venues: batchVenues, splitCount: splits.length, selected: summary(choice) })
            flushReady()
            return
        }
    }

    function flush(asset: string, bucket: Bucket) {
        clearTimeout(bucket.timer)
        buckets.delete(asset)
        comparing.add(bucket)
        const entries = [...bucket.items.values()]
        void compareAsset(asset, entries).catch(() => entries[0].log('route_aborted', { reason: 'comparison_failed' })).finally(() => {
            comparing.delete(bucket)
            bucket.resolve()
        })
    }

    function flushReady() {
        for (const [asset, bucket] of buckets) if (!canReport(asset, bucket)) flush(asset, bucket)
    }

    function submitAsset(item: StreamAssetSubmission): Promise<void> {
        const { asset, venue } = item
        venueTicks.get(venue)?.remainingAssets.delete(asset)
        if (stopping || item.signal.aborted) return Promise.resolve()
        let bucket = buckets.get(asset)
        if (!available(item)) {
            if (bucket && !canReport(asset, bucket)) flush(asset, bucket)
            return Promise.resolve()
        }
        const submittedAt = now()
        item.latency?.emit('latency_dispatch', { submittedAt, assets: 1, asset })
        if (!bucket) {
            let resolve!: () => void
            const pending = new Promise<void>(done => { resolve = done })
            bucket = { items: new Map(), resolve, pending }
            buckets.set(asset, bucket)
        }
        bucket.items.set(venue, merge(bucket.items.get(venue), item, submittedAt))
        if (!canReport(asset, bucket) || !hasCandidate(bucket)) flush(asset, bucket)
        else bucket.timer ??= setTimeout(() => flush(asset, bucket), waitMs)
        return bucket.pending
    }

    return {
        registerTick(venue: string, tickId: string, expectedAssets: readonly string[], round?: number) {
            knownVenues.add(venue)
            // Staggered corridors can overlap adjacent rounds. Join only an active peer in this round.
            const peer = [...venueTicks.values()].find(t => t.round === round && t.quotes)
            const quotes: ScanQuotes = peer?.quotes ?? new Map()
            venueTicks.set(venue, { tickId, remainingAssets: new Set(expectedAssets), round, quotes })
            flushReady()
            return quotes
        },
        finishTick(venue: string, tickId: string) {
            const tick = venueTicks.get(venue)
            if (tick?.tickId !== tickId) return
            delete tick.quotes
            tick.remainingAssets.clear()
            flushReady()
        },
        submitAsset,
        busy: (venue: string) => active.has(venue),
        stop() {
            stopping = true
            for (const bucket of buckets.values()) {
                clearTimeout(bucket.timer)
                bucket.resolve()
            }
            for (const bucket of comparing) bucket.resolve()
            buckets.clear()
        },
        async drain(venue?: string) {
            if (venue !== undefined) await active.get(venue)
            else await Promise.all(active.values())
        }
    }
}
