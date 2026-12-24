# dex-arb 0.2.0

用 Node.js 24 和 TypeScript 監控跨場套利。支援 KuCoin、Gate 現貨與 Sui，DEX 報價經 Aftermath。兩所 CEX 請求均經 CCXT，實盤各自驗收。預設只預演。新走廊與新轉接器的開發規則見 [AGENTS.md](AGENTS.md)。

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

## Gate 提幣費預演

在本機以專用 Wallet 唯讀金鑰設定 GATE_FEE_KEY 與 GATE_FEE_SECRET。請勿啟用交易或提幣權限。執行下列指令前確認已切換至含此功能的分支。

```sh
npm run watch -- --venue=all --dry-run --gate-fees --symbols CETUS,DEEP,CHIRP --usd 50 --max-ticks 10
```

也可使用 `--venue=gate` 或 `--symbols ALL`。啟動時透過 CCXT 簽名查詢一次 Gate 提幣費，依 SUI 網路核對。查看 `gate_fee_snapshot` 的 fees 與 skipped。僅接受正固定費且比例為零的費率。SUI 費率缺失或全部代幣不可用時停止。掃描子程序不繼承 Gate 金鑰或先前手填估值。此模式只支援預演，每次 1 至 10 輪，重啟才更新費率。現貨交易費仍使用公開資料。

## 兩所聯合掃描

```sh
npm run watch -- --venue=all --dry-run --usd 100 --symbols CETUS,DEEP --max-ticks 1
```

省略 venue 時維持 KuCoin 單所啟動。單獨看 Gate 用 `--venue=gate`，兩所比較用 `--venue=all`。Gate 和聯合模式預設啟用原子回充。不要同時啟動多個共用錢包的監控程序。

- Path 1（A）以可用 USDT 和剩餘額度限制首次報價。帳戶可用 80 USDT、設定 100 時，最多用 80。交易精度與手續費可能留下零頭。鏈上低水位會保留 SUI。
- Path 2（B）以 SUI 換代幣後充到交易所賣出，可用賣款全部買回 SUI、提回錢包。聯合模式比較單所與兩所拆單。
- 以 `--usd 100` 掃描。每個方案的 100 USDT 淨利為正才試 300。300 淨利為正且不低於 100 淨利才試 500。比較單位是 USDT，實盤不因試算而自動放大上限。單筆原有核准限制仍有效。
- 預設預演不讀真實帳戶。Gate 公開 API 無法提供完整提幣費，預演可用 `GATE_ESTIMATED_FEE_SUI` 和 `GATE_ESTIMATED_FEE_CETUS` 等環境變數提供正數估值，單位為所提幣種。缺值時排除受影響路徑。預演使用公開市場費率，不能當作已驗證收益。實盤忽略估值，改讀帳戶費率。
- 查 `transfer_paused`、`transfer_resumed`、`native_route_unavailable`、`withdrawal_fee_unavailable`、`size_comparison` 與 `route_comparison`。聯合報告分開呈現 `researchBest` 及符合額度的 `selected`。第一腿結算後會重查第二腿，原始合計收益不保證實現。
- Gate 驗收與設定見 [驗收與發布](docs/REVIEW_CHECKLIST.md#gate-走廊)。本次僅完成離線測試及公開資料連通驗證。

## 兩所共用 CEX 層

| 設定 | KuCoin | Gate |
| --- | --- | --- |
| 帳戶金鑰環境變數 | `KUCOIN_API_KEY`、`KUCOIN_API_SECRET`、`KUCOIN_API_PASSPHRASE` | `GATE_API_KEY`、`GATE_API_SECRET` |
| 私有 API 代理 | `KUCOIN_PROXY`，預設本機 10808，東京服務預設 direct | `GATE_PROXY`，預設 direct |
| 走廊 | `kucoin-sui` | `gate-sui` |
| 轉接器版本 | 2 | 2 |

代理僅接受 `direct` 或 `socks5h://127.0.0.1:連接埠`，連接埠範圍 1 到 65535。公開行情維持直連。`--proxy` 優先於該所環境變數。在聯合模式下若需要不同出口，分別設定上述環境變數並省略 `--proxy`。預檢和啟動事件中的 `privateEgress` 只顯示連線方式。

兩所共用 CCXT 初始化、錯誤分類、查單輪詢、委託精度及限流退避。讀取遇到限流最多重試 4 次。下單、提幣、內轉、建址和 Gate 取得充幣地址都不自動重送。金鑰變更後請重新啟動，並依驗收規則重新綁定。

## 升級前

**本版 KuCoin 和 Gate 均使用 revision 2。** KuCoin 改用 HF 訂單與 V3 內轉。Gate 使用共用的查單、費率限制與本金規則。 實盤升級前須重新完成 [三關驗收](docs/REVIEW_CHECKLIST.md)，舊的實盤服務請先維持原版。通過後可沿用原有 `WATCH_ARGS`。服務檔預設仍為 `--dry-run`。保留原本的 `--live --confirm-live`、帳戶與錢包開關才會進入實盤。若要沿用 `--ledger`，單走廊時只接受 `ledger/kucoin-sui-exec.jsonl`。多走廊請省略，由系統逐一分配。舊版的 `--watch` 可以保留。

在與服務相同的工作目錄、帳號和環境下，以下指令只檢查啟動設定和帳本。**保留 `--preflight`**，移除它就會進入實盤監控。

```sh
node scripts/watch.ts --preflight --live --confirm-live --usd 10 --paths 1,2 --proxy direct
```

成功時檢查 `mode=live`、`source`、`limitCents` 和 `remainingCents`。預檢不會連交易所、驗證 API 權限、簽名或派單，也不測試服務鎖。正式啟動請看 `watch_start` 與 `watch_tick` 的 mode、ready 及 `watch_error`。

- 缺少新版實盤驗收紀錄時會顯示 `rollout_required_loop`。預演無須私有金鑰或驗收檔。
- [走廊設定](config/corridors/kucoin-sui.json) 預設本金比例 25%，交易所不留固定 USDT，鏈上保留至少 1 SUI。可用 SUI 低於 2 時，Path 1 將所換 SUI 留在錢包。這些是可調整的起始值。
- 兩所未設定 `ARB_TOTAL_USD_CENTS` 時，各走廊用原始 `--usd` 作為兩路共用的在途上限。若兩所同時啟動，`--usd 10` 代表每所各 10 USDT，兩所合計最高 20 USDT。單次聯合拆單合計仍限 10 USDT。已預留與待對帳的本金都計入。明確設定總本金時按比例分配。空字串、零與格式錯誤均會拒絕啟動。
- 目前只支援 Sui，未提供跨主機鎖。共用同一交易帳戶或錢包的工作只能由單一 supervisor 執行。
- 已停用實驗、完整歷史說明與測試可從 [4840726](https://github.com/abclf5566/dex-arb/tree/4840726cff4722b26f184a32dd2915f948e0c1e4) 查閱。近期狀態見 [roadmap](config/roadmap.json)。
