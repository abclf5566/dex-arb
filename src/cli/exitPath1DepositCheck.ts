import { SuiGraphQLClient } from '@mysten/sui/graphql'
import type { SpotExchange } from '../cex/baseExchange.ts'
import { redactErrorMessage } from '../cex/errors.ts'
import type { LedgerRecord } from '../core/ledger.ts'
import { withPreSignRetry } from '../execution/corridor/preSignRetry.ts'
import { normalizeSuiHexAddress } from '../execution/sui/walletKey.ts'
import { canonicalCoinTypeMatches, SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'

type Transaction = {
    timestampMs: number | null
    balanceChanges: { address: string; coinType: string; amount: string }[]
}
export type ListTransactions = (input: {
    filter: { sender: string }; include: { balanceChanges: true }; after?: string; signal: AbortSignal
}) => Promise<{
    transactions: { Transaction?: Transaction; FailedTransaction?: Transaction }[]
    hasNextPage: boolean
    endCursor?: string | null
}>

type Options = {
    rows: LedgerRecord[]
    owner: string
    recipient: string | null
    addressError?: unknown
    exchange: SpotExchange
    listTransactions?: ListTransactions
    test: boolean
    retry: Parameters<typeof withPreSignRetry>[1]
    timeoutMs?: number
}

function mainnetLister(): ListTransactions {
    const client = new SuiGraphQLClient({ network: 'mainnet', url: 'https://graphql.mainnet.sui.io/graphql' })
    return input => client.listTransactions(input)
}

async function scanChain(o: Options, since: number, signal: AbortSignal) {
    if (!o.recipient) throw o.addressError ?? Error('missing_deposit_address')
    const list = o.listTransactions ?? (o.test ? undefined : mainnetLister())
    if (!list) throw Error('missing_transaction_lister')
    const recipient = normalizeSuiHexAddress(o.recipient)
    const cursors = new Set<string>()
    let after: string | undefined, scanned = 0, matches = 0
    for (;;) {
        signal.throwIfAborted()
        const page = await list({ filter: { sender: o.owner }, include: { balanceChanges: true }, after, signal })
        if (!Array.isArray(page?.transactions) || typeof page.hasNextPage !== 'boolean') throw Error('invalid_transaction_page')
        for (const item of page.transactions) {
            const tx = item.Transaction ?? item.FailedTransaction
            if (!tx || tx.timestampMs === null || !Number.isSafeInteger(tx.timestampMs) || tx.timestampMs < 0) throw Error('invalid_timestamp')
            scanned++
            if (tx.timestampMs < since) continue
            if (!Array.isArray(tx.balanceChanges)) throw Error('missing_balance_changes')
            for (const change of tx.balanceChanges) {
                if (typeof change.coinType !== 'string' || !change.coinType.includes('::') ||
                    typeof change.amount !== 'string' || !/^-?\d+$/.test(change.amount)) throw Error('invalid_balance_change')
                if (normalizeSuiHexAddress(change.address) === recipient && canonicalCoinTypeMatches(change.coinType, SUI_TOKEN.coinType)
                    && BigInt(change.amount) > 0n) matches++
            }
        }
        if (!page.hasNextPage) return { matches, scanned, pages: cursors.size + 1 }
        const next = page.endCursor
        if (typeof next !== 'string' || !next.trim() || cursors.has(next)) throw Error('incomplete_transaction_history')
        cursors.add(next)
        after = next
    }
}

function pageNumber(value: unknown) {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('invalid_deposit_pagination')
    return value
}

async function scanExchange(exchange: SpotExchange, since: number) {
    const page = await exchange.listDeposits('SUI', since)
    if (!Array.isArray(page?.items)) throw Error('invalid_deposit_page')
    const meta: Record<string, unknown> = page
    const total = 'totalPage' in meta ? pageNumber(meta.totalPage) : 'totalPages' in meta ? pageNumber(meta.totalPages) : 1
    const current = 'currentPage' in meta ? pageNumber(meta.currentPage) : 1
    if (current !== 1 || total > current || meta.hasNextPage || meta.hasMore || meta.nextCursor || meta.nextPage ||
        ('totalNum' in meta && pageNumber(meta.totalNum) !== page.items.length)) throw Error('incomplete_deposit_history')
    let matches = 0
    for (const deposit of page.items) {
        if (typeof deposit?.currency !== 'string' || !deposit.currency.trim()) throw Error('invalid_deposit')
        if (deposit.currency.trim().toUpperCase() === 'SUI') matches++
    }
    return { matches, scanned: page.items.length, pages: 1 }
}

async function read(o: Options, since: number, query: (signal: AbortSignal) => Promise<{ matches: number; scanned: number; pages: number }>) {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        if (!Number.isSafeInteger(since)) throw Error('invalid_marker_timestamp')
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                controller.abort()
                reject(Error('timeout'))
            }, o.timeoutMs ?? 60_000)
        })
        return await Promise.race([deadline, withPreSignRetry(() => {
            controller.signal.throwIfAborted()
            return query(controller.signal)
        }, { ...o.retry, stage:'exit_deposit_check', shouldRetry: () => !controller.signal.aborted })])
    } catch (error) {
        return { error: redactErrorMessage(error).slice(0, 100) || 'query_failed' }
    } finally {
        clearTimeout(timer)
    }
}

export async function checkPath1Deposit(o: Options) {
    const { rows } = o
    let submitted = -1
    for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]
        if (r.state === 'sui_deposit_submitted' && r.reference) {
            submitted = i
            break
        }
    }
    const depositRow = submitted < 0 ? undefined : rows[submitted]
    const unresolved = rows.slice(submitted + 1).filter(r => r.state === 'sui_deposit_submitted' || r.state === 'deposit_transfer_pending')
    const blockers: string[] = []
    const evidence: Record<string, string> = {}
    const result = (decision: 'clear' | 'blocked' | 'not_applicable', appendClearance = false) =>
        ({ depositRow, appendClearance, unreferencedDeposit: { decision, blockers, evidence } })
    if (!unresolved.length) return result('not_applicable')
    // Never clear a possibly signed transfer, even if a legacy marker precedes it.
    if (depositRow || unresolved.some(r => r.reference)) {
        blockers.push('manual_reconcile_required')
        return result('blocked')
    }

    const marker = unresolved[0]
    const since = Number.isSafeInteger(marker.at) ? marker.at - 120_000 : NaN
    evidence.markerAt = String(marker.at)
    evidence.since = String(since)
    evidence.recipient = o.recipient ?? ''
    const [onchain, cex] = await Promise.all([
        read(o, since, signal => scanChain(o, since, signal)),
        read(o, since, () => scanExchange(o.exchange, since))
    ])
    for (const [name, check] of Object.entries({ onchain, cex })) {
        if ('error' in check) {
            evidence[name] = 'failed'
            evidence[name + 'Error'] = check.error
            if (!blockers.includes('unreferenced_deposit_check_failed')) blockers.push('unreferenced_deposit_check_failed')
        } else {
            evidence[name] = check.matches ? 'match' : 'clear'
            evidence[name + 'Scanned'] = String(check.scanned)
            evidence[name + 'Pages'] = String(check.pages)
            if (check.matches) blockers.push('unreferenced_deposit_' + name + '_match')
        }
    }
    if (blockers.length) return result('blocked')
    const lastMarker = rows.indexOf(unresolved.at(-1)!)
    return result('clear', !rows.slice(lastMarker + 1).some(r => r.state === 'unreferenced_deposit_cleared'))
}
