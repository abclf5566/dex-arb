import type { fetchAftermathQuote } from '../../strategies/kucoin-sui-arb/clients.ts'
import { tagServiceError } from './preSignRetry.ts'
import type { SuiAdapter } from './suiChecks.ts'

const aftermath = 'aggregator(aftermath.finance)'

export function execQuoteTimeout(value = 5000) {
    if (!Number.isFinite(value) || value < 3000 || value > 10000) throw Error('invalid_exec_quote_timeout')
    return value
}

export function isExecQuoteTimeout(error: unknown) {
    return error instanceof Error && error.message.startsWith(aftermath + '_timeout')
}

// Bound clients that ignore cancellation, including work occupying a limiter slot.
export async function abortable<T>(signal: AbortSignal, request: () => Promise<T>) {
    signal.throwIfAborted()
    let cancel!: () => void
    const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
    })
    try {
        return await Promise.race([cancelled, request()])
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}

async function withDeadline<T>(service: string, ms: number, request: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(Error(service + '_timeout')), Math.round(ms))
    try {
        return await abortable(controller.signal, () => request(controller.signal))
    } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || /timeout|timed out|ETIMEDOUT/i.test(error.message)))
            throw tagServiceError(service, error)
        throw error
    } finally {
        clearTimeout(timer)
    }
}

export function executionQuote(quote: typeof fetchAftermathQuote, timeoutMs = execQuoteTimeout()): typeof fetchAftermathQuote {
    return (from, to, amount, options) => withDeadline(aftermath, timeoutMs, signal =>
        quote(from, to, amount, { ...options, timeoutMs, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal }))
}

export function simulateSwap(backend: SuiAdapter, bytes: Uint8Array, timeoutMs: number) {
    return withDeadline('sui-graphql', timeoutMs, signal => backend.simulateTransaction(bytes, signal))
}
