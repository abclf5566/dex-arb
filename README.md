# KuCoin ↔ Sui 跨場套利

使用 Node.js 24 與嚴格模式 TypeScript。RM-012C 提供雙向交易引擎，RM-012D 串接即時行情與鏈上交換，RM-012E 讓兩個資金池獨立掃描與結算。掃描器產生紙上訊號，執行器另行檢查實盤開關、額度、地址與模擬結果。

先執行 `npm ci`。操作前閱讀[系統架構與守護程序](docs/ARCHITECTURE.md)，交接及發布依循[安全審查清單](docs/REVIEW_CHECKLIST.md)。

| 指令 | 用途 |
| --- | --- |
| `npm run scan:kucoin-sui -- --once` | 掃描一輪 |
| `npm run exec:kucoin-sui -- --path 1 --symbol NAVX --usd 10 --dry-run` | 預演單筆交易 |
| `npm run check` | 依序執行下列三項檢查 |
| `npm run verify:gates` | 八項硬性檢查 |
| `npm run typecheck` | 執行 tsc --noEmit |
| `npm test` | 執行 Node 測試套件 |

```text
archive/                         已退役程式
config/roadmap.json              里程碑
docs/                            架構與審查契約
scripts/*.ts                     CLI 與硬性檢查
src/execution/kucoin-sui/        交易、風控與結算
src/strategies/kucoin-sui-arb/   行情與訊號
src/rules/                       共用規則
src/ledger/                      損益核算
tests/*.test.ts                  自動化測試
```

## RM-013 第一階段｜提交與東京部署

- `scripts/exec-kucoin-sui.ts` 比對 `import.meta.url` 與 `process.argv[1]` 的實際路徑（realpath），透過 `/opt/dex-arb/current` 符號連結啟動也會執行 `runCli()`。每次部署或回復都執行 `systemctl enable`，讓服務在 VPS 重開機後自動啟動。
- 版本內的 `config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json` 依序連結至 `/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}`，保留版本內的 `config/chains.json` 與 `config/roadmap.json`。
- 部署與回復前確認三個共享檔及 `shared/ledger` 目錄齊全，`shared/.env` 與 `shared/config/wallets.json` 必須是一般檔案，禁止符號連結，權限須為 `chmod 600`。查詢狀態時即使沒有心跳紀錄也能完成。
- 服務以 `User=ubuntu`、`Group=ubuntu` 執行，300 秒內最多啟動 5 次。`WATCH_ARGS` 預設含 `--dry-run`。實盤參數可在 `/opt/dex-arb/shared/watch.env` 設定 `WATCH_ARGS=...`，或使用 systemd 的 `/etc/systemd/system/dex-arb-watch.service.d/override.conf`。部署不覆寫這兩個檔案。
- 連線前驗證 `VPS_SSH_HOST`，只允許英數字與 `._@-`，首字元不可為 `-`。

每份工作副本執行一次 `git config core.hooksPath .githooks`。之後每次提交前會執行 `npm run check`，失敗時會中止提交。修正後重新提交。

`suiChecks.ts` 的 `readBalance()` 以 Sui GraphQL `balance(coinType:)` 查詢餘額，失敗時在 `balance unavailable` 後附上 HTTP 狀態碼與 GraphQL 錯誤碼。`engine.ts` 在任何下單、內轉、提幣或鏈上交易送出前（`pending === false`）若發生唯讀前置失敗，一律記為 `aborted`，不記虧損、不寫入 `manual_reconcile_required`；副作用開始後（`pending === true`）的失敗仍記為 `manual_reconcile_required` 並寫入 `failed` 核算。

`engine.ts` 負責雙向交易流程，鎖定、輪詢、快照及記帳由 `engineHelpers.ts` 處理。本機預設經 SOCKS5 連線，東京 VPS（13.114.119.8）以 `--proxy direct` 或 `KUCOIN_PROXY=direct` 直連 KuCoin。

| 指令 | 用途 |
| --- | --- |
| `scripts/deploy-vps.sh --dry-run` | 檢查 HEAD 並預覽部署，不連線 |
| `scripts/deploy-vps.sh` | 部署 HEAD |
| `scripts/deploy-vps.sh <commit-ish>` | 檢查並部署指定版本 |
| `scripts/deploy-vps.sh --status` | 查看版本、服務狀態與最新心跳 |
| `scripts/deploy-vps.sh --rollback` | 切回上一版 |
| `scripts/deploy-vps.sh --rollback <release-sha>` | 切至指定的既有版本 |

部署採用不可變版本目錄，透過 `current` 原子切換。服務預設以 10 USDT 預演，重啟後若未收到新心跳，會自動切回上一版。首次部署前請依架構文件準備共享目錄。

## KuCoin–Sui 依淨利動態調整滑價

verify 不再因委託簿 VWAP 滑價超過 maxSlippageBps 而拒單，仍保留 1000 bps 異常上限。
淨利已扣除 VWAP 滑價。額外預算為 min(300, floor(edge × 0.7)) bps，兩腿平分，餘數歸 DEX，每腿最多 150 bps。
KuCoin IOC 限價以 VWAP 加（買）或減（賣）kucoinExtraBps，再依 tick 向外取整。DEX minOut 使用 dexSlippageBps。
execution_error 記錄 symbol、path、edgeBps、slippageBps、effectiveSlippageBps，最後一項為限價相對最佳價的總偏移。

## RM-013-HF3

KuCoin 查無訂單時回傳空值。Path 2 賣量向下取整至交易單位，成交不足仍須人工對帳。兩條路徑缺少 Sui 充幣地址時自動建立並驗證。執行紀錄與監看日誌保留遮蔽敏感資訊後的錯誤碼與摘要。

## RM-013-HF4

Path 2 交換與 SUI 轉帳優先使用 `addressBalance`。若地址餘額不足，可透過 `tx.gas` 合併使用地址餘額與 `Coin<SUI>`。此時總額須足以支付輸入金額並預留 0.1 SUI 的 gas 預算，否則在建構交易前回報 `insufficient_balance`。

## RM-013-HF5

Path 2 在建構或模擬交易時失敗，會記為 `aborted`，不計入虧損，也不會停止派單。交換通過路徑鎖與 gas 檢查後，才在呼叫 `backend.signAndExecute` 前設定 `pending = true` 並記錄 `sui_swap_submitted`。`!transferredInput` 可避免非原子轉帳重複記錄交換。Path 1 已在 KuCoin 寫入後，或任一路徑開始簽送後，失敗仍須人工對帳（`manual_reconcile_required`）。

`order()` 送出新單前先驗鎖，再設定 `pending`。若已查到同一筆委託，驗鎖前就保留 `pending = true`。Path 1 補足 USDT 差額的內轉也先驗鎖再設定 `pending`。錯誤明細 `detail` 遮蔽敏感資訊後最多保留 480 個字元。

## RM-013-HF6

送單後僅對 HTTP 404 或 KuCoin 明確回報查無訂單的情形連續重試，最多 5 次。Path 1 的 IOC 買單結束時，須歷次查單資料一致，且成交量、成交額與手續費最終皆為零、先前若有回報也皆為零，才記為 `aborted`（`ioc_unfilled`）。即使已內轉 USDT，也不計虧損、不阻擋下一筆交易。

買單部分成交時按實際淨買量繼續。Path 2 賣單的原委託量與最終成交量都須等於本次按交易單位向下取整的賣量。訂單 ID 無效、原委託量缺失、為零或回報不一致、累計成交量減少或超過委託量、最終成交額或手續費格式異常、提幣紀錄無法核實或賣量不符時，均須人工對帳。
