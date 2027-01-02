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
    deferredByTrade?: boolean; fundsEstimated?: boolean
    blocks?: string[]
    funds?: { at: number; owner?: string; walletSui: number; usdt: number }; price?: Sample; sui?: Sample
}
type Tick = Pick<Snapshot, 'ready' | 'durationMs' | 'scanned' | 'blocks'> & {
    deferred?: boolean; idle: boolean; trades: number
    started: number; funds?: Funds; price?: number
}
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const fresh = (at: number, now: number, ttl: number) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= ttl

// One writer per locked live corridor. Coalesce overlapping writes without blocking the trading path.
export function watchSnapshot(root: string, profile: Corridor, exchange: Pick<ExchangePort, 'getAccounts'>,
    warn: () => void, now = Date.now) {
    const path = file(root, profile.id), folder = join(root, '.dashboard')
    const state: Snapshot = { version: 1, blocks: [], id: profile.id, at: 0, ready: false, durationMs: 0, scanned: 0 }
    let pending = false, sampling = false, writing = false, next = 0, lastWarning = -Infinity
    let completed = 0, generation = 0
    let writtenAt = 0, signature = '', signalled = '', anchor: number | undefined
    function failed() {
        const at = now()
        if (at - lastWarning <= 60_000) return
        lastWarning = at
        try { warn() } catch { /* telemetry failures are non-fatal */ }
    }
    async function save() {
        if (writing) { pending = true; return }
        const { at, ready, scanned, funds, sui, blocks, deferredByTrade } = state
        const health = JSON.stringify([ready, blocks]), price = state.price?.value
        const key = JSON.stringify([health, scanned, funds?.usdt, funds?.owner, funds?.walletSui, sui?.value, deferredByTrade])
        const changed = key !== signature || priceChanged(anchor, price) || at - writtenAt > 120_000
        if (!changed && at >= writtenAt && at - writtenAt < HEARTBEAT_MS) return
        writing = true
        const tmp = path + '.' + process.pid + '.tmp'
        try {
            const data = JSON.stringify(state)
            await mkdir(folder, { recursive: true, mode: 0o700 })
            await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
            await rename(tmp, path)
            if (health !== signalled) await signalDashboard(root)
            signalled = health
            signature = key
            if (changed) anchor = price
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
            state.fundsEstimated = !t.idle && state.funds ? true : undefined
            if (t.idle && state.funds && !fresh(state.funds.at, at, 120_000)) delete state.funds
            if (t.idle && state.price && !fresh(state.price.at, at, 120_000)) delete state.price
            if (t.idle && state.sui && !fresh(state.sui.at, at, 2 * SAMPLE_MS)) delete state.sui
            const sample = t.idle && t.ready && t.funds && at >= next && !sampling
            await Promise.all([save(), sample && refreshSui(at, generation)])
        } catch { failed() }
    }
}

type Scan = Pick<Snapshot, 'at' | 'ready' | 'durationMs' | 'scanned'> & { blocks: string[] }
export function readSnapshots(root: string, profiles: readonly Corridor[], now: number, addresses?: Record<string, string | null> | 'snapshot',
    required?: ReadonlySet<string>) {
    const live: LiveBalances = { venues: {} }
    const scans: Record<string, Scan> = {}
    const wallets = new Map<string, Sample>()
    let selectedPrice: Sample | undefined, oldest = now, latestPriceAt = 0
    const missing = new Set<string>(), deferredByTrade: string[] = [], estimatedCorridors: string[] = []
    let issue: { reason: string; corridor: string; ageMs: number | null } | undefined
    for (const c of profiles) {
        const monitored = required?.has(c.id) ?? true
        function miss(reason: string, at?: number) {
            if (!monitored) return
            missing.add(c.id)
            issue ??= { reason, corridor: c.id, ageMs: at && fresh(at, now, Infinity) ? now - at : null }
        }
        if (c.chain !== 'sui' || !supportedVenue(c.exchange)) { miss('not_ready'); continue }
        let s: Snapshot
        try { s = JSON.parse(readFileSync(file(root, c.id), 'utf8')) } catch (e) {
            miss((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'dashboard_missing' : 'dashboard_unreadable')
            continue
        }
        if (!s || s.version !== 1 || s.id !== c.id || typeof s.ready !== 'boolean' ||
            !amount(s.durationMs) || !Number.isSafeInteger(s.scanned) || s.scanned < 0) { miss('dashboard_unreadable'); continue }
        if (!fresh(s.at, now, 120_000)) { miss('snapshot_stale', s.at); continue }
        const { funds, price, sui, at, ready, durationMs, scanned } = s
        const busy = monitored && s.deferredByTrade === true
        const validFunds = funds && fresh(funds.at, now, busy ? Infinity : 120_000) && amount(funds.usdt) && amount(funds.walletSui)
        if (validFunds && c.enabled !== false) {
            const owner = addresses && addresses !== 'snapshot' ? addresses[c.id] : funds.owner ?? c.wallet
            if (typeof owner !== 'string' || !owner || (funds.owner && funds.owner !== owner)) miss('funds_missing')
            else if (funds.at > (wallets.get(owner)?.at ?? 0)) wallets.set(owner, { at: funds.at, value: funds.walletSui })
        }
        if (!monitored) continue
        if (busy) deferredByTrade.push(c.id)
        scans[c.id] = { blocks: validBlocks(s.blocks), at, ready, durationMs, scanned }
        const balance: { usdt?: number; sui?: number } = {}
        if (validFunds) {
            if (busy) estimatedCorridors.push(c.id)
            balance.usdt = funds.usdt
            oldest = Math.min(oldest, funds.at)
        } else miss(funds && !fresh(funds.at, now, 120_000) ? 'funds_stale' : 'funds_missing', funds?.at)
        if (price && fresh(price.at, now, Infinity) && amount(price.value) && price.value > 0) {
            latestPriceAt = Math.max(latestPriceAt, price.at)
            if ((busy || now - price.at <= 120_000) && price.at > (selectedPrice?.at ?? 0)) selectedPrice = price
        }
        if (sui && fresh(sui.at, now, busy ? Infinity : 2 * SAMPLE_MS) && amount(sui.value)) {
            balance.sui = sui.value
            oldest = Math.min(oldest, sui.at)
        } else miss('sui_missing', sui?.at)
        if (Object.keys(balance).length) live.venues![c.exchange] = balance
    }
    if (wallets.size) {
        const samples = [...wallets.values()]
        live.walletSui = samples.reduce((sum, sample) => sum + sample.value, 0)
        oldest = Math.min(oldest, ...samples.map(s => s.at))
        if (addresses) live.wallets = Array.from(wallets, ([address, s]) => ({ address, sui: s.value }))
    }
    if (selectedPrice) live.suiPriceUsd = selectedPrice.value
    else deferredByTrade.forEach(id => missing.add(id))
    const priceAgeMs = latestPriceAt ? now - (selectedPrice?.at ?? latestPriceAt) : null
    const complete = !!live.suiPriceUsd && !!wallets.size && !missing.size
    return { live, issue, priceAgeMs, watch: { scans, missing: [...missing], deferredByTrade, estimatedCorridors, complete,
        oldest: wallets.size ? Math.min(oldest, selectedPrice?.at ?? now) : null } }
}
