import { exposure, type Corridor } from '../core/corridors.ts'
import { loadRecords, openTrades } from '../core/ledger.ts'
import { advance, verifyLoop } from '../core/rollout.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD, DEFAULT_LOOP_USD } from '../core/closedLoopCaps.ts'
import { corridorFor, primary, validateAdapters } from '../adapters/index.ts'
import { loadPolicy } from '../execution/corridor/riskGuard.ts'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
    assertIsolatedTestLedgerPath, checkClosedLoopLimits, createClosedLoopCapability, DEFAULT_CLOSED_LOOP_LEDGER
} from '../execution/corridor/closedLoopCapability.ts'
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
            'atomic-deposit-ptb': flag, 'allow-loss-test': flag, execute: flag, 'resume-trade-id': str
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
        allowLossTest: v['allow-loss-test'] === true, atomicDepositPtb: v['atomic-deposit-ptb'] === true, resumeTradeId: v['resume-trade-id']
    }
}

interface TestDependencies extends Omit<Dependencies, 'closedLoop'> {
    discoverTargets?: typeof discoverKucoinSuiTargets
    repoRoot?: string
}

export function assertLoopClear(c: Corridor, path: string, root?: string, read = loadRecords) {
    if (exposure(read(path), c.id).used) throw Error('unresolved_loop')
    if (!loopPolicy(c.id).checkLegacy || path === DEFAULT_CLOSED_LOOP_LEDGER) return
    assertIsolatedTestLedgerPath(DEFAULT_CLOSED_LOOP_LEDGER, root)
    const prior = read(DEFAULT_CLOSED_LOOP_LEDGER).filter(r => r.corridorId === c.id)
    if (exposure(prior, c.id).used) throw Error('unresolved_loop')
}

export async function runClosedLoopTest(argv: string[], deps: TestDependencies = {}) {
    const options = parseClosedLoopArgs(argv, deps.repoRoot)
    const {corridor,sequential} = options
    const {discoverTargets = validateAdapters(corridor).discover,repoRoot,...engine} = deps
    const { mode, legs, totalUsd, ledgerPath, proxyUrl, execute, allowLossTest, atomicDepositPtb, resumeTradeId } = options
    const dryRun = !execute
    if (resumeTradeId !== undefined && (mode !== 'path2' || !execute || !atomicDepositPtb || !/^cl2-[0-9a-f]{20}$/.test(resumeTradeId)))
        throw Error('invalid_resume')
    if (execute && !deps.testPolicy && resumeTradeId === undefined &&
        (mode !== 'both' || !atomicDepositPtb || legs.some(l => l.usd < MIN_LIVE_LOOP_USD))) throw Error('invalid_live_loop')
    if (execute && resumeTradeId !== undefined && legs.some(l => l.usd < MIN_LIVE_LOOP_USD)) throw Error('invalid_live_loop')
    if (resumeTradeId !== undefined) {
        const rows = loadRecords(ledgerPath).filter(row => row.tradeId === resumeTradeId)
        const last = rows.at(-1)
        if (!last || last.state !== 'sui_deposit_submitted' || last.path !== 2 || last.dryRun || last.symbol !== legs[0].symbol ||
            last.usd !== legs[0].usd) throw Error('resume_state_mismatch')
        const open = openTrades(loadRecords(ledgerPath).filter(row => (row.corridorId ?? corridor.id) === corridor.id))
        if (open.some(row => row.tradeId !== resumeTradeId)) throw Error('unresolved_loop')
    } else if (execute && !deps.testPolicy) assertLoopClear(corridor, ledgerPath, repoRoot)
    const config = { ...engine.config, ledgerPath, proxyUrl, atomicDepositPtb, liveTradingEnabled: execute }
    const targets = await discoverTargets({ symbols: legs.map(leg => leg.symbol), live: execute && !deps.testPolicy, proxyUrl })
    // Resolve the whole run before dispatching either leg.
    const requests = legs.map(({ path, symbol, usd }) => {
        const matches = targets.filter(t => t.symbol === symbol)
        if (matches.length !== 1) throw Error('target_unavailable')
        const tradeId = resumeTradeId ?? 'cl' + path + '-' + randomBytes(10).toString('hex')
        const closedLoop = createClosedLoopCapability({ corridorId:corridor.id,tradeId, path, symbol, allowLossTest, ledgerPath,
            legUsd: usd, totalUsd: sequential ? usd : totalUsd, repoRoot })
        return { path, request: { symbol, usd, target: matches[0], dryRun, tradeId }, closedLoop }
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    try {
        const result = await runClosedLoopTest(process.argv.slice(2))
        if (!result.dryRun && result.exitCode === 0) {
            const corridor = corridorFor(result.venue)
            const evidence = verifyLoop(corridor, loadRecords(result.ledgerPath), result.results.map(r => r.tradeId))
            advance(corridor, 'loop', evidence, loadPolicy().owner)
        }
        console.log(JSON.stringify(result))
        process.exitCode = result.exitCode
    } catch (error) {
        const message = redactErrorMessage(error)
        const reason = /^[a-z_]+$/.test(message) ? message : 'invalid_arguments_or_preflight_failed'
        console.error(JSON.stringify({ state: 'aborted', reason }))
        process.exitCode = 1
    }
}
