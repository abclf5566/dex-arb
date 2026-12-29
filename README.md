# dex-arb 0.2.0

用 Node.js 24 和 TypeScript 監控跨場套利。支援 KuCoin、Gate、Bybit（第 1 關就緒，未設憑證時自動跳過）現貨與 Sui，DEX 報價經 Aftermath。三所 CEX 請求均經 CCXT，實盤各自驗收。預設只預演。新走廊與新轉接器的開發規則見 [AGENTS.md](AGENTS.md)。

開發時直接引用 `src/core` 的帳本、盤口、滑點與動態多檔深度選額（`dynamicSizing.ts`，預設 25%/50%/75%/100% 檔位、150 bps 內深度安全倍數 1.5×，可用 `--depth-safety-multiplier` 與 `--depth-band-bps` 調整）。Sui 固定代幣清單見 [tokenRegistry.ts](src/execution/sui/tokenRegistry.ts)，兩個 PTB 策略共用 [suiPtb.ts](src/strategies/suiPtb.ts)。

## 本機啟動

在 Git 工作副本的根目錄執行。Windows 使用 PowerShell 時可用 `npm.cmd`，完整測試需先啟動 Docker Desktop 的 Linux 容器。Linux 原生執行測試，需 Bash 與 Git。

```sh
npm ci
git config core.hooksPath .githooks
npm run check
npm run watch -- --dry-run --usd 10 --symbols CETUS,DEEP --max-ticks 1 --atomic-deposit-ptb
```

未設定 KuCoin 唯讀費率金鑰時，最後一行只讀公開市場資料。需可連線至 KuCoin、Sui 和 Aftermath。找 `tokens_refreshed`、`watch_tick` 的 `scanned`、`failedAssets` 和 `skippedNoRoute`。負利差或沒有合格標的時不派單。閉環預演若回傳 `rejected`、`edge_or_slippage` 和 exit code 1，表示已取得報價，但利差或滑點不符合門檻。移除 `--max-ticks 1` 可持續監控，Ctrl+C 結束並等待執行中的工作。

