import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { withRedactedErrors } from '../../cex/errors.ts'
import { countRequest } from '../../core/latencyLog.ts'
import type { PriorityLimiter, PriorityTier } from '../../core/priorityLimiter.ts'
import { tagServiceError } from './preSignRetry.ts'
import { createSuiAdapter } from './suiSwapAdapter.ts'

const url = 'https://graphql.mainnet.sui.io/graphql'
type BalanceField = 'totalBalance' | 'coinBalance' | 'addressBalance'

export function createRoleSuiGraphql(role: PriorityTier, limiter?: PriorityLimiter, baseFetch?: typeof fetch) {
    const kind = role === 'execution' ? 'exec_graphql' : 'scan_graphql'
    const roleFetch: typeof fetch = (input, init) => {
        const rawFetch = baseFetch ?? globalThis.fetch
        if (!limiter) return rawFetch(input, init)
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
        return limiter.run({ tier: role, kind, service: 'graphql', signal }, sig => rawFetch(input, {
            ...init, signal: init?.signal ? AbortSignal.any([init.signal, sig]) : sig
        }))
    }
    const client = new SuiGraphQLClient({ network: 'mainnet', url, fetch: roleFetch })

    async function fetchBalance<K extends BalanceField>(address: string, type: string, fields: K[], signal?: AbortSignal) {
        const query = `query($address:SuiAddress!,$type:String!){address(address:$address){balance(coinType:$type){${fields.join(' ')}}}}`
        const timeout = AbortSignal.timeout(10000)
        let res: Response
        try {
            res = await roleFetch(url, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query, variables: { address, type } }),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout
            })
        } catch (error) {
            throw tagServiceError('sui-graphql', error)
        }
        let json
        try {
            json = await res.json()
        } catch (error) {
            countRequest('graphql', 0, error)
            throw tagServiceError('sui-graphql', error)
        }
        const balance = json?.data?.address?.balance
        const result = {} as Record<K, bigint>
        for (const field of fields) {
            const value = balance?.[field]
            if (!res.ok || json?.errors || typeof value !== 'string' || !/^\d+$/.test(value)) {
                const code = json?.errors?.[0]?.extensions?.code ?? json?.errors?.[0]?.message?.slice(0, 60)
                throw Error('balance unavailable (status=' + res.status + (code ? ', code=' + String(code).slice(0, 60) : '') + ')')
            }
            result[field] = BigInt(value)
        }
        return result
    }

    const readBalance = withRedactedErrors(async (address: string, type: string, signal?: AbortSignal) =>
        (await fetchBalance(address, type, ['totalBalance'], signal)).totalBalance)
    const readBalanceBreakdown = withRedactedErrors(async (address: string, type: string, signal?: AbortSignal) =>
        fetchBalance(address, type, ['totalBalance', 'coinBalance', 'addressBalance'], signal))

    return {
        role, client, readBalance, readBalanceBreakdown,
        createAdapter(live = false, walletId?: string) {
            return createSuiAdapter(live, { client, readBalance, readBalanceBreakdown, walletId })
        }
    }
}

export function wrapAftermathQuote<T>(
    quoteFn: (signal: AbortSignal) => Promise<T>, limiter: PriorityLimiter | undefined,
    tier: PriorityTier, kind: string, asset?: string, signal?: AbortSignal
) {
    if (!limiter) return quoteFn(signal ?? new AbortController().signal)
    return limiter.run({ tier, kind, asset, service: 'aftermath', signal }, quoteFn)
}
