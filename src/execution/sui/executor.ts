import { readFileSync } from "node:fs";
import { isStrategyStatusActive } from "../../strategies/contract.ts";
import { SUI as sui, USDC as usdc, resolveVerifiedSuiToken as resolve } from "./tokenRegistry.ts";
import type { Transaction } from "@mysten/sui/transactions";
import { evaluatePlan } from "../../bots/executor/index.ts";
import { Ledger } from "../../ledger/accounting.ts";
import { verifyTokenIdentity, redactSensitiveData } from "../../rules/ironRules.ts";
import { loadWalletsConfig, loadSuiKeypairFromEnv, normalizeSuiHexAddress as hex } from "./walletKey.ts";
import type { Env } from "./walletKey.ts";

const SUI = sui.coinType, USDC = usdc.coinType

interface SuiExecutionTransport {
  getCoinBalance(address:string, coinType:string): Promise<bigint>;
  executeSignedTransaction(txBytesBase64:string, signature:string): Promise<{
    txHash:string; status:"confirmed"|"failed"; gasPaidSui?:number;
  }>;
}

interface SwapRequest extends Omit<LiveRequest,"baseCoinType"|"plannedSuiSpend"> {
  amountSui:number;
  inputCoinType:string;
  outputCoinType:string;
  minAmountOutUsdc:number;
  slippageBps:number;
  maxSlippageBps:number;
}

export interface LiveRequest {
  walletId:string;
  strategyId:string;
  baseCoinType:string;
  coinTypes:string[];
  contractAddresses:string[];
  amountUsdt:number;
  plannedSuiSpend:number;
  estimatedGasSui:number;
  userConfirmed?:boolean;

}
export interface LiveDeps {
  ledger:Ledger;
  transport:SuiExecutionTransport;
  env?:Env;
  usdtPerBase?:Record<string,number>;
  now?:number|string|Date;
  manualResetAt?:number|string|Date;
  // Trusted venue adapter supplies fully resolved PTB bytes and enforces the quoted minimum.
  buildTransaction:(request:LiveRequest & {swap?:SwapRequest}, sender:string)=>Promise<Transaction|Uint8Array>|Transaction|Uint8Array;
}

const positive = (n?:number) => Number.isFinite(n) && n! > 0;
type Paths = {wallets:string|URL; rules:string|URL; executor:string|URL};
const canonical:Paths = {
  wallets:new URL("../../../config/wallets.json",import.meta.url),
  rules:new URL("../../../config/rules.json",import.meta.url),
  executor:new URL("../../bots/executor/bot.config.json",import.meta.url)
};
const refuse = (reason:string) => ({executed:false as const, refused:true, reason});

export function executeSuiPtbLive(request:LiveRequest, deps:LiveDeps) {
  return executeSuiPtbLiveWithPaths(request,deps,canonical);
}

export function executeSuiPtbLiveWithPaths(request:LiveRequest, deps:LiveDeps, paths:Paths) {
  return executeChecked({...request, swap:undefined}, deps, paths);
}

export function executeReplenishment(request:SwapRequest, deps:LiveDeps) {
  return executeReplenishmentWithPaths(request,deps,canonical);
}

export function executeReplenishmentWithPaths(request:SwapRequest, deps:LiveDeps, paths:Paths) {
  return executeChecked({...request, baseCoinType:USDC, plannedSuiSpend:request.amountSui, swap:request}, deps, paths);
}

