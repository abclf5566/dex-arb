# dex-arb 工作入口

正式主機為 `grok-arb-2gb`（2 GB 記憶體）。

## 模組地圖

```text
scripts/watch.ts → scripts/exec-kucoin-sui.ts → src/execution/corridor/watch.ts
  一般多走廊：watchScanner.ts → coordinator.ts
  --stream-dispatch：watchStream.ts → watchScanner.ts → streamCoordinator.ts
  共用執行：src/execution/corridor/engine.ts → src/core/engine.ts（lifecycle）
```

- `src/core/`：走廊設定、交易生命週期、帳本、跨所路由、動態選額、滑點、併發鎖、實盤優先限流器（`priorityLimiter.ts`）與驗收。
  `latency_presign_*` 記錄簽名前重試、恢復與耗盡，`latency_scan_quote_timeout` 記錄掃描報價逾時。
- `src/cex/`：交易所註冊表（`registry.ts`）、各所轉接器、共用下單、費率、限流與錯誤；新增交易所見 [adding-a-cex.md](docs/adding-a-cex.md)。共用同一 Sui 錢包的啟用走廊，`allocationBps` 合計不得超過 10000。停用走廊（`enabled: false`）不計入，且無法進入實盤。
- `src/adapters/`：把走廊綁定到 CEX 與 Sui 轉接器。
- `src/execution/corridor/`：各所共用監控、兩條交易路徑、風控、Path 2 充值轉帳與結算。多走廊間隔 3 秒啟動，每輪預設逾時 60 秒。單帳戶交易所的現貨餘額不論標成 `main` 或 `trade`，`moveFunds()` 與 `fundUsdtTrade()` 都只讀其中一列，不在兩者之間內轉。
  `--stream-dispatch` 啟用 `watchStream.ts` 與按資產派單的 `streamCoordinator.ts`，由 `suiClients.ts` 分開掃描與實盤的 GraphQL 用戶端。五所（KuCoin、Gate、Bybit、Bitget、MEXC）的執行重報價、模擬與簽送、實盤餘額查詢共用同一限流器的 `execution` 級，並記錄 `latency_exec_queue`。
  R2 隨 `--stream-dispatch` 啟用，並行評估 Path 1/2，五所共用 Aftermath 併發上限與 429/5xx 退避，掃描報價預設 3.5 秒逾時。
  簽名前的 Aftermath 執行報價與換幣模擬預設 5 秒逾時（`--exec-quote-timeout-ms`，3000–10000 ms），不受 `--stream-dispatch` 影響。
- `src/execution/sui/`：Sui 交易建置、送出與錢包金鑰載入。
- `src/strategies/`：策略外掛介面，以及共用的淨利計算、代幣正規化與 Aftermath 客戶端。
- `src/rules/`：代幣身分驗證與機密遮罩。
- `src/cli/`：閉環驗收、正式帳本 Path 2 續跑與 Path 1 退出（`exitPath1Production.ts`）。
- `src/ops/`：部署、回滾、對帳與追加式結算更正（`reconcileCorrection.ts`）；事故見 [incident-playbook.md](docs/incident-playbook.md)，部署見 [deploy.md](docs/deploy.md)。
- `src/bots/`：執行官的實盤開關設定。
- `src/dashboard/`、`dashboard/`：看板只讀引擎快照與帳本。只有交易結果、充提暫停或恢復、掃描異常才寫入 `dashboard.pending`，發布不再有每小時額度，並保留看板倉庫遠端的 `.github/`。新交易所沿用共用取樣流程，匯出端禁止建立交易所客戶端或補查遠端餘額。看板快取不得用於風控或對帳。
  共用 `signalDashboard` 合併事件，時間戳、耗時、記憶體與心跳不得單獨觸發發布。交易期間保留樣本與原始時間，在途標記不延長有效期。新增欄位須同步檢查快照與匯出兩層的變動判斷。
- `scripts/`：監控、執行、驗收、部署與檢查的命令入口。
- `config/`：共用規則、交易所與走廊設定；`deploy/`：systemd 單元與部署預設值。

## 安全與執行護欄

- 資產只認鏈上 canonical ID 與 decimals，符號只供顯示與市場索引。
- 成交與到帳優先用該筆交易的 receipt 或交易所紀錄認定，不用共用錢包的餘額差。換幣 PTB 只把資金送回我方錢包，交易所充值使用獨立轉帳。
- 結果不確定的寫入（下單、提幣、內轉、建址、簽送）禁止重送，保留本金待對帳。Path 2 續跑先確認第二筆 digest 未上鏈，只重送同一筆已記錄交易；僅鏈上確定失敗時才建立新轉帳。失敗結果只經 `src/core/outcome.ts` 寫入帳本。
- 不輸出或提交金鑰、`.env`、`config/wallets.json`、`ledger/`。未經老闆確認，不改 `config/rules.json` 與 `src/bots/executor/bot.config.json`。
- 沒有明確授權不得動用資金、建立真實地址或部署。部署只由套利錢包執行官執行。
- `npm run check` 包含 Knip 死碼檢查與 adapter revision gate。更動 `config/tx-affecting-files.json` 列出的檔案須提升受影響走廊的 `adapterRevision`。
- 僅改驗證時，`rollout replay` 可重驗七天內兩條路徑的閉環收據。協定或資金語意改變時提升 `adapterRevision` 並重跑三關。禁止手填、複製驗收紀錄或用 mock 解鎖。
  豁免須經 PM／老闆確認，並在 `config/roadmap.json` 寫明理由、適用的 commit、上線後驗證方式與異常處置。`c437008`：PM 2026-12-30 核准豁免，只適用該 commit。
