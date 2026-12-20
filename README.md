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