async function executeChecked(request:LiveRequest & {swap?:SwapRequest}, deps:LiveDeps, paths:Paths) {
  let submitted = false;
  let digest:string|undefined;
  try {
    const wallets = loadWalletsConfig(paths.wallets);
    const readSwitch = (path:string|URL) => JSON.parse(readFileSync(path,"utf8"));
    if (![wallets,readSwitch(paths.rules),readSwitch(paths.executor)].every(c=>c.liveTradingEnabled === true))
      return refuse("live_trading_disabled");
    const r = structuredClone(request);
    const {walletId,strategyId,swap} = r;
    const wallet = wallets.wallets.find(w=>w.walletId===walletId && w.chain==="sui");
    if (!wallet) return refuse("wallet_not_found");
    if (wallet.enabled !== true) return refuse("wallet_disabled");
    const strategy = wallets.strategies.find(s=>s.chain==="sui" && s.strategyId===strategyId);
    if (!strategy || !wallet.strategies.includes(strategyId)) return refuse("unauthorized_strategy");
    if (!isStrategyStatusActive(strategy.status)) return refuse("strategy_not_active");
    const {baseCoinType,baseAsset} = strategy;
    if (!Array.isArray(r.coinTypes) || !r.coinTypes.length) return refuse("missing_coin_types");
    const base = resolve(r.baseCoinType);
    const configured = resolve(baseCoinType);
    const coins = Array.from(r.coinTypes, resolve);
    if (!base || !configured || coins.includes(null)) return refuse("unknown_token_decimals");
    const includes = (type:string) => coins.some(c=>c?.coinType===resolve(type)?.coinType);
    if (configured.symbol !== baseAsset || !includes(r.baseCoinType) ||
        (swap && (!includes(swap.inputCoinType) || !includes(swap.outputCoinType))) ||
        !coins.every(coin=>wallets.strategies.some(s=>{
          const allowed = resolve(s.baseCoinType);
          return s.chain==="sui" && coin && allowed && verifyTokenIdentity("sui",coin,allowed).ok;
        }))) return refuse("unverified_coin_type");
    const {ledger,transport,usdtPerBase,now,manualResetAt} = deps;
    if (!(ledger instanceof Ledger)) return refuse("ledger_required");
    let effectiveAmountUsdt = r.amountUsdt;
    if (swap) {
      const rate = usdtPerBase?.SUI;
      if (!rate || !positive(rate)) return refuse("missing_usdt_per_base");
      const derived = swap.amountSui * rate;
      if (!positive(derived) || !positive(r.amountUsdt)) return refuse("invalid_amount");
      if (Math.abs(r.amountUsdt-derived)/derived > 0.01 || r.amountUsdt < derived*0.99)
        return refuse("inconsistent_swap_amount_usdt");
      effectiveAmountUsdt = Math.max(derived,r.amountUsdt);
    }
    const plan = evaluatePlan({walletId,strategyId,chain:"sui",amountUsdt:effectiveAmountUsdt,userConfirmed:r.userConfirmed,
      tokenOnDexA:base,tokenOnDexB:configured},
      {ledger,usdtPerBase,now,manualResetAt,verifiedContracts:wallets.verifiedContracts,
        approvedExternalAddresses:wallets.approvedExternalAddresses,ownWalletAddresses:wallets.wallets.map(w=>({chain:w.chain,address:w.publicAddress}))});
    if (plan.decision !== "approved_for_dry_run") return refuse(plan.reasons[0] ?? plan.decision);
    if ((strategy.requiresUsdtPerBase || !["USDC","USDT"].includes(baseAsset)) && !positive(usdtPerBase?.[baseAsset]))
      return refuse("missing_usdt_per_base");
    if (!r.contractAddresses.length || !r.contractAddresses.every(a=>wallets.verifiedContracts.some(c=>c.chain==="sui" && hex(c.address)===hex(a))))
      return refuse("unverified_contract");
    if (!positive(r.amountUsdt)) return refuse("invalid_amount");
    if (swap) {
      if (swap.inputCoinType!==SUI || swap.outputCoinType!==USDC || baseCoinType!==USDC || baseAsset!=="USDC") return refuse("invalid_swap_pair");
      if (!positive(swap.amountSui) || swap.amountSui!==r.plannedSuiSpend || !positive(swap.minAmountOutUsdc) ||
          !positive(swap.slippageBps) || !positive(swap.maxSlippageBps) || swap.maxSlippageBps>=10000 ||
          swap.slippageBps>swap.maxSlippageBps) return refuse("invalid_swap_limits");
    }
    if (!(effectiveAmountUsdt<=Math.min(wallet.maxTestTradeUsdt,strategy.maxTradeUsdt))) return refuse("trade_size_exceeded");

    const sender = hex(wallet.publicAddress);
    const balance = (coin:string)=>transport.getCoinBalance(sender,coin);
    const suiBefore = await balance(SUI);
    const costs = [r.plannedSuiSpend,r.estimatedGasSui,Math.max(0.5,wallet.gasReserveSui)];
    if (costs.some(n=>!Number.isFinite(n)||n<0) || suiBefore < costs.reduce((sum,n)=>sum+BigInt(Math.ceil(n*1e9)),0n))
      return refuse("insufficient_gas_reserve");
    const isSui = baseAsset==="SUI";
    const before = isSui ? suiBefore : await balance(baseCoinType);
    const key = loadSuiKeypairFromEnv(wallet,deps.env);
    if (hex(key.toSuiAddress())!==sender) return refuse("derived_address_mismatch");
    const tx = await deps.buildTransaction(r,sender);
    const bytes = tx instanceof Uint8Array ? tx : await tx.build();
    if (!bytes.length) return refuse("empty_transaction");
    const signed = await key.signTransaction(bytes);
    submitted = true;
    const result = await transport.executeSignedTransaction(signed.bytes,signed.signature);
    digest = result.txHash;
    const after = await balance(baseCoinType);
    const suiAfter = swap ? await balance(SUI) : undefined;
    const scale = 10 ** configured.decimals;
    const record = ledger.record({walletId,strategyId,txHash:digest,chain:"sui",baseAsset,
      balanceBefore:Number(before)/scale,balanceAfter:Number(after)/scale,gasPaid:result.gasPaidSui ?? 0,
      gasIncludedInBalances:true,status:result.status,dryRun:false});
    return redactSensitiveData({executed:true as const,reason:undefined,refused:false,txHash:digest,status:result.status,
      netDelta:Number(after-before)/scale,suiBefore:Number(suiBefore)/1e9,
      suiAfter:suiAfter===undefined ? undefined : Number(suiAfter)/1e9,record});
  } catch {
    return submitted ? {executed:undefined,refused:false,reason:"reconciliation_required",txHash:digest} : refuse("preflight_failed");
  }
}
