# dex-arb 工作入口

只讀與本次改動相關的路徑。舊實驗與已完成事項從 Git 歷史查。

## 三個入口

| 要做什麼 | 先讀 |
| --- | --- |
| 加交易所 | [docs/adding-a-cex.md](docs/adding-a-cex.md) |
| 修實盤 bug | [docs/incident-playbook.md](docs/incident-playbook.md)，再看 [docs/execution-lifecycle.md](docs/execution-lifecycle.md) |
| 部署 | [docs/deploy.md](docs/deploy.md) |

交付前對照 [docs/REVIEW_CHECKLIST.md](docs/REVIEW_CHECKLIST.md)。

## 模組地圖

```text
scripts/watch.ts → scripts/exec-kucoin-sui.ts → src/execution/corridor/watch.ts
  → watchScanner.ts → coordinator.ts → engine.ts → src/core/engine.ts（lifecycle）
```

- `src/core/`：走廊設定、生命週期、帳本、路由、動態選額、滑點、併發鎖、驗收三關、介面（`ports.ts`）。
- `src/cex/`：交易所註冊表（`registry.ts`）、各所轉接器（KuCoin、Gate、Bybit、Bitget）、共用下單（`orders.ts`）、費率、限流、錯誤。
- `src/adapters/`：把走廊綁到 CEX 與鏈轉接器。
- `src/execution/corridor/`：所有交易所共用的監控與執行引擎。
  - 監控：`watch.ts`（主迴圈與派單）、`watchSetup.ts`、`watchTiming.ts`、`watchFunding.ts`、`watchReport.ts`、`watchTypes.ts`。
  - 執行：`engine.ts`（兩條路徑）、`path2Deposit.ts`（Path 2 獨立充值轉帳與續跑）、`engineSetup.ts`、`transferRecheck.ts`、`depositSale.ts`、`settlement.ts`。
  - SUI 換幣核對：`suiChecks.ts`、`suiIntermediate.ts`、`suiSwapAdapter.ts`。
- `src/execution/sui/`：Sui 代幣清單與錢包金鑰載入。
- `src/strategies/kucoin-sui-arb/`：共用的淨利計算、代幣正規化、Aftermath 客戶端。
- `src/rules/validation.ts`：Sui 代幣身分驗證與機密遮罩。
- `src/ops/`、`scripts/deploy-vps.sh`、`scripts/reconcile.ts`：部署判斷與對帳工具。
- `src/cli/closedLoopTest.ts`、`scripts/rollout.ts`：三關驗收。`src/cli/resumeProduction.ts`：正式帳本 Path 2 續跑。
- `src/bots/executor/bot.config.json`：`riskGuard.loadPolicy` 讀取的實盤開關，部署時換成共用檔。
- `config/corridors/`：走廊設定。`deploy/`：systemd 單元。
- `scripts/export-dashboard.ts`、`src/dashboard/`、`dashboard/`：唯讀看板，核心交易改動不必讀。

## 硬規則

1. 所有交易所共用同一套引擎、下單、對帳與驗收。禁止複製引擎、在共用碼依交易所分支、另開下單入口。
2. 資產只認鏈上 canonical ID 與 decimals，符號只供顯示與市場索引。
3. 成交與到帳優先用該筆交易的 receipt 或交易所紀錄認定，不用共用錢包的餘額差。換幣 PTB 只把資金送回我方錢包，交易所充值使用獨立轉帳。
4. 結果不確定的寫入（下單、提幣、內轉、建址、簽送）禁止重送，保留本金待對帳。Path 2 續跑先確認第二筆 digest 未上鏈，只重送同一筆已記錄交易；僅鏈上確定失敗時才建立新轉帳。失敗結果只經 `src/core/outcome.ts` 寫入帳本。
5. 協定或資金語意改變時提升 `adapterRevision` 並重跑三關。禁止手填、複製驗收紀錄或用 mock 解鎖。
   - 豁免條件與上線後驗證：須在 `config/roadmap.json` 對應項目寫明豁免理由、適用的 commit、上線後驗證方式與異常處置，並經 PM／老闆確認。`c437008`：PM 2026-12-30 核准豁免，只適用該 commit。
6. 不輸出或提交金鑰、`.env`、`config/wallets.json`、`ledger/`。不改 `config/rules.json` 與 `src/bots/executor/bot.config.json`。
7. 沒有明確授權不得動用資金、建立真實地址或部署。部署只由套利錢包執行官執行。
8. 測試用隔離 fixture，不依賴正式設定的開關值。
9. `src/**/*.ts` 最多 300 行（目標 250），單行最多 160 字元。停用碼直接刪除，禁止 import `archive/`。
10. 架構、策略或狀態變更在同一 commit 更新對應文件與 `config/roadmap.json`。文件只寫現況，不寫修訂歷史。
11. 提交前在本機跑 `npm run check`，不在 VPS 跑完整測試。
12. `npm run check` 共 16 道硬防線。`scripts/maintenance-gates.ts` 會擋下死碼與未使用匯出、共用引擎直接 import 特定交易所、`src/core/closedLoopCaps.ts` 以外的閉環上限、過時文件字樣、把整筆本金記為虧損，以及格式錯誤的 `ledger/*-sui-exec.jsonl`，並禁止 `src/` 與 `scripts/` 寫死 `[A-Z]+_API_(KEY|SECRET|PASSPHRASE)`（`src/cex/registry.ts` 例外），以及 `src/cex/*Api.ts` 裡沒有 `// raw-endpoint: <reason>` 註記的原始端點呼叫。
