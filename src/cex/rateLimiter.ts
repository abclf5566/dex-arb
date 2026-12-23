import { ExchangeError } from './errors.ts'
import { setTimeout as delay } from 'node:timers/promises';

export interface RetryOptions {
    sleep?: (ms: number) => Promise<unknown>;
    random?: () => number;
}

export const RATE_LIMIT_RETRIES = 4;
const BASE_MS = 1000, CAP_MS = 8000, MAX_RETRY_AFTER_MS = 30000;

// Matches HTTP 429, KuCoin body codes 429000/429001, and the summarized client error text.
export function isRateLimitError(error: unknown, status?: number, code?: unknown): boolean {
    if (error instanceof ExchangeError) {
        status=error.status
        code=error.code
    }
    if (status === 429) return true;
    const c = code === undefined || code === null ? '' : String(code);
    if (['429000','429001','TOO_MANY_REQUESTS','TOO_FAST'].includes(c)) return true;
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    return /(?:^|\W)(?:status=429|HTTP 429|code=42900[01])(?:\W|$)/.test(message) || /too many requests/i.test(message);
}

export function retryAfterMs(headers: Record<string, unknown> | undefined): number | undefined {
    const value = headers?.['retry-after'] ?? headers?.['Retry-After'];
    const seconds = Number(Array.isArray(value) ? value[0] : value);
    if (value === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

// attempt 0 -> 1000..1250ms, 1 -> 2000..2500ms, 2 -> 4000..5000ms, 3+ -> 8000..10000ms.
export function rateLimitBackoffMs(attempt: number, retryAfter?: number, random: () => number = Math.random): number {
    const base = Math.min(BASE_MS * 2 ** Math.max(0, attempt), CAP_MS);
    return Math.max(base + Math.floor(random() * base * 0.25), retryAfter ?? 0);
}

export const defaultSleep = (ms: number) => delay(ms);

// Writes are never replayed. A limiter response to a read may be retried up to four times.
export async function runRequest<T>(mode:'read'|'write', send:()=>Promise<T>, o:RetryOptions={}) {
    const retries=mode==='write'?0:RATE_LIMIT_RETRIES
    for(let n=0;;n++) {
        try { return await send() }
        catch(error) {
            if(n>=retries || !isRateLimitError(error))throw error
            const delay=error instanceof ExchangeError ? error.retryAfter : undefined
            await (o.sleep??defaultSleep)(rateLimitBackoffMs(n,delay,o.random))
        }
    }
}
