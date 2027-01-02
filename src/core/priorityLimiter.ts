import { observation } from './latencyLog.ts'

export const DEFAULT_MAX_CONCURRENCY = 12
export const DEFAULT_EXECUTION_RESERVE = 3
const DEFAULT_AFTERMATH_CONCURRENCY = 10
const DEFAULT_BACKOFF_BASE_MS = 250
const DEFAULT_BACKOFF_MAX_MS = 5000

export function aftermathConcurrency(value = DEFAULT_AFTERMATH_CONCURRENCY): number {
    if (!Number.isInteger(value) || value < 2) throw Error('invalid_aftermath_concurrency')
    return value
}

export type PriorityTier = 'execution' | 'scan'
export type PriorityRunOptions = {
    tier: PriorityTier
    kind: string
    asset?: string
    service?: string
    signal?: AbortSignal
}
export type PriorityLimiterOptions = {
    maxConcurrency?: number
    executionReserve?: number
    serviceLimits?: Record<string, number>
    backoffBaseMs?: number
    backoffMaxMs?: number
    random?: () => number
    now?: () => number
    onExecQueue?: (entry: { waitMs: number; kind: string; service?: string }) => void
}
export type PriorityLimiter = {
    run<T>(req: PriorityRunOptions, fn: (signal: AbortSignal) => Promise<T>): Promise<T>
    beginExecution(asset: string): () => void
    reportServiceStatus(service: string, status: number): void
    stats(): {
        activeTotal: number
        activeExec: number
        activeScan: number
        queuedExec: number
        queuedScan: number
        preparingAssets: number
        maxConcurrency: number
        executionReserve: number
        effectiveScanLimit: number
        serviceErrors: Record<string, number>
        serviceBackoffCount: Record<string, number>
    }
}

type Waiter = { service?: string; grant: () => void }

