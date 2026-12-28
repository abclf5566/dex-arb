import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { corridors } from '../src/core/corridors.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { assertNoSecrets, buildDashboardStatus, type LiveBalances, type ServiceStatus } from '../src/dashboard/exportStatus.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'

type Args = { out: string; ledgerDir: string; service?: string; live: boolean }
export function parseArgs(argv: string[]): Args {
    const args: Args = { out: '', ledgerDir: 'ledger', live: false }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--out') args.out = argv[++i] ?? ''
        else if (arg === '--ledger-dir') args.ledgerDir = argv[++i] ?? ''
        else if (arg === '--service') args.service = argv[++i] ?? ''
        else if (arg === '--live-balances') args.live = true
        else throw Error('invalid_dashboard_option')
    }
    if (!args.out || !args.ledgerDir || args.service !== undefined && !/^[\w.@-]{1,64}$/.test(args.service))
        throw Error('invalid_dashboard_option')
    return args
}

// VPS release dirs have no .git, so fall back to the release directory name (short or full sha).
export function resolveCommit(repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')): string | null {
    try {
        return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
        try {
            const name = basename(realpathSync(repoRoot))
            if (/^[0-9a-f]{7,40}$/i.test(name)) return name.slice(0, 7)
        } catch { /* missing root */ }
        return null
    }
}

// Read-only systemd query. Missing systemctl or unit leaves the service block empty.
export function readService(unit: string | undefined): Partial<ServiceStatus> {
    if (!unit) return {}
    try {
        const props = ['ActiveState', 'SubState', 'ActiveEnterTimestampMonotonic', 'MemoryCurrent']
        const out = execFileSync('systemctl', ['show', unit, '--property=' + props.join(',')],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
        const map = Object.fromEntries(out.trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)))
        const started = Number(map.ActiveEnterTimestampMonotonic) / 1e6
        const memory = Number(map.MemoryCurrent)
        return {
            unit, active: map.ActiveState || null, subState: map.SubState || null,
            uptimeSec: map.ActiveState === 'active' && started > 0 ? Math.max(0, Math.round(uptime() - started)) : null,
            rssMb: Number.isFinite(memory) && memory > 0 ? Math.round(memory / 1048576 * 10) / 10 : null,
        }
    } catch { return { unit } }
}
function uptime() {
    try { return Number(execFileSync('cut', ['-d', ' ', '-f1', '/proc/uptime'], { encoding: 'utf8' }).trim()) }
    catch { return 0 }
}

// Optional read-only balances. Any failure leaves that field undefined so the ledger snapshot is used.
async function liveBalances(address: string): Promise<LiveBalances> {
    const live: LiveBalances = { venues: {} }
    const [{ bind }, { proxyFor }, { readBalance }, { SUI_TOKEN }, { fetchKucoinMidPrice }] = await Promise.all([
        import('../src/adapters/index.ts'), import('../src/cex/ccxtFactory.ts'), import('../src/execution/kucoin-sui/suiChecks.ts'),
        import('../src/strategies/kucoin-sui-arb/tokens.ts'), import('../src/cex/kucoinMarkets.ts'),
    ])
    const attempt = async <T>(read: () => Promise<T>) => { try { return await read() } catch { return undefined } }
    live.suiPriceUsd = await attempt(() => fetchKucoinMidPrice('SUI-USDT')) ?? null
    const wallet = await attempt(async () => Number(await readBalance(address, SUI_TOKEN.coinType)) / 1e9)
    live.walletSui = wallet ?? null
    for (const c of corridors) {
        if (c.exchange !== 'kucoin' && c.exchange !== 'gate' && c.exchange !== 'bybit') continue
        const prefix = c.exchange.toUpperCase()
        if (!process.env[prefix + '_API_KEY'] || !process.env[prefix + '_API_SECRET']) continue
        const venue = await attempt(async () => {
            const { exchange } = bind(c, { owner: address, proxyUrl: proxyFor(c.exchange), live: true })
            const total = async (symbol: string) => (await exchange.getAccounts(symbol))
                .filter(a => a.currency === symbol && ['main', 'trade'].includes(a.type))
                .reduce((sum, a) => sum + Number(a.balance ?? a.available ?? 0), 0)
            return { usdt: await total('USDT'), sui: await total('SUI') }
        })
        if (venue) live.venues![c.exchange] = venue
    }
    return live
}

export async function exportDashboard(argv: string[]) {
    const args = parseArgs(argv)
    const { DEFAULT_KUCOIN_SUI_EXEC_CONFIG } = await import('../src/execution/kucoin-sui/riskGuard.ts')
    const walletAddress = DEFAULT_KUCOIN_SUI_EXEC_CONFIG.whitelistedSuiAddress
    const ledgers = corridors.map(c => ({ corridorId: c.id, rows: loadRecords(join(args.ledgerDir, c.id + '-exec.jsonl')) }))
    const status = buildDashboardStatus({
        ledgers, commit: resolveCommit(), service: readService(args.service), walletAddress,
        live: args.live ? await liveBalances(walletAddress) : undefined,
    })
    const json = JSON.stringify(status, null, 2) + '\n'
    assertNoSecrets(json)
    const out = resolve(args.out)
    mkdirSync(dirname(out), { recursive: true })
    const tmp = out + '.' + process.pid + '.tmp'
    try {
        writeFileSync(tmp, json, { mode: 0o644 })
        renameSync(tmp, out)
    } finally { rmSync(tmp, { force: true }) }
    return status
}

function isMain() {
    try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href }
    catch { return false }
}

if (isMain()) {
    try { await exportDashboard(process.argv.slice(2)) }
    catch (error) {
        process.stderr.write(JSON.stringify({ event: 'dashboard_export_failed', reason: redactErrorMessage(error) }) + '\n')
        process.exitCode = 1
    }
}
