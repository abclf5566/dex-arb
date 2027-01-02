const SUPPORTED_CHAINS = Object.freeze(["sui"]);
const SUI_COIN_TYPE_RE = /^0x[0-9a-fA-F]{1,64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/;
export function isValidCanonicalId(chain: string, id: unknown) {
  if (typeof id !== "string" || id.length === 0) return false;
  if (/PLACEHOLDER/i.test(id)) return false;
  return chain === "sui" && SUI_COIN_TYPE_RE.test(id);
}

function normalizeId(chain: string, id: string) {
  if (chain === "sui") {
    // Sui addresses may be written short (0x2) or padded (0x000...002); normalize the package part.
    const m = /^(0x)([0-9a-fA-F]+)(::.*)$/.exec(id);
    if (!m) return id;
    return "0x" + m[2].toLowerCase().padStart(64, "0") + m[3];
  }
  return id;
}

function extractCanonicalId(chain: string, token: Token) {
  if (token == null) return undefined;
  if (typeof token === "string") return token;
  if (typeof token !== "object") return undefined;
  const candidates = [token.canonicalId];
  if (chain === "sui") candidates.push(token.coinType);
  return candidates.find((c) => typeof c === "string" && c.length > 0);
}

/**
 * Verify that tokenA (DEX A) and tokenB (DEX B) are the same asset.
 * Names / tickers / symbols are ignored entirely. Both sides must carry a valid
 * canonical on-chain identifier for the chain, and the identifiers must match exactly.
 */
function validDecimals(d: unknown) { return Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 255; }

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

// ---------- Secret redaction ----------

const SENSITIVE_KEY_RE = new RegExp(
  "(private[-_ ]?key|priv[-_ ]?key|mnemonic|seed[-_ ]?phrase|seedphrase|secret[-_ ]?key|signing[-_ ]?key" +
  "|keypair|key[-_ ]?pair|keystore|wallet[-_ ]?secret)", "i");
const REDACTED = "[REDACTED]";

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
  return JSON.stringify(redactSensitiveData(value), function (_key, v) {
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
  coinType?: string;
  symbol?: string;
  name?: string;
  ticker?: string;
  decimals?: unknown;
}
type Token = TokenInfo | string | null | undefined;
