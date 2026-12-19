import type { Transaction } from "@mysten/sui/transactions";
import { config, evaluatePlan } from "../../bots/executor/index.ts";
import { Ledger } from "../../ledger/accounting.ts";
import { RULES, verifyTokenIdentity, redactSensitiveData } from "../../rules/ironRules.ts";
import { loadWalletsConfig, loadSuiKeypairFromEnv, normalizeSuiHexAddress as hex } from "./walletKey.ts";
import type { Env, WalletConfigFile } from "./walletKey.ts";
import type { SuiExecutionTransport } from "./transport.ts";
import { SUI_COIN_TYPE as SUI, NATIVE_USDC_COIN_TYPE as USDC } from "./swapSuiToUsdc.ts";
import type { SwapRequest } from "./swapSuiToUsdc.ts";

export interface LiveRequest {
  walletId:string;
  strategyId:string;
  baseCoinType:string;
  coinTypes?:string[];
  contractAddresses:string[];
  amountUsdt:number;
  plannedSuiSpend:number;
  estimatedGasSui:number;
  userConfirmed?:boolean;

}
type Switch = {liveTradingEnabled:boolean};
export interface LiveDeps {
  walletsConfig?:WalletConfigFile;
  executorConfig?:Switch;
  rulesConfig?:Switch;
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
const token = (coinType:string) => ({coinType, decimals:coinType.endsWith("::sui::SUI") ? 9 : 6});
const matches = (a:string,b:string) => verifyTokenIdentity("sui",token(a),token(b)).ok;
const refuse = (reason:string) => ({executed:false as const, refused:true, reason});

export function executeSuiPtbLive(request:LiveRequest, deps:LiveDeps) {
  return executeChecked({...request, swap:undefined}, deps);
}

export function executeReplenishment(request:SwapRequest, deps:LiveDeps) {
  return executeChecked({...request, baseCoinType:USDC, plannedSuiSpend:request.amountSui, swap:request}, deps);
}

async function executeChecked(request:LiveRequest & {swap?:SwapRequest}, deps:LiveDeps) {
  let submitted = false;
  let digest:string|undefined;
  try {
    const wallets = deps.walletsConfig ?? loadWalletsConfig();
    if (![wallets,deps.rulesConfig ?? RULES,deps.executorConfig ?? config].every(c=>c.liveTradingEnabled === true))
      return refuse("live_trading_disabled");
    const r = structuredClone(request);
    const {walletId,strategyId,swap} = r;
    const wallet = wallets.wallets.find(w=>w.walletId===walletId && w.chain==="sui");
    if (!wallet) return refuse("wallet_not_found");
    if (wallet.enabled !== true) return refuse("wallet_disabled");
    const strategy = wallets.strategies.find(s=>s.chain==="sui" && s.strategyId===strategyId);
    if (!strategy || !wallet.strategies.includes(strategyId)) return refuse("unauthorized_strategy");
    const {baseCoinType,baseAsset} = strategy;
    const {ledger,transport,usdtPerBase,now,manualResetAt} = deps;
    if (!(ledger instanceof Ledger)) return refuse("ledger_required");
    const plan = evaluatePlan({walletId,strategyId,chain:"sui",amountUsdt:r.amountUsdt,userConfirmed:r.userConfirmed,
      tokenOnDexA:token(r.baseCoinType),tokenOnDexB:token(baseCoinType)},
      {ledger,usdtPerBase,now,manualResetAt,verifiedContracts:wallets.verifiedContracts,
        approvedExternalAddresses:wallets.approvedExternalAddresses,ownWalletAddresses:wallets.wallets.map(w=>({chain:w.chain,address:w.publicAddress}))});
    if (plan.decision !== "approved_for_dry_run") return refuse(plan.reasons[0] ?? plan.decision);
    if ((strategy.requiresUsdtPerBase || !["USDC","USDT"].includes(baseAsset)) && !positive(usdtPerBase?.[baseAsset]))
      return refuse("missing_usdt_per_base");
    if (!r.contractAddresses.length || !r.contractAddresses.every(a=>wallets.verifiedContracts.some(c=>c.chain==="sui" && hex(c.address)===hex(a))))
      return refuse("unverified_contract");
    if (!["USDC","USDT","SUI"].includes(baseAsset) || !(r.coinTypes ?? []).every(t=>wallets.strategies.some(s=>s.chain==="sui" && matches(t,s.baseCoinType))))
      return refuse("unverified_coin_type");
    if (!positive(r.amountUsdt)) return refuse("invalid_amount");
    if (swap) {
      if (swap.inputCoinType!==SUI || swap.outputCoinType!==USDC || baseCoinType!==USDC || baseAsset!=="USDC" ||
          !wallets.strategies.some(s=>s.chain==="sui" && matches(SUI,s.baseCoinType))) return refuse("invalid_swap_pair");
      if (!positive(swap.amountSui) || swap.amountSui!==r.plannedSuiSpend || !positive(swap.minAmountOutUsdc) ||
          !positive(swap.slippageBps) || !positive(swap.maxSlippageBps) || swap.maxSlippageBps>=10000 ||
          swap.slippageBps>swap.maxSlippageBps) return refuse("invalid_swap_limits");
    } else if (!(r.amountUsdt<=Math.min(wallet.maxTestTradeUsdt,strategy.maxTradeUsdt))) return refuse("trade_size_exceeded");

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
    const scale = isSui ? 1e9 : 1e6;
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
