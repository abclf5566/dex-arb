import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyTokenIdentity, isValidCanonicalId, redactSensitiveData, safeStringify } from "../src/rules/validation.ts";

const SUI_SUI = "0x2::sui::SUI";

// ---- config ----
test("rules.json encodes every iron rule", () => {
  const r = JSON.parse(readFileSync(new URL("../config/rules.json", import.meta.url), "utf8"));
  assert.equal(r.matchByTokenNameAllowed, false);
  assert.equal(r.newStrategyPolicy, "alert_only");
  assert.equal(r.newPoolPolicy, "alert_only");
  assert.equal(r.forbidPrivateKeyLogging, true);
  assert.equal(r.forbidPrivateKeyStorageInProject, true);
  assert.equal(r.blockUnapprovedExternalTransfers, true);
  assert.equal(r.blockUnverifiedContracts, true);
});

// ---- token identity ----
test("same ticker but no canonical IDs is rejected (name matching forbidden)", () => {
  const res = verifyTokenIdentity("sui", { symbol: "ABC" }, { symbol: "ABC" });
  assert.equal(res.ok, false);
  for (const caseValue of ["missing_canonical_id_dex_a", "name_match_not_accepted"] as const) assert.ok(res.reasons.includes(caseValue), 'case: ' + String(caseValue));
});

test("same ticker with different canonical IDs (fake duplicate token) is rejected", () => {
  const r = verifyTokenIdentity("sui", { symbol: "ABC", coinType: SUI_SUI }, { symbol: "ABC", coinType: "0xdead::fake::SUI" });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes("canonical_id_mismatch"));
});

test("plain ticker strings are never accepted as identifiers", () => {
  assert.equal(verifyTokenIdentity("sui", "SUI", "SUI").ok, false);
  assert.equal(isValidCanonicalId("sui", "0x2::PLACEHOLDER::SUI"), false);
});

test("Sui: full coin type required and matched; short vs padded package address are equivalent", () => {
  assert.equal(verifyTokenIdentity("sui", { decimals: 9, coinType: SUI_SUI }, { decimals: 9, coinType: SUI_SUI }).ok, true);
  const padded = "0x" + "0".repeat(63) + "2::sui::SUI";
  assert.equal(verifyTokenIdentity("sui", { coinType: SUI_SUI, decimals: 9 }, { coinType: padded, decimals: 9 }).ok, true);
  for (const caseValue of ["0x2::sui", "2::sui::SUI", "SUI"] as const) assert.equal(isValidCanonicalId("sui", caseValue), false, 'case: ' + String(caseValue));
});

test("unsupported chain rejected; one side missing ID rejected", () => {
  for (const chain of ["ethereum", "kaspa", "solana"]) assert.deepEqual(verifyTokenIdentity(chain, SUI_SUI, SUI_SUI).reasons, ["unsupported_chain"]);
  const r = verifyTokenIdentity("sui", { coinType: SUI_SUI }, { symbol: "SUI" });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes("missing_canonical_id_dex_b"));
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
