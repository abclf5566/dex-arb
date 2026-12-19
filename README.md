# dex-arb — 三機器人 DEX 套利團隊（鷹架 / Scaffold）

> 目前狀態：**僅鷹架與設定（scaffolding & config）**。沒有執行任何真實交易，也沒有要求或保存任何錢包、私鑰或助記詞。執行官 Bot 預設為 **dry-run**，`executeLive()` 一律拒絕，直到你設定專用錢包並明確核准實盤。

## 團隊分工

| Bot | 目錄 | 職責 |
| --- | --- | --- |
| 鏈上研究員 On-chain Researcher | `src/bots/researcher/` | 鑽研 Sui、Kaspa、Solana 的 DEX API/CLI 與原生鏈上機制（可編程交易、原子交易、路由、新池等），提出策略方案。**寫程式一律透過共用技能「use-codex-to-write-code」呼叫 OpenAI Codex CLI**。不碰錢包。 |
| 錢包管理與執行官 Wallet Executor | `src/bots/executor/` | 唯一管理專用錢包的角色：小額真錢實測、下單、比對交易前後本位幣（USDT / KAS / SUI / SOL）餘額。串接 `ironRules` + `accounting`。目前僅 dry-run。 |
| 協調者 Coordinator | `src/bots/coordinator/` | 把研究員的發現轉給執行官；新策略／新池子發出 **alert only** 提醒；單筆 > 20 USDT 的交易攔下等你確認；追蹤多錢包 × 多策略狀態。 |

流程：研究員盤點 → 掃描比價（canonical ID 核對）→ 執行官小額實測 → 帳本核對 `balanceAfter > balanceBefore` → 通過後才放大 → 覆盤。

## 鐵律（Iron Rules，定義於 `config/rules.json`，由 `src/rules/ironRules.mjs` 強制）

1. **絕不靠代幣名稱／代號比對**（`matchByTokenNameAllowed: false`）：必須核對鏈上唯一識別碼 —— Solana **mint address**、Sui **完整 coin type**（`0x…::module::STRUCT`）、Kaspa **canonical asset ID**；DEX A 與 DEX B 必須完全一致。佔位符（PLACEHOLDER）一律視為未驗證。
2. **單筆 ≤ 20 USDT 等值可自動執行；> 20 USDT 必須先經你明確確認**（`maxAutoExecuteUsdt: 20`）。
3. **新策略／新池子只提醒**（`newStrategyPolicy` / `newPoolPolicy: "alert_only"`），本身不阻擋。
4. **私鑰／助記詞／簽章金鑰絕不寫入 log、絕不存放在專案內**（`forbidPrivateKeyLogging`, `forbidPrivateKeyStorageInProject`）；`redactSensitiveData()` 會深層遮蔽這類欄位。
5. **禁止轉帳到未經核准的外部地址或未驗證的合約**（`blockUnapprovedExternalTransfers`, `blockUnverifiedContracts`）。
6. 帳本以 **walletId × strategyId × txHash** 為冪等鍵，重試不會重複記帳或重複執行。

## 目標鏈與 DEX

見 `config/chains.json`（優先選擇有 API 或 CLI 的 DEX；所有 DEX 狀態標為 `to_verify`）：

- **Kaspa**：KRON、ZealSwap —— 參考起點為你過去的 `NACHO/KAS` 跨 DEX 價差經驗。NACHO 的 canonical asset ID 目前是 **PLACEHOLDER，必須上鏈核對**。
- **Solana**：Jupiter API、Raydium、Orca。
- **Sui**：Cetus、Turbos、Aftermath。

多錢包 × 多策略設定範本：`config/wallets.example.json`（只有 walletId、chain、label、strategies、publicAddress 佔位符，沒有任何金鑰）。

## 使用方式

```bash
cd /workspace/dex-arb
npm test                 # Node 內建 node:test，零外部依賴
npm run researcher       # 列出研究目標
npm run executor         # 顯示 dry-run 狀態與拒絕實盤的原因
npm run coordinator
```

## Codex CLI 認證

Codex CLI 已安裝（`codex --version`）。使用前需完成其中一種認證：

- `codex login`：以 ChatGPT 帳號登入（互動式），或
- 設定環境變數 `OPENAI_API_KEY`（請透過安全的環境密鑰／Vault 設定，**不要**寫進程式碼、設定檔或 log）。

檢查狀態：`codex login status`。非互動執行：在專案目錄中 `codex exec --sandbox workspace-write "<任務描述>"`。提示詞中絕不放入私鑰、助記詞或錢包憑證。

## 目錄結構

```
dex-arb/
├── README.md
├── package.json
├── config/
│   ├── chains.json
│   ├── rules.json
│   └── wallets.example.json
├── src/
│   ├── rules/ironRules.mjs
│   ├── ledger/accounting.mjs
│   └── bots/
│       ├── researcher/{bot.config.json,index.mjs}
│       ├── executor/{bot.config.json,index.mjs}
│       └── coordinator/{bot.config.json,index.mjs}
├── ledger/            # 帳本輸出位置（執行時產生）
└── tests/
    ├── ironRules.test.mjs
    └── accounting.test.mjs
```