| 需求 | 指令或文件 |
| --- | --- |
| 只掃描一輪 | `npm run scan:kucoin-sui -- --once` |
| 預演單筆 | `npm run exec:kucoin-sui -- --path 1 --symbol NAVX --usd 10 --dry-run` |
| 預演兩條路徑 | `npm run test:closed-loop -- --atomic-deposit-ptb` |
| Windows 聚焦測試 | `node --test tests/corridors.test.ts tests/kucoin-sui-watch.test.ts` |
| 共用引擎、走廊、故障排查 | [系統架構](docs/ARCHITECTURE.md) |
| 新增交易所 | [共用接線規則](AGENTS.md#新增交易所的唯一接法) 與 `node --test tests/venue-contract.test.ts tests/cex.test.ts` |
| 新增場地、上線門檻、回滾 | [驗收與發布](docs/REVIEW_CHECKLIST.md) |

Path 1 回充（`--atomic-deposit-ptb`）改為兩筆交易：先把目標幣換回機器人錢包的 SUI，再以獨立的乾淨 SUI 轉帳送到交易所充幣地址，並以轉帳 digest 對帳入帳。低水位 `retain_native` 仍只換回錢包、不轉出。

## 多所費率預演

日常掃描使用 `npm run watch`。只想用一次 Gate 提幣費快照預演指定幣種，可執行 `node scripts/gate-fee-watch.ts CETUS,DEEP 50`。這個入口固定預演 10 輪，將快照當作估值。掃描全部幣種請使用主入口的 `--symbols ALL`。

`watch --dry-run` 依本機專用唯讀金鑰自動選擇來源，不必加交易所費率參數。請勿給予交易或提幣權限，勿把金鑰貼入指令、版本庫或日誌。

| 場地 | 唯讀環境變數 | 未設定時 |
| --- | --- | --- |
| Gate | GATE_FEE_KEY、GATE_FEE_SECRET，Wallet 讀取 | 公開現貨費率。提幣費缺失時排除相關路徑，既有手動估值會標為 estimated |
| KuCoin | KUCOIN_FEE_KEY、KUCOIN_FEE_SECRET、KUCOIN_FEE_PASSPHRASE，General 讀取 | 依 feeCategory 估算交易費，使用公開 Sui 提幣資料 |
| Bybit | BYBIT_FEE_KEY、BYBIT_FEE_SECRET，只讀費率與幣種網路資訊 | `--venue=all` 跳過 Bybit，指定 `--venue=bybit` 時拒絕預演 |

指定單所時，缺少必要的唯讀憑證會拒絕預演。已配置的帳戶查詢失敗時不回退到估值。預演不會自動使用實盤 API 金鑰。KuCoin 預設走本地 SOCKS5，Gate 與 Bybit 預設直連。可按交易所設定 KUCOIN_PROXY、GATE_PROXY、BYBIT_PROXY。

```sh
npm run watch -- --venue=all --dry-run --symbols CETUS,DEEP,CHIRP --usd 50 --paths 1,2 --max-ticks 10
```

先看 `fee_sources` 的預定來源，再看 `fee_observed` 的實際回傳值及其變更。交易費的 takerFeeBps 採整數向上取整，提幣費 fixed 單位為該幣種。出現 `fee_read_failed` 時檢查唯讀權限與代理。非零比例、比例未知或固定費無法核實時不採用該提幣路徑。模擬收益未涵蓋所有折扣、返佣或手續費扣款幣別差異。

## 多所聯合掃描

```sh
npm run watch -- --venue=all --dry-run --usd 100 --symbols CETUS,DEEP --max-ticks 1
```

省略 venue 時維持 KuCoin 單所啟動。單獨看 Gate 用 `--venue=gate`，多所比較用 `--venue=all`。Gate、Bybit 和聯合模式預設啟用原子回充。不要同時啟動多個共用錢包的監控程序。

- Path 1（A）以可用 USDT 和剩餘額度限制首次報價。帳戶可用 80 USDT、設定 100 時，最多用 80。交易精度與手續費可能留下零頭。鏈上低水位會保留 SUI。
- Path 2（B）以 SUI 換代幣後充到交易所賣出，可用賣款全部買回 SUI、提回錢包。聯合模式比較單所與兩所拆單。
- Path 2 淨利與觸發門檻扣除完整回程成本：賣款買回 SUI 的該所 SUI-USDT taker 手續費，以及該所即時 SUI 提幣費（按 SUI/USDT 價格換算，由各所獨立讀取）。缺少即時回程費率時 Path 2 以 `return_cost_unavailable` 不觸發。掃描與執行的進場 edge 仍以 SUI 本位回補估算為準，只計一次回程成本。Path 1 計算不變。
- 以 `--usd 100` 掃描。每個方案的 100 USDT 淨利為正才試 300。300 淨利為正且不低於 100 淨利才試 500。比較單位是 USDT，實盤不因試算而自動放大上限。單筆原有核准限制仍有效。
- 查 `transfer_paused`、`transfer_resumed`、`native_route_unavailable`、`withdrawal_fee_unavailable`、`size_comparison` 與 `route_comparison`。聯合報告分開呈現 `researchBest` 及符合額度的 `selected`。第一腿結算後會重查第二腿，原始合計收益不保證實現。
- Gate 驗收與設定見 [驗收與發布](docs/REVIEW_CHECKLIST.md#gate-走廊)。本次僅完成離線測試及公開資料連通驗證。

## 共用 CEX 層

| 走廊 | 實盤環境變數 | 私有 API 代理 |
| --- | --- | --- |
| [kucoin-sui](config/corridors/kucoin-sui.json) | `KUCOIN_API_KEY`、`KUCOIN_API_SECRET`、`KUCOIN_API_PASSPHRASE` | `KUCOIN_PROXY`，預設本機 10808，東京服務預設 direct |
| [gate-sui](config/corridors/gate-sui.json) | `GATE_API_KEY`、`GATE_API_SECRET` | `GATE_PROXY`，預設 direct |
| [bybit-sui](config/corridors/bybit-sui.json) | `BYBIT_API_KEY`、`BYBIT_API_SECRET` | `BYBIT_PROXY`，預設 direct |

轉接器版本以各走廊設定檔的 `adapterRevision` 為準。

代理僅接受 `direct` 或 `socks5h://127.0.0.1:連接埠`，連接埠範圍 1 到 65535。公開行情維持直連。`--proxy` 優先於該所環境變數。在聯合模式下若需要不同出口，分別設定上述環境變數並省略 `--proxy`。預檢和啟動事件中的 `privateEgress` 只顯示連線方式。

所有走廊共用 CCXT 初始化、錯誤分類、查單輪詢、委託精度及限流退避。讀取遇到限流最多重試 4 次。下單、提幣、內轉、建址和 Gate 取得充幣地址都不自動重送。金鑰變更後請重新啟動，並依驗收規則重新綁定。

## 入帳後賣回 USDT

Path 1 回充後賣 SUI，Path 2 入帳後賣目標幣。各所只賣本次入帳可交易量。每次按當下最佳買價和剩餘量的預估成交均價比較。價差在 2% 以內且深度足夠時一次賣完。超過 2% 或深度不足就分批市價賣出，原定最多三批，每筆確認終態後重讀盤口。若拆單會低於交易所最低要求而無法分批，或已到最後一筆，有有效買盤就送出剩餘量。**2% 是分批門檻，沒有最低賣價，仍可能大幅虧損。**

沒有有效買盤或結果不明時，進入 `manual_reconcile_required`，不重送。市價賣出部分成交或零成交時，保留實際 `dealSize`、`dealFunds` 與手續費，剩餘量以新的 clientOid 續賣（含原分批最多 6 筆委託，不重送原委託）；仍有可賣餘量時進入 `manual_reconcile_required`，並記錄實際 `netUsdt`、`remainingSize` 與按實際所得計算的 `realizedUsd`。Path 2 全數成交後才合計各批扣費後的 USDT，依步進買回一次 SUI。進場深度、DEX 最低輸出與充提檢查維持原規則。Path 1 提幣到帳後換回 SUI 一律以最新報價市價出場，只在最新報價相對進場報價跌逾 50%（空池或崩盤）時以 `slippage_exceeded` 停下；實際 `minOutRaw` 仍以最新報價扣 DEX 滑點緩衝，防止被夾單。每次換回都會在 stderr 寫一行 `unwind_swap_quote`，記錄最新報價、地板、輸入量、相對進場報價的滑點 bps 與結果。換回流程由 `unwindExit.ts` 負責：整筆失敗（滑點、報價或路由錯誤、鏈上失敗）時重抓最新報價並以放寬但有上限的 DEX 滑點（300–500 bps）重試一次；仍失敗則把剩餘量拆成 2、4、最多 8 份逐批市價賣出，每批前檢查執行鎖與 gas 保留，總嘗試不超過 12 次。每次嘗試在 stderr 寫一行 `unwind_slice`（`sliceIndex`、`inputRaw`、`outRaw`、`gasMist`、`dexSlippageBps`、`txDigest`、`remainingRaw`、`outcome`、`reason`）。全部可賣量換成 SUI 後，以一次乾淨 SUI 轉帳回充交易所。鎖遺失立即中止；只有無路由、拆批耗盡或 gas 保留不足時才進入 `manual_reconcile_required`，並在 detail 記錄 `soldRaw`、`remainingRaw`、`suiReceivedRaw`。換回成交量與收到的 SUI 以該筆交易自身的 receipt `balanceChanges` 計算；若鏈上成功但 effects 核對拒絕（例如 Aftermath 費用超過 `AFTERMATH_FEE_CAP_BPS`，預設 100 bps），仍以已送出 digest 的 receipt 認列成交，不受共用錢包並行交易影響。每次簽名前記錄前會再次模擬同一筆 PTB，模擬失敗即不簽名。已送出的鏈上交易若確定 `FAILURE` 且只有錢包 SUI gas 變動，記為 `aborted`，損益只計 gas。Path 2 賣出目標幣後買回 SUI，只在 SUI-USDT 賣盤為空或最佳賣價相對進場賣價漲逾 50% 時停下。

## 即時看板（GitHub Pages）

`scripts/export-dashboard.ts` 只讀各走廊帳本 `ledger/<id>-exec.jsonl`，輸出白名單欄位的 `status.json`：資金狀況、營運狀況（含近 14 日 UTC+8 損益）與最近 50 筆實盤明細。`--live-balances` 會只讀查詢兩所與 Sui 錢包餘額及 SUI 價格，查詢失敗時退回帳本快照。寫檔前 `assertNoSecrets` 會比對環境變數中的金鑰值與機密格式，命中即拒絕寫入。

```sh
node scripts/export-dashboard.ts --out /tmp/status.json --ledger-dir ledger
```

`dashboard/index.html` 是單一靜態頁，每 60 秒讀取同目錄的 `status.json`。`scripts/publish-dashboard.sh` 由 `deploy/dex-arb-dashboard.timer` 每 2 分鐘觸發，推送前再獨立掃描一次機密，並以單一 commit 更新公開看板倉庫。公開倉庫與 Pages 尚未建立，需負責人確認後才啟用。

## 升級前

**KuCoin 和 Gate 已升至 revision 5。舊版驗收紀錄無法啟動實盤。** KuCoin 改用 HF 訂單；內轉使用 V2 inner-transfer（同一帳戶 main 與 trade 之間，只需一般交易權限，不需 Universal Transfer 權限）。Gate 使用共用的查單、費率限制與本金規則。 實盤升級前須重新完成 [三關驗收](docs/REVIEW_CHECKLIST.md)，舊的實盤服務請先維持原版。通過後可沿用原有 `WATCH_ARGS`。服務檔預設仍為 `--dry-run`。保留原本的 `--live --confirm-live`、帳戶與錢包開關才會進入實盤。若要沿用 `--ledger`，單走廊時只接受 `ledger/kucoin-sui-exec.jsonl`。多走廊請省略，由系統逐一分配。舊版的 `--watch` 可以保留。

在與服務相同的工作目錄、帳號和環境下，以下指令只檢查啟動設定和帳本。**保留 `--preflight`**，移除它就會進入實盤監控。

```sh
node scripts/watch.ts --preflight --live --confirm-live --usd 10 --paths 1,2 --proxy direct
```

成功時檢查 `mode=live`、`source`、`limitCents` 和 `remainingCents`。預檢不會連交易所、驗證 API 權限、簽名或派單，也不測試服務鎖。正式啟動請看 `watch_start` 與 `watch_tick` 的 mode、ready 及 `watch_error`。

- 缺少新版實盤驗收紀錄時會顯示 `rollout_required_loop`。預演無須私有金鑰或驗收檔。
- [走廊設定](config/corridors/kucoin-sui.json) 預設本金比例 25%，交易所不留固定 USDT，鏈上保留至少 1 SUI。可用 SUI 低於 2 時，Path 1 將所換 SUI 留在錢包。這些是可調整的起始值。
- 未設定 `ARB_TOTAL_USD_CENTS` 時，各走廊用原始 `--usd` 作為兩路共用的在途上限。若兩所同時啟動，`--usd 10` 代表每所各 10 USDT，兩所合計最高 20 USDT。單次聯合拆單合計仍限 10 USDT。已預留與待對帳的本金都計入。明確設定總本金時按比例分配。空字串、零與格式錯誤均會拒絕啟動。
- 目前只支援 Sui，未提供跨主機鎖。共用同一交易帳戶或錢包的工作只能由單一 supervisor 執行。
- 已停用實驗、完整歷史說明與測試可從 [4840726](https://github.com/abclf5566/dex-arb/tree/4840726cff4722b26f184a32dd2915f948e0c1e4) 查閱。近期狀態見 [roadmap](config/roadmap.json)。
