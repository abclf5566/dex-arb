import { computeDynamicSlippage, formatExecutionDiagnostics, MAX_ORDERBOOK_SLIPPAGE_BPS, HARD_EXEC_LEG_SLIPPAGE_CAP_BPS } from "./dynamicSlippage.ts"
import { baseLot, planOutput } from './amounts.ts'
export { expectedDepositRaw, floorToLot } from './amounts.ts'
import { withRedactedErrors } from './kucoinPrivateClient.ts';
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts';
import { normalizeSuiCoinType, KUCOIN_SUI_TARGETS, canonicalCoinTypeMatches, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts';
import { validateTokenGate, prepareQuote, evaluateQuote } from '../../strategies/kucoin-sui-arb/evaluator.ts';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { defaultLedger, hasManualReconcile,riskStats } from './ledger.ts';
import type { KucoinSuiExecConfig, LedgerRecord, Path1Request } from './types.ts';
export const DEFAULT_KUCOIN_SUI_EXEC_CONFIG: KucoinSuiExecConfig = Object.freeze({
    atomicDepositPtb:false, disableCircuitBreaker: false, liveTradingEnabled: false, maxTradeUsd: 100, minEdgeBps: 50,
            maxSlippageBps: 50, maxDailyLossUsd: 5, maxConsecutiveFailures: 2,
    whitelistedSuiAddress: normalizeSuiHexAddress('0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07'),
    kucoinProxyUrl: 'socks5h://127.0.0.1:10808', ledgerPath: defaultLedger
});

export const EXCLUDED_BASE_SYMBOLS = Object.freeze(['SUI', 'USDC'] as const);
export function guard(r: Path1Request, c: KucoinSuiExecConfig, rows: LedgerRecord[],path?:1|2) {
    if(hasManualReconcile(rows))throw Error("manual_reconcile_required")
    if (EXCLUDED_BASE_SYMBOLS.some(symbol => symbol === r.symbol)) throw Error('unsupported_live_symbol');
    if (![r.usd, c.maxTradeUsd, c.maxDailyLossUsd, c.maxConsecutiveFailures].every(x => Number.isFinite(x) &&
            x > 0) || r.usd > Math.min(100, c.maxTradeUsd) || !Number.isFinite(c.minEdgeBps) || c.minEdgeBps < 10 ||
            !Number.isInteger(c.maxSlippageBps) || c.maxSlippageBps < 1 || c.maxSlippageBps > 200 || c.minEdgeBps > 10000)
        throw Error('invalid_limits');
    if (c.disableCircuitBreaker !== true) {
        const { dailyPnl, failures } = riskStats(rows,Date.now(),{path});
        if (dailyPnl <= -c.maxDailyLossUsd || failures >= c.maxConsecutiveFailures) throw Error('breaker');
    }
    const owner = normalizeSuiHexAddress(c.whitelistedSuiAddress);
    if (r.address !== undefined && normalizeSuiHexAddress(r.address) !== owner)
        throw Error('destination');
    const target = r.target ?? KUCOIN_SUI_TARGETS.find(t => t.symbol === r.symbol);
    if (!target || target.symbol !== r.symbol || !/^[A-Z0-9]+$/.test(r.symbol) || target.kucoinCurrency !== r.symbol ||
            target.kucoinSymbol !== r.symbol + '-USDT' ||
        !Number.isInteger(target.decimals) || target.decimals < 0 || target.decimals > 18 || normalizeSuiCoinType(target.coinType) !== target.coinType ||
        !verifyTokenIdentity("sui", target, {...target, coinType:r.coinType ?? target.coinType}).ok ||
            !canonicalCoinTypeMatches(r.coinType ?? target.coinType, target.coinType))
        throw Error('identity');
    return { target, owner };
}

export const verify = withRedactedErrors(async function verify(path: 1 | 2, r: Path1Request, c: KucoinSuiExecConfig,
            rows: LedgerRecord[], overrides: Partial<typeof clients> = {}, allowNegativeEdge = false) {
    const { target: t, owner } = guard(r, c, rows,path);
    const api = { ...clients, ...overrides };
    const depositSui = path === 1 && (r.atomicDepositPtb ?? c.atomicDepositPtb)
    const [chain, info, book, mid, suiChain] = await Promise.all([
        api.fetchKucoinCurrencySui(t.kucoinCurrency), api.fetchKucoinSymbol(t.kucoinSymbol),
        api.fetchKucoinOrderbook(t.kucoinSymbol), api.fetchKucoinMidPrice('SUI-USDT'),
        depositSui ? api.fetchKucoinCurrencySui('SUI') : undefined
    ]);
    if (depositSui && suiChain?.isDepositEnabled !== true) throw Error('sui_deposit_disabled')
    const gate = validateTokenGate(t, chain, info);
    if (!chain || !gate.ok || !verifyTokenIdentity('sui',t,{...t,coinType:chain.contractAddress}).ok)
        throw Error('token_gate');
    const min = Number(chain.withdrawalMinSize), fee = Number(chain.withdrawalMinFee);
    if (![chain.withdrawalMinSize, chain.withdrawalMinFee].every(x => typeof x === 'number' || typeof x === 'string' && x.trim().length)
        || ![min, fee].every(x => Number.isFinite(x) && x >= 0))
        throw Error('invalid_metadata');
    const tick = toRawUnits(Number(info.priceIncrement ?? '0.0000000001'), 10)
    const lot = baseLot(info.baseIncrement, t.decimals)
    if (!tick) throw Error('invalid_increment')
    const input = {
        asks: book.asks, bids: book.bids, gate, token: t.symbol, tradeSizeUsd: r.usd, suiPriceUsd: mid,
        withdrawalMinFeeTokens: fee, withdrawalMinSize: min
    };
    const request = prepareQuote(input, t, path);
    if (!request) throw Error('withdrawal_min');
    const { coinIn, coinOut, amount } = request;
    const quote = await api.fetchAftermathQuote(coinIn, coinOut, amount);
    const output = planOutput(path, quote.coinOutRaw, t.decimals, lot, path === 1 ? suiChain : chain)
    const result = evaluateQuote(input, t, path, output.sellableRaw)
    if (!result) throw Error('quote');
    const { edge, price, slippageBps: slip } = result;
    const dynamic = computeDynamicSlippage(path, price, slip, edge, tick, allowNegativeEdge === true ? c.maxSlippageBps : 0)
    const limit = MAX_ORDERBOOK_SLIPPAGE_BPS + HARD_EXEC_LEG_SLIPPAGE_CAP_BPS + Number(tick) / 1e10 / price * 10000
    if (!Number.isFinite(edge) || (allowNegativeEdge !== true && edge < c.minEdgeBps) ||
        !Number.isFinite(slip) || slip > MAX_ORDERBOOK_SLIPPAGE_BPS || !(price > 0) ||
        !(dynamic.kucoinLimitPrice > 0) || !(dynamic.kucoinLimitSlippageBps <= limit))
        throw Error("edge_or_slippage" + formatExecutionDiagnostics({...dynamic, edgeBps:edge, slippageBps:slip}))
    return { takerFeeBps: gate.takerFeeBps, tick, lot, t, owner, mid, min, fee, price, edge, amount, coinIn, coinOut, quote,
        ...dynamic, slippageBps:slip, ...output };
});

export function swapMinOut(plan: Awaited<ReturnType<typeof verify>>, input: bigint) {
    const denominator = plan.amount * 10000n
    const scaled = plan.quote.coinOutRaw * input * BigInt(10000 - plan.dexSlippageBps)
    const slippageMin = (scaled + denominator - 1n) / denominator
    // Path 1 swaps the actual receipt (capped at bought), which can differ from the planned net input in either direction.
    const scaledRequired = (plan.requiredOutputRaw * input + plan.amount - 1n) / plan.amount
    return slippageMin > scaledRequired ? slippageMin : scaledRequired
}

import {readFileSync} from 'node:fs'
import {verifyTokenIdentity,validateTransferDestination} from '../../rules/validation.ts'
export function loadPolicy(paths?:{wallets:string;executor:string;rules:string}){
    const read=(path:string)=>JSON.parse(readFileSync(paths?path:new URL(path,import.meta.url),'utf8'))
    const w=read(paths?.wallets??'../../../config/wallets.json'), b=read(paths?.executor??'../../bots/executor/bot.config.json'),
            r=read(paths?.rules??'../../../config/rules.json')
    const wallet=w.wallets.find((x:{walletId:string})=>x.walletId==='sui-test-01')
    const reserve=wallet.gasReserveSui??0.5
    if(!Number.isFinite(reserve)||reserve<0.5) throw Error('invalid_reserve')
    return {enabled:[w,b,r].every(x=>x.liveTradingEnabled===true)&&w.mode==='live'&&b.mode==='live'&&wallet.enabled===true,
        owner:normalizeSuiHexAddress(wallet.publicAddress),reserve:BigInt(Math.ceil(reserve*1e9)),
        cap:Math.min(20,r.maxAutoExecuteUsdt,b.maxAutoExecuteUsdt),approved:w.approvedExternalAddresses as {chain:string,address:string}[]}
}
export function assertDepositAddress(address:string,approved=loadPolicy().approved){
    if(validateTransferDestination({chain:'sui',toAddress:address,approvedExternalAddresses:approved}).destinationType!=='approved_external')
        throw Error('deposit_address_not_whitelisted')
}
export function assertGasReserve(balance:bigint,spend:bigint,reserve=loadPolicy().reserve){
    if(balance<reserve+spend) throw Error('insufficient_sui_gas_reserve')
}
export function assertValidLiveDepositAddress(address:string, owner:string){
    if(typeof address !== 'string'||!/^0x[\da-f]{1,64}$/i.test(address)) throw Error('invalid_deposit_address')
    const normalized = normalizeSuiHexAddress(address)
    if(BigInt(normalized)===0n || normalized===normalizeSuiHexAddress(owner)) throw Error('invalid_deposit_address')
    return normalized
}

export const SUI_GAS_BUFFER_MIST = 100_000_000n
export function path2GasBuffer(atomic: boolean) {
    return atomic ? SUI_GAS_BUFFER_MIST : 2n * SUI_GAS_BUFFER_MIST
}
export function availableSuiSwapMist(balanceMist: bigint, reserveMist: bigint, atomic = true): bigint {
    const available = balanceMist - reserveMist - path2GasBuffer(atomic)
    return available > 0n ? available : 0n
}
