import { abortable } from './execTimeout.ts'
import { cents } from '../../core/corridors.ts'
import type { latencyTick } from '../../core/latencyLog.ts'
import { tradeId } from '../../core/ledger.ts'
import type { PriorityLimiter } from '../../core/priorityLimiter.ts'
import { readTxReceipt } from './suiSwapAdapter.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { runCorridorTrade } from './engine.ts'
import type { StreamAssetSubmission } from './streamCoordinator.ts'
import { wrapAftermathQuote, type createRoleSuiGraphql } from './suiClients.ts'
import type { ResolvedSuiTarget as Target } from './discovery.ts'
import { scanStream, type ScanAssetEvent, type ScanReport } from './watchScanner.ts'
import type { watchSetup } from './watchSetup.ts'
import type { tickDeadline } from './watchReport.ts'
import type { Slot, WatchDeps } from './watchTypes.ts'

export type StreamResult = Awaited<ReturnType<typeof runCorridorTrade>>
type StreamTick = {
    args: Parameters<typeof scanStream>
    d: WatchDeps
    profile: ReturnType<typeof watchSetup>['profile']
    config: ReturnType<typeof watchSetup>['config']
    streamRouter: NonNullable<WatchDeps['streamRouter']>
    limiter: PriorityLimiter
    scanQuoteTimeoutMs: number
    execution: ReturnType<typeof watchExecution>
    signal: AbortSignal
    bounded: ReturnType<typeof tickDeadline>['bounded']
    tickId: string
    latency: ReturnType<typeof latencyTick>
    log: StreamAssetSubmission['log']
    now: () => number
    slots: Slot[]
    blocked: ReadonlySet<string>
    remaining: number
    getRemaining: () => number
    pulse: () => void
    onResult: (result: StreamResult, path: 1 | 2, target: Target) => void
    onError: (error: unknown, path: 1 | 2, target: Target) => void
}

export function watchExecution(d: WatchDeps, profile: StreamTick['profile'], config: StreamTick['config'],
    execGql: ReturnType<typeof createRoleSuiGraphql>, limiter: PriorityLimiter, signal: AbortSignal,
    api: StreamTick['args'][4], execQuoteTimeoutMs: number) {
    const live = config.liveTradingEnabled
    const fetchAftermathQuote: typeof api.fetchAftermathQuote = async (from, to, amount, options) => {
        const asset = from === SUI_TOKEN.coinType ? to : from
        const parent = options?.signal ? AbortSignal.any([signal, options.signal]) : signal
        const requestQuote = (sig: AbortSignal) => {
            const combined = sig === parent ? sig : AbortSignal.any([parent, sig])
            return abortable(combined, () => api.fetchAftermathQuote(from, to, amount, {
                timeoutMs: options?.timeoutMs ?? execQuoteTimeoutMs, signal: combined,
                onStatus(status) {
                    limiter.reportServiceStatus('aftermath', status)
                    options?.onStatus?.(status)
                }
            }))
        }
        try {
            return await wrapAftermathQuote(requestQuote, limiter, 'execution', 'requote_aftermath', asset, parent)
        } catch (error) {
            if (signal.aborted) throw Error('execution_cancelled')
            throw error
        }
    }
    return () => ({
        config, execQuoteTimeoutMs, corridor: profile, sharedWallet: true,
        sui: d.createSuiAdapter?.(live) ?? execGql.createAdapter(live, profile.wallet),
        balance: execGql.readBalance, readTx: readTxReceipt, publicClients: { ...d.publicClients, fetchAftermathQuote }
    })
}

