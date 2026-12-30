import { createHash } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseRecords, type LedgerRecord } from '../core/ledger.ts'
import { redactErrorMessage } from '../cex/errors.ts'
import { assertNoSecrets } from './exportStatus.ts'

// Disposable read model. Never feed this back to risk checks, execution or reconciliation.
type Cache = { source: string; size: number; modified: string; anchor: string; rows: LedgerRecord[] }
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const key = (r: LedgerRecord) => JSON.stringify([r.corridorId, r.tradeId])

function project(r: LedgerRecord): LedgerRecord {
    const { corridorId, tradeId, path, symbol, usd, at, state, disposition, realizedUsd, realizedBps, edgeBps, reference } = r
    const reason = r.reason ?? r.detail
    return { corridorId, tradeId, path, symbol, usd, at, state, disposition, realizedUsd, realizedBps, edgeBps, reference,
        dryRun: false, reason: reason === undefined ? undefined : redactErrorMessage(String(reason)).slice(0, 80) }
}

function bytes(fd: number, start: number, length: number) {
    const data = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
        const n = readSync(fd, data, offset, length - offset, start + offset)
        if (!n) throw Error('dashboard_ledger_changed')
        offset += n
    }
    return data
}
function anchor(fd: number, end: number) {
    const length = Math.min(end, 4096)
    return digest(bytes(fd, end - length, length))
}
function restore(file: string, fd: number, source: string, size: number, modified: string) {
    try {
        const data = readFileSync(file, 'utf8')
        if (digest(data.slice(65)) !== data.slice(0, 64)) return
        const saved: Cache = JSON.parse(data.slice(65))
        if (saved.source !== source || !Array.isArray(saved.rows) || !(saved.size > 0 && saved.size <= size)) return
        if (size === saved.size ? saved.modified === modified : saved.anchor === anchor(fd, saved.size)) return saved
    } catch { /* absent, corrupted or rotated: rebuild from the append-only source */ }
}
function persist(file: string, cache: Cache) {
    const data = JSON.stringify(cache)
    assertNoSecrets(data)
    const tmp = file + '.' + process.pid + '.tmp'
    try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(tmp, digest(data) + '\n' + data, { flag: 'wx', mode: 0o600 })
        renameSync(tmp, file)
    } catch { rmSync(tmp, { force: true }) }
}

export function readDashboardLedger(root: string, path: string) {
    let fd: number
    try { fd = openSync(path, 'r') } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw e
    }
    try {
        const file = join(root, '.dashboard', digest(resolve(path)) + '.cache')
        const stat = fstatSync(fd, { bigint: true })
        const size = Number(stat.size)
        if (!size) return []
        const source = ['v1', stat.dev, stat.ino, stat.birthtimeNs].join('/')
        const modified = stat.mtimeNs + '/' + stat.ctimeNs
        const cache = restore(file, fd, source, size, modified)
        if (cache?.size === size) return cache.rows
        const latest = new Map(cache?.rows.map(r => [key(r), r]))
        const chunkSize = 256 * 1024
        let offset = cache?.size ?? 0
        while (offset < size) {
            let length = Math.min(size - offset, chunkSize)
            let chunk = bytes(fd, offset, length)
            while (offset + length < size && !chunk.includes(10)) {
                length = Math.min(size - offset, length * 2)
                chunk = bytes(fd, offset, length)
            }
            const end = offset + length === size ? length : chunk.lastIndexOf(10) + 1
            for (const r of parseRecords(chunk.toString('utf8', 0, end))) {
                if (r.dryRun) continue
                const id = key(r)
                latest.delete(id)
                latest.set(id, project(r))
            }
            offset += end
        }
        const rows = [...latest.values()]
        persist(file, { source, size, modified, anchor: anchor(fd, size), rows })
        return rows
    } finally { closeSync(fd) }
}
