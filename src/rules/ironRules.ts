// Iron rules enforced in code for the DEX arbitrage team.
// Pure functions, no I/O, no secrets.
import { readFileSync } from "node:fs";

const rulesUrl = new URL("../../config/rules.json", import.meta.url);
export const RULES: Readonly<typeof import("../../config/rules.json")> = Object.freeze(JSON.parse(readFileSync(rulesUrl, "utf8")));

export const SUPPORTED_CHAINS = Object.freeze(["solana", "sui", "kaspa"]);

// ---------- Token identity ----------

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

function base58DecodeLength(str: string) {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let bytes = [0];
  for (const ch of str) {
    let carry = ALPHABET.indexOf(ch);
    if (carry < 0) return -1;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  for (const ch of str) {
    if (ch === "1") leadingZeros++;
    else break;
  }
  const significant = bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length;
  return leadingZeros + significant;
}

const SUI_COIN_TYPE_RE = /^0x[0-9a-fA-F]{1,64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/;
import { isChecksummedAddress } from "./eip55.ts";
export { isChecksummedAddress };
const L1_ID = /^(kcc20|krc20):[0-9a-fA-F]{64}$/;

export function isValidCanonicalId(chain: string, id: unknown) {
  if (typeof id !== "string" || id.length === 0) return false;
  if (/PLACEHOLDER/i.test(id)) return false;
  switch (chain) {
    case "solana":
      if (id.length < 32 || id.length > 44 || !BASE58_RE.test(id)) return false;
      return base58DecodeLength(id) === 32;
    case "sui":
      return SUI_COIN_TYPE_RE.test(id);
    case "kaspa":
      return L1_ID.test(id) || (/^evm:(202555|38833):0x/.test(id) && isChecksummedAddress(id.split(":").slice(2).join(":")));
    default:
      return false;
  }
}

export function normalizeId(chain: string, id: string) {
  if (chain === "sui") {
    // Sui addresses may be written short (0x2) or padded (0x000...002); normalize the package part.
    const m = /^(0x)([0-9a-fA-F]+)(::.*)$/.exec(id);
    if (!m) return id;
    return "0x" + m[2].toLowerCase().padStart(64, "0") + m[3];
  }
  if (chain === "kaspa" && L1_ID.test(id)) return id.toLowerCase();
  return id; // Solana base58 is case-sensitive
}

function extractCanonicalId(chain: string, token: Token) {
  if (token == null) return undefined;
  if (typeof token === "string") return token;
  if (typeof token !== "object") return undefined;
  const candidates = [token.canonicalId];
  if (chain === "solana") candidates.push(token.mint, token.mintAddress);
  if (chain === "sui") candidates.push(token.coinType);
  if (chain === "kaspa") candidates.push(token.assetId, token.canonicalAssetId);
  return candidates.find((c) => typeof c === "string" && c.length > 0);
}

/**
 * Verify that tokenA (DEX A) and tokenB (DEX B) are the same asset.
 * Names / tickers / symbols are ignored entirely. Both sides must carry a valid
 * canonical on-chain identifier for the chain, and the identifiers must match exactly.
 */
export function validDecimals(d: unknown) { return Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 255; }

export function verifyTokenIdentity(chain: string, tokenA: Token, tokenB: Token) {
  const c = typeof chain === "string" ? chain.toLowerCase() : chain;
  const reasons = [];
  if (!SUPPORTED_CHAINS.includes(c)) {
    return { ok: false, chain: c, reasons: ["unsupported_chain"] };
  }
  const idA = extractCanonicalId(c, tokenA);
  const idB = extractCanonicalId(c, tokenB);
  if (idA === undefined) reasons.push("missing_canonical_id_dex_a");
  if (idB === undefined) reasons.push("missing_canonical_id_dex_b");
  if (idA !== undefined && !isValidCanonicalId(c, idA)) reasons.push("invalid_canonical_id_format_dex_a");
  if (idB !== undefined && !isValidCanonicalId(c, idB)) reasons.push("invalid_canonical_id_format_dex_b");

  if (reasons.length === 0) {
    if (normalizeId(c, idA!) !== normalizeId(c, idB!)) reasons.push("canonical_id_mismatch");
  } else {
    // Informational: name-only "matches" are explicitly not accepted.
    const nameA = tokenA && typeof tokenA === "object" ? (tokenA.symbol ?? tokenA.name ?? tokenA.ticker) : undefined;
    const nameB = tokenB && typeof tokenB === "object" ? (tokenB.symbol ?? tokenB.name ?? tokenB.ticker) : undefined;
    if (nameA && nameB && String(nameA).toLowerCase() === String(nameB).toLowerCase()) {
      reasons.push("name_match_not_accepted");
    }
  }
  const a = (tokenA as TokenInfo | undefined)?.decimals, b = (tokenB as TokenInfo | undefined)?.decimals;
  if (!validDecimals(a)) reasons.push("missing_decimals_dex_a");
  if (!validDecimals(b)) reasons.push("missing_decimals_dex_b");
  if (validDecimals(a) && validDecimals(b) && a !== b) reasons.push("decimals_mismatch");
  return {
    ok: reasons.length === 0,
    chain: c,
    canonicalIdA: idA ?? null,
    canonicalIdB: idB ?? null,
    matchedBy: reasons.length === 0 ? "canonical_id" : null,
    reasons,
  };
}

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

// ---------- Transfers ----------

function normAddr(chain: string | undefined, a: unknown) {
  if (typeof a !== "string") return null;
  const t = a.trim();
  if (!t) return null;
  // Sui addresses / Kaspa bech32 prefixes are case-insensitive in hex/bech32 payload; Solana base58 is case-sensitive.
  if (chain === "solana") return t;
  return t.toLowerCase();
}

function listHas(chain: string | undefined, list: Address[], addr: string) {
  if (!Array.isArray(list)) return false;
  return list.some((x) => {
    if (typeof x === "string") return normAddr(chain, x) === addr;
    if (x && typeof x === "object") {
      if (x.chain && chain && String(x.chain).toLowerCase() !== chain) return false;
      return normAddr(chain, x.address) === addr;
    }
    return false;
  });
}

export function validateTransferDestination({ toAddress, chain, approvedExternalAddresses = [], verifiedContracts = [], ownWalletAddresses = [] }: TransferInput = {}) {
  const c = typeof chain === "string" ? chain.toLowerCase() : undefined;
  const addr = normAddr(c, toAddress);
  if (!addr) return { allowed: false, reasons: ["missing_destination"] };
  if (listHas(c, ownWalletAddresses, addr)) return { allowed: true, destinationType: "own_wallet", reasons: [] };
  if (listHas(c, verifiedContracts, addr)) return { allowed: true, destinationType: "verified_contract", reasons: [] };
  if (listHas(c, approvedExternalAddresses, addr)) return { allowed: true, destinationType: "approved_external", reasons: [] };
  return { allowed: false, reasons: ["destination_not_approved_or_verified"] };
}

// ---------- Secret redaction ----------

const SENSITIVE_KEY_RE = /(private[-_ ]?key|priv[-_ ]?key|mnemonic|seed[-_ ]?phrase|seedphrase|secret[-_ ]?key|signing[-_ ]?key|keypair|key[-_ ]?pair|keystore|wallet[-_ ]?secret)/i;
export const REDACTED = "[REDACTED]";

export function redactSensitiveData<T>(value: T, seen?: WeakMap<object, unknown>): T;
export function redactSensitiveData(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const v of value) out.push(redactSensitiveData(v, seen));
    return out;
  }
  if (value instanceof Date) return new Date(value.getTime());
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? REDACTED : redactSensitiveData(v, seen);
  }
  return out;
}

