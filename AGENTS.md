# AGENTS.md — `/workspace/dex-arb`

接手前必讀 2 份檔（30 秒對齊）：
1. `docs/ARCHITECTURE.md` — 系統架構、資料流、策略外掛與部署拓撲。
2. `docs/REVIEW_CHECKLIST.md` — 交付前逐條必檢項目。

## 不可踩的硬紅線

- **模組精簡與單一真相**：`src/**/*.ts` 單檔軟上限 `<= 250` 行、硬閘門 `<= 300` 行；非註解／URL 單行 `<= 160` 字元；嚴禁跨檔複製核心掃描／評估／風控邏輯。
- **歸檔隔離（Subtract Before You Add）**：嚴禁 `src/` 與 `scripts/` import `archive/`；結案或 No-Go 策略必須同 commit 移入 `archive/` 或刪除。
- **唯一識別碼鐵律**：所有資產與池子 ID、decimals 一律走鏈上驗證註冊表（fail-closed），禁止以代幣名稱、ticker 或字串結尾比對。
- **Sui 實盤併發鎖**：`serializeSuiSign` 臨界區必須完整包住 `build → simulate → signAndExecute`，避免 addressBalance / gas 併發衝突。
- **測試獨立於實盤設定**：所有單元測試一律使用隔離 fixture，禁止依賴硬碟設定檔的 `liveTradingEnabled === false`；實盤開啟狀態下 `npm run check` 必須 100% 全綠。
- **零機密外洩**：嚴禁印出、寫入日誌或提交任何私鑰、助記詞、API Key 或受保護實盤設定（`config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json`、`ledger/`）。

## 標準驗證與交付

- **寫碼規範**：一律經 OpenAI Codex CLI（依共用技能 `Use Codex to write code` 顯式設定 `model_reasoning_effort`：一般 `medium`、核心／風控／併發 `high`，核心改動後針對 `git diff` 跑一次 `--sandbox read-only` 自審）。
- **本機必檢**：每次提交必過 `npm run check`（已掛載 `.githooks/pre-commit`，涵蓋 8/8 Hard Gates、`tsc --noEmit` 與全單元測試）。
- **同 Commit 文件同步**：任何架構、策略或狀態異動，必須在同一筆 commit 同步更新 `docs/ARCHITECTURE.md`、`README.md`、`config/roadmap.json`。
- **不可變 VPS 發布**：東京實盤主機（`lightsail-kucoin-tokyo`）一律由 `@套利錢包執行官` 經 `scripts/deploy-vps.sh` 發布與回滾；嚴禁手動 `scp` 或在 VPS 直接改檔。
