import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { signalDashboard } from '../core/dashboardEvent.ts'
import type { Corridor } from '../core/corridors.ts'
import type { ExchangePort } from '../core/ports.ts'
import { accountTotal, totalBalance } from '../cex/baseExchange.ts'
import { supportedVenue } from '../cex/registry.ts'
import type { LiveBalances } from './exportStatus.ts'

const SAMPLE_MS = 300_000
const HEARTBEAT_MS = 60_000 // Keeps the 120s freshness checks valid without waking the publisher.
export function priceChanged(before: number | null | undefined, current: number | null | undefined) {
    if (before == null || current == null) return before !== current
    return before !== current && (current >= before * 1.005 || current <= before * 0.995)
}
const validBlocks = (blocks: unknown) => Array.isArray(blocks)
    ? [...new Set(blocks.filter((v): v is string => typeof v === 'string' && /^[A-Z0-9._-]{1,32}:(deposit|withdraw)$/.test(v)))].sort()
    : []
const file = (root: string, id: string) => join(root, '.dashboard', id + '.json')
type Funds = { owner?: string; balance: bigint; accounts: Awaited<ReturnType<ExchangePort['getAccounts']>> }
type Sample = { at: number; value: number }
type Snapshot = {
    version: 1; id: string; at: number; ready: boolean; durationMs: number; scanned: number
    deferredByTrade?: boolean
    blocks?: string[]
    funds?: { at: number; owner?: string; walletSui: number; usdt: number }; price?: Sample; sui?: Sample
}
type Tick = Pick<Snapshot, 'ready' | 'durationMs' | 'scanned'> & {
    deferred?: boolean
    blocks?: string[]
    started: number; funds?: Funds; price?: number; idle: boolean; trades: number
}
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const fresh = (at: number, now: number, ttl: number) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= ttl

// One writer per locked live corridor. Coalesce overlapping writes without blocking the trading path.
export function watchSnapshot(root: string, profile: Corridor, exchange: Pick<ExchangePort, 'getAccounts'>,
    warn: () => void, now = Date.now) {
    const path = file(root, profile.id)
    const folder = join(root, '.dashboard')
    const state: Snapshot = { version: 1, blocks: [], id: profile.id, at: 0, ready: false, durationMs: 0, scanned: 0 }
    let pending = false, sampling = false, writing = false, next = 0, lastWarning = -Infinity
    let completed = 0, generation = 0
    let writtenAt = 0, signature = '', anchor: number | undefined
    let signalled = ''
    function material() {
        const { ready, scanned, funds, sui, blocks } = state
        return JSON.stringify([ready, scanned, funds?.usdt, funds?.owner, funds?.walletSui, sui?.value, blocks, state.deferredByTrade])
    }
    function failed() {
        if (now() - lastWarning > 60_000) {
            lastWarning = now()
            try { warn() } catch { /* telemetry failures are non-fatal */ }
        }
    }
    async function save() {
        if (writing) {
            pending = true
            return
        }
        const key = material(), at = state.at, price = state.price?.value
        const changed = key !== signature || priceChanged(anchor, price) || at - writtenAt > 120_000
        if (!changed && at >= writtenAt && at - writtenAt < HEARTBEAT_MS) return
        writing = true
        const tmp = path + '.' + process.pid + '.tmp'
        try {
            const data = JSON.stringify(state)
            const health = JSON.stringify([state.ready, state.blocks])
            await mkdir(folder, { recursive: true, mode: 0o700 })
            await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
            await rename(tmp, path)
            if (changed) {
                if (health !== signalled) {
                    await signalDashboard(root)
                    signalled = health
                }
                signature = key
                anchor = price
            }
            writtenAt = at
        } catch {
            await unlink(tmp).catch(() => {})
            failed()
        } finally { writing = false }
        if (pending) { pending = false; await save() }
    }
    async function refreshSui(at: number, startedGeneration: number) {
        sampling = true
        next = at + 60_000
        try {
            const value = Number(await accountTotal(exchange, 'SUI')) / 1e18
            if (startedGeneration !== generation || !amount(value)) return
            state.sui = { at, value }
            next = at + SAMPLE_MS
            await save()
        } catch { failed() }
        finally { sampling = false }
    }
    return async (t: Tick) => {
        try {
            const at = now()
            if (!t.idle || completed !== t.trades) {
                completed = t.trades
                generation++
                next = 0
            }
            const retain = t.deferred && state.at > 0
            state.at = at
            state.deferredByTrade = !t.idle
            if (!retain) {
                Object.assign(state, { ready: t.ready, durationMs: t.durationMs, scanned: t.scanned })
                if (t.blocks) state.blocks = validBlocks(t.blocks)
            }
            if (t.idle && t.funds) {
                const usdt = Number(totalBalance(t.funds.accounts, 'USDT')) / 1e18
                const walletSui = Number(t.funds.balance) / 1e9
                if (amount(usdt) && amount(walletSui)) state.funds = { at: t.started, owner: t.funds.owner, usdt, walletSui }
            }
            if ((!retain || t.idle) && amount(t.price) && t.price > 0) state.price = { at: t.started, value: t.price }
            if (state.funds && !fresh(state.funds.at, at, 120_000)) delete state.funds
            if (state.price && !fresh(state.price.at, at, 120_000)) delete state.price
            if (state.sui && !fresh(state.sui.at, at, 2 * SAMPLE_MS)) delete state.sui
            const sample = t.idle && t.ready && t.funds && at >= next && !sampling
            await Promise.all([save(), sample && refreshSui(at, generation)])
        } catch { failed() }
    }
}

