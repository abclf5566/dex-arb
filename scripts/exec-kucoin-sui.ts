import { parseArgs } from 'node:util';
import { executePath1, executePath2, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/kucoin-sui/index.ts';
try {
    const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
    const { values: v } = parseArgs({
        options: {
            path: str, symbol: str, usd: str, 'min-edge-bps': str, 'max-slippage-bps': str, ledger: str, 'dry-run': flag, live: flag, 'confirm-live': flag
        }
    });
    if (v.live && (!defaults.liveTradingEnabled || !v['confirm-live'] || v['dry-run']))
        throw Error();
    if (!v.symbol || !v.usd || !['1', '2'].includes(v.path ?? ''))
        throw Error();
    const config = {
        ...defaults, minEdgeBps: Number(v['min-edge-bps'] ?? 50), maxSlippageBps: Number(v['max-slippage-bps'] ?? 50), ledgerPath: v.ledger ?? defaults.ledgerPath
    };
    const result = await (v.path === '1' ? executePath1 : executePath2)({ symbol: v.symbol, usd: Number(v.usd), dryRun: !v.live }, { config });
    console.log(JSON.stringify(result));
    if (!['planned', 'settled'].includes(result.state))
        process.exitCode = 1;
}
catch (err) {
    console.log(JSON.stringify({ state: 'aborted', reason: err instanceof Error && /^[a-z0-9_]+$/i.test(err.message) ? err.message : 'invalid_arguments_or_preflight_failed' }));
    process.exitCode = 1;
}