export function createPriorityLimiter(options: PriorityLimiterOptions = {}): PriorityLimiter {
    const { maxConcurrency = DEFAULT_MAX_CONCURRENCY, executionReserve = DEFAULT_EXECUTION_RESERVE, onExecQueue } = options
    const { backoffBaseMs = DEFAULT_BACKOFF_BASE_MS, backoffMaxMs = DEFAULT_BACKOFF_MAX_MS, random = Math.random, now = Date.now } = options
    const limits = new Map(Object.entries(options.serviceLimits ?? {}))
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 2 ||
        !Number.isInteger(executionReserve) || executionReserve < 1 || executionReserve >= maxConcurrency ||
        !Number.isFinite(backoffBaseMs) || backoffBaseMs <= 0 || !Number.isFinite(backoffMaxMs) || backoffMaxMs < backoffBaseMs ||
        [...limits.values()].some(limit => !Number.isInteger(limit) || limit < 1)) {
        throw Error('invalid_limiter_config')
    }

    const baseScanLimit = maxConcurrency - executionReserve
    const preparingAssets = new Map<string, number>()
    const scans = new Map<string | undefined, Set<AbortController>>()
    const activeService = new Map<string, number>()
    const serviceErrors = new Map<string, number>()
    const serviceBackoffCount = new Map<string, number>()
    const backoffs = new Map<string, { streak: number; until: number }>()
    const queues = { execution: new Set<Waiter>(), scan: new Set<Waiter>() }
    let activeExec = 0, activeScan = 0

    function effectiveScanLimit(base = baseScanLimit) {
        return preparingAssets.size || activeExec ? Math.max(1, Math.floor(base / 2)) : base
    }

    function available(tier: PriorityTier) {
        return activeExec + activeScan < maxConcurrency && (tier === 'execution' || activeScan < effectiveScanLimit())
    }

    function serviceAvailable(tier: PriorityTier, service?: string) {
        if (service === undefined) return true
        const limit = limits.get(service) ?? Infinity
        const active = activeService.get(service) ?? 0
        if (tier === 'execution') return active < limit
        const backoff = backoffs.get(service)
        if (backoff && now() < backoff.until) return false
        const reserve = limit >= 2 ? Math.min(executionReserve, limit - 1) : 0
        return active < effectiveScanLimit(limit - reserve)
    }

    function drain() {
        for (const tier of ['execution', 'scan'] as const) {
            for (const waiter of queues[tier]) {
                if (!available(tier)) break
                if (!serviceAvailable(tier, waiter.service)) continue
                queues[tier].delete(waiter)
                waiter.grant()
            }
        }
    }

    async function run<T>(req: PriorityRunOptions, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const { tier, asset, service, kind, signal: parent } = req
        if (tier === 'scan' && asset && preparingAssets.has(asset)) throw Error('scan_paused_for_execution')
        if (parent?.aborted) throw parent.reason ?? Error('aborted')

        const enqueuedAt = now()
        const controller = tier === 'scan' ? new AbortController() : undefined
        const signal = controller?.signal ?? parent ?? new AbortController().signal
        const forwardAbort = () => controller?.abort(parent?.reason ?? Error('aborted'))
        if (controller) {
            const group = scans.get(asset) ?? new Set<AbortController>()
            group.add(controller)
            scans.set(asset, group)
            parent?.addEventListener('abort', forwardAbort, { once: true })
        }

        let acquired = false, waitMs = 0
        function acquire() {
            acquired = true
            if (tier === 'execution') activeExec++
            else activeScan++
            if (tier === 'execution' || service === 'aftermath') waitMs = Math.max(0, now() - enqueuedAt)
            if (service !== undefined) activeService.set(service, (activeService.get(service) ?? 0) + 1)
        }

        try {
            if (available(tier) && serviceAvailable(tier, service)) acquire()
            else {
                // Reserve synchronously in drain, then resume in the submitting tick's async context.
                await new Promise<void>((resolve, reject) => {
                    const queue = queues[tier]
                    const cancel = () => {
                        queue.delete(waiter)
                        reject(signal.reason ?? Error('aborted'))
                    }
                    const waiter = { service, grant() {
                        signal.removeEventListener('abort', cancel)
                        acquire()
                        resolve()
                    } }
                    queue.add(waiter)
                    signal.addEventListener('abort', cancel, { once: true })
                })
            }
            if (tier === 'execution') {
                if (onExecQueue) onExecQueue({ waitMs, kind, service })
                else observation()?.execQueue(waitMs, kind)
            } else if (service === 'aftermath') observation()?.aftermath.scanWaits.push(waitMs)
            signal.throwIfAborted()
            return await fn(signal)
        } finally {
            if (controller) {
                parent?.removeEventListener('abort', forwardAbort)
                const group = scans.get(asset)!
                group.delete(controller)
                if (!group.size) scans.delete(asset)
            }
            if (acquired) {
                if (tier === 'execution') activeExec--
                else activeScan--
                if (service !== undefined) {
                    const remaining = activeService.get(service)! - 1
                    if (remaining) activeService.set(service, remaining)
                    else activeService.delete(service)
                }
                drain()
            }
        }
    }

    function beginExecution(asset: string) {
        preparingAssets.set(asset, (preparingAssets.get(asset) ?? 0) + 1)
        for (const controller of scans.get(asset) ?? []) controller.abort(Error('scan_paused_for_execution'))
        let released = false
        return () => {
            if (released) return
            released = true
            const remaining = preparingAssets.get(asset)! - 1
            if (remaining) preparingAssets.set(asset, remaining)
            else preparingAssets.delete(asset)
            drain()
        }
    }

    return {
        run, beginExecution,
        reportServiceStatus(service, status) {
            const prev = backoffs.get(service)
            if (status >= 200 && status < 400 && prev) prev.streak = 0
            if (status !== 429 && !(status >= 500 && status < 600)) return
            serviceErrors.set(service, (serviceErrors.get(service) ?? 0) + 1)
            serviceBackoffCount.set(service, (serviceBackoffCount.get(service) ?? 0) + 1)
            const streak = (prev?.streak ?? 0) + 1
            const raw = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (streak - 1))
            const delayMs = Math.max(1, Math.round(raw * (0.5 + 0.5 * random())))
            const until = Math.max(prev?.until ?? -Infinity, now() + delayMs)
            backoffs.set(service, { streak, until })
            setTimeout(drain, Math.max(1, until - now())).unref()
            observation()?.emit('latency_service_backoff', { service, status, streak, delayMs })
        },
        stats() {
            return {
                activeTotal: activeExec + activeScan, activeExec, activeScan,
                queuedExec: queues.execution.size, queuedScan: queues.scan.size, preparingAssets: preparingAssets.size,
                maxConcurrency, executionReserve, effectiveScanLimit: effectiveScanLimit(), serviceErrors: Object.fromEntries(serviceErrors),
                serviceBackoffCount: Object.fromEntries(serviceBackoffCount)
            }
        }
    }
}
