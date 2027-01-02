import { cliInvoked } from '../src/cli/cliInvoked.ts'
import { execQuoteTimeout } from '../src/execution/corridor/execTimeout.ts'
import { coordinatorWait } from '../src/execution/corridor/streamCoordinator.ts'
import { aftermathConcurrency } from '../src/core/priorityLimiter.ts'
import { scanQuoteTimeout } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { ledgerFor } from '../src/core/corridors.ts'
import { realpathSync } from 'node:fs'
import { proxyFor } from '../src/cex/ccxtFactory.ts'
import { parseArgs } from 'node:util';
import { runWatchLoop, loadPolicy, redactErrorMessage, simulateRoundTripPtb, simulateTransferPtb, simulatePtb, executePath1, executePath2,
    corridorConfig, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/corridor/index.ts';
import {pathToFileURL} from 'node:url'
import { resumeProduction } from '../src/cli/resumeProduction.ts'
import { exitPath1Production } from '../src/cli/exitPath1Production.ts'
import { corridorFor } from '../src/adapters/index.ts'
type ExitResult = Awaited<ReturnType<typeof exitPath1Production>> & { state?: never }
export function tickTimeoutMs(seconds: string | undefined, routed: boolean) {
    return Number(seconds ?? (routed ? 60 : 30)) * 1000
}
export function streamLimits(values: { 'aftermath-concurrency'?: string | boolean; 'scan-quote-timeout-ms'?: string | boolean }) {
    const concurrency = values['aftermath-concurrency'], timeout = values['scan-quote-timeout-ms']
    return {
        aftermathConcurrency: aftermathConcurrency(concurrency === undefined ? undefined : Number(concurrency)),
        scanQuoteTimeoutMs: scanQuoteTimeout(timeout === undefined ? undefined : Number(timeout))
    }
}
export function parseExecQuoteTimeout(args: string[]) {
    const flag = '--exec-quote-timeout-ms'
    let ms = execQuoteTimeout()
    for (const [index, arg] of args.entries()) {
        if (arg === flag) ms = execQuoteTimeout(Number(args[index + 1]))
        else if (arg.startsWith(flag + '=')) ms = execQuoteTimeout(Number(arg.slice(flag.length + 1)))
    }
    return ms
}
const removedFlags = ['--disable-circuit-breaker', '--stream-dispatch']
let warnedRemovedFlags = false

export function stripRemovedFlags(argv: readonly string[]) {
    const present = new Set<string>()
    const args = argv.filter(arg => {
        const flag = arg.replace(/=(true|false)$/, '')
        if (!removedFlags.includes(flag)) return true
        present.add(flag)
        return false
    })
    if (present.size && !warnedRemovedFlags) {
        warnedRemovedFlags = true
        const names = removedFlags.filter(flag => present.has(flag)).join(', ')
        process.stderr.write(`warning: ${names} removed and ignored\n`)
    }
    return args
}

export async function runCli(argv:string[], deps: Parameters<typeof exitPath1Production>[0]['deps'] = {}) {
    try {
        const args = stripRemovedFlags(argv)
        const execQuoteTimeoutMs = parseExecQuoteTimeout(args)
        const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
        for (const [name, reason] of [
            ['--coordinator-wait-ms', 'invalid_coordinator_wait'],
            ['--aftermath-concurrency', 'invalid_aftermath_concurrency'],
            ['--scan-quote-timeout-ms', 'invalid_scan_quote_timeout']
        ]) {
            if (args.some((arg,i) => arg === name && (!args[i+1] || args[i+1].startsWith('-')))) throw Error(reason)
        }
        const { values: v } = parseArgs({
            args, options: {
                'coordinator-wait-ms':str,
                'aftermath-concurrency':str, 'scan-quote-timeout-ms':str, 'exec-quote-timeout-ms':str,
                preflight:flag, proxy:str, concurrency:str,'tick-timeout-sec':str,'depth-safety-multiplier':str,'depth-band-bps':str,
                'return-sui-to-cex': flag, watch: flag, 'refresh-tokens-min': str, 'interval-sec': str,
                'cooldown-sec': str, 'max-ticks': str, symbols: str, paths: str,
                'simulate-transfer': flag, 'simulate-roundtrip': flag, 'simulate-ptb': flag, 'resume-trade-id': str, venue: str, 'trade-id': str,
                path: str, symbol: str, usd: str, 'min-edge-bps': str, 'max-slippage-bps': str, ledger: str, 'dry-run': flag,
                live: flag, 'confirm-live': flag, 'exit-path1-trade-id': str, confirm: flag
            }
        });
        const limits = streamLimits(v)
        const coordinatorWaitMs = coordinatorWait(v['coordinator-wait-ms'] === undefined ? undefined : Number(v['coordinator-wait-ms']))
        const exitId = v['exit-path1-trade-id']
        const simulations = [v['simulate-ptb'], v['simulate-transfer'], v['simulate-roundtrip']].filter(Boolean).length
        const resuming = v['resume-trade-id'] !== undefined
        if (exitId !== undefined && (v.watch || simulations || resuming || v['trade-id'] !== undefined ||
            (v.path !== undefined && v.path !== '1'))) throw Error('invalid_exit_arguments')
        if (v.preflight && !v.watch) throw Error('invalid_watch_option')
        if (exitId === undefined && (v.confirm || (v.venue !== undefined && !resuming))) throw Error('invalid_arguments')
        const corridor = v.venue !== undefined ? corridorFor(v.venue) : deps.corridor
        if (v.venue !== undefined && deps.corridor && deps.corridor.id !== corridor?.id) throw Error('invalid_arguments')
        const proxyUrl = proxyFor(corridor?.exchange ?? 'kucoin', v.proxy)
        const ledger = corridor ? ledgerFor(corridor) : defaults.ledgerPath
        if(exitId === undefined && v.live && v.ledger!==undefined && v.ledger!==ledger)throw Error('live_ledger_override_forbidden')
        if (simulations > 1 || (simulations && v.live)) throw Error('invalid_arguments')
        if (resuming && (!v.live || !v['resume-trade-id'] || v.watch || simulations || v['trade-id'] !== undefined ||
            (v.path !== undefined && v.path !== '2'))) throw Error('invalid_resume')
        if (exitId === undefined && v.live) {
            if (!v['confirm-live'] || v['dry-run']) throw Error('confirmation_required')
            if (!v.watch && (deps.loadPolicy ?? loadPolicy)(undefined, corridor).enabled !== true) throw Error('live_switches_disabled')
        }
        const config = {
            ...corridorConfig(corridor), proxyUrl, returnSuiToCex:v['return-sui-to-cex']===true || deps.returnSuiToCex===true,
            liveTradingEnabled: v.live === true,
            minEdgeBps: Number(v['min-edge-bps'] ?? 50), maxSlippageBps: Number(v['max-slippage-bps'] ?? 50), ledgerPath: v.ledger ?? ledger
        };
        if(!Number.isFinite(config.minEdgeBps)||config.minEdgeBps < 10||config.minEdgeBps>10000||!Number.isInteger(config.maxSlippageBps)||
                config.maxSlippageBps < 1||config.maxSlippageBps > 200)throw Error('invalid_limits')
        if (exitId !== undefined) {
            const confirm = v.confirm === true
            if (confirm) {
                if (v['dry-run']) throw Error('confirmation_required')
                if ((deps.loadPolicy ?? loadPolicy)(undefined, corridor).enabled !== true) throw Error('live_switches_disabled')
                if (v.ledger !== undefined && v.ledger !== ledger && !deps.corridor) throw Error('live_ledger_override_forbidden')
            }
            const result: ExitResult = await exitPath1Production({ id: exitId, venue: v.venue, confirm, config, deps: { ...deps, execQuoteTimeoutMs } })
            return result
        }
        if (v.watch) {
            if (simulations) throw Error('invalid_arguments')
            const paths = v.paths ?? '1,2'
            if (!['1','2','1,2'].includes(paths)) throw Error('invalid_paths')
            return await runWatchLoop({ ...config, ...limits, execQuoteTimeoutMs, preflight:v.preflight, live: !!v.live, coordinatorWaitMs,
                usd: Number(v.usd), paths: paths.split(',').map(Number) as (1|2)[],
                symbols: ! (v.symbols === undefined || v.symbols === 'ALL') ? v.symbols.split(',') : 'ALL',
                concurrency:Number(v.concurrency??6),tickTimeoutMs:tickTimeoutMs(v['tick-timeout-sec'], !!deps.streamRouter),
                depthSafetyMultiplier:v['depth-safety-multiplier']===undefined?undefined:Number(v['depth-safety-multiplier']),
                depthBandBps:v['depth-band-bps']===undefined?undefined:Number(v['depth-band-bps']),
                refreshTokensMin: Number(v['refresh-tokens-min'] ?? 20), intervalSec: Number(v['interval-sec'] ?? 10),
                cooldownSec: Number(v['cooldown-sec'] ?? 30),
                maxTicks: v['max-ticks'] === undefined ? undefined : Number(v['max-ticks']) }, deps)
        }
        if (v['simulate-transfer']) return await simulateTransferPtb(Number(v.usd ?? 1), undefined, corridor)
        if (resuming) return await resumeProduction({ id: v['resume-trade-id']!, venue: v.venue, symbol: v.symbol, usd: v.usd,
            config, deps: { ...deps, corridor, execQuoteTimeoutMs } })
        if (!v.symbol || !v.usd || !simulations && !['1','2'].includes(v.path ?? '')) throw Error('invalid_arguments')
        if (v['simulate-roundtrip']) return await simulateRoundTripPtb(v.symbol, Number(v.usd), config.maxSlippageBps, corridor)
        const result = v['simulate-ptb']?await simulatePtb(v.symbol,Number(v.usd),config.maxSlippageBps,corridor):await (v.path === '1' ?
                deps.executePath1 ?? executePath1 : deps.executePath2 ?? executePath2)({ symbol: v.symbol, usd: Number(v.usd), tradeId:v['trade-id'],
                dryRun: !v.live }, { config,execQuoteTimeoutMs,corridor:deps.corridor,sui:deps.createSuiAdapter?.(v.live ?? false) });
        return result
    } catch (err) {
        throw Error(redactErrorMessage(err))
    }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) try {
    cliInvoked('exec')
    const result=await runCli(process.argv.slice(2))
    console.log(JSON.stringify(result,(_,x)=>typeof x==='bigint'?String(x):x));
    if ('exitCode' in result && typeof result.exitCode === 'number') process.exitCode = result.exitCode
    else if ('status' in result && (result.status === 'preview' || result.status === 'settled')) process.exitCode = 0
    else if (!['planned', 'settled','simulated'].includes(result.state ?? ''))
        process.exitCode = 1;
}
catch (err) {
    const message = redactErrorMessage(err)
    console.log(JSON.stringify({ state: 'aborted', reason: err instanceof Error && ['invalid_proxy','invalid_concurrency','invalid_tick_timeout',
                'invalid_coordinator_wait', 'invalid_aftermath_concurrency', 'invalid_scan_quote_timeout', 'invalid_exec_quote_timeout',
                'invalid_refresh_interval','invalid_deposit_address','invalid_interval','invalid_cooldown','invalid_symbols','invalid_paths',
                'watch_daemon_already_running','invalid_limits','live_ledger_override_forbidden','manual_reconcile_required','confirmation_required',
                'live_switches_disabled', 'exit_path1_only', 'exit_state_mismatch', 'no_wallet_inventory', 'insufficient_gas_reserve',
                'already_closed', 'trade_not_found', 'invalid_exit_arguments', 'exit_cap_exceeded',
        'invalid_watch_budget','missing_account_binding','capital_not_configured','corridor_cap_exceeded',
                'missing_account_binding','wallet_not_registered'].includes(message) ? message : 'invalid_arguments_or_preflight_failed' }));
    process.exitCode = 1;
}
