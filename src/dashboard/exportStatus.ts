import { corridorOwner, loadWalletsConfig } from '../core/walletAddress.ts'
import { corridors as catalog } from '../core/corridors.ts'
import { credentialNames, policyFor, venueIds, type Venue } from '../cex/registry.ts'
import { hasManualReconcile, inFlight, latestStates, type LedgerRecord } from '../core/ledger.ts'
import { redactErrorMessage } from '../cex/errors.ts'

type WatchSummary = ReturnType<typeof import('./watchSnapshot.ts').readSnapshots>['watch']
interface CorridorLedger { corridorId: string; rows: LedgerRecord[] }
interface VenueBalance { usdt: number | null; sui: number | null }
interface WalletBalance { address: string; sui: number }
export interface LiveBalances {
    suiPriceUsd?: number | null
    walletSui?: number | null
    wallets?: WalletBalance[]
    venues?: Partial<Record<Venue, Partial<VenueBalance>>>
}
export interface ServiceStatus {
    active: string | null; subState: string | null; uptimeSec: number | null; rssMb: number | null; unit: string | null
}
export interface DashboardInput {
    ledgers: CorridorLedger[]
    now?: number
    commit?: string | null
    service?: Partial<ServiceStatus>
    live?: LiveBalances
    watch?: WatchSummary
    walletAddress?: string | null
    walletAddresses?: Record<string, string | null>
    // Per-corridor run state from corridorRunState; codes only, never credential values.
    states?: Record<string, { state: string; reason: string | null }>
}
interface RecentTrade {
    tradeId: string; corridorId: string; path: 1 | 2; symbol: string; usd: number; state: string
    disposition: string | null; at: number; realizedUsd: number | null; realizedBps: number | null
    edgeBps: number | null; reference: string | null; reason: string | null
}
interface CorridorSummary {
    corridorId: string; manualReconcileRequired: boolean; inFlightCount: number; dailyPnlUsd: number
    totalRealizedUsd: number; settledCount: number; failedCount: number; abortedCount: number
    winRatePct: number | null; avgRealizedBps: number | null
}
interface DailyPoint { date: string; trades: number; settled: number; realizedUsd: number; volumeUsd: number }
interface DashboardStatus {
    schemaVersion: 1
    generatedAt: number
    generatedAtTaipei: string
    commit: string | null
    watch?: WatchSummary
    service: ServiceStatus
    capital: {
        totalUsd: number | null; suiPriceUsd: number | null; balanceSource: 'live' | 'mixed' | 'ledger' | 'unavailable'
        wallet: { sui: number | null; address: string | null }
        wallets: WalletBalance[]
        venues: Partial<Record<Venue, VenueBalance>>
    }
    operations: Omit<CorridorSummary, 'corridorId'> & {
        corridors: (CorridorSummary & { walletAddress: string | null; walletSui: number | null; state: string; reason: string | null })[]
    }
    dailySeries: DailyPoint[]
    recentTrades: RecentTrade[]
}

const DAY = 86400000, OFFSET = 28800000
const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const num = (n: unknown) => finite(n) ? n : null
const taipeiDate = (at: number) => new Date(at + OFFSET).toISOString().slice(0, 10)
const taipeiTime = (at: number) => new Date(at + OFFSET).toISOString().slice(0, 19).replace('T', ' ') + ' UTC+8'

// Ledger snapshots store raw integers as strings: CEX balances at 18 decimals, wallet SUI in MIST (9).
function rawAmount(value: unknown, decimals: number) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
    return Number(value) / 10 ** decimals
}

function snapshot(rows: LedgerRecord[]) {
    let latest: LedgerRecord | undefined, cexSui: LedgerRecord | undefined
    for (const r of rows) {
        if (r.dryRun || !r.after) continue
        if (!latest || r.at >= latest.at) latest = r
        if (r.after.kucoinSui !== undefined && (!cexSui || r.at >= cexSui.at)) cexSui = r
    }
    return {
        usdt: rawAmount(latest?.after?.usdt, 18),
        cexSui: rawAmount(cexSui?.after?.kucoinSui, 18),
    }
}

