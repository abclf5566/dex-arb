import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, isProfitable, ledgerKey } from "../src/ledger/accounting.ts";

const base = {
  walletId: "kaspa-main-01",
  strategyId: "kaspa-cross-dex-nacho",
  txHash: "tx-001",
  chain: "kaspa",
  baseAsset: "KAS",
  balanceBefore: 100,
  balanceAfter: 103,
  gasPaid: 0.1,
  status: "confirmed",
};

test("records an entry with computed netProfit", () => {
  const l = new Ledger();
  const { entry, inserted } = l.record(base);
  assert.equal(inserted, true);
  assert.equal(entry.netProfit, 3);
  assert.equal(entry.profitable, true);
  assert.equal(entry.dryRun, true);
});

test("idempotent by walletId + strategyId + txHash: retries never double-count", () => {
  const l = new Ledger();
  l.record(base);
  const retry = l.record({ ...base, balanceAfter: 999 });
  assert.equal(retry.inserted, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.entry.balanceAfter, 103);
  assert.equal(l.list().length, 1);
});

test("failed persistence allows retry on the same ledger and counts the entry once", t => {
  const dir = mkdtempSync(join(tmpdir(), "dexarb-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "entries.json");
  const ledger = new Ledger({ filePath });
  mkdirSync(filePath); // Force rename to fail even when running with elevated permissions.
  assert.throws(() => ledger.record(base), { syscall: "rename" });
  assert.equal(ledger.has(base), false);
  rmSync(filePath, { recursive: true });
  assert.equal(ledger.record(base).inserted, true);
  const reloaded = new Ledger({ filePath });
  assert.equal(reloaded.record(base).duplicate, true);
  assert.equal(reloaded.list().length, 1);
});

test("same tx hash on different wallets or strategies is tracked separately", () => {
  const l = new Ledger();
  l.record(base);
  l.record({ ...base, walletId: "kaspa-main-02" });
  l.record({ ...base, strategyId: "other-strategy" });
  assert.equal(l.list().length, 3);
  assert.equal(l.list({ walletId: "kaspa-main-01" }).length, 2);
  assert.equal(l.list({ strategyId: "other-strategy" }).length, 1);
  assert.notEqual(ledgerKey(base), ledgerKey({ ...base, walletId: "x" }));
});

test("isProfitable: balanceAfter must exceed balanceBefore in base asset", () => {
  assert.equal(isProfitable({ ...base }), true);
  assert.equal(isProfitable({ ...base, balanceAfter: 100 }), false);
  assert.equal(isProfitable({ ...base, balanceAfter: 99 }), false);
  assert.equal(isProfitable({ ...base, status: "failed" }), false);
  assert.equal(isProfitable({ ...base, status: "pending" }), false);
});

test("gas paid in base asset but not reflected in balances is subtracted", () => {
  assert.equal(isProfitable({ ...base, balanceAfter: 100.05, gasPaid: 0.1, gasIncludedInBalances: false }), false);
  assert.equal(isProfitable({ ...base, balanceAfter: 100.5, gasPaid: 0.1, gasIncludedInBalances: false }), true);
});

test("summary aggregates per wallet x strategy", () => {
  const l = new Ledger();
  l.record(base);
  l.record({ ...base, txHash: "tx-002", balanceAfter: 98 });
  l.record({ ...base, txHash: "tx-003", walletId: "sol-01", chain: "solana", baseAsset: "SOL" });
  const s = l.summary();
  assert.equal(s.length, 2);
  const k = s.find((x) => x.walletId === "kaspa-main-01")!;
  assert.equal(k.trades, 2);
  assert.equal(k.profitableTrades, 1);
  assert.equal(k.netProfit, 1);
});

test("missing required fields or invalid numbers throw", () => {
  const l = new Ledger();
  assert.throws(() => l.record({ ...base, txHash: "" }));
  assert.throws(() => l.record({ ...base, balanceAfter: "abc" }));
  assert.throws(() => l.record({ ...base, status: "weird" }));
});

test("persisted ledger is idempotent across reloads and never stores secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "dexarb-ledger-"));
  try {
    const file = join(dir, "ledger.json");
    const l1 = new Ledger({ filePath: file });
    l1.record({ ...base, privateKey: "SHOULD_NOT_PERSIST" });
    const l2 = new Ledger({ filePath: file });
    assert.equal(l2.record(base).inserted, false);
    assert.equal(l2.list().length, 1);
    assert.ok(!readFileSync(file, "utf8").includes("SHOULD_NOT_PERSIST"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