export async function runStreamTick(ctx: StreamTick): Promise<ScanReport> {
    const { args, d, profile, config, streamRouter, limiter, execution, signal, tickId, latency, log, now, slots } = ctx
    const [targets, paths, size, threshold, api, abort, cache, workers, returnSuiToCex, options] = args
    const { exchange: venue } = profile
    const { liveTradingEnabled: live, watchUsd: usd } = config
    const selections: Promise<void>[] = []

    function submit(event: ScanAssetEvent) {
        const { asset, symbol, quotedAt, routes, trials } = event
        if (ctx.blocked.has(asset)) {
            if (trials.some(t => t.edge >= threshold && t.usd <= usd))
                latency.selectedBlocked(asset, event.winners[0]?.path ?? 1, 'asset_paused')
            return
        }
        const targetFor = (path: 1 | 2) => routes.find(r => r.asset === asset && r.path === path)?.target
        const item: StreamAssetSubmission = {
            venue, tickId, asset, symbol, quotedAt, routes, trials, usd, threshold, signal, latency, log,
            remaining: ctx.remaining / 100,
            eligible: path => !slots[path - 1].active && !streamRouter.busy(venue, path) && slots[path - 1].cooldownUntil <= now(),
            tryReserve(choice, leg) {
                if (signal.aborted) return { ok: false, reason: 'stopped' }
                if (ctx.blocked.has(choice.asset)) return { ok: false, reason: 'asset_paused' }
                // Refresh exposure synchronously, including any reservations not yet posted to the ledger.
                const remaining = ctx.getRemaining()
                if (signal.aborted) return { ok: false, reason: 'stopped' }
                if (ctx.blocked.has(choice.asset)) return { ok: false, reason: 'asset_paused' }
                const slot = slots[choice.path - 1]
                if (slot.active || streamRouter.busy(venue, choice.path)) return { ok: false, reason: 'venue_busy' }
                if (slot.cooldownUntil > now()) return { ok: false, reason: 'cooldown' }
                const target = targetFor(choice.path)
                if (!target || target.coinType !== choice.asset) return { ok: false, reason: 'missing_target' }
                if (cents(leg.usd) > remaining) return { ok: false, reason: 'insufficient_budget' }
                ctx.pulse()
                const id = tradeId(choice.path, profile.id + ':' + choice.asset, leg.usd, Date.now())
                let finish!: () => void
                slot.reservedUsd = leg.usd
                slot.tradeId = id
                slot.symbol = target.symbol
                slot.active = new Promise<void>(resolve => { finish = resolve })
                return { ok: true, tradeId: id, release() {
                    if (slot.tradeId !== id) return
                    delete slot.active
                    delete slot.symbol
                    delete slot.tradeId
                    slot.reservedUsd = 0
                    finish()
                } }
            },
            async execute(choice, leg, id) {
                const { path } = choice
                const target = targetFor(path)
                const blocked = (reason:string) => {
                    latency.selectedBlocked(asset,path,reason)
                    return false
                }
                if (!target) return blocked('missing_target')
                if (signal.aborted || slots[path - 1].tradeId !== id) return blocked('stopped')
                try {
                    if (d.getPoolAvailableUsd) {
                        const pool = await d.getPoolAvailableUsd(path, event.suiPriceUsd)
                        if (!Number.isFinite(pool) || pool < leg.usd) {
                            log('watch_skip_balance', { path, symbol })
                            return blocked('insufficient_balance')
                        }
                    }
                    if (signal.aborted) return blocked('stopped')
                    if (ctx.blocked.has(asset)) return blocked('asset_paused')
                    ctx.pulse()
                    const override = path === 1 ? d.executePath1 : d.executePath2
                    const request = { tradeId: id, symbol: target.symbol, target, usd: leg.usd, dryRun: !live,
                        returnSuiToCex: path === 1 && returnSuiToCex }
                    const result = await latency.run(() => override ? override(request, execution()) : runCorridorTrade(path, request, execution()))
                    ctx.onResult(result, path, target)
                    return live ? result.state === 'settled' : result.state === 'planned'
                } catch (error) {
                    ctx.onError(error, path, target)
                    return false
                }
            }
        }
        selections.push(streamRouter.submitAsset(item))
    }

    streamRouter.registerTick(venue, tickId, targets.map(t => t.coinType))
    const stream = scanStream(targets, paths, size, threshold, api, abort, cache, workers, returnSuiToCex, {
        ...options, limiter, now, parallelPaths: true, scanQuoteTimeoutMs: ctx.scanQuoteTimeoutMs
    })
    let next: IteratorResult<ScanAssetEvent, ScanReport>
    try {
        while (!(next = await stream.next()).done) {
            if (!abort.aborted) submit(next.value)
        }
    } finally { streamRouter.finishTick(venue, tickId) }
    // Finish advertising the tick before waiting for peers, so mutually missing assets never impose a timer wait.
    try { await ctx.bounded(Promise.all(selections)) }
    catch (error) { if (!abort.aborted) throw error }
    return next.value
}