export function dashboardWalletAddresses(file?: string): Record<string, string | null> {
    const addresses: Record<string, string | null> = {}
    let registry: ReturnType<typeof loadWalletsConfig>
    try { registry = loadWalletsConfig(file) } catch { return addresses }
    for (const c of catalog) {
        if (c.enabled === false) continue
        try { addresses[c.id] = corridorOwner(c, registry) }
        catch { addresses[c.id] = null }
    }
    return addresses
}

function ledgerWallets(ledgers: CorridorLedger[], input: DashboardInput) {
    const enabled = catalog.filter(c => c.chain === 'sui' && c.enabled !== false)
    const owners = new Map(enabled.map(c => [c.wallet, input.walletAddresses?.[c.id]]))
    const latest = new Map<string, { at: number; sui: number }>()
    for (const { corridorId, rows } of ledgers) {
        const corridor = enabled.find(c => c.id === corridorId)
        if (!corridor) continue
        for (const r of rows) {
            if (r.dryRun || !r.after?.sui) continue
            const owner = input.walletAddresses ? owners.get(r.walletId ?? corridor.wallet) : input.walletAddress ?? 'shared'
            if (!owner || r.at < (latest.get(owner)?.at ?? -1)) continue
            const sui = rawAmount(r.after.sui, 9)
            if (sui !== null) latest.set(owner, { at: r.at, sui })
        }
    }
    return Array.from(latest, ([address, s]) => ({ address, sui: s.sui }))
}

function capital(input: DashboardInput) {
    const { live, walletAddresses } = input
    const owners = new Set(Object.values(walletAddresses ?? {}).filter(Boolean))
    const address = walletAddresses ? (owners.size === 1 ? [...owners][0] : null) : input.walletAddress
    const ledgers = input.watch ? [] : input.ledgers
    const snaps = ledgers.map(l => ({ id: l.corridorId, ...snapshot(l.rows) }))
    const samples = finite(live?.walletSui) ? live.wallets ?? [] : ledgerWallets(ledgers, input)
    const wallets = samples.filter(w => /^0x[0-9a-f]{64}$/.test(w.address))
    const walletTotal = samples.length ? samples.reduce((sum, w) => sum + w.sui, 0) : null
    let liveUsed = false, ledgerUsed = false
    const pick = (liveValue: number | null | undefined, fallback: number | null) => {
        if (finite(liveValue)) { liveUsed = true; return round(liveValue, 9) }
        if (fallback !== null) ledgerUsed = true
        return fallback === null ? null : round(fallback, 9)
    }
    const venues: Partial<Record<Venue, VenueBalance>> = {}
    for (const name of venueIds) {
        const corridor = catalog.find(c => c.exchange === name && c.chain === 'sui')
        if (!corridor) continue
        const s = snaps.find(x => x.id === corridor.id)
        const current = live?.venues?.[name]
        const usdt = pick(current?.usdt, s?.usdt ?? null), sui = pick(current?.sui, s?.cexSui ?? null)
        if (current || usdt !== null || sui !== null || !policyFor(name).requiresCredentials) venues[name] = { usdt, sui }
    }
    const walletSui = pick(live?.walletSui, walletTotal)
    const suiPriceUsd = finite(live?.suiPriceUsd) && live.suiPriceUsd > 0 ? round(live.suiPriceUsd, 6) : null
    const balances = Object.values(venues)
    const suiParts = [...balances.map(b => b.sui), walletSui].filter(finite)
    const usdtParts = balances.map(b => b.usdt).filter(finite)
    const totalUsd = !usdtParts.length && !suiParts.length ? null
        : suiParts.length && suiPriceUsd === null ? null
        : round(usdtParts.reduce((a, b) => a + b, 0) + suiParts.reduce((a, b) => a + b, 0) * (suiPriceUsd ?? 0), 4)
    const balanceSource = liveUsed && ledgerUsed ? 'mixed' : liveUsed ? 'live' : 'ledger'
    const wallet = { sui: walletSui, address: typeof address === 'string' && /^0x[0-9a-f]{64}$/.test(address) ? address : null }
    return { totalUsd, suiPriceUsd, balanceSource, wallet, wallets, venues } as const
}

