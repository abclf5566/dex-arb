# dex-arb 工作入口

正式主機為 `grok-arb-2gb`（2 GB 記憶體）。

## 模組地圖

```text
scripts/watch.ts → scripts/exec-kucoin-sui.ts → src/execution/corridor/watch.ts
  串流派發：watchStream.ts → watchScanner.ts → streamCoordinator.ts
  共用執行：src/execution/corridor/engine.ts → src/core/engine.ts（lifecycle）
```

- `src/core/`：走廊設定、交易生命週期、帳本、跨所路由、動態選額、滑點、併發鎖、實盤優先限流器（`priorityLimiter.ts`）與驗收。
  `latency_presign_*` 記錄簽名前重試、恢復與耗盡，`latency_scan_quote_timeout` 記錄掃描報價逾時。
- `src/cex/`：交易所註冊表（`registry.ts`）、各所轉接器、共用下單、費率、限流與錯誤；新增交易所見 [adding-a-cex.md](docs/adding-a-cex.md)。
- `src/adapters/`：把走廊綁定到 CEX 與 Sui 轉接器。
- `src/execution/corridor/`：各所共用監控、兩條交易路徑、風控、Path 2 充值轉帳與結算。
  `watchStream.ts` 與按資產派單的 `streamCoordinator.ts` 透過 `suiClients.ts` 分開掃描與實盤的 GraphQL 用戶端。五所（KuCoin、Gate、Bybit、Bitget、MEXC）的執行重報價、模擬與簽送、實盤餘額查詢共用同一限流器的 `execution` 級，並記錄 `latency_exec_queue`。
  掃描時並行評估 Path 1/2，五所共用 Aftermath 併發上限與 429/5xx 退避，掃描報價預設 3.5 秒逾時。
  簽名前的 Aftermath 執行報價與換幣模擬預設 5 秒逾時（`--exec-quote-timeout-ms`，3000–10000 ms）。
- `src/execution/sui/`：Sui 交易建置、送出與錢包金鑰載入。
- `src/strategies/`：走廊共用的淨利計算、代幣正規化與 Aftermath 客戶端。
- `src/rules/`：代幣身分驗證與機密遮罩。
- `src/cli/`：閉環驗收、正式帳本 Path 2 續跑與 Path 1 退出（`exitPath1Production.ts`）。
- `src/ops/`：部署、回滾、對帳與追加式結算更正（`reconcileCorrection.ts`）；事故見 [incident-playbook.md](docs/incident-playbook.md)，部署見 [deploy.md](docs/deploy.md)。
- `src/bots/`：執行官的實盤開關設定。
- `src/dashboard/`、`dashboard/`：看板只讀引擎快照與帳本。新交易所沿用共用取樣流程。看板快取不得用於風控或對帳。
  看板僅按事件發布，忽略心跳並保留遠端 `.github/`（`tests/dashboard-events.test.ts`）。
  交易期間保留樣本與原始時間，在途標記不延長有效期。新增欄位須同步檢查快照與匯出兩層的變動判斷。
- `scripts/`：監控、執行、驗收、部署與檢查的命令入口。
- `config/`：共用規則、交易所與走廊設定；`deploy/`：systemd 單元與部署預設值。

## 安全與執行護欄

- 寫入結果不明時禁止重送，保留本金待對帳（`tests/pre-sign-retry.test.ts`）。
- 不輸出或提交金鑰、`.env`、`config/wallets.json`、`ledger/`。未經老闆確認，不改 `config/rules.json` 與 `src/bots/executor/bot.config.json`。
- 沒有明確授權不得動用資金、建立真實地址或部署。部署只由套利錢包執行官執行。
- `npm run check` 包含 Knip 死碼檢查與 adapter revision gate。更動 `config/tx-affecting-files.json` 列出的檔案須提升受影響走廊的 `adapterRevision`。
- 僅改驗證可用 `rollout replay` 重驗七天內兩路閉環收據（`tests/receipt-replay.test.ts`）。
- 協定或資金語意改變時提升 `adapterRevision` 並重跑三關。禁止手填、複製驗收紀錄或用 mock 解鎖。
  豁免須經 PM／老闆確認，並在 `config/roadmap.json` 寫明理由、適用的 commit、上線後驗證方式與異常處置。`c437008`：PM 2026-12-30 核准豁免，只適用該 commit。
- 每批 `src/` 行數相較於 `HEAD` 與 `origin/master` 的共同祖先（merge-base）淨增量須 ≤ 0，可刪除 `src/` 其他行抵銷新增行數；缺少 `origin/master` 或淺層複製導致找不到共同祖先時，檢查失敗。
