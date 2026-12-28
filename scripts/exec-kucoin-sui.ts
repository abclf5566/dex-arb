import { ledgerFor } from '../src/core/corridors.ts'
import { realpathSync } from 'node:fs'
import { proxyFor } from '../src/cex/ccxtFactory.ts'
import { parseArgs } from 'node:util';
import { runWatchLoop, type WatchDeps, loadPolicy, redactErrorMessage, simulateRoundTripPtb, simulateTransferPtb, simulatePtb, executePath1, executePath2, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/kucoin-sui/index.ts';
import {pathToFileURL} from 'node:url'
export async function runCli(args:string[], deps: WatchDeps = {}) {
    try {
        const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
        const { values: v } = parseArgs({
            args, options: {
                preflight:flag, proxy:str, concurrency:str,'tick-timeout-sec':str,'depth-safety-multiplier':str,'depth-band-bps':str,
                'atomic-deposit-ptb': flag, recipient:str, watch: flag, 'refresh-tokens-min': str, 'interval-sec': str, 'cooldown-sec': str, 'max-ticks': str, symbols: str, paths: str, 'disable-circuit-breaker': flag,
                'simulate-transfer': flag, 'simulate-roundtrip': flag, 'simulate-ptb': flag, 'trade-id': str, 'confirm-over-limit': flag, path: str, symbol: str, usd: str, 'min-edge-bps': str, 'max-slippage-bps': str, ledger: str, 'dry-run': flag, live: flag, 'confirm-live': flag
            }
        });
        if (v.preflight && !v.watch) throw Error('invalid_watch_option')
        const proxyUrl = proxyFor(deps.corridor?.exchange ?? 'kucoin', v.proxy)
        const ledger = deps.corridor ? ledgerFor(deps.corridor) : defaults.ledgerPath
        if(v.live && v.ledger!==undefined && v.ledger!==ledger)throw Error('live_ledger_override_forbidden')
        const simulations = [v['simulate-ptb'], v['simulate-transfer'], v['simulate-roundtrip']].filter(Boolean).length
        if (simulations > 1 || (simulations && v.live)) throw Error('invalid_arguments')
        if (v.live) {
            if (!v['confirm-live'] || v['dry-run']) throw Error('confirmation_required')
            if (!v.watch && (deps.loadPolicy ?? loadPolicy)().enabled !== true) throw Error('live_switches_disabled')
        }
        const config = {
            ...defaults, proxyUrl, atomicDepositPtb:v['atomic-deposit-ptb']===true, disableCircuitBreaker: v['disable-circuit-breaker'] === true, liveTradingEnabled: v.live === true, minEdgeBps: Number(v['min-edge-bps'] ?? 50), maxSlippageBps: Number(v['max-slippage-bps'] ?? 50), ledgerPath: v.ledger ?? ledger
        };
        if(!Number.isFinite(config.minEdgeBps)||config.minEdgeBps < 10||config.minEdgeBps>10000||!Number.isInteger(config.maxSlippageBps)||config.maxSlippageBps < 1||config.maxSlippageBps > 200)throw Error('invalid_limits')
        if (v.watch) {
            if (simulations) throw Error('invalid_arguments')
            const paths = v.paths ?? '1,2'
            if (!['1','2','1,2'].includes(paths)) throw Error('invalid_paths')
            return await runWatchLoop({ ...config, preflight:v.preflight, live: !!v.live, confirmOverLimit: v['confirm-over-limit'] === true,
                usd: Number(v.usd), paths: paths.split(',').map(Number) as (1|2)[],
                symbols: ! (v.symbols === undefined || v.symbols === 'ALL') ? v.symbols.split(',') : 'ALL',
                concurrency:Number(v.concurrency??6),tickTimeoutMs:Number(v['tick-timeout-sec']??30)*1000,
                depthSafetyMultiplier:v['depth-safety-multiplier']===undefined?undefined:Number(v['depth-safety-multiplier']),
                depthBandBps:v['depth-band-bps']===undefined?undefined:Number(v['depth-band-bps']),
                refreshTokensMin: Number(v['refresh-tokens-min'] ?? 20), intervalSec: Number(v['interval-sec'] ?? 10), cooldownSec: Number(v['cooldown-sec'] ?? 30),
                maxTicks: v['max-ticks'] === undefined ? undefined : Number(v['max-ticks']) }, deps)
        }
        if (v['simulate-transfer']) return await simulateTransferPtb(Number(v.usd ?? 1))
        if (!v.symbol || !v.usd || !simulations && !['1','2'].includes(v.path ?? '')) throw Error('invalid_arguments')
        if (v['simulate-roundtrip']) return await simulateRoundTripPtb(v.symbol, Number(v.usd), config.maxSlippageBps)
        const result = v['simulate-ptb']?await simulatePtb(v.symbol,Number(v.usd),config.maxSlippageBps,{atomicDepositPtb:config.atomicDepositPtb,recipient:v.recipient}):await (v.path === '1' ? deps.executePath1 ?? executePath1 : deps.executePath2 ?? executePath2)({ symbol: v.symbol, usd: Number(v.usd), tradeId:v['trade-id'],confirmed:v['confirm-over-limit'],dryRun: !v.live }, { config,corridor:deps.corridor,sui:deps.createSuiAdapter?.(v.live ?? false) });
        return result
    } catch (err) {
        throw Error(redactErrorMessage(err))
    }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) try {
    const result=await runCli(process.argv.slice(2))
    console.log(JSON.stringify(result,(_,x)=>typeof x==='bigint'?String(x):x));
    if ('exitCode' in result && typeof result.exitCode === 'number') process.exitCode = result.exitCode
    else if (!['planned', 'settled','simulated'].includes(result.state))
        process.exitCode = 1;
}
catch (err) {
    const message = redactErrorMessage(err)
    console.log(JSON.stringify({ state: 'aborted', reason: err instanceof Error && ['invalid_proxy','invalid_concurrency','invalid_tick_timeout','invalid_refresh_interval','invalid_deposit_address','invalid_interval','invalid_cooldown','invalid_symbols','invalid_paths','watch_daemon_already_running','invalid_limits','live_ledger_override_forbidden','manual_reconcile_required','confirmation_required','live_switches_disabled',
        'invalid_watch_budget','rollout_required_loop','rollout_required_contract','capital_not_configured','corridor_cap_exceeded','missing_account_binding'].includes(message) ? message : 'invalid_arguments_or_preflight_failed' }));
    process.exitCode = 1;
}