function tradesOf(ledgers: CorridorLedger[]) {
    return ledgers.flatMap(({ corridorId, rows }) => [...latestStates(rows).values()]
        .filter(r => !r.dryRun).map(r => ({ ...r, corridorId: r.corridorId ?? corridorId })))
}

function summarize(corridorId: string, rows: LedgerRecord[], trades: LedgerRecord[], now: number): CorridorSummary {
    const today = taipeiDate(now)
    const settled = trades.filter(r => r.state === 'settled')
    const wins = settled.filter(r => (r.realizedUsd ?? 0) > 0).length
    const bps = settled.map(r => r.realizedBps).filter(finite)
    return {
        corridorId,
        manualReconcileRequired: hasManualReconcile(rows),
        inFlightCount: inFlight(rows).length,
        dailyPnlUsd: round(trades.filter(r => taipeiDate(r.at) === today).reduce((s, r) => s + (r.realizedUsd ?? 0), 0)),
        totalRealizedUsd: round(trades.reduce((s, r) => s + (r.realizedUsd ?? 0), 0)),
        settledCount: settled.length,
        failedCount: trades.filter(r => r.state === 'failed').length,
        abortedCount: trades.filter(r => r.state === 'aborted').length,
        winRatePct: settled.length ? round(wins / settled.length * 100, 2) : null,
        avgRealizedBps: bps.length ? round(bps.reduce((a, b) => a + b, 0) / bps.length, 2) : null,
    }
}

function dailySeries(trades: LedgerRecord[], now: number): DailyPoint[] {
    const today = Math.floor((now + OFFSET) / DAY)
    const groups = new Map<number, LedgerRecord[]>()
    for (const r of trades) {
        const day = Math.floor((r.at + OFFSET) / DAY)
        if (day < today - 13 || day > today) continue
        if (!groups.has(day)) groups.set(day, [])
        groups.get(day)!.push(r)
    }
    return Array.from({ length: 14 }, (_, i) => {
        const date = new Date((today - 13 + i) * DAY).toISOString().slice(0, 10)
        const day = groups.get(today - 13 + i) ?? []
        return {
            date, trades: day.length, settled: day.filter(r => r.state === 'settled').length,
            realizedUsd: round(day.reduce((s, r) => s + (r.realizedUsd ?? 0), 0)),
            volumeUsd: round(day.reduce((s, r) => s + (finite(r.usd) ? r.usd : 0), 0)),
        }
    })
}

const text = (v: unknown, max: number) => typeof v === 'string' && v ? v.slice(0, max) : null
function recentTrade(r: LedgerRecord & { corridorId: string }): RecentTrade {
    const reason = r.reason ?? r.detail
    return {
        tradeId: String(r.tradeId).slice(0, 64), corridorId: r.corridorId, path: r.path === 2 ? 2 : 1,
        symbol: String(r.symbol ?? '').slice(0, 20), usd: finite(r.usd) ? r.usd : 0, state: String(r.state).slice(0, 40),
        disposition: text(r.disposition, 32), at: r.at, realizedUsd: num(r.realizedUsd), realizedBps: num(r.realizedBps),
        edgeBps: num(r.edgeBps), reference: text(r.reference, 80),
        reason: reason === undefined ? null : redactErrorMessage(String(reason)).slice(0, 80),
    }
}

