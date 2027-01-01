import { AsyncLocalStorage } from 'node:async_hooks'
import { redactErrorMessage } from '../../cex/errors.ts'
import { emitTradeLatency } from '../../core/latencyLog.ts'
import { setTimeout as delay } from 'node:timers/promises'

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const isTimeout = (error: unknown, message: string) =>
    (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
    /timeout|timed out|ETIMEDOUT/i.test(message)

export function tagServiceError(service: string, error: unknown): Error {
    const message = messageOf(error)
    if (message.startsWith(service + '_')) return error instanceof Error ? error : Error(message)
    return Error(service + (isTimeout(error, message) ? '_timeout: ' : '_request_failed: ') + message)
}

const permanent = [
    'lock_lost', 'insufficient_balance', 'insufficient_coins', 'slippage_exceeded', 'simulation_failed_before_sign',
    'invalid effects', 'unsafe transaction', 'sui_execution_failed', 'live_switches_disabled', 'wallet_mismatch',
    'invalid_destination', 'sui_deposit_disabled', 'withdrawal_mismatch', 'identity', 'token_gate', 'breaker', 'manual_reconcile_required'
]

export function isTransientPreSignError(error: unknown): boolean {
    const message = messageOf(error).toLowerCase()
    if (permanent.some(reason => message.includes(reason))) return false
    return isTimeout(error, message) ||
        /econnreset|enotfound|eai_again|econnrefused|fetch failed|socket hang up|network|request_failed/.test(message) ||
        /(?:status=|http\s+)(?:429|5\d\d)\b/.test(message)
}

type Trade = { tradeId:string; path:1|2; venue:string; corridor:string }
export const retryContext = new AsyncLocalStorage<{ trade?: Trade }>()

function observe(opts:RetryOptions, outcome:'retry'|'exhausted'|'recovered', attempt:number, error:unknown, waitMs?:number) {
    try {
        const trade = retryContext.getStore()?.trade
        if (!trade || !opts.stage || (outcome === 'exhausted' && opts.isSigned?.())) return
        const reason = redactErrorMessage(error).slice(0,240)
        const service = /^([a-z0-9.()-]+)_(?:timeout|request_failed)\b/i.exec(reason)?.[1] ?? 'unknown'
        emitTradeLatency('latency_presign_' + outcome, { ...trade, stage:opts.stage, attempt, service, reason,
            ...(waitMs === undefined ? {} : { waitMs }) })
    } catch {}
}

interface RetryOptions {
    stage?: string
    isSigned?: () => boolean
    maxRetries?: number
    baseDelayMs?: number
    maxTotalMs?: number
    assertLock?: () => void
    shouldRetry?: (error: unknown) => boolean
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    onRetry?: (attempt: number, delayMs: number, error: unknown) => void
}

export async function withPreSignRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
    const { maxRetries = 3, baseDelayMs = 2000, maxTotalMs = 60_000, now = Date.now, sleep = delay } = opts
    const startedAt = now()
    let previous: unknown
    let attempt = 0, budgetExpired = false
    try {
        for (;;) {
            try {
                const result = await fn(attempt)
                if (attempt) observe(opts,'recovered',attempt,previous)
                return result
            } catch (error) {
                if (attempt >= maxRetries || !isTransientPreSignError(error) || !(opts.shouldRetry?.(error) ?? true)) throw error
                opts.assertLock?.()
                const elapsed = now() - startedAt
                if (elapsed >= maxTotalMs) {
                    budgetExpired = true
                    throw error
                }
                const waitMs = Math.min(baseDelayMs * 2 ** attempt, maxTotalMs - elapsed)
                opts.onRetry?.(attempt + 1, waitMs, error)
                previous = error
                attempt++
                observe(opts,'retry',attempt,error,waitMs)
                if (waitMs > 0) await sleep(waitMs)
                opts.assertLock?.()
            }
        }
    } catch (error) {
        try {
            if (attempt || budgetExpired || (maxRetries === 0 && isTransientPreSignError(error)))
                observe(opts,'exhausted',attempt,error)
        } catch {}
        throw error
    }
}
