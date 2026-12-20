import * as clients from '../../strategies/kucoin-sui-arb/clients.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, canonicalCoinTypeMatches, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts';
import { validateTokenGate, prepareBuy, evaluatePath1, evaluatePath2 } from '../../strategies/kucoin-sui-arb/calculator.ts';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { defaultLedger, riskStats } from './ledger.ts';
import type { KucoinSuiExecConfig, LedgerRecord, Path1Request } from './types.ts';
export const DEFAULT_KUCOIN_SUI_EXEC_CONFIG: KucoinSuiExecConfig = Object.freeze({
    liveTradingEnabled: false, maxTradeUsd: 100, minEdgeBps: 50, maxSlippageBps: 50, maxDailyLossUsd: 5, maxConsecutiveFailures: 2,
    whitelistedSuiAddress: normalizeSuiHexAddress('0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07'),
    kucoinProxyUrl: process.env.KUCOIN_PROXY_URL ?? 'socks5h://127.0.0.1:10808', ledgerPath: defaultLedger
});

export function guard(r: Path1Request, c: KucoinSuiExecConfig, rows: LedgerRecord[]) {
    const { dailyPnl, failures } = riskStats(rows);
    if (![r.usd, c.maxTradeUsd, c.maxDailyLossUsd, c.maxConsecutiveFailures].every(x => Number.isFinite(x) && x > 0) || r.usd > Math.min(100, c.maxTradeUsd) || !Number.isFinite(c.minEdgeBps) || c.minEdgeBps < 0 || !Number.isInteger(c.maxSlippageBps) || c.maxSlippageBps < 0 || c.maxSlippageBps >= 10000)
        throw Error('invalid_limits');
    if (dailyPnl <= -c.maxDailyLossUsd || failures >= c.maxConsecutiveFailures)
        throw Error('breaker');
    const owner = normalizeSuiHexAddress(c.whitelistedSuiAddress);
    if (r.address !== undefined && normalizeSuiHexAddress(r.address) !== owner)
        throw Error('destination');
    const target = KUCOIN_SUI_TARGETS.find(t => t.symbol === r.symbol);
    if (!target || !canonicalCoinTypeMatches(r.coinType ?? target.coinType, target.coinType))
        throw Error('identity');
    return { target, owner };
}

export async function verify(path: 1 | 2, r: Path1Request, c: KucoinSuiExecConfig, rows: LedgerRecord[], overrides: Partial<typeof clients> = {}) {
    const { target: t, owner } = guard(r, c, rows);
    const api = { ...clients, ...overrides };
    const [chain, info, book, mid] = await Promise.all([api.fetchKucoinCurrencySui(t.kucoinCurrency), api.fetchKucoinSymbol(t.kucoinSymbol), api.fetchKucoinOrderbook(t.kucoinSymbol), api.fetchKucoinMidPrice('SUI-USDT')]);
    const gate = validateTokenGate(t, chain, info);
    if (!chain || !gate.ok)
        throw Error('token_gate');
    const min = Number(chain.withdrawalMinSize), fee = Number(chain.withdrawalMinFee);
    if (![chain.withdrawalMinSize, chain.withdrawalMinFee].every(x => typeof x === 'number' || typeof x === 'string' && x.trim().length)
        || ![min, fee].every(x => Number.isFinite(x) && x >= 0))
        throw Error('invalid_metadata');
    const increments = info as { priceIncrement?: string; baseIncrement?: string };
    const tick = toRawUnits(Number(increments.priceIncrement ?? '0.0000000001'), 10);
    const lot = toRawUnits(Number(increments.baseIncrement ?? 10 ** -t.decimals), t.decimals);
    if (!tick || !lot)
        throw Error('invalid_increment');
    const input = {
        gate, token: t.symbol, tradeSizeUsd: r.usd, suiPriceUsd: mid, ...book, withdrawalMinFeeTokens: fee, withdrawalMinSize: min
    };
    const buy = prepareBuy(input);
    const first = path === 1;
    if (first && (buy.status !== 'ok' || buy.netTokenToDex < min))
        throw Error('withdrawal_min');
    const amount = first && buy.status === 'ok' ? toRawUnits(buy.netTokenToDex, t.decimals) : toRawUnits(r.usd / mid, 9);
    const [coinIn, coinOut] = first ? [t.coinType, SUI_TOKEN.coinType] : [SUI_TOKEN.coinType, t.coinType];
    const quote = await api.fetchAftermathQuote(coinIn, coinOut, amount);
    const out = Number(quote.coinOutRaw) / 10 ** (first ? 9 : t.decimals);
    const result = first ? evaluatePath1({ ...input, dexSuiOut: out }) : evaluatePath2({ ...input, tokenOutDex: out });
    if (result.status !== 'ok')
        throw Error('quote');
    const edge = 'netProfitBpsRaw' in result ? result.netProfitBpsRaw : result.netProfitUsdRoundTripUsdt / r.usd * 10000;
    const price = Number((first ? book.asks : book.bids)[0][0]);
    const slip = ('kucoinBidVwap' in result ? 1 - result.kucoinBidVwap / price : result.kucoinAskVwap / price - 1) * 10000;
    if (!Number.isFinite(edge) || edge < c.minEdgeBps || !Number.isFinite(slip) || slip > c.maxSlippageBps || !(price > 0))
        throw Error('edge_or_slippage');
    return { takerFeeBps: gate.takerFeeBps, tick, lot, t, owner, mid, min, fee, price, edge, amount, coinIn, coinOut, quote };
}