export function buildDashboardStatus(input: DashboardInput): DashboardStatus {
    const now = input.now ?? Date.now()
    const trades = tradesOf(input.ledgers)
    // Snapshot mode never substitutes a historic ledger balance for a missing live sample.
    const funds = capital(input)
    // Operations are included in dashboard material changes even if the wallet total is unchanged.
    const balances = new Map(funds.wallets.map(w => [w.address, w.sui]))
    const corridors = input.ledgers.map(l => ({
        ...summarize(l.corridorId, l.rows, trades.filter(t => t.corridorId === l.corridorId), now),
        walletAddress: input.walletAddresses?.[l.corridorId] ?? null,
        walletSui: balances.get(input.walletAddresses?.[l.corridorId] ?? '') ?? null,
        state: input.states?.[l.corridorId]?.state ?? 'active', reason: input.states?.[l.corridorId]?.reason ?? null,
    }))
    // Aggregate per corridor: trade ids are only unique inside one corridor ledger.
    const sum = (k: 'dailyPnlUsd' | 'totalRealizedUsd' | 'settledCount' | 'failedCount' | 'abortedCount') =>
        round(corridors.reduce((n, c) => n + c[k], 0))
    const settled = trades.filter(r => r.state === 'settled')
    const bps = settled.map(r => r.realizedBps).filter(finite)
    const totals = {
        dailyPnlUsd: sum('dailyPnlUsd'), totalRealizedUsd: sum('totalRealizedUsd'), settledCount: sum('settledCount'),
        failedCount: sum('failedCount'), abortedCount: sum('abortedCount'),
        winRatePct: settled.length ? round(settled.filter(r => (r.realizedUsd ?? 0) > 0).length / settled.length * 100, 2) : null,
        avgRealizedBps: bps.length ? round(bps.reduce((a, b) => a + b, 0) / bps.length, 2) : null,
    }
    const s = input.service ?? {}
    const watch = input.watch && corridors.some(c => c.inFlightCount > 0)
        ? { ...input.watch, complete: false } : input.watch
    return {
        schemaVersion: 1, generatedAt: now, generatedAtTaipei: taipeiTime(now), commit: text(input.commit, 40),
        service: {
            active: text(s.active, 32), subState: text(s.subState, 32), uptimeSec: num(s.uptimeSec),
            rssMb: num(s.rssMb), unit: text(s.unit, 64),
        },
        ...(watch && { watch }),
        capital: watch && !watch.complete
            ? { ...funds, totalUsd: null, balanceSource: funds.balanceSource === 'ledger' ? 'unavailable' : funds.balanceSource }
            : funds,
        operations: {
            ...totals, manualReconcileRequired: corridors.some(c => c.manualReconcileRequired),
            inFlightCount: corridors.reduce((n, c) => n + c.inFlightCount, 0), corridors,
        },
        dailySeries: dailySeries(trades, now),
        recentTrades: trades.sort((a, b) => b.at - a.at).slice(0, 50).map(recentTrade),
    }
}

const SENSITIVE_ENV = Object.freeze([
    ...credentialNames,
    'OPENAI_' + 'API_KEY', 'SUI_ARB_TEST_01_' + 'PRIVATE_KEY', 'GH_TOKEN', 'GITHUB_TOKEN',
])
// Patterns are assembled so this source itself never matches the repository secret scanner.
const SECRET_PATTERNS = [
    new RegExp('sui' + 'privkey1[a-z0-9]+', 'i'),
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /KC-API-[A-Z-]+/,
    /(API_KEY|API_SECRET|PASSPHRASE|PRIVATE_KEY)\s*[:=]/,
]

export function assertNoSecrets(serializedJson: string, extraSecrets: readonly string[] = [], env = process.env) {
    const values = [...SENSITIVE_ENV.map(name => env[name] ?? ''), ...extraSecrets]
    if (values.some(v => typeof v === 'string' && v.length >= 6 && serializedJson.includes(v)) ||
        SECRET_PATTERNS.some(p => p.test(serializedJson)))
        throw Error('dashboard_secret_leak_blocked')
}
