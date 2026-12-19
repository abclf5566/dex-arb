import { verifyTokenIdentity } from '../../rules/ironRules.ts';
import { fetchOnChainPoolObjects, request, simulateClmmSwap, sqrtPriceX64ToPrice } from './graphql.ts';
import { SUI, spec, pairs } from './ptbSpec.ts';
import type { SuiToken, VenueQuote } from './types.ts';
type Pool = Record<string, unknown>;
function poolTvl(p: Pool) {
    return Number(p.tvlUsd ?? p.tvl_usd ?? p.pure_tvl_in_usd ?? p.tvl_in_usd ?? p.liquidity_usd ?? p.tvl);
}
export function filterValidPools<T extends Pool>(pools: T[], minTvlUsd = 1000) {
    return pools.filter(p => {
        const tvl = poolTvl(p);
        return Number.isFinite(tvl) && tvl >= Math.max(100, minTvlUsd) &&
            ![p.closed, p.is_closed, p.isClosed, p.paused, p.is_pause, p.isPaused, p.stale, p.isStale].some(Boolean) && p.unlocked !== false &&
            !['closed', 'paused', 'stale'].includes(String(p.status).toLowerCase()) &&
            (p.updatedAt === undefined || Math.abs(Date.now() - new Date(p.updatedAt as string).getTime()) < 300000);
    });
}
type Level = [
    number | string,
    number | string
];
export function simulateOrderbookSwap({ levels, side, amountIn, takerFeeBps = 10 }: {
    levels: Level[];
    side: 'buy' | 'sell';
    amountIn: number;
    takerFeeBps?: number;
}) {
    let left = amountIn, out = 0;
    if (!(left > 0 && takerFeeBps >= 0 && takerFeeBps < 10000))
        throw Error('Invalid trade');
    for (const [price, size] of levels) {
        const p = Number(price), q = Number(size);
        if (!(p > 0 && q > 0 && Number.isFinite(p * q)))
            throw Error('Invalid book');
        const used = Math.min(left, side === 'buy' ? q * p : q);
        out += side === 'buy' ? used / p : used * p;
        left -= used;
        if (!left)
            return out * (1 - takerFeeBps / 10000);
    }
    throw Error('Insufficient depth');
}
const cetus = 'https://api-sui.cetus.zone';
const deep = 'https://deepbook-indexer.mainnet.mystenlabs.com';
export const venues = ['Cetus', 'Turbos', 'DeepBook', 'Cetus Router', 'Aftermath'] as const;
export type Venue = typeof venues[number];
function matches(t: SuiToken, id: unknown, decimals: unknown = t.decimals) {
    return typeof id === 'string' && verifyTokenIdentity('sui', t, { coinType: id, decimals: Number(decimals) }).ok;
}
type Local = (buy: boolean, input: number, raw: bigint) => LocalResult | Promise<LocalResult>;
type LocalResult = {
    amountOut: number;
    spotRate: number;
    feeBps: number;
};
function key(base: SuiToken, target: SuiToken) {
    return base.coinType + '|' + target.coinType;
}
export function hasLocalPool(venue: Venue, local: Map<string, Local> | undefined, base: SuiToken, target: SuiToken): boolean {
    return venue === "Aftermath" || venue === "Cetus Router" || Boolean(local?.has(key(base, target)));
}
export async function discover(venue: Venue, min: number, targetPairs = pairs) {
    const map = new Map<string, Local>();
    const book = venue === 'DeepBook', c = venue === 'Cetus';
    const data = await request(book ? deep + '/get_pools' : c ? cetus + '/v2/sui/stats_pools?is_vaults=false&display_all_pools=false&has_mining=false&has_farming=false&no_incentives=true&order_by=-tvl&limit=100&offset=0' : 'https://api.turbos.finance/pools?page=1&pageSize=100&orderBy=tvl&order=desc');
    const rows: Pool[] = data.data?.lp_list ?? data.data?.rows ?? data.data?.list ?? data.data?.pools ?? data.pools ?? data.rows ?? data.result ?? data.data ?? data;
    if (!Array.isArray(rows))
        throw Error('Invalid pool list');
    if (book) {
        for (const { baseAsset: base, target: t } of targetPairs) {
            const pool = rows.find(p => matches(t, p.base_asset_id, p.base_asset_decimals) && matches(base, p.quote_asset_id, p.quote_asset_decimals)
                || matches(base, p.base_asset_id, p.base_asset_decimals) && matches(t, p.quote_asset_id, p.quote_asset_decimals));
            if (!pool?.pool_name)
                continue;
            let pending: ReturnType<typeof request> | undefined;
            // Books are loaded lazily by the quote adapter.
            const name = encodeURIComponent(String(pool.pool_name));
            map.set(key(base, t), async (buy, amountIn) => {
                const book = await (pending ??= request(deep + '/orderbook/' + name + '?level=2&depth=20'));
                const scale = 10 ** (buy ? t.decimals : base.decimals);
                const takeAsks = buy === matches(t, pool.base_asset_id);
                const levels = takeAsks ? book.asks : book.bids;
                const price = Number(levels[0]?.[0]);
                const out = simulateOrderbookSwap({ levels, side: takeAsks ? 'buy' : 'sell', amountIn });
                return { amountOut: Math.floor(out * scale) / scale, spotRate: takeAsks ? 1 / price : price, feeBps: 10 };
            });
        }
        return map;
    }
    const matching = filterValidPools(rows, min).flatMap(p => {
        const a = c ? p.coin_a_address : p.coin_type_a;
        const b = c ? p.coin_b_address : p.coin_type_b;
        const pair = targetPairs.find(({ baseAsset, target }) =>
            matches(baseAsset, a) && matches(target, b) || matches(baseAsset, b) && matches(target, a));
        const id = String(p.pool_address ?? p.address ?? p.pool_id ?? p.id);
        if (!pair || !/^0x[\da-f]{1,64}$/i.test(id))
            return [];
        return [{ id, target: pair.target, tvl: poolTvl(p) }];
    }).sort((a, b) => b.tvl - a.tvl);
    const ids = new Set(matching.map(pool => pool.id));
    if (venue === 'Turbos' && !matching.some(pool => pool.target.coinType === SUI.coinType)) {
        ids.add('0x0df4f02d0e210169cb6d5aabd03c3058328c06f2c4dbb0804faa041159c78443');
        ids.add('0x77f786e7bbd5f93f7dc09edbcffd9ea073945564767b65cf605f388328449d50');
    }
    const pools = await fetchOnChainPoolObjects([...ids]);
    for (const p of pools) {
        if (p.paused || p.liquidity <= 0n || !p.type.startsWith((c ? spec.cetus : spec.turbos).originalPackageId + '::pool::Pool<'))
            continue;
        const [a, b] = p.type.split('<')[1].split('>')[0].split(',').map(s => s.trim());
        for (const { baseAsset: base, target: t } of targetPairs) {
            const baseFirst = matches(base, a) && matches(t, b);
            if (!baseFirst && !(matches(t, a) && matches(base, b)))
                continue;
            if (map.has(key(base, t)))
                continue;
            const decimalsA = baseFirst ? base.decimals : t.decimals, decimalsB = baseFirst ? t.decimals : base.decimals;
            const spot = sqrtPriceX64ToPrice(p.sqrtPriceX64, decimalsA, decimalsB);
            map.set(key(base, t), (buy, _, amountInRaw) => {
                const a2b = buy === baseFirst;
                const out = simulateClmmSwap({ ...p, a2b, amountInRaw, decimalsA, decimalsB });
                return { amountOut: Number(out) / 10 ** (buy ? t.decimals : base.decimals), spotRate: a2b ? spot : 1 / spot, feeBps: p.feePpm / 100 };
            });
        }
    }
    return map;
}
export async function quote(venue: Venue, local: Map<string, Local> | undefined, base: SuiToken, t: SuiToken, buy: boolean, amountIn: number): Promise<VenueQuote> {
    const [tokenIn, tokenOut] = buy ? [base, t] : [t, base];
    const from = tokenIn.coinType, target = tokenOut.coinType;
    const raw = Math.round(amountIn * 10 ** tokenIn.decimals);
    if (!Number.isSafeInteger(raw) || raw <= 0 || raw / 10 ** tokenIn.decimals !== amountIn)
        throw Error('Invalid input precision');
    const amount = String(raw), scale = 10 ** tokenOut.decimals;
    let result: Pick<VenueQuote, 'amountOut' | 'spotRate' | 'feeBps'>;
    if (venue === 'Aftermath' || venue === 'Cetus Router') {
        const af = venue === 'Aftermath';
        const r = af ? await request('https://aftermath.finance/api/router/trade-route', { coinInType: from, coinOutType: target, coinInAmount: amount }) :
            (await request(cetus + '/router_v3/find_routes?' + new URLSearchParams({ from, target, amount, by_amount_in: 'true', v: '1010500' }))).data;
        const input = af ? r.coinIn.amount : r.amount_in;
        const output = af ? r.coinOut.amount : r.amount_out;
        if (!matches(tokenIn, af ? r.coinIn.type : r.from ?? r.paths?.[0]?.from) || !matches(tokenOut, af ? r.coinOut.type : r.target ?? r.paths?.at(-1)?.target) || String(input).replace(/n$/, '') !== amount || r.insufficient_liquidity)
            throw Error('Unverified route');
        result = { amountOut: Number(String(output).replace(/n$/, '')) / scale };
    }
    else {
        const simulate = local?.get(key(base, t));
        if (!simulate)
            throw Error('No verified active pool');
        result = await simulate(buy, amountIn, BigInt(raw));
    }
    if (!(result.amountOut > 0 && Number.isSafeInteger(Math.round(result.amountOut * scale))))
        throw Error('Invalid output');
    return { venue, tokenIn, tokenOut, amountIn, ...result };
}
