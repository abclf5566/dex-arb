// Multi-wallet x multi-strategy x tx-hash ledger.
// Idempotent on (walletId, strategyId, txHash): retries never double-count.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { redactSensitiveData } from "../rules/validation.ts";

const REQUIRED = ["walletId", "strategyId", "txHash", "chain", "baseAsset"] as const;
const STATUSES = ["pending", "confirmed", "failed"];

export function ledgerKey({ walletId, strategyId, txHash }: Key) {
  return JSON.stringify([walletId, strategyId, txHash]);
}

function toNum(v: unknown, field: string) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new TypeError("invalid numeric field: " + field);
  return n;
}

/** Net change in the base asset. Balances are snapshots of the base asset; gasPaidBase is
 *  subtracted only when gas was paid in the base asset and is NOT already reflected in balanceAfter. */
export function netChange(entry: Balances) {
  const before = toNum(entry.balanceBefore, "balanceBefore");
  const after = toNum(entry.balanceAfter, "balanceAfter");
  let net = after - before;
  if (entry.gasIncludedInBalances === false) {
    net -= toNum(entry.gasPaid ?? 0, "gasPaid");
  }
  return net;
}

export function isProfitable(entry: Balances | null | undefined) {
  if (!entry || entry.status !== "confirmed") return false;
  try {
    return netChange(entry) > 0;
  } catch {
    return false;
  }
}

export class Ledger {
  filePath: string | null;
  entries: Map<string, Entry>;
  constructor({ filePath = null }: { filePath?: string | null } = {}) {
    this.filePath = filePath;
    this.entries = new Map();
    if (filePath && existsSync(filePath)) this.#load();
  }

  #load() {
    const data: { entries?: Entry[] } = JSON.parse(readFileSync(this.filePath!, "utf8"));
    for (const e of data.entries ?? []) this.entries.set(ledgerKey(e), e);
  }

  #persist() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const safe = redactSensitiveData({ entries: [...this.entries.values()] });
    const tmp = this.filePath + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify(safe, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(tmp, this.filePath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /**
   * Record a trade round. Returns { entry, inserted }.
   * If the same walletId + strategyId + txHash already exists, the existing entry is returned
   * unchanged and inserted=false.
   */
  record<T extends LedgerInput>(input: T) {
    for (const f of REQUIRED) {
      if (typeof input?.[f] !== "string" || input[f].trim() === "") throw new TypeError("missing field: " + f);
    }
    const status = input.status ?? "confirmed";
    if (!STATUSES.includes(status)) throw new TypeError("invalid status: " + status);
    const key = ledgerKey(input);
    if (this.entries.has(key)) return { entry: this.entries.get(key)!, inserted: false, duplicate: true };

    const balanceBefore = toNum(input.balanceBefore, "balanceBefore");
    const balanceAfter = toNum(input.balanceAfter, "balanceAfter");
    const gasPaid = toNum(input.gasPaid ?? 0, "gasPaid");
    const entry = {
      walletId: input.walletId,
      strategyId: input.strategyId,
      txHash: input.txHash,
      chain: input.chain,
      baseAsset: input.baseAsset,
      balanceBefore,
      balanceAfter,
      gasPaid,
      gasIncludedInBalances: input.gasIncludedInBalances !== false,
      status,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
      dryRun: input.dryRun !== false,
    } as Entry;
    entry.netProfit = netChange(entry);
    entry.profitable = isProfitable(entry);
    this.entries.set(key, entry);
    try {
      this.#persist();
    } catch (error) {
      this.entries.delete(key);
      throw error;
    }
    return { entry, inserted: true, duplicate: false };
  }

  has(keyParts: Key) {
    return this.entries.has(ledgerKey(keyParts));
  }

  get(keyParts: Key) {
    return this.entries.get(ledgerKey(keyParts)) ?? null;
  }

  list({ walletId, strategyId, chain }: Partial<Pick<Entry, "walletId" | "strategyId" | "chain">> = {}) {
    return [...this.entries.values()].filter(
      (e) =>
        (walletId === undefined || e.walletId === walletId) &&
        (strategyId === undefined || e.strategyId === strategyId) &&
        (chain === undefined || e.chain === chain),
    );
  }

  circuitBreakerHistory(filter?: Parameters<Ledger["list"]>[0], opts?: ConversionOptions) {
    return toCircuitBreakerHistory(this.list(filter), opts);
  }

  /** Aggregate net profit per wallet x strategy (confirmed entries only). */
  summary() {
    const out: Record<string, Summary> = {};
    for (const e of this.entries.values()) {
      if (e.status !== "confirmed") continue;
      const k = e.walletId + " | " + e.strategyId;
      out[k] ??= { walletId: e.walletId, strategyId: e.strategyId, baseAsset: e.baseAsset, trades: 0, profitableTrades: 0, netProfit: 0 };
      out[k].trades++;
      if (e.profitable) out[k].profitableTrades++;
      out[k].netProfit += e.netProfit;
    }
    return Object.values(out);
  }
}

interface Key {
  walletId: string;
  strategyId: string;
  txHash: string;
}
interface Balances {
  balanceBefore: number | string;
  balanceAfter: number | string;
  gasPaid?: number | string;
  gasIncludedInBalances?: boolean;
  status?: string;
}
export interface LedgerInput extends Key, Balances {
  chain: string;
  baseAsset: string;
  recordedAt?: string;
  dryRun?: boolean;
}
interface Entry extends Required<LedgerInput> {
  balanceBefore: number;
  balanceAfter: number;
  gasPaid: number;
  netProfit: number;
  profitable: boolean;
}
type Summary = Pick<Entry, "walletId" | "strategyId" | "baseAsset" | "netProfit"> & {
  trades: number;
  profitableTrades: number;
};

interface ConversionOptions {
  usdtPerBase?: Record<string, number>;
}
type HistoryEntry = Partial<Omit<Entry, "recordedAt" | "balanceBefore" | "balanceAfter">> &
  Partial<Balances> & { recordedAt?: string | number; netPnlUsdt?: number };

export function toCircuitBreakerHistory(entries: readonly HistoryEntry[], { usdtPerBase }: ConversionOptions = {}) {
  return entries.map(entry => {
    const { walletId, strategyId, recordedAt: timestamp, status, baseAsset } = entry;
    let netPnlUsdt = entry.netPnlUsdt;
    if (!Number.isFinite(netPnlUsdt)) {
      netPnlUsdt = NaN;
      const symbol = typeof baseAsset === "string" ? baseAsset.toUpperCase() : "";
      const rate = symbol === "USDT" || symbol === "USDC" ? 1 :
        baseAsset && (usdtPerBase?.[baseAsset] ?? usdtPerBase?.[symbol]);
      if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
        try {
          const profit = entry.netProfit === undefined ? netChange(entry as Balances) : toNum(entry.netProfit, "netProfit");
          netPnlUsdt = profit * rate;
        } catch {
          // Preserve NaN so malformed balances block execution.
        }
      }
    }
    return { walletId, strategyId, timestamp, status, netPnlUsdt, baseAsset };
  });
}
