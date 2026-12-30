# dex-arb 工作入口

## 模組地圖

```text
scripts/watch.ts → scripts/exec-kucoin-sui.ts → src/execution/corridor/watch.ts
  → watchScanner.ts → coordinator.ts → engine.ts → src/core/engine.ts（lifecycle）
```

- `src/core/`：走廊、帳本、路由、選額、風控鎖與驗收。
- `src/cex/`、`src/adapters/`：交易所註冊表、CCXT 與 CEX／Sui 轉接器。新增交易所見 [adding-a-cex.md](docs/adding-a-cex.md)。
- `src/execution/corridor/`：共用監控與執行引擎（`watch.ts`、`engine.ts`、`path2Deposit.ts`）。`src/execution/sui/`：Sui 與金鑰載入。
- `src/strategies/`、`src/rules/`：套利計算與代幣驗證。
- `src/ops/`、`src/cli/`、`scripts/`：部署、對帳、驗收與續跑。事故見 [incident-playbook.md](docs/incident-playbook.md)，部署見 [deploy.md](docs/deploy.md)。
- `config/corridors/`、`deploy/`：走廊與 systemd 設定。`src/dashboard/`：唯讀看板。

## 安全與執行護欄

- 資產只認鏈上 canonical ID 與 decimals，符號只供顯示與市場索引。
- 成交與到帳優先用該筆交易的 receipt 或交易所紀錄認定，不用共用錢包的餘額差。換幣 PTB 只把資金送回我方錢包，交易所充值使用獨立轉帳。
- 結果不確定的寫入（下單、提幣、內轉、建址、簽送）禁止重送，保留本金待對帳。Path 2 續跑先確認第二筆 digest 未上鏈，只重送同一筆已記錄交易；僅鏈上確定失敗時才建立新轉帳。失敗結果只經 `src/core/outcome.ts` 寫入帳本。
- 不輸出或提交金鑰、`.env`、`config/wallets.json`、`ledger/`。未經老闆確認，不改 `config/rules.json` 與 `src/bots/executor/bot.config.json`。
- 沒有明確授權不得動用資金、建立真實地址或部署。部署只由套利錢包執行官執行。
- 協定或資金語意改變時提升 `adapterRevision` 並重跑三關。禁止手填、複製驗收紀錄或用 mock 解鎖。豁免須經 PM／老闆確認，並在 `config/roadmap.json` 寫明理由、適用的 commit、上線後驗證方式與異常處置。`c437008`：PM 2026-12-30 核准豁免，只適用該 commit。
