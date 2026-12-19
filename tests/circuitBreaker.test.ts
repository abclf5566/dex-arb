import test from "node:test";
import assert from "node:assert/strict";
import { RULES, evaluateCircuitBreaker as evaluate } from "../src/rules/ironRules.ts";
import { Ledger, toCircuitBreakerHistory } from "../src/ledger/accounting.ts";
import { evaluatePlan } from "../src/bots/executor/index.ts";

const now = Date.parse("2026-01-03T00:00:00Z");
const trade = (netDelta: number, minutes = 0) => ({ walletId: "a", timestamp: now - minutes * 60000, netDelta });
const losses = [trade(-1), trade(-1, 2), trade(-1, 1)];

test("RM-003 defaults", () => {
  const c = RULES.circuitBreaker;
  assert.deepEqual([c.maxConsecutiveLosses, c.maxHourlyLossUsdt, c.maxDailyLossUsdt,
    c.cooldownMinutes, c.applyToAutoExecute], [3, 20, 50, 60, true]);
});

test("chronological streak, resets and exact cooldown", () => {
  assert.deepEqual(evaluate(losses, { now }).reasons, ["global:circuit_breaker_consecutive_losses"]);
  assert.equal(evaluate(losses.slice(1), { now }).tripped, false);
  for (const pnl of [0, 1]) {
    assert.equal(evaluate([...losses, trade(pnl)], { now }).metrics.consecutiveLosses, 0);
    assert.equal(evaluate([...losses, trade(pnl, 0.5)], { now }).metrics.consecutiveLosses, 1);
  }
  assert.equal(evaluate(losses, { now: now + 3600000 }).tripped, false);
});

test("manual reset must cover latest loss", () => {
  const opts = { now: now + 7200000, config: { requiresManualResetAfterTrip: true } };
  assert.ok(evaluate(losses, opts).tripped);
  const reset = { ...opts, manualResetAt: new Date(now) };
  assert.equal(evaluate(losses, reset).tripped, false);
  assert.ok(evaluate([...losses, trade(-1, -1)], reset).tripped);
});

test("net loss limits and exclusive starts", () => {
  assert.deepEqual(evaluate([trade(-12), trade(-8)], { now }).reasons, ["global:circuit_breaker_hourly_loss_limit"]);
  assert.equal(evaluate([trade(-21), trade(2)], { now }).tripped, false);
  for (const age of [60, 61]) {
    assert.equal(evaluate([trade(-20, age)], { now }).tripped, false);
    assert.deepEqual(evaluate([trade(-50, age)], { now }).reasons, ["global:circuit_breaker_daily_loss_limit"]);
  }
  for (const age of [1440, 1441]) assert.equal(evaluate([trade(-50, age)], { now }).tripped, false);
});

test("global can block an isolated wallet", () => {
  const opts = { now, walletId: "b" };
  assert.equal(evaluate(losses, opts).metrics.consecutiveLosses, 0);
  assert.ok(evaluate(losses, opts).tripped);
  assert.equal(evaluate(losses, { ...opts, checkGlobal: false }).tripped, false);
  assert.ok(evaluate(losses, { now, walletId: "a" }).reasons.includes("wallet:circuit_breaker_consecutive_losses"));
});

test("invalid inputs fail closed and ignored trades do not count", () => {
  for (const [history, code] of [
    [[trade(NaN)], "invalid_pnl"], [[{ ...trade(1), netPnlUsdt: "bad" }], "invalid_pnl"],
    [[{ timestamp: "bad", netDelta: 0 }], "invalid_timestamp"],
    [[trade(0, -2)], "future_timestamp"], [null, "invalid_history"],
  ] as const) assert.deepEqual(evaluate(history as readonly unknown[], { now }).reasons, ["global:circuit_breaker_" + code]);
  assert.deepEqual(evaluate([], { now: "bad" }).reasons, ["global:circuit_breaker_invalid_now"]);
  assert.equal(evaluate([{ status: "pending" }, { status: "failed" }, trade(-50, -1)], { now }).tripped, false);
  assert.equal(evaluate(losses, { now, config: { enabled: false } }).tripped, false);
  assert.ok(evaluate([{ completedAt: now, netProfitUsdt: "-20" }], { now }).tripped);
});

const entry = { walletId: "a", strategyId: "s", chain: "solana", txHash: "test",
  recordedAt: new Date(now).toISOString(), baseAsset: "SOL", balanceBefore: 2, balanceAfter: 1 };

test("ledger conversion requires a known rate outside USDT and USDC", () => {
  for (const baseAsset of ["usdt", "USDC"]) {
    assert.equal(toCircuitBreakerHistory([{ ...entry, baseAsset }])[0].netPnlUsdt, -1);
  }
  assert.ok(evaluate(toCircuitBreakerHistory([{ ...entry, baseAsset: "USDC.E" }]), { now }).tripped);
  assert.equal(toCircuitBreakerHistory([{ ...entry, netPnlUsdt: 5 }])[0].netPnlUsdt, 5);
  const ledger = new Ledger();
  ledger.record(entry);
  assert.equal(ledger.circuitBreakerHistory({}, { usdtPerBase: { SOL: 20 } })[0].netPnlUsdt, -20);
});

test("dry-run approval cannot bypass breaker", () => {
  const token = { mint: "11111111111111111111111111111111", decimals: 9 };
  const ledger = new Ledger();
  ledger.record(entry);
  for (const amountUsdt of [20, 21]) {
    const plan = { ...entry, amountUsdt, userConfirmed: amountUsdt > 20, tokenOnDexA: token, tokenOnDexB: token };
    for (const opts of [{}, { recentTrades: [] }, { recentTrades: [trade(-1)] }]) {
      assert.equal(evaluatePlan(plan, { now, ...opts }).decision, "approved_for_dry_run");
    }
    for (const opts of [{ recentTrades: losses }, { ledger }, { recentTrades: ledger.list() }]) {
      const result = evaluatePlan(plan, { now, ...opts });
      assert.equal(result.decision, "blocked");
      assert.ok(result.reasons.includes("circuit_breaker_tripped"));
      assert.ok(result.circuitBreaker?.tripped);
    }
  }
});
