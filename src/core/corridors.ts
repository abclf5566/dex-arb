import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closedLoopDir, openTrades, type LedgerRecord } from './ledger.ts'
export interface Corridor {
    protocol?: string
    expectedScanned: number
    baseline: boolean
    loop: { legUsd: number; totalUsd: number; sequential: boolean; checkKucoinLedger?: boolean }
    capabilities: {
        addressProof: 'depositVerified' | 'addressVerified'
        requiresCredentials: boolean
        returnSuiToCex: boolean
        preview: { trade: 'public' | 'category'; withdrawal: 'public' | 'missing_or_estimated' }
        useFetchSpotMarkets?: boolean
        marketSharing?: 'loadMarkets' | 'fetchSpotMarkets'
        spotMarketsOnly?: boolean
    }
    depositCreditTimeoutMin: number
    adapterRevision: number
    id: string
    exchange: string
    chain: string
    account: string
    wallet: string
    enabled?: boolean
    allocationBps: number
    nativeFloorRaw: string
    refillBelowRaw: string
}
// A catalog file is public configuration. Credentials and protected settings never belong here.
const root = fileURLToPath(new URL('../../config/corridors/', import.meta.url))
const validId = (id: string) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id)
const raw = (v: string) => typeof v === 'string' && /^[1-9][0-9]{0,38}$/.test(v)
export function catalog(dir = root): readonly Readonly<Corridor>[] {
    const totalsByWallet = new Map<string, number>()
    const routes = new Set<string>()
    const profiles = readdirSync(dir).filter(x => x.endsWith('.json')).sort().map(file => {
        const c: Corridor = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        const { loop: l, capabilities: a } = c
        if (c.protocol !== undefined && !validId(c.protocol) ||
            !Number.isSafeInteger(c.expectedScanned) || c.expectedScanned < 1 || typeof c.baseline !== 'boolean' ||
            !l || !Number.isFinite(l.legUsd) || l.legUsd <= 0 || !Number.isFinite(l.totalUsd) || l.totalUsd < l.legUsd ||
            typeof l.sequential !== 'boolean' || l.checkKucoinLedger !== undefined && typeof l.checkKucoinLedger !== 'boolean' ||
            !a || Object.keys(a).some(k => !['addressProof','requiresCredentials','returnSuiToCex','preview',
                'marketSharing','useFetchSpotMarkets','spotMarketsOnly'].includes(k)) ||
            typeof a.requiresCredentials !== 'boolean' || typeof a.returnSuiToCex !== 'boolean' ||
            !['depositVerified','addressVerified'].includes(a.addressProof) || !['public','category'].includes(a.preview?.trade) ||
            !['public','missing_or_estimated'].includes(a.preview?.withdrawal) ||
            a.marketSharing !== undefined && !['loadMarkets','fetchSpotMarkets'].includes(a.marketSharing) ||
            [a.useFetchSpotMarkets, a.spotMarketsOnly].some(x => x !== undefined && typeof x !== 'boolean') ||
            !Number.isFinite(c.depositCreditTimeoutMin) || c.depositCreditTimeoutMin <= 0 ||
            !Number.isSafeInteger(c.adapterRevision) || c.adapterRevision < 1 ||
            ![c.id, c.exchange, c.chain, c.account, c.wallet].every(validId) || file !== c.id + '.json' ||
            (c.enabled !== undefined && typeof c.enabled !== 'boolean') ||
            !Number.isSafeInteger(c.allocationBps) || c.allocationBps < 1 || c.allocationBps > 10000 ||
            !raw(c.nativeFloorRaw) || !raw(c.refillBelowRaw) || BigInt(c.refillBelowRaw) < BigInt(c.nativeFloorRaw))
            throw Error('invalid_corridor')
        const route = JSON.stringify([c.exchange, c.account, c.chain, c.wallet])
        if (routes.has(route)) throw Error('duplicate_corridor')
        routes.add(route)
        if (c.enabled !== false) {
            const total = (totalsByWallet.get(c.wallet) ?? 0) + c.allocationBps
            if (total > 10000) throw Error('invalid_allocation')
            totalsByWallet.set(c.wallet, total)
        }
        Object.freeze(l)
        Object.freeze(a.preview)
        Object.freeze(a)
        return Object.freeze(c)
    })
    if (!profiles.length) throw Error('invalid_allocation')
    return Object.freeze(profiles)
}
export const corridors = catalog()
export const primary = corridors.find(c => c.id === 'kucoin-sui')!
export function ledgerCorridor(id = primary.id) {
    const corridor = corridors.find(c => c.id === id)
    if (!corridor) throw Error('unknown_corridor')
    return corridor
}
export const ledgerFor = (c: Corridor) => 'ledger/' + c.id + '-exec.jsonl'
export function budget(c: Corridor, total = process.env.ARB_TOTAL_USD_CENTS) {
    if (c.enabled === false) throw Error('corridor_disabled')
    if (!total || !/^[1-9][0-9]{0,14}$/.test(total)) throw Error('capital_not_configured')
    return Number(BigInt(total) * BigInt(c.allocationBps) / 10000n)
}
export const cents = (usd: number) => {
    if (!Number.isFinite(usd) || usd <= 0 || !Number.isSafeInteger(Math.ceil(usd * 100))) throw Error('invalid_exposure')
    const [whole, fraction = ''] = String(usd).split('.')
    if (String(usd).includes('e')) return Math.ceil(usd * 100)
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2)) + Number(/[1-9]/.test(fraction.slice(2)))
}
// One append-only ledger per corridor. Do not release principal just because we quarantined an asset.
export function exposure(rows: LedgerRecord[], corridor: string, active = new Set<string>()) {
    const blocked = new Set<string>(), isolated = new Set<string>()
    let used = 0, paused = false
    for (const row of rows) {
        if ((row.corridorId ?? 'kucoin-sui') !== corridor) throw Error('ledger_corridor_mismatch')
    }
    for (const r of openTrades(rows)) {
        used += cents(r.usd)
        if (active.has(r.tradeId) && !['manual_reconcile_required', 'failed'].includes(r.state)) continue
        if (typeof r.assetId !== 'string' || !r.assetId || !r.corridorId) paused = true
        else {
            blocked.add(r.assetId)
            isolated.add(r.tradeId)
        }
    }
    // Exclude provisional losses only. Final losses are still counted by the corridor breaker.
    const riskRows = rows.filter(r => !isolated.has(r.tradeId))
    return { used, blocked, paused, riskRows }
}
export function inventory(c: Corridor, balance: bigint, gasFloor: bigint, committed = 0n) {
    const floor = BigInt(c.nativeFloorRaw) > gasFloor ? BigInt(c.nativeFloorRaw) : gasFloor
    const free = balance - committed
    return { floor, free, low: free <= floor, retain: free <= floor || free < BigInt(c.refillBelowRaw) }
}
export async function supervise<T>(profiles: readonly Corridor[], run: (profile: Corridor) => Promise<T>) {
    return Promise.allSettled(profiles.map(c => Promise.resolve().then(() => run(c))))
}
export const MIN_LIVE_LOOP_USD = 1
export const DEFAULT_LOOP_USD = 2
export const LEGACY_LOOP_CORRIDOR = 'kucoin-sui'
export function loopPolicy(id: string, ledgerDir?: string) {
    const policy = corridors.find(c => c.id === id)?.loop
    if (!policy) throw Error('missing_loop_policy')
    return { ...policy, ledger: join(closedLoopDir(ledgerDir), id.replace(/-sui$/, '') + '.jsonl') }
}
