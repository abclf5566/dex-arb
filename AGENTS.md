# dex-arb 交接規則

先讀本頁和 [架構](docs/ARCHITECTURE.md)。需要上線或更動交易協定時再讀 [驗收](docs/REVIEW_CHECKLIST.md)。歷史實驗、舊發版紀錄按需從 Git 取回。例行交接只看本次 diff 與測試結果。全面安全審計獨立排程，待使用者指定再做。

## 模組地圖（Module Map）

只讀與本次改動相關的路徑，不必整庫重讀。

- `src/core/`：走廊、引擎、路由、動態多檔下單與盤口深度安全倍數（`dynamicSizing.ts`）、帳本讀取、滑點與併發鎖。
- `src/cex/`：CCXT 現貨轉接（KuCoin、Gate、Bybit v5）、費率、限流與錯誤。
- `src/adapters/`：鏈上 `DexPort` 註冊。
- `src/execution/`：下單、簽名、對帳與路徑執行。
- `src/strategies/`：策略入口與契約 `contract.ts`、`registry.ts`。
- `src/scanners/`：報價與淨利掃描。
- `src/rules/`：鐵律、熔斷與驗證。
- `src/ledger/`：帳務彙總。
- `src/bots/`：researcher、coordinator、executor 入口。
- `src/cli/`：閉環測試入口。
- `scripts/`：掃描、執行、檢查與部署入口。
- `config/`：走廊與 roadmap。受保護的 live 設定不提交、不輸出。
- `deploy/`：systemd 單元範本。
- `tests/`：隔離測試。
- `docs/`：架構與驗收。
- `dashboard/`、`src/dashboard/`：隔離的唯讀狀態頁與匯出器。核心交易改動不必讀這兩處。

## 所有 Bot 與 Agent 都遵守

1. Researcher 只讀研究，Coordinator 分派與風控，Executor 負責受控執行。共讀 `src/core/corridors.ts`。禁止各自保存額度、狀態機、交易鎖、滑點公式或另開下單入口。
2. 新交易所依 `src/cex/baseExchange.ts` 實作 `SpotExchange`，透過 `ccxtFactory.ts` 建立客戶端，共用 `rateLimiter.ts`、`errors.ts`、`orderRules` 和 `pollOrder`，新鏈只加一個 `DexPort`，在 `src/adapters/index.ts` 各自註冊。相容兩端再配 `config/corridors/<id>.json`。禁止複製 `kucoin-sui`、依交易所和鏈的組合寫分支或在 Bot 內呼叫私有 API。
3. 依 [擴充步驟](docs/ARCHITECTURE.md#擴充步驟) 先寫隔離測試。能力不符先補共用介面，沒有原生實作就拒絕啟用。協定或資金語意改變時提升相關走廊的 `adapterRevision`，重過三關。禁止手填驗收紀錄或用 mock 解鎖。CEX 優先使用 CCXT Unified API 和 `src/cex/unified.ts`。統一方法無法保留原始精度、業務碼、帳戶或網路語意時，才用 CCXT 原生方法，並記錄原因和補契約測試。所有 Bot 共用入帳後的分批賣出與對帳規則。不得恢復舊版 KuCoin 手簽或免驗收分支。新增交易所須覆蓋 `tests/cex.test.ts` 的代理隔離、查無訂單、讀取限流、寫入不重送和預演禁止私有操作。
4. 資產使用鏈上 canonical ID、decimals 與核對過的池 ID。符號只供顯示和市場索引。所有下單經轉接層取整。Sui 簽名鎖涵蓋建構、模擬、核對 effects、簽送與等待可見。交易不確定時保留本金並對帳，禁止重送。
5. 不輸出或提交金鑰、助記詞、API 參數原文、`.env`、`config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json`、`ledger/`。測試用隔離 fixture。沒有明確授權不得建立真地址、動用資金、發送通知或部署。
6. `src/**/*.ts` 目標 250 行，最多 300 行。一般程式行最多 160 字元。停用碼留在 Git 歷史，現役程式禁止 import archive。架構、策略與狀態變更同一提交同步 README、架構文件和 roadmap。
7. 提交前跑 `npm run check`。交接只列 commit、改動範圍、測試、未驗收事項。東京 VPS 僅由套利錢包執行官經 `scripts/deploy-vps.sh` 發布或回滾，禁止手改 VPS 或 scp 覆寫。
