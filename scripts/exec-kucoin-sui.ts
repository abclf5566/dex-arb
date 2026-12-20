import { parseArgs } from 'node:util';
import { simulatePtb, createSuiAdapter, executePath1, executePath2, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/kucoin-sui/index.ts';
import {pathToFileURL} from 'node:url'
export async function runCli(args:string[]) {
    const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
    const { values: v } = parseArgs({
        args, options: {
            'simulate-ptb': flag, 'trade-id': str, 'confirm-over-limit': flag, path: str, symbol: str, usd: str, 'min-edge-bps': str, 'max-slippage-bps': str, ledger: str, 'dry-run': flag, live: flag, 'confirm-live': flag
        }
    });
    if(v.live && v.ledger!==undefined && v.ledger!==defaults.ledgerPath)throw Error('live_ledger_override_forbidden')
    if(v['simulate-ptb']&&v.live)throw Error()
    if(v.live&&!defaults.liveTradingEnabled)throw Error('live_switches_disabled')
    if (v.live && (!v['confirm-live'] || v['dry-run']))
        throw Error();
    if (!v.symbol || !v.usd || !v['simulate-ptb'] && !['1', '2'].includes(v.path ?? ''))
        throw Error();
    const config = {
        ...defaults, minEdgeBps: Number(v['min-edge-bps'] ?? 50), maxSlippageBps: Number(v['max-slippage-bps'] ?? 50), ledgerPath: v.ledger ?? defaults.ledgerPath
    };
    if(!Number.isFinite(config.minEdgeBps)||config.minEdgeBps < 10||config.minEdgeBps>10000||!Number.isInteger(config.maxSlippageBps)||config.maxSlippageBps < 1||config.maxSlippageBps > 200)throw Error('invalid_limits')
    const result = v['simulate-ptb']?await simulatePtb(v.symbol,Number(v.usd),config.maxSlippageBps):await (v.path === '1' ? executePath1 : executePath2)({ symbol: v.symbol, usd: Number(v.usd), tradeId:v['trade-id'],confirmed:v['confirm-over-limit'],dryRun: !v.live }, { config,sui:createSuiAdapter(v.live) });
    return result
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) try {
    const result=await runCli(process.argv.slice(2))
    console.log(JSON.stringify(result,(_,x)=>typeof x==='bigint'?String(x):x));
    if (!['planned', 'settled','simulated'].includes(result.state))
        process.exitCode = 1;
}
catch (err) {
    console.log(JSON.stringify({ state: 'aborted', reason: err instanceof Error && ['invalid_limits','live_ledger_override_forbidden','manual_reconcile_required','confirmation_required','live_switches_disabled'].includes(err.message) ? err.message : 'invalid_arguments_or_preflight_failed' }));
    process.exitCode = 1;
}
