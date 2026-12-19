import { fetchSuiNetworkState } from './graphql.ts';
import { pairs, sizes, SUI, USDC, suiPairs, suiSizes } from './ptbSpec.ts';
import { discover, quote, venues } from './venues.ts';
import type { Venue } from './venues.ts';
import { evaluateRoundTripArbitrage } from './netProfit.ts';
import type { ScanCycleReport, SuiToken } from './types.ts';
export async function scan(min = 1000, baseFilter: "usdc" | "sui" | "all" = "all") {
    const report: ScanCycleReport = { baseFilter, timestamp: new Date().toISOString(), errors: [], evaluations: [] };
    const selected = baseFilter === "all" ? [...pairs, ...suiPairs] : baseFilter === "sui" ? suiPairs : pairs;
    const discoveryPairs = baseFilter === "sui" ? [pairs[0], ...selected] : selected;
    const errors = new Set<string>();
    const locals = new Map<Venue, Awaited<ReturnType<typeof discover>>>();
    await Promise.all(venues.slice(0, 3).map(async (v) => {
        try {
            locals.set(v, await discover(v, min, discoveryPairs));
        }
        catch (e) {
            errors.add(v + ' discovery ' + String(e));
        }
    }));
    async function get(v: Venue, base: SuiToken, t: SuiToken, buy: boolean, n: number) {
        try {
            return await quote(v, locals.get(v), base, t, buy, n);
        }
        catch (e) {
            errors.add([v, base.symbol, t.symbol, buy ? 'buy' : 'sell', n, String(e)].join(' '));
        }
    }
    try {
        report.network = await fetchSuiNetworkState();
    }
    catch (e) {
        errors.add('Network ' + String(e));
    }
    const prices = await Promise.all(venues.map(v => get(v, USDC, SUI, true, 10)));
    const price = Math.max(...prices.flatMap(q => q ? [10 / q.amountOut] : []));
    if (Number.isFinite(price))
        report.suiPriceInUsdc = report.suiPriceInBase = price;
    else
        errors.add('Missing SUI/USDC gas conversion');
    if (report.network && report.suiPriceInBase) {
        const gasCostSui = report.network.gasCostSui;
        for (const { baseAsset, target } of selected)
            for (const size of baseAsset === SUI ? suiSizes : sizes) {
                await Promise.all(venues.map(async (a) => {
                    const leg1 = baseAsset === USDC && target === SUI && size === 10
                        ? prices[venues.indexOf(a)] : await get(a, baseAsset, target, true, size);
                    if (!leg1)
                        return;
                    await Promise.all(venues.filter(b => b !== a).map(async (b) => {
                        const leg2 = await get(b, baseAsset, target, false, leg1.amountOut);
                        if (leg2)
                            report.evaluations.push({
                                ...evaluateRoundTripArbitrage({ leg1, leg2, gasCostSui,
                                    suiPriceInBase: baseAsset === SUI ? 1 : price,
                                    usdtPerBase: baseAsset === SUI ? price : 1 }),
                                strategyId: baseAsset === SUI ? "sui-ptb-sui-base" : "sui-ptb-usdc-base"
                            });
                    }));
                }));
            }
    }
    report.errors = [...errors];
    return report;
}
