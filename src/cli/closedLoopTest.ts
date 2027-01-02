import { cliInvoked } from './cliInvoked.ts'
import { latestStates, loadRecords, loopRequestsDir, openTrades, isTerminal } from '../core/ledger.ts'
import { path2ResumableSwap } from '../execution/corridor/path2Deposit.ts'
import { advance, mergeLoopPaths, verifyLoop, verifyLoopPath } from '../core/rollout.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD, DEFAULT_LOOP_USD, type Corridor } from '../core/corridors.ts'
import * as clients from '../strategies/kucoin-sui-arb/clients.ts'
import type { SpotExchange } from '../cex/baseExchange.ts'
import { bindWithMocks, corridorFor, primary, validateAdapters } from '../adapters/index.ts'
import { corridorOwner } from '../core/walletAddress.ts'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { assertIsolatedTestLedgerPath, checkClosedLoopLimits, createClosedLoopCapability } from '../execution/corridor/closedLoopCapability.ts'
import { discoverKucoinSuiTargets, validate } from '../execution/corridor/discovery.ts'
import { executePath1, executePath2, type Dependencies } from '../execution/corridor/engine.ts'
import { redactErrorMessage } from '../cex/errors.ts'
import { proxyFor } from '../cex/ccxtFactory.ts'
const str = { type: 'string' } as const
const flag = { type: 'boolean' } as const
export function parseClosedLoopArgs(argv: string[], repoRoot?: string) {
    const { values: v } = parseArgs({
        args: argv, options: {
            venue: str, mode: str, symbol: str, 'path1-symbol': str, 'path2-symbol': str,
            usd: str, 'path1-usd': str, 'path2-usd': str, ledger: str, proxy: str,
            'allow-loss-test': flag, execute: flag, direct: flag, 'resume-trade-id': str
        }
    })
    const corridor = corridorFor(v.venue ?? primary.exchange)
    const { sequential, ledger } = loopPolicy(corridor.id)
    const mode = v.mode ?? 'both'
    if (mode !== 'path1' && mode !== 'path2' && mode !== 'both') throw Error('invalid_mode')
    if (mode === 'both' && v.symbol !== undefined) throw Error('invalid_symbols')
    const legs = [
        { path: 1 as const, symbol: v['path1-symbol'] ?? v.symbol ?? 'CETUS', usd: Number(v['path1-usd'] ?? v.usd ?? DEFAULT_LOOP_USD) },
        { path: 2 as const, symbol: v['path2-symbol'] ?? v.symbol ?? 'DEEP', usd: Number(v['path2-usd'] ?? v.usd ?? DEFAULT_LOOP_USD) }
    ].filter(leg => mode === 'both' || mode === 'path' + leg.path)
    const symbols = legs.map(leg => leg.symbol)
    validate(symbols)
    if (new Set(symbols).size !== symbols.length) throw Error('duplicate_symbol_not_allowed')
    const totalUsd = legs.reduce((sum, leg) => sum + leg.usd, 0)
    for (const leg of legs) checkClosedLoopLimits(leg.usd, sequential ? leg.usd : totalUsd, corridor.id)
    const ledgerPath = v.ledger ?? ledger
    assertIsolatedTestLedgerPath(ledgerPath, repoRoot)
    const proxyUrl = proxyFor(corridor.exchange, v.proxy)
    return {
        corridor, sequential, mode, legs, totalUsd, ledgerPath, proxyUrl, execute: v.execute === true,
        allowLossTest: v['allow-loss-test'] === true, returnSuiToCex: true, resumeTradeId: v['resume-trade-id']
    }
}
interface TestDependencies extends Omit<Dependencies, 'closedLoop'> {
    discoverTargets?: typeof discoverKucoinSuiTargets
    repoRoot?: string
}
export function assertLoopClear(c: Corridor, path: string, root?: string, read = loadRecords, legs?: readonly (1 | 2)[]) {
    const matches = (r: ReturnType<typeof loadRecords>[number]) => !legs || legs.includes(r.path)
    const open = (rows: ReturnType<typeof loadRecords>) => openTrades(rows.filter(r => (r.corridorId ?? c.id) === c.id))
    const current = read(path)
    if (open(current).some(matches)) throw Error('unresolved_loop')
    if (!loopPolicy(c.id).checkKucoinLedger) return
    const shared = loopPolicy('kucoin-sui').ledger
    assertIsolatedTestLedgerPath(shared, root)
    if (shared === path) return
    const latest = latestStates(current.filter(r => (r.corridorId ?? c.id) === c.id))
    const sharedRows = read(shared).filter(r => r.corridorId === c.id)
    for (const row of openTrades(sharedRows).filter(matches)) {
        const resolved = latest.get(row.tradeId)
        if (resolved && isTerminal(resolved) && resolved.at >= row.at) continue
        throw Error('unresolved_loop')
    }
}
async function marketFloor(exchange: SpotExchange, pair: string, withdraw?: string) {
    const [info, book, chain] = await Promise.all([
        exchange.market(pair), exchange.orderbook(pair), withdraw ? exchange.network(withdraw) : null
    ])
    const price = Number((withdraw ? book.asks : book.bids)[0]?.[0])
    const minimum = (value: unknown) => {
        if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim()) ||
            !Number.isFinite(Number(value)) || Number(value) < 0) throw Error('invalid_venue_minimum')
        return Number(value)
    }
    if (!Number.isFinite(price) || price <= 0) throw Error('invalid_minimum_price')
    if (withdraw && chain?.chainId?.toLowerCase() !== 'sui') throw Error('withdraw_minimum_unavailable')
    return Math.max(minimum(info.minFunds ?? 0), minimum(info.quoteMinSize ?? 0),
        minimum(info.baseMinSize ?? 0) * price, withdraw ? minimum(chain?.withdrawalMinSize) * price : 0)
}
export async function runClosedLoopTest(argv: string[], deps: TestDependencies = {}) {
    const options = parseClosedLoopArgs(argv, deps.repoRoot)
    const {corridor,sequential} = options
    const {discoverTargets = validateAdapters(corridor).discover,repoRoot,...engine} = deps
    const { mode, legs, ledgerPath, proxyUrl, execute, allowLossTest, returnSuiToCex, resumeTradeId } = options
    const dryRun = !execute
    if (resumeTradeId !== undefined && (mode !== 'path2' || !execute || !/^cl2-[0-9a-f]{20}$/.test(resumeTradeId)))
        throw Error('invalid_resume')
    if (execute && (!deps.testPolicy || resumeTradeId !== undefined) && legs.some(l => l.usd < MIN_LIVE_LOOP_USD))
        throw Error('invalid_live_loop')
    if (resumeTradeId !== undefined) {
        const rows = loadRecords(ledgerPath).filter(row => row.tradeId === resumeTradeId)
        const last = rows.at(-1)
        const anchor = last?.state === 'manual_reconcile_required'
            ? [...rows].reverse().find(row => row.state !== 'manual_reconcile_required')
            : last
        const resumable = new Set([
            'sui_swap_settled', 'deposit_transfer_pending', 'deposit_transfer_failed',
            'sui_deposit_submitted', 'kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted',
            'sell_slice_filled', 'kucoin_sui_buy_submitted', 'kucoin_sui_bought', 'kucoin_sui_transfer_pending',
            'withdrawal_submitted', 'withdrawal_confirmed_onchain',
        ])
        if (!anchor || !(resumable.has(anchor.state) || path2ResumableSwap(anchor)) || anchor.path !== 2 || anchor.dryRun ||
            anchor.symbol !== legs[0].symbol || anchor.usd !== legs[0].usd) throw Error('resume_state_mismatch')
        const open = openTrades(loadRecords(ledgerPath).filter(row => (row.corridorId ?? corridor.id) === corridor.id))
        if (open.some(row => row.tradeId !== resumeTradeId && row.path === 2)) throw Error('unresolved_loop')
    } else if (execute && !deps.testPolicy) assertLoopClear(corridor, ledgerPath, repoRoot, loadRecords, legs.map(l => l.path))
    const owner = corridorOwner(corridor)
    const config = { ...engine.config, whitelistedSuiAddress: owner, ledgerPath, proxyUrl, returnSuiToCex, liveTradingEnabled: execute }
    const targets = await discoverTargets({ symbols: legs.map(leg => leg.symbol), live: execute && !deps.testPolicy, proxyUrl })
    // Resolve the whole run before dispatching either leg.
    const resolved = legs.map(leg => {
        const matches = targets.filter(t => t.symbol === leg.symbol)
        if (matches.length !== 1) throw Error('target_unavailable')
        return { ...leg, target: matches[0] }
    })
    const caps = loopPolicy(corridor.id)
    if (resumeTradeId === undefined) {
        const { exchange } = bindWithMocks(corridor, { owner, proxyUrl, live: execute && !deps.testPolicy },
            engine, { ...clients, ...engine.publicClients })
        for (const leg of resolved) {
            const { kucoinSymbol, kucoinCurrency } = leg.target
            const token = await marketFloor(exchange, kucoinSymbol, leg.path === 1 ? kucoinCurrency : undefined)
            const sui = await marketFloor(exchange, 'SUI-USDT', leg.path === 2 ? 'SUI' : undefined)
            leg.usd = Math.max(leg.usd, token, sui)
            if (leg.usd > caps.legUsd) throw Error('venue_minimum_exceeds_closed_loop_cap')
        }
    }
    const totalUsd = resolved.reduce((sum, leg) => sum + leg.usd, 0)
    if (!sequential && totalUsd > caps.totalUsd) throw Error('venue_minimum_exceeds_closed_loop_total_cap')
    const requests = resolved.map(({ path, symbol, usd, target }) => {
        const tradeId = resumeTradeId ?? 'cl' + path + '-' + randomBytes(10).toString('hex')
        const closedLoop = createClosedLoopCapability({ corridorId:corridor.id,tradeId, path, symbol, allowLossTest, ledgerPath,
            legUsd: usd, totalUsd: sequential ? usd : totalUsd, repoRoot })
        return { path, request: { symbol, usd, target, dryRun, tradeId }, closedLoop }
    })
    const dispatch = async ({path,request,closedLoop}:typeof requests[number]) => {
        try {
            const run = path === 1 ? executePath1 : executePath2
            return await run(request, { ...engine, corridor, config, closedLoop, resumeDeposit: resumeTradeId !== undefined })
        } catch (error) {
            const { symbol, usd, tradeId } = request
            return { path, symbol, usd, tradeId, dryRun, state: 'rejected' as const, reason: redactErrorMessage(error) }
        }
    }
    const results = sequential ? [] : await Promise.all(requests.map(dispatch))
    if (sequential) for (const item of requests) {
        const result = await dispatch(item)
        results.push(result)
        if (result.state !== (dryRun?'planned':'settled') || (!dryRun && item.path===1 && result.disposition!=='return_to_cex')) break
    }
    const exitCode = results.length === requests.length && results.every(r => r.state === (dryRun ? 'planned' : 'settled')) ? 0 : 1
    return { venue:corridor.exchange, mode, dryRun, totalUsd, ledgerPath, results, exitCode }
}
export function enqueueClosedLoopRequest(argv: string[], ledgerDir?: string) {
    const parsed = parseClosedLoopArgs(argv)
    const dir = loopRequestsDir(ledgerDir ?? dirname(dirname(parsed.ledgerPath)))
    mkdirSync(dir, { recursive: true })
    const file = join(dir, parsed.corridor.id + '-' + Date.now() + '-' + randomBytes(4).toString('hex') + '.json')
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ corridorId: parsed.corridor.id, argv, createdAt: Date.now() }) + '\n')
    renameSync(tmp, file)
    return { queued: true, requestFile: file, corridorId: parsed.corridor.id, mode: parsed.mode, legs: parsed.legs }
}
export function claimLoopRequest(corridorId: string, ledgerDir: string, canRun: (paths: readonly (1 | 2)[]) => boolean,
    onReject?: (requestFile: string, reason: string) => void) {
    const reqDir = loopRequestsDir(ledgerDir)
    let files: string[]
    try { files = readdirSync(reqDir).filter(f => f.startsWith(corridorId + '-') && f.endsWith('.json')).sort() } catch { return }
    for (const name of files) {
        const file = join(reqDir, name)
        const move = (source: string, state: 'running' | 'rejected') => {
            const dir = join(reqDir, state), target = join(dir, name)
            mkdirSync(dir, { recursive: true })
            renameSync(source, target)
            return target
        }
        let argv: string[], legs: ReturnType<typeof parseClosedLoopArgs>['legs']
        try {
            const req = JSON.parse(readFileSync(file, 'utf8'))
            if (req?.corridorId !== corridorId || !Array.isArray(req.argv)) throw Error('invalid_loop_request')
            argv = req.argv
            const parsed = parseClosedLoopArgs(argv)
            if (parsed.corridor.id !== corridorId) throw Error('loop_corridor_mismatch')
            legs = parsed.legs
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
            move(file, 'rejected')
            onReject?.(name, redactErrorMessage(e))
            continue
        }
        if (!canRun(legs.map(l => l.path))) continue
        const runningPath = move(file, 'running')
        return { argv, legs, requestFile: name, runningPath, reject: () => move(runningPath, 'rejected') }
    }
}
if (import.meta.main) {
    cliInvoked('closed-loop')
    try {
        const argv = process.argv.slice(2)
        if (argv.includes('--execute') && !argv.includes('--direct')) {
            console.log(JSON.stringify(enqueueClosedLoopRequest(argv)))
            process.exitCode = 0
        } else {
        const result = await runClosedLoopTest(argv)
        if (!result.dryRun && result.exitCode === 0) {
            const corridor = corridorFor(result.venue), rows = loadRecords(result.ledgerPath)
            const [first, second] = result.results
            let evidence
            if (second) evidence = verifyLoop(corridor, rows, [first.tradeId, second.tradeId])
            else {
                verifyLoopPath(corridor, rows, first.tradeId, first.path)
                evidence = mergeLoopPaths(corridor, first.path, first.tradeId)
            }
            if (evidence) advance(corridor, 'loop', evidence, corridorOwner(corridor))
        }
        console.log(JSON.stringify(result))
        process.exitCode = result.exitCode
        }
    } catch (error) {
        const message = redactErrorMessage(error)
        const reason = /^[a-z_]+$/.test(message) ? message : 'invalid_arguments_or_preflight_failed'
        console.error(JSON.stringify({ state: 'aborted', reason }))
        process.exitCode = 1
    }
}
