import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from './riskGuard.ts'
import type { Path1Request } from './types.ts'
import { loopPolicy, LEGACY_LOOP_CORRIDOR } from '../../core/closedLoopCaps.ts'

export { DEFAULT_CLOSED_LOOP_LEDGER } from '../../core/closedLoopCaps.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const brand = Symbol('closedLoop')
const issued = new WeakSet<ClosedLoopCapability>()
const consumed = new WeakSet<ClosedLoopCapability>()

function physicalPath(path: string): string {
    const suffix: string[] = []
    while (!lstatSync(path, { throwIfNoEntry: false })) {
        suffix.unshift(basename(path))
        path = dirname(path)
    }
    // Fail closed on dangling links, including a link at the final filename.
    return resolve(realpathSync.native(path), ...suffix)
}

function inside(path: string, directory: string) {
    return path === directory || path.startsWith(directory + sep)
}

export function assertIsolatedTestLedgerPath(ledgerPath: string, repoRoot = root) {
    const forbidden = Error('production_ledger_forbidden')
    if (typeof ledgerPath !== 'string' || !isAbsolute(ledgerPath) || ledgerPath === defaults.ledgerPath) throw forbidden
    try {
        const path = resolve(ledgerPath)
        const directories = new Set([root, repoRoot, process.cwd()].map(dir => resolve(dir, 'ledger')))
        // Never let filesystem traversal through a symlink followed by ".." change the checked destination.
        if (ledgerPath.split(sep).includes('..')) throw forbidden
        // Only direct .jsonl children of ledger/closed-loop are isolated from production ledgers.
        const allowed = (candidate: string, directory: string) =>
            dirname(candidate) === directory && /^[A-Za-z0-9_-]+\.jsonl$/.test(basename(candidate))
        const closedDirs = new Set([...directories].map(dir => resolve(dir, 'closed-loop')))
        const physicalClosed = new Set([...closedDirs].map(dir => {
            const ledgerDir = resolve(dir, '..')
            return resolve(physicalPath(ledgerDir), 'closed-loop')
        }))
        const physical = physicalPath(path)
        for (const directory of directories) {
            if (inside(path, directory) && !allowed(path, resolve(directory, 'closed-loop'))) throw forbidden
            if (inside(path, directory) && !physicalClosed.has(dirname(physical))) throw forbidden
        }
        for (const directory of directories) {
            if (inside(physical, physicalPath(directory)) && ![...physicalClosed].some(dir => allowed(physical, dir))) throw forbidden
        }
        const existing = lstatSync(path, { throwIfNoEntry: false })
        if (existing && (!existing.isFile() || existing.nlink !== 1)) throw forbidden
    } catch {
        throw forbidden
    }
}

interface Options {
    corridorId?:string
    tradeId: string
    path: 1 | 2
    symbol: string
    allowLossTest: boolean
    ledgerPath: string
    legUsd: number
    totalUsd: number
    repoRoot?: string
}

export type ClosedLoopCapability = Readonly<Options & { [brand]: true }>

export function checkClosedLoopLimits(legUsd: number, totalUsd: number, corridorId=LEGACY_LOOP_CORRIDOR) {
    const caps = loopPolicy(corridorId)
    if (!Number.isFinite(totalUsd) || totalUsd <= 0 || totalUsd > caps.totalUsd) throw Error('invalid_total_usd')
    if (!Number.isFinite(legUsd) || legUsd <= 0 || legUsd > caps.legUsd || legUsd > totalUsd) throw Error('invalid_leg_usd')
}

export function createClosedLoopCapability(options: Options): ClosedLoopCapability {
    const cap = Object.freeze({ ...options, [brand]: true as const })
    if (typeof cap.tradeId !== 'string' || !cap.tradeId.trim()) throw Error('invalid_closed_loop_capability')
    checkClosedLoopLimits(cap.legUsd, cap.totalUsd, cap.corridorId)
    assertIsolatedTestLedgerPath(cap.ledgerPath, cap.repoRoot)
    issued.add(cap)
    return cap
}

export function consumeClosedLoopCapability(cap: ClosedLoopCapability, path: 1 | 2, request: Path1Request, ledgerPath: string,
    corridorId=LEGACY_LOOP_CORRIDOR) {
    if (consumed.has(cap)) throw Error('closed_loop_capability_reused')
    if ((cap.corridorId??LEGACY_LOOP_CORRIDOR)!==corridorId) throw Error('invalid_closed_loop_capability')
    if (!issued.has(cap) || cap[brand] !== true || path !== cap.path || request.symbol !== cap.symbol ||
        request.tradeId !== cap.tradeId || ledgerPath !== cap.ledgerPath || request.usd !== cap.legUsd)
        throw Error('invalid_closed_loop_capability')
    checkClosedLoopLimits(cap.legUsd, cap.totalUsd, cap.corridorId)
    assertIsolatedTestLedgerPath(ledgerPath, cap.repoRoot)
    consumed.add(cap)
}

export function assertClosedLoopPlan(cap: ClosedLoopCapability, plan: { amount: bigint; mid: number }) {
    // Recheck filesystem isolation after asynchronous quote discovery.
    assertIsolatedTestLedgerPath(cap.ledgerPath, cap.repoRoot)
    if (cap.path === 2 && (plan.amount <= 0n || plan.amount !== toRawUnits(cap.legUsd / plan.mid, SUI_TOKEN.decimals)))
        throw Error('closed_loop_amount_mismatch')
}