type Scan = { blocks: string[]; at: number; ready: boolean; durationMs: number; scanned: number }
export function readSnapshots(root: string, profiles: readonly Corridor[], now: number, addresses?: Record<string, string | null>,
    required?: ReadonlySet<string>) {
    const live: LiveBalances = { venues: {} }
    const scans: Record<string, Scan> = {}
    const wallets = new Map<string, Sample>()
    let priceAt = 0, oldest = now
    const missing: string[] = [], deferredByTrade: string[] = []
    for (const c of profiles) {
        const monitored = required?.has(c.id) ?? true
        if (c.chain !== 'sui' || !supportedVenue(c.exchange)) {
            if (monitored) missing.push(c.id)
            continue
        }
        let s: Snapshot | undefined
        try { s = JSON.parse(readFileSync(file(root, c.id), 'utf8')) } catch { /* cold start or unreadable */ }
        if (!s || s.version !== 1 || s.id !== c.id || !fresh(s.at, now, 120_000) ||
            typeof s.ready !== 'boolean' || !amount(s.durationMs) || !Number.isSafeInteger(s.scanned) || s.scanned < 0) {
            if (monitored) missing.push(c.id)
            continue
        }
        const { funds, price, sui } = s
        const validFunds = funds && fresh(funds.at, now, 120_000) && amount(funds.usdt) && amount(funds.walletSui)
        if (validFunds && c.enabled !== false) {
            const owner = addresses ? addresses[c.id] : funds.owner ?? c.wallet
            if (owner && (!funds.owner || funds.owner === owner)) {
                if (funds.at > (wallets.get(owner)?.at ?? 0)) wallets.set(owner, { at: funds.at, value: funds.walletSui })
            } else if (monitored) missing.push(c.id)
        }
        // Optional corridors contribute fresh wallet samples without changing rollout coverage.
        if (!monitored) continue
        if (s.deferredByTrade === true) deferredByTrade.push(c.id)
        scans[c.id] = { blocks: validBlocks(s.blocks), at: s.at, ready: s.ready, durationMs: s.durationMs, scanned: s.scanned }
        const balance: { usdt?: number; sui?: number } = {}
        if (validFunds) {
            balance.usdt = funds.usdt
            oldest = Math.min(oldest, funds.at)
        }
        const validPrice = price && fresh(price.at, now, 120_000) && amount(price.value) && price.value > 0
        if (validPrice && price.at > priceAt) {
            priceAt = price.at
            live.suiPriceUsd = price.value
        }
        if (sui && fresh(sui.at, now, 2 * SAMPLE_MS) && amount(sui.value)) {
            balance.sui = sui.value
            oldest = Math.min(oldest, sui.at)
        }
        if ((balance.sui === undefined || balance.usdt === undefined) && !missing.includes(c.id)) missing.push(c.id)
        if (Object.keys(balance).length) live.venues![c.exchange] = balance
    }
    if (wallets.size) {
        const samples = [...wallets.values()]
        live.walletSui = samples.reduce((sum, sample) => sum + sample.value, 0)
        oldest = Math.min(oldest, ...samples.map(s => s.at))
        if (addresses) live.wallets = Array.from(wallets, ([address, s]) => ({ address, sui: s.value }))
    }
    const complete = profiles.length > 0 && !!priceAt && !!wallets.size && !missing.length
    return { live, watch: { scans, missing, deferredByTrade, complete, oldest: wallets.size ? Math.min(oldest, priceAt || now) : null } }
}
