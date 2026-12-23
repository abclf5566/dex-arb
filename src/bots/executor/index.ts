import { corridorIds } from '../../core/corridors.ts'
export { corridors, ledgerFor } from '../../core/corridors.ts'
import type { Token, AddressLists, ApprovalInput, TransferInput } from "../../rules/ironRules.ts";
import type { LedgerInput } from "../../ledger/accounting.ts";
interface Plan extends ApprovalInput {
  walletId: string;
  strategyId: string;
  chain: string;
  tokenOnDexA: Token;
  tokenOnDexB: Token;
  userConfirmed?: boolean;
  transfer?: TransferInput;
}
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  RULES,
  evaluateCircuitBreaker,
  verifyTokenIdentity,
  evaluateTradeApproval,
  validateTransferDestination,
  redactSensitiveData,
  safeStringify,
} from "../../rules/ironRules.ts";
import { Ledger, toCircuitBreakerHistory } from "../../ledger/accounting.ts";

let cached: {botId:string;mode:string;liveTradingEnabled:boolean} | undefined
function readConfig() {
  return cached ??= JSON.parse(readFileSync(new URL("./bot.config.json", import.meta.url), "utf8"))
}
export const config = {
  get botId(): string { return readConfig().botId },
  get mode(): string { return readConfig().mode },
  get liveTradingEnabled(): boolean { return readConfig().liveTradingEnabled },
}
/**
 * Evaluate a proposed arbitrage round against all iron rules. Does NOT execute anything.
 * plan: { walletId, strategyId, chain, amountUsdt, tokenOnDexA, tokenOnDexB, isNewStrategy, isNewPool,
 *         userConfirmed?, transfer? }
 */
export function evaluatePlan(plan: Plan, opts: AddressLists & {
  recentTrades?: readonly unknown[];
  ledger?: Ledger;
  now?: number | string | Date;
  manualResetAt?: number | string | Date;
  usdtPerBase?: Record<string, number>;
} = {}) {
  const { approvedExternalAddresses = [], verifiedContracts = [], ownWalletAddresses = [] } = opts;
  const reasons = [];
  const identity = verifyTokenIdentity(plan.chain, plan.tokenOnDexA, plan.tokenOnDexB);
  if (!identity.ok) reasons.push("token_identity_failed", ...identity.reasons);

  const approval = evaluateTradeApproval({ amountUsdt: plan.amountUsdt, isNewStrategy: plan.isNewStrategy, isNewPool: plan.isNewPool });
  if (approval.decision === "reject") reasons.push(...approval.reasons);
  const needsConfirmation = approval.requiresUserConfirmation && plan.userConfirmed !== true;
  if (needsConfirmation) reasons.push("awaiting_user_confirmation_over_20_usdt");

  let transfer = null;
  if (plan.transfer) {
    transfer = validateTransferDestination({ ...plan.transfer,
         chain: plan.transfer.chain ?? plan.chain, approvedExternalAddresses, verifiedContracts, ownWalletAddresses });
    if (!transfer.allowed) reasons.push("transfer_blocked", ...transfer.reasons);
  }

  const { recentTrades, ledger, now, manualResetAt, usdtPerBase } = opts;
  const history = recentTrades === undefined ? ledger?.circuitBreakerHistory({}, { usdtPerBase }) :
    Array.isArray(recentTrades) ? recentTrades.map(row =>
      row && typeof row === "object" && "baseAsset" in row &&
      ("netProfit" in row || "balanceBefore" in row || "balanceAfter" in row)
        ? toCircuitBreakerHistory([row], { usdtPerBase })[0] : row
    ) : recentTrades;
  const circuitBreaker = history === undefined ? null :
    evaluateCircuitBreaker(history, { walletId: plan.walletId, now, manualResetAt });
  if (circuitBreaker?.tripped) reasons.push("circuit_breaker_tripped", ...circuitBreaker.reasons);

  if (history === undefined) reasons.push("missing_circuit_breaker_history");
  const blocked = history === undefined || circuitBreaker?.tripped || !identity.ok || approval.decision === "reject" || (transfer && !transfer.allowed);
  return redactSensitiveData({
    walletId: plan.walletId,
    strategyId: plan.strategyId,
    decision: blocked ? "blocked" : needsConfirmation ? "awaiting_user_confirmation" : "approved_for_dry_run",
    tokenIdentity: identity,
    approval,
    alerts: approval.alerts, // new strategy / new pool => alert only
    circuitBreaker,
    transfer,
    reasons,
  });
}

import { executeSuiPtbLive } from "../../execution/sui/executor.ts";
export { executeWhitelistedSuiToUsdcSwap } from "../../execution/sui/swapSuiToUsdc.ts";
export { verifyWalletAddressMatch } from "../../execution/sui/walletKey.ts";

type LiveArgs = Parameters<typeof executeSuiPtbLive>;
export function executeLive(): {executed:false; refused:true; reason:string};
export function executeLive(...args:LiveArgs): ReturnType<typeof executeSuiPtbLive>;
export function executeLive(...args:[]|LiveArgs) {
  if (args.length) return executeSuiPtbLive(...args);
  return scaffoldRefusal(RULES.liveTradingEnabled === true && config.liveTradingEnabled === true)
}

export function scaffoldRefusal(enabled:boolean): {executed:false; refused:true; reason:string} {
  return {
    executed: false,
    refused: true,
    reason: enabled
      ? "live_execution_not_implemented_in_scaffold"
      : "live_trading_disabled_until_configured_and_approved_by_user",
  } as const;
}

/** Record a dry-run result in the idempotent ledger. */
export function recordDryRun(ledger: Ledger, result: LedgerInput) {
  if (!(ledger instanceof Ledger)) throw new TypeError("ledger must be a Ledger");
  return ledger.record({ ...result, dryRun: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(safeStringify({ bot: config.botId, corridorIds, mode: config.mode, live: executeLive() }));
}
