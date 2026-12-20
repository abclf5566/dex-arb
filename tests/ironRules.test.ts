import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  RULES,
  verifyTokenIdentity,
  isValidCanonicalId,
  evaluateTradeApproval,
  validateTransferDestination,
  redactSensitiveData,
  safeStringify,
} from "../src/rules/ironRules.ts";
import { evaluatePlan, scaffoldRefusal } from "../src/bots/executor/index.ts";
import { Coordinator } from "../src/bots/coordinator/index.ts";
import { proposeStrategy } from "../src/bots/researcher/index.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112"; // wSOL mint
const SOL_MINT_2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC mint
const SUI_SUI = "0x2::sui::SUI";
const KASPA_ID = "kcc20:" + "a".repeat(64);
const KASPA_ID_2 = "kcc20:" + "b".repeat(64);

// ---- config ----
test("rules.json encodes every iron rule", () => {
  const r = JSON.parse(readFileSync(new URL("../config/rules.json", import.meta.url), "utf8"));
  assert.equal(r.matchByTokenNameAllowed, false);
  assert.equal(r.maxAutoExecuteUsdt, 20);
  assert.equal(r.newStrategyPolicy, "alert_only");
  assert.equal(r.newPoolPolicy, "alert_only");
  assert.equal(r.forbidPrivateKeyLogging, true);
  assert.equal(r.forbidPrivateKeyStorageInProject, true);
  assert.equal(r.blockUnapprovedExternalTransfers, true);
  assert.equal(r.blockUnverifiedContracts, true);
  assert.equal(RULES.maxAutoExecuteUsdt, 20);
});

// ---- token identity ----
test("same ticker but no canonical IDs is rejected (name matching forbidden)", () => {
  const res = verifyTokenIdentity("solana", { symbol: "NACHO" }, { symbol: "NACHO" });
  assert.equal(res.ok, false);
  assert.ok(res.reasons.includes("missing_canonical_id_dex_a"));
  assert.ok(res.reasons.includes("name_match_not_accepted"));
});

test("same ticker with different canonical IDs (fake duplicate token) is rejected on every chain", () => {
  assert.equal(verifyTokenIdentity("solana", { symbol: "ABC", mint: SOL_MINT }, { symbol: "ABC", mint: SOL_MINT_2 }).ok, false);
  assert.equal(verifyTokenIdentity("sui", { symbol: "ABC", coinType: SUI_SUI }, { symbol: "ABC", coinType: "0xdead::fake::SUI" }).ok, false);
  const k = verifyTokenIdentity("kaspa", { symbol: "NACHO", assetId: KASPA_ID }, { symbol: "NACHO", assetId: KASPA_ID_2 });
  assert.equal(k.ok, false);
  assert.ok(k.reasons.includes("canonical_id_mismatch"));
});

test("plain ticker strings are never accepted as identifiers", () => {
  assert.equal(verifyTokenIdentity("kaspa", "NACHO", "NACHO").ok, false);
  assert.equal(verifyTokenIdentity("solana", "SOL", "SOL").ok, false);
  assert.equal(verifyTokenIdentity("sui", "SUI", "SUI").ok, false);
});

test("Solana: valid matching mint addresses pass; case differences fail (base58 is case-sensitive)", () => {
  const ok = verifyTokenIdentity("solana", { decimals: 9, mint: SOL_MINT }, { decimals: 9, mintAddress: SOL_MINT });
  assert.equal(ok.ok, true);
  assert.equal(ok.matchedBy, "canonical_id");
  assert.equal(verifyTokenIdentity("solana", SOL_MINT, SOL_MINT.toLowerCase()).ok, false);
});

test("Solana: invalid mint formats rejected (bad chars, wrong length)", () => {
  assert.equal(isValidCanonicalId("solana", "0OIl" + SOL_MINT.slice(4)), false);
  assert.equal(isValidCanonicalId("solana", "abc"), false);
  assert.equal(isValidCanonicalId("solana", SOL_MINT), true);
});

test("Sui: full coin type required and matched; short vs padded package address are equivalent", () => {
  assert.equal(verifyTokenIdentity("sui", { decimals: 9, coinType: SUI_SUI }, { decimals: 9, coinType: SUI_SUI }).ok, true);
  const padded = "0x" + "0".repeat(63) + "2::sui::SUI";
  assert.equal(verifyTokenIdentity("sui", { coinType: SUI_SUI, decimals: 9 }, { coinType: padded, decimals: 9 }).ok, true);
  assert.equal(isValidCanonicalId("sui", "0x2::sui"), false);
  assert.equal(isValidCanonicalId("sui", "2::sui::SUI"), false);
  assert.equal(isValidCanonicalId("sui", "SUI"), false);
});

