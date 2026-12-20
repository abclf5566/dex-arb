import { RULES } from './ironRules.ts'
export type CircuitBreakerConfig = typeof RULES.circuitBreaker;
type TimeInput = number | string | Date;
interface BreakerOptions {
  now?: TimeInput;
  walletId?: string;
  config?: Partial<CircuitBreakerConfig>;
  manualResetAt?: TimeInput;
  checkGlobal?: boolean;
}

function epoch(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return new Date(value).getTime();
  return typeof value === "string" ? Date.parse(value) : NaN;
}

export function evaluateCircuitBreaker(history: readonly unknown[], options: BreakerOptions = {}) {
  const thresholds = { ...RULES.circuitBreaker, ...options.config };
  const now = options.now === undefined ? Date.now() : epoch(options.now);
  const reset = epoch(options.manualResetAt);

  function evaluate(scope: "wallet" | "global") {
    const reasons = new Set<string>();
    const trip = (code: string) => reasons.add(scope + ":circuit_breaker_" + code);
    const trades: { time: number; pnl: number }[] = [];
    if (thresholds.enabled) {
      if (!Number.isFinite(now)) trip("invalid_now");
      else if (!Array.isArray(history)) trip("invalid_history");
      else for (const item of history as readonly unknown[]) {
        const row = (item ?? {}) as Record<string, unknown>;
        if (scope === "wallet" && row.walletId !== options.walletId) continue;
        if (row.status !== undefined && row.status !== "confirmed") continue;
        const time = epoch(row.timestamp ?? row.recordedAt ?? row.completedAt);
        if (!Number.isFinite(time)) trip("invalid_timestamp");
        else if (time > now + 60000) trip("future_timestamp");
        const raw = Object.hasOwn(row, "netPnlUsdt") ? row.netPnlUsdt :
          Object.hasOwn(row, "netDelta") ? row.netDelta : row.netProfitUsdt;
        const pnl = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
        if (typeof pnl !== "number" || !Number.isFinite(pnl)) trip("invalid_pnl");
        else if (time <= now) trades.push({ time, pnl });
      }
    }

    // Stable sort preserves input order for simultaneous fills.
    trades.sort((a, b) => a.time - b.time);
    let consecutiveLosses = 0;
    for (const trade of trades) consecutiveLosses = trade.pnl < 0 ? consecutiveLosses + 1 : 0;
    function windowStats(minutes: number) {
      const rows = trades.filter(t => t.time > now - minutes * 60000);
      return { count: rows.length, loss: Math.max(0, -rows.reduce((sum, t) => sum + t.pnl, 0)) };
    }
    const hourly = windowStats(thresholds.hourlyWindowMinutes);
    const daily = windowStats(thresholds.dailyWindowMinutes);
    const metrics = {
      consecutiveLosses, hourlyLossUsdt: hourly.loss, dailyLossUsdt: daily.loss,
      window1hTrades: hourly.count, window24hTrades: daily.count,
    };
    const last = trades.at(-1);
    if (thresholds.enabled && Number.isFinite(now) && Array.isArray(history)) {
      if (last && consecutiveLosses >= thresholds.maxConsecutiveLosses &&
          (thresholds.requiresManualResetAfterTrip
            ? !(reset >= last.time && reset <= now)
            : now - last.time < thresholds.cooldownMinutes * 60000)) trip("consecutive_losses");
      if (hourly.loss >= thresholds.maxHourlyLossUsdt) trip("hourly_loss_limit");
      if (daily.loss >= thresholds.maxDailyLossUsdt) trip("daily_loss_limit");
    }
    return { scope, ...(scope === "wallet" && { walletId: options.walletId }),
      tripped: reasons.size > 0, reasons: [...reasons], metrics };
  }

  const scopes = [];
  if (options.walletId !== undefined) scopes.push(evaluate("wallet"));
  if (!scopes.length || (options.checkGlobal ?? thresholds.checkGlobal)) scopes.push(evaluate("global"));
  const reasons = scopes.flatMap(s => s.reasons);
  return { tripped: reasons.length > 0, reasons, scopes, metrics: scopes[0].metrics, thresholds, evaluatedAt: now };
}
