import type { SuiPoolSnapshot } from './types.ts';
export async function request(url: string, body?: unknown) {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (!response.ok)
        throw Error('HTTP ' + response.status);
    return response.json();
}
async function query(fields: string) {
    const result = await request('https://graphql.mainnet.sui.io/graphql', { query: '{' + fields + '}' });
    if (result.errors || !result.data)
        throw Error('GraphQL query failed');
    return result.data;
}
export async function fetchSuiNetworkState() {
    const { epoch, checkpoint } = await query('epoch { epochId referenceGasPrice } checkpoint { sequenceNumber timestamp }');
    const price = Number(epoch.referenceGasPrice);
    if (!(price > 0 && Number.isFinite(price) && Math.abs(Date.now() - Date.parse(checkpoint.timestamp)) < 60000))
        throw Error('Invalid gas or stale checkpoint');
    return { epoch, checkpoint, gasCostSui: Math.max(.003, price * 30000 / 1e9) };
}
export async function fetchOnChainPoolObjects(ids: string[]): Promise<SuiPoolSnapshot[]> {
    if (!ids.length)
        return [];
    const data = await query(ids.map((id, i) => {
        if (!/^0x[0-9a-f]{1,64}$/i.test(id))
            throw Error('Invalid pool address');
        return 'p' + i + ': object(address:"' + id + '"){ asMoveObject { contents { type { repr } json } } }';
    }).join(' '));
    return ids.flatMap((id, i) => {
        const c = data['p' + i]?.asMoveObject?.contents, j = c?.json;
        if (!j)
            return [];
        return [{ id, type: String(c.type.repr), sqrtPriceX64: BigInt(j.current_sqrt_price ?? j.sqrt_price), liquidity: BigInt(j.liquidity), feePpm: Number(j.fee_rate ?? j.fee ?? NaN), paused: j.is_pause !== undefined ? j.is_pause !== false : j.unlocked !== true, coinA: j.coin_a, coinB: j.coin_b }];
    });
}
const Q = 1n << 64n;
export function sqrtPriceX64ToPrice(p: bigint | number, a: number, b: number) {
    return (Number(p) / Number(Q)) ** 2 * 10 ** (a - b);
}
// Single active range only. Round input after fees and output down.
export function simulateClmmSwap(x: {
    sqrtPriceX64: bigint;
    liquidity: bigint;
    feePpm: number;
    a2b: boolean;
    amountInRaw: bigint;
    decimalsA: number;
    decimalsB: number;
}) {
    const { sqrtPriceX64: p, liquidity: l, feePpm: f, a2b } = x;
    if (l <= 0n || p <= 0n || f < 0 || f >= 1e6)
        throw Error('Invalid liquidity, price or fee');
    const n = x.amountInRaw * BigInt(1e6 - f) / 1000000n;
    const reserve = a2b ? l * Q : l * p, delta = a2b ? n * p : n * Q;
    if (n <= 0n || delta >= reserve)
        throw Error('Empty trade or excessive impact');
    return a2b ? n * p * p * l / (Q * (reserve + delta)) : n * Q * Q * l / (p * (reserve + delta));
}
