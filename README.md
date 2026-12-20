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

每份工作副本執行一次 `git config core.hooksPath .githooks`。之後每次提交前會執行 `npm run check`，失敗時會中止提交。修正後重新提交。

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