test("Kaspa: canonical asset IDs matched case-insensitively; placeholders rejected", () => {
  assert.equal(verifyTokenIdentity("kaspa", { decimals: 0, assetId: KASPA_ID }, { decimals: 0, canonicalAssetId: "kcc20:" + "A".repeat(64) }).ok, true);
  assert.equal(verifyTokenIdentity("kaspa", { decimals: 0, assetId: KASPA_ID + "_0" }, { decimals: 0, assetId: KASPA_ID + "_0" }).ok, false);
  const ph = verifyTokenIdentity("kaspa", "PLACEHOLDER_KASPA_NACHO_CANONICAL_ASSET_ID", "PLACEHOLDER_KASPA_NACHO_CANONICAL_ASSET_ID");
  assert.equal(ph.ok, false);
});

test("unsupported chain rejected; one side missing ID rejected", () => {
  assert.equal(verifyTokenIdentity("ethereum", SOL_MINT, SOL_MINT).ok, false);
  const r = verifyTokenIdentity("solana", { mint: SOL_MINT }, { symbol: "SOL" });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes("missing_canonical_id_dex_b"));
});

// ---- trade approval ----
test("<= 20 USDT auto-executes; > 20 USDT requires explicit user confirmation", () => {
  for (const amt of [0.5, 10, 20]) {
    const r = evaluateTradeApproval({ amountUsdt: amt });
    assert.equal(r.decision, "auto_execute");
    assert.equal(r.autoExecute, true);
  }
  for (const amt of [20.01, 21, 1000]) {
    const r = evaluateTradeApproval({ amountUsdt: amt });
    assert.equal(r.decision, "require_user_confirmation");
    assert.equal(r.requiresUserConfirmation, true);
    assert.equal(r.autoExecute, false);
  }
});

test("invalid amounts are rejected", () => {
  for (const amt of [0, -5, NaN, Infinity, undefined, "abc", null]) {
    assert.equal(evaluateTradeApproval({ amountUsdt: amt }).decision, "reject");
  }
});

test("new strategy / new pool are alert-only and do not block", () => {
  const r = evaluateTradeApproval({ amountUsdt: 5, isNewStrategy: true, isNewPool: true });
  assert.equal(r.decision, "auto_execute");
  assert.deepEqual(r.alerts.map((a) => a.type).sort(), ["new_pool", "new_strategy"]);
  assert.ok(r.alerts.every((a) => a.policy === "alert_only"));
  const big = evaluateTradeApproval({ amountUsdt: 50, isNewStrategy: true });
  assert.equal(big.decision, "require_user_confirmation");
  assert.equal(big.alerts.length, 1);
});

// ---- transfers ----
test("transfers to unapproved external addresses or unverified contracts are blocked", () => {
  assert.equal(validateTransferDestination({ toAddress: "ExternalAddr111" }).allowed, false);
  assert.equal(validateTransferDestination({ toAddress: "" }).allowed, false);
  assert.equal(validateTransferDestination({}).allowed, false);
  assert.equal(
    validateTransferDestination({ toAddress: "ApprovedAddr", approvedExternalAddresses: ["ApprovedAddr"] }).allowed,
    true,
  );
  assert.equal(
    validateTransferDestination({ toAddress: "ContractX", verifiedContracts: ["ContractX"] }).destinationType,
    "verified_contract",
  );
  assert.equal(
    validateTransferDestination({ toAddress: "OwnAddr", ownWalletAddresses: ["OwnAddr"] }).destinationType,
    "own_wallet",
  );
});

test("transfer allowlist entries are chain-scoped", () => {
  const r = validateTransferDestination({
    chain: "solana",
    toAddress: "AddrA",
    approvedExternalAddresses: [{ chain: "sui", address: "AddrA" }],
  });
  assert.equal(r.allowed, false);
});

