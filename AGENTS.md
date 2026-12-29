# dex-arb 交接規則

先讀本頁和 [架構](docs/ARCHITECTURE.md)。需要上線或更動交易協定時再讀 [驗收](docs/REVIEW_CHECKLIST.md)。歷史實驗、舊發版紀錄按需從 Git 取回。例行交接只看本次 diff 與測試結果。全面安全審計獨立排程，待使用者指定再做。

## 模組地圖（Module Map）

只讀與本次改動相關的路徑，不必整庫重讀。

- `src/core/`：走廊、引擎、路由、動態多檔下單與盤口深度安全倍數（`dynamicSizing.ts`）、帳本讀取、滑點與併發鎖。
- `src/cex/`：CCXT 現貨轉接（KuCoin、Gate、Bybit v5）、費率、限流與錯誤。
- `src/adapters/`：交易所工廠、探索入口與鏈上 `DexPort` 註冊。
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
2. 新增交易所、鏈或走廊先依下方清單寫隔離測試。所有 Bot 使用同一套轉接層、下單、對帳和驗收規則。禁止複製 `kucoin-sui`、另開私有 API 客戶端或依交易所與鏈的組合寫分支。
3. 協定或資金語意改變時提升相關走廊的 `adapterRevision`。三關依序為 8/8 硬閘門及全測試、真實 API 契約、兩路小額實盤閉環。各走廊獨立驗收，禁止手填紀錄、用 mock 解鎖、恢復手簽或免驗收分支。
4. 資產使用鏈上 canonical ID、decimals 與核對過的池 ID。符號只供顯示和市場索引。所有下單經轉接層取整。Sui 簽名鎖涵蓋建構、模擬、核對 effects、簽送與等待可見。交易不確定時保留本金並對帳，禁止重送。
5. 不輸出或提交金鑰、助記詞、API 參數原文、`.env`、`config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json`、`ledger/`。測試用隔離 fixture。沒有明確授權不得建立真地址、動用資金、發送通知或部署。
6. `src/**/*.ts` 目標 250 行，最多 300 行。一般程式行最多 160 字元。停用碼留在 Git 歷史，現役程式禁止 import archive。架構、策略與狀態變更同一提交同步 README、架構文件和 roadmap。
7. 提交前跑 `npm run check`。交接只列 commit、改動範圍、測試、未驗收事項。東京 VPS 僅由套利錢包執行官經 `scripts/deploy-vps.sh` 發布或回滾，禁止手改 VPS 或 scp 覆寫。

## 新增交易所的唯一接法

1. 在 `src/cex/registry.ts` 宣告場地能力、代理、認證、精度相關參數、查無訂單證據與唯讀費率來源。`Venue` 由此推導。禁止在 Bot、watch、路由、看板、驗收或費率 Worker 另列交易所清單。
2. 在 `src/cex/` 實作 `SpotExchange`。透過 `ccxtFactory.ts` 建立連線，優先走 `unified.ts`。若 CCXT 統一方法會遺失精度、原始業務碼、帳戶或網路語意，僅在轉接器內使用 CCXT 原生方法，寫明理由並補契約測試。實盤與預演憑證分開。
3. 在 `src/adapters/index.ts` 同時註冊 `create` 和 `discover`。新鏈另實作 `DexPort`，缺能力先補共用介面。新增 `config/corridors/<id>.json` 並在 `src/core/closedLoopCaps.ts` 明訂驗收上限、順序與獨立帳本。未知走廊不得借用預設額度。
4. 共用 `orderRules`、`contextualOrders`（需查單上下文時）、`orders.ts`、`pollOrder`、`rateLimiter.ts` 和 `errors.ts`。只有明確證實查無單才可新送。充提狀態逐輪重讀，關閉即攔截相關路徑，重開僅恢復評估。禁止重送不確定的寫入。
5. `tests/venue-contract.test.ts` 與 `tests/cex.test.ts` 自動涵蓋已設定的走廊。另補該所的代理隔離、精度、帳戶、地址、充提開關、查單證據、讀取限流、寫入不重送和預演權限測試。不得為新所豁免共用測試。詳見[擴充步驟](docs/ARCHITECTURE.md#擴充步驟)。