export function safeStringify(value: unknown) {
  const ancestors: object[] = [];
  return JSON.stringify(redactSensitiveData(value), function (key, v) {
    if (typeof v === "bigint") return v.toString();
    if (v !== null && typeof v === "object") {
      while (ancestors.length && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(v)) return "[Circular]";
      ancestors.push(v);
    }
    return v;
  });
}

interface TokenInfo {
  canonicalId?: string;
  mint?: string;
  mintAddress?: string;
  coinType?: string;
  assetId?: string;
  canonicalAssetId?: string;
  symbol?: string;
  name?: string;
  ticker?: string;
  decimals?: unknown;
}
export type Token = TokenInfo | string | null | undefined;
export interface ApprovalInput {
  amountUsdt?: unknown;
  isNewStrategy?: boolean;
  isNewPool?: boolean;
}
type Address = string | { chain?: string; address: string };
export interface AddressLists {
  approvedExternalAddresses?: Address[];
  verifiedContracts?: Address[];
  ownWalletAddresses?: Address[];
}
export interface TransferInput extends AddressLists {
  chain?: string;
  toAddress?: string;
}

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

export function sanitizeLogRecord(value: unknown): unknown {
  return JSON.parse(safeStringify(value), (key, item: unknown) =>
    /secret|password|authorization|api[-_]?key|access[-_]?token|^seed$/i.test(key) ? REDACTED : item)
}
