# dex-arb

用 Node.js 24 和 TypeScript 監控跨場套利。現有實作為 KuCoin 現貨與 Sui，DEX 報價經 Aftermath。預設只預演。新走廊與新轉接器的開發規則見 [AGENTS.md](AGENTS.md)。

## 本機啟動

在 Git 工作副本的根目錄執行。Windows 使用 PowerShell 時可用 `npm.cmd`，完整測試需先啟動 Docker Desktop 的 Linux 容器。Linux 原生執行測試，需 Bash 與 Git。

```sh
npm ci
git config core.hooksPath .githooks
npm run check
npm run watch -- --dry-run --usd 10 --symbols CETUS,DEEP --max-ticks 1 --atomic-deposit-ptb
```

最後一行只讀公開市場資料，需可連線至 KuCoin、Sui 和 Aftermath。找 `tokens_refreshed`、`watch_tick` 的 `scanned`、`failedAssets` 和 `skippedNoRoute`。負利差或沒有合格標的時不派單。閉環預演若回傳 `rejected`、`edge_or_slippage` 和 exit code 1，表示已取得報價，但利差或滑點不符合門檻。移除 `--max-ticks 1` 可持續監控，Ctrl+C 結束並等待執行中的工作。

| 需求 | 指令或文件 |
| --- | --- |
| 只掃描一輪 | `npm run scan:kucoin-sui -- --once` |
| 預演單筆 | `npm run exec:kucoin-sui -- --path 1 --symbol NAVX --usd 10 --dry-run` |
| 預演兩條路徑 | `npm run test:closed-loop -- --atomic-deposit-ptb` |
| Windows 聚焦測試 | `node --test tests/corridors.test.ts tests/kucoin-sui-watch.test.ts` |
| 共用引擎、走廊、故障排查 | [系統架構](docs/ARCHITECTURE.md) |
| 新增場地、上線門檻、回滾 | [驗收與發布](docs/REVIEW_CHECKLIST.md) |

## 升級前

既有 KuCoin／Sui 實盤可沿用原有 `WATCH_ARGS`。服務檔預設仍為 `--dry-run`。保留原本的 `--live --confirm-live`、帳戶與錢包開關才會進入實盤。若要沿用 `--ledger`，單走廊時只接受 `ledger/kucoin-sui-exec.jsonl`。多走廊請省略，由系統逐一分配。舊版的 `--watch` 可以保留。

在與服務相同的工作目錄、帳號和環境下，以下指令只檢查啟動設定和帳本。**保留 `--preflight`**，移除它就會進入實盤監控。

```sh
node scripts/watch.ts --preflight --live --confirm-live --usd 10 --paths 1,2 --proxy direct
```

成功時檢查 `mode=live`、`source`、`limitCents` 和 `remainingCents`。預檢不會連交易所、驗證 API 權限、簽名或派單，也不測試服務鎖。正式啟動請看 `watch_start` 與 `watch_tick` 的 mode、ready 及 `watch_error`。

- 舊走廊沒有驗收檔時顯示 `rollout=existing`。如果已有檔案，系統會核對階段、設定與綁定。新所、新鏈或升版轉接器仍須走完整三關。
- [走廊設定](config/corridors/kucoin-sui.json) 預設本金比例 25%，KuCoin 保留 5 USDT，鏈上保留至少 1 SUI。可用 SUI 低於 2 時，Path 1 將所換 SUI 留在錢包。這些是可調整的起始值。
- 既有走廊未設定 `ARB_TOTAL_USD_CENTS` 時，原始 `--usd` 為兩路共用的在途上限。`--usd 10` 代表兩路合計最多 10 USDT，已預留與待對帳的本金都計入。明確設定總本金時按比例分配。空字串、零與格式錯誤均會拒絕啟動。
- 此版未接入其他交易所與公鏈，未提供跨主機鎖。共用同一交易帳戶或錢包的工作只能由單一 supervisor 執行。
- 已停用實驗、完整歷史說明與測試可從 [4840726](https://github.com/abclf5566/dex-arb/tree/4840726cff4722b26f184a32dd2915f948e0c1e4) 查閱。近期狀態見 [roadmap](config/roadmap.json)。
