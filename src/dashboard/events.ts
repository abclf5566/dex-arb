import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { priceChanged } from './watchSnapshot.ts'
import { assertNoSecrets, type buildDashboardStatus } from './exportStatus.ts'

type Status = ReturnType<typeof buildDashboardStatus>
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const day = (at: number) => Math.floor((at + 28800000) / 86400000)

export function materialWatch(watch: Status['watch']) {
    if (!watch) return
    return [watch.complete, watch.missing, Object.entries(watch.scans).map(([id, s]) => [id, s.ready, s.scanned, s.blocks])]
}

// Ignore clocks, sample times, per-tick latency, RSS and uptime. Price-derived total moves with the same threshold.
function material(s: Status) {
    const { service, capital } = s
    return JSON.stringify([s.schemaVersion, s.commit, day(s.generatedAt), service.unit, service.active, service.subState,
        capital.balanceSource, capital.venues, capital.wallet, capital.totalUsd === null, materialWatch(s.watch),
        s.operations, s.dailySeries, s.recentTrades])
}

export function writeDashboardFile(path: string, data: string, mode: number) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = path + '.' + process.pid + '.tmp'
    try {
        writeFileSync(tmp, data, { mode, flag: 'wx' })
        renameSync(tmp, path)
    } finally { rmSync(tmp, { force: true }) }
}

// File metadata lets an idle heartbeat skip opening any trade history, including derived ledger caches.
export function dashboardOutput(out: string, root: string, files: string[], context: unknown, price: number | null, now = Date.now()) {
    const memo = join(root, '.dashboard', hash(resolve(out)) + '.inputs')
    const inputs = hash(JSON.stringify([day(now), context, files.map(file => {
        const s = statSync(file, { bigint: true, throwIfNoEntry: false })
        return [resolve(file), s && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/')]
    })]))
    let last: Status | undefined, saved = '', unchanged = false
    try {
        saved = readFileSync(out, 'utf8')
        const receipt = readFileSync(memo, 'utf8')
        if (receipt.slice(64) !== hash(saved)) throw Error('dashboard_output_changed')
        const previous: Status = JSON.parse(saved)
        if (!priceChanged(previous.capital.suiPriceUsd, price) && previous.generatedAt <= now) {
            unchanged = receipt.slice(0, 64) === inputs
            last = previous
        }
    } catch { /* cold start or invalid local output */ }
    if (last && unchanged) {
        assertNoSecrets(saved)
        return { current: last }
    }
    return { save(next: Status) {
        const reuse = last && material(last) === material(next)
        const json = reuse ? saved : JSON.stringify(next, null, 2) + '\n'
        assertNoSecrets(json)
        if (!reuse) writeDashboardFile(out, json, 0o644)
        try { writeDashboardFile(memo, inputs + hash(json), 0o600) } catch { /* optional optimization */ }
        return reuse ? last! : next
    } }
}

// Leave two slots for operational incidents. The timer will reconsider the latest view after a slot expires.
export function publicationPlan(status: Status, history: string, now = Date.now()) {
    const { commit, service, operations, watch } = status
    const health = hash(JSON.stringify([service.active, service.subState,
        operations.corridors.map(c => [c.corridorId, c.state, c.manualReconcileRequired, c.failedCount]),
        watch?.missing, Object.entries(watch?.scans ?? {}).filter(([, scan]) => !scan.ready).map(([id]) => id)]))
    let previous: { commit?: string | null; health?: string; times?: number[] } = {}
    try { previous = JSON.parse(history) ?? {} } catch { /* first publish or interrupted receipt */ }
    const times = Array.isArray(previous.times)
        ? previous.times.filter(t => Number.isSafeInteger(t) && t <= now && now - t < 3600000).slice(-10) : []
    const limit = health !== previous.health ? 10 : 8
    if (previous.commit === commit && times.length >= limit) return 'defer'
    return JSON.stringify({ commit, health, times: [...times, now] })
}

export function followDashboard(files: string[], refresh: () => void) {
    const directories = new Map<string, Set<string>>(), watchers = new Map<string, FSWatcher>()
    const parents = new Set<string>()
    for (const path of files.map(f => resolve(f))) {
        const dir = dirname(path)
        if (!directories.has(dir)) directories.set(dir, new Set())
        directories.get(dir)!.add(basename(path))
        if (!statSync(dir, { throwIfNoEntry: false })) parents.add(dir)
    }
    for (const dir of parents) {
        const parent = dirname(dir)
        if (!directories.has(parent)) directories.set(parent, new Set())
        directories.get(parent)!.add(basename(dir))
    }
    let pending: NodeJS.Timeout | undefined
    const queue = () => { pending ??= setTimeout(run, 250) }
    function run() {
        clearTimeout(pending)
        pending = undefined
        for (const [dir, names] of directories) {
            if (watchers.has(dir)) continue
            try {
                const listener = watch(dir, (_, name) => { if (!name || names.has(name)) queue() })
                listener.on('error', () => listener.close())
                listener.on('close', () => watchers.delete(dir))
                watchers.set(dir, listener)
            } catch { /* absent directories are retried at the next health check */ }
        }
        refresh()
    }
    run()
    // Recover missed filesystem notifications, expire samples and roll over the Taipei trading day.
    setInterval(run, 60_000)
}