// ---- redaction ----
test("secrets are deep-redacted and never appear in serialized output", () => {
  const input = {
    walletId: "w1",
    privateKey: "SECRET1",
    nested: { Mnemonic: "SECRET2", seed_phrase: "SECRET3", list: [{ secretKey: "SECRET4" }, { signingKey: "SECRET5" }] },
    keypair: [1, 2, 3],
    publicAddress: "PUB",
  };
  const out = redactSensitiveData(input);
  const s = JSON.stringify(out);
  for (const secret of ["SECRET1", "SECRET2", "SECRET3", "SECRET4", "SECRET5"]) assert.ok(!s.includes(secret));
  assert.equal(out.publicAddress, "PUB");
  assert.equal(out.walletId, "w1");
  assert.equal(input.privateKey, "SECRET1", "input not mutated");
  assert.ok(!safeStringify(input).includes("SECRET"));
});

test("redaction handles circular references", () => {
  const a: { privateKey: string; self?: object } = { privateKey: "X" };
  a.self = a;
  assert.doesNotThrow(() => safeStringify(a));
});

// ---- bot wiring ----
test("executor blocks plans with unverified token identity or unapproved transfers", () => {
  const bad = evaluatePlan({ walletId: "w", strategyId: "s", chain: "kaspa", amountUsdt: 5, tokenOnDexA: { symbol: "NACHO" }, tokenOnDexB: { symbol: "NACHO" } }, {recentTrades:[]});
  assert.equal(bad.decision, "blocked");
  const good = evaluatePlan({ walletId: "w", strategyId: "s", chain: "kaspa", amountUsdt: 5, tokenOnDexA: { decimals: 0, assetId: KASPA_ID }, tokenOnDexB: { decimals: 0, assetId: KASPA_ID } }, {recentTrades:[]});
  assert.equal(good.decision, "approved_for_dry_run");
  const xfer = evaluatePlan(
    { walletId: "w", strategyId: "s", chain: "kaspa", amountUsdt: 5, tokenOnDexA: { decimals: 0, assetId: KASPA_ID }, tokenOnDexB: { decimals: 0, assetId: KASPA_ID }, transfer: { toAddress: "attacker" } },
    {recentTrades:[]},
  );
  assert.equal(xfer.decision, "blocked");
});

test("executor gates > 20 USDT until user confirms", () => {
  const base = { walletId: "w", strategyId: "s", chain: "solana", amountUsdt: 25, tokenOnDexA: { mint: SOL_MINT, decimals: 9 }, tokenOnDexB: { mint: SOL_MINT, decimals: 9 } };
  const missing = evaluatePlan(base);
  assert.equal(missing.decision,"blocked");
  assert.ok(missing.reasons.includes("missing_circuit_breaker_history"));
  assert.equal(evaluatePlan(base,{recentTrades:[]}).decision, "awaiting_user_confirmation");
  assert.equal(evaluatePlan({ ...base, userConfirmed: true },{recentTrades:[]}).decision, "approved_for_dry_run");
});

test("executor refuses live execution", () => {
  const r = scaffoldRefusal(true);
  assert.equal(r.executed, false);
  assert.equal(r.refused, true);
});

test("coordinator alerts on new strategy/pool once, and gates > 20 USDT", () => {
  const c = new Coordinator();
  const p = proposeStrategy({ strategyId: "s1", chain: "kaspa", dexA: "kron", dexB: "zealswap", tokenOnDexA: { decimals: 0, assetId: KASPA_ID }, tokenOnDexB: { decimals: 0, assetId: KASPA_ID } });
  const first = c.handleProposal({ ...p, pools: ["kron:NACHO/KAS"] });
  assert.equal(first.forwardToExecutor, true);
  assert.deepEqual(first.alerts.map((a) => a.type), ["new_strategy", "new_pool"]);
  assert.equal(c.handleProposal({ ...p, pools: ["kron:NACHO/KAS"] }).alerts.length, 0);
  const unverified = proposeStrategy({ strategyId: "s2", chain: "kaspa", dexA: "kron", dexB: "zealswap", tokenOnDexA: { symbol: "NACHO" }, tokenOnDexB: { symbol: "NACHO" } });
  assert.equal(c.handleProposal(unverified).forwardToExecutor, false);
  assert.equal(c.gateTrade({ walletId: "w1", strategyId: "s1", amountUsdt: 10 }).status, "cleared_for_dry_run");
  assert.equal(c.gateTrade({ walletId: "w1", strategyId: "s1", amountUsdt: 30 }).status, "awaiting_user_confirmation");
  assert.equal(c.gateTrade({ walletId: "w2", strategyId: "s1", amountUsdt: 30, userConfirmed: true }).status, "cleared_for_dry_run");
  assert.deepEqual(Object.keys(c.snapshot()).sort(), ["w1", "w2"]);
});
