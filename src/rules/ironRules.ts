import { readFileSync } from "node:fs";
const rulesUrl = new URL("../../config/rules.json", import.meta.url);
export const RULES: Readonly<typeof import("../../config/rules.json")> = Object.freeze(JSON.parse(readFileSync(rulesUrl, "utf8")));
export * from "./validation.ts"
export * from "./circuitBreaker.ts"

// ---------- Trade approval ----------

export function evaluateTradeApproval({ amountUsdt, isNewStrategy = false, isNewPool = false }: ApprovalInput = {}) {
  const alerts = [];
  if (isNewStrategy && RULES.newStrategyPolicy === "alert_only") {
    alerts.push({ type: "new_strategy", policy: "alert_only", message: "New strategy detected — notify user (alert only)." });
  }
  if (isNewPool && RULES.newPoolPolicy === "alert_only") {
    alerts.push({ type: "new_pool", policy: "alert_only", message: "New pool detected — notify user (alert only)." });
  }
  const amount = typeof amountUsdt === "string" && amountUsdt.trim() !== "" ? Number(amountUsdt) : amountUsdt;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return { decision: "reject", autoExecute: false, requiresUserConfirmation: false, alerts, reasons: ["invalid_amount_usdt"] };
  }
  const over = amount > RULES.maxAutoExecuteUsdt;
  return {
    decision: over ? "require_user_confirmation" : "auto_execute",
    autoExecute: !over,
    requiresUserConfirmation: over,
    amountUsdt: amount,
    thresholdUsdt: RULES.maxAutoExecuteUsdt,
    alerts,
    reasons: over ? ["amount_exceeds_auto_execute_threshold"] : [],
  };
}

export interface ApprovalInput {
  amountUsdt?: unknown;
  isNewStrategy?: boolean;
  isNewPool?: boolean;
}
