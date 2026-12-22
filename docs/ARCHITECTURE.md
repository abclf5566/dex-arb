# KuCoin ↔ Sui 系統架構

研究端計算扣除深度、手續費與提幣成本後的價差。執行端重新驗證交易條件，按資金池派單並追蹤結算。

| 責任 | 模組 |
| --- | --- |
| 行情、報價與訊號 | `src/strategies/kucoin-sui-arb/{index,types,tokens,clients,calculator,evaluator,monitor}.ts` |
| 探索、交易與監控 | `src/execution/kucoin-sui/{index,types,discovery,engine,engineHelpers,kucoinPrivateClient,ledger,riskGuard,socks5Https,suiChecks,suiPtbBuilder,suiSimulation,suiSwapAdapter,watch,watchScanner}.ts` |
| 規則與核算 | `src/rules/{ironRules,circuitBreaker,eip55}.ts`、`src/ledger/accounting.ts` |
| 操作入口 | `scripts/{exec-kucoin-sui,scan-kucoin-sui,verify-hard-gates}.ts` |
| 已退役 | `archive/` 僅供封存，禁止匯入 |

## 行情與交易

KuCoin `/api/v3/currencies` 動態更新代幣資料，預設快取 20 分鐘，只保留 SUI 網路充提皆開放的標的。透過 Sui Mainnet GraphQL 核對 canonical `coinType` 與 `decimals`，再比對 KuCoin `/api/v1/market/orderbook` 的 L2 深度與 Aftermath Multi-DEX Aggregator 報價。

- **Path 1** 用 KuCoin USDT 買入代幣，提至 `sui-test-01`，到帳後在 Sui DEX 換成 SUI。
- **Path 2** 用 `sui-test-01` 的 SUI 在 Sui DEX 換入代幣。透過即時簽名的 KuCoin API 查詢並核准入金地址後轉帳。使用 `--atomic-deposit-ptb` 時先查址，將交換與轉帳合併為同一 PTB。到帳後按 KuCoin L2 bid 賣出。

## 雙槽與防線

`watch.ts` 以固定週期觸發 `watchScanner.ts` 並行掃描，預設每輪逾時 30 秒。依可用餘額動態縮放金額，預留在途資金。`engine.ts` 在背景非同步結算，充提約需 83–90 秒，期間 Path 1 的 KuCoin USDT 槽與 Path 2 的 Sui SUI 槽可並行，互不等待。

KuCoin 私有請求走 `socks5h://127.0.0.1:10808`。至少保留 0.5 SUI 支付 gas。簽名前以 `simulateTransaction` 模擬，`verifyEffects()` 逐筆核對全部 `balanceChanges`，資料缺漏或異常即拒絕。卡單觸發 `manual_reconcile_required` 時停止派單並人工對帳。

`readBalance()` 以 Sui Mainnet GraphQL `address.balance(coinType:)` 讀取餘額；失敗時錯誤訊息保留 `balance unavailable` 前綴，並附上 HTTP 狀態碼與 GraphQL 錯誤碼（若有）。`engine.ts` 以 `pending` 區分副作用是否已開始：`order()`、`swap()` 與 Path 1 的 USDT 內轉都在送出寫入請求前才設 `pending = true`。`pending === false` 時的任何失敗都只寫入 `aborted`，不記 `realizedUsd`，也不寫入核算檔；`pending === true` 時的失敗仍寫入 `manual_reconcile_required` 與 `failed` 核算，並阻擋後續交易。日誌禁止記錄任何密鑰或簽名憑證。

## 操作

先預演一輪，確認後才可在實盤設定與超額交易均獲授權時執行第二行。

```sh
npm run exec:kucoin-sui -- --watch --symbols ALL --paths 1,2 --usd 10 --interval-sec 10 --max-ticks 1 --dry-run
npm run exec:kucoin-sui -- --watch --symbols ALL --paths 1,2 --usd 50 --interval-sec 10 --live --confirm-live --confirm-over-limit >> ledger/kucoin-sui-watch.log 2>&1
```

以 Ctrl+C 或向 Node 程序送 SIGTERM 停止，等候程序釋放 `ledger/kucoin-sui-exec.jsonl.watch.lock`。若鎖仍在，先核對 PID 與未結訂單，勿直接刪鎖。用 `tail -n 50 ledger/kucoin-sui-watch.log ledger/kucoin-sui-exec.jsonl` 比對監控事件與交易狀態。

## RM-013 第一階段｜版本與執行環境

- `scripts/exec-kucoin-sui.ts` 比對 `import.meta.url` 與 `process.argv[1]` 的實際路徑（realpath），透過 `/opt/dex-arb/current` 符號連結啟動也會執行 `runCli()`。每次部署或回復都執行 `systemctl enable`，讓服務在 VPS 重開機後自動啟動。
- 版本內的 `config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json` 依序連結至 `/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}`，保留版本內的 `config/chains.json` 與 `config/roadmap.json`。
- 部署與回復前確認三個共享檔及 `shared/ledger` 目錄齊全，`shared/.env` 與 `shared/config/wallets.json` 必須是一般檔案，禁止符號連結，權限須為 `chmod 600`。查詢狀態時即使沒有心跳紀錄也能完成。
- 服務以 `User=ubuntu`、`Group=ubuntu` 執行，300 秒內最多啟動 5 次。`WATCH_ARGS` 預設含 `--dry-run`。實盤參數可在 `/opt/dex-arb/shared/watch.env` 設定 `WATCH_ARGS=...`，或使用 systemd 的 `/etc/systemd/system/dex-arb-watch.service.d/override.conf`。部署不覆寫這兩個檔案。
- 連線前驗證 `VPS_SSH_HOST`，只允許英數字與 `._@-`，首字元不可為 `-`。

`engine.ts` 保留兩條路徑的交易順序與風控。`engineHelpers.ts` 集中處理整數單位、委託上限、內轉入帳、輪詢、快照及記帳。路徑鎖每 10 秒更新，超過 60 秒才可回收；更新與釋放前比對 inode。

本機預設使用 `socks5h://127.0.0.1:10808`，連線失敗不會改走直連。東京 VPS（13.114.119.8）以 `--proxy direct` 或 `KUCOIN_PROXY=direct` 指定 HTTPS 直連，命令列優先。單筆與監控共用此設定。

1. 每份工作副本先執行 `git config core.hooksPath .githooks`。提交與部署均執行 `npm run check`。部署要求已追蹤檔案及暫存區乾淨，指定其他提交時另建暫時工作樹安裝依賴並檢查。
2. 主機預先安裝 Node.js 24、npm 與 systemd，準備 `/opt/dex-arb/shared/{config,ledger,.env}`。部署帳號須能管理服務、讀取日誌及寫入應用程式目錄。預設值為 `VPS_SSH_HOST=lightsail-kucoin-tokyo`、`VPS_APP_ROOT=/opt/dex-arb`、`VPS_SERVICE=dex-arb-watch.service`、`HEARTBEAT_TIMEOUT_SEC=45`。
3. 以 `scripts/deploy-vps.sh [commit-ish] --dry-run` 預覽，移除 `--dry-run` 才傳送 Git 封存檔。暫存目錄執行 `npm ci --omit=dev`，連結共享檔案後移至 `releases/<short-sha>`。既有版本不覆寫。服務檔有異動時更新並重新載入 systemd。同步完成後執行 `systemctl enable` 啟用服務。
4. 原子切換 `current` 後重啟服務。預設帳本 `ledger/kucoin-sui-exec.jsonl` 經連結寫入共享目錄。服務須為 active，且本次 systemd 啟動識別碼的日誌須出現 `watch_tick`。逾時會切回原版本並重啟；首次部署無舊版時停止服務。
5. 用 `scripts/deploy-vps.sh --status` 檢視結果。用 `scripts/deploy-vps.sh --rollback [release-sha]` 切換至既有版本，省略版本時優先使用 `previous`。回復後同樣檢查心跳。

## KuCoin–Sui 依淨利動態調整滑價

verify 不再因委託簿 VWAP 滑價超過 maxSlippageBps 而拒單，仍保留 1000 bps 異常上限。
淨利已扣除 VWAP 滑價。額外預算為 min(300, floor(edge × 0.7)) bps，兩腿平分，餘數歸 DEX，每腿最多 150 bps。
KuCoin IOC 限價以 VWAP 加（買）或減（賣）kucoinExtraBps，再依 tick 向外取整。DEX minOut 使用 dexSlippageBps。
execution_error 記錄 symbol、path、edgeBps、slippageBps、effectiveSlippageBps，最後一項為限價相對最佳價的總偏移。

## RM-013-HF3

KuCoin 查無訂單時回傳空值。Path 2 賣量向下取整至交易單位，成交不足仍須人工對帳。兩條路徑缺少 Sui 充幣地址時自動建立並驗證。執行紀錄與監看日誌保留遮蔽敏感資訊後的錯誤碼與摘要。

## RM-013-HF4

`createSuiAdapter().build()` 以 canonical `coinType` 辨識 SUI，透過 `readBalanceBreakdown()` 一次讀取總額、物件餘額與地址餘額。三欄都必須是十進位整數字串。地址餘額足夠時沿用 `tx.withdrawal`。否則須有正的 `coinBalance`，且總額至少為 `amountRaw + MAX_GAS_MIST`，未達門檻即拒絕建構交易。

SDK 負責合併 gas 付款來源。Aftermath 交換與轉帳都以 `tx.splitCoins(tx.gas, …)` 拆出輸入金額，避免重複引用 gas 物件。交易意圖仍標記 `funding: 'addressBalance'`。實盤鎖涵蓋建構、模擬與簽送，`verifyEffects()` 仍要求持有人 SUI 淨變動等於 `-amountRaw - gas`。

## RM-013-HF5

`swap()` 將交換送出紀錄延後至 `adapter.signAndExecute`。路徑鎖與 gas 檢查通過後，僅在 `!transferredInput` 時，於呼叫 `backend.signAndExecute` 前設定 `pending = true` 並記錄 `sui_swap_submitted`，避免 Path 2 分開轉帳時重複記錄。Path 2 建構或模擬失敗只記 `aborted`，不產生虧損紀錄，也不阻擋後續派單。Path 1 已在 KuCoin 寫入後，或任一路徑開始簽送後，失敗仍記 `manual_reconcile_required`。

`order()` 對新單先驗鎖再設定 `pending`。若同一 `clientOid` 已有訂單，驗鎖前即設為 `true`。Path 1 補足 USDT 差額時，`moveFunds()` 讀取帳戶餘額後，透過回呼先驗鎖再設定 `pending`，隨即執行內轉。錯誤明細 `detail` 先遮蔽敏感資訊，再保留前 480 個字元。

## RM-013-HF6

查單與輪詢共用判定條件，僅接受實際 HTTP 404，或 HTTP 200／400 搭配 `400100` 與完整的查無訂單訊息。先判定再遮蔽、截斷錯誤摘要。輪詢連續第 6 次查無訂單才拋錯，查到訂單即歸零，其他錯誤立即拋出。

兩條路徑在初次查單與每次輪詢時，若回傳 `timeInForce`、`type` 或 `clientOid`，須分別符合 `IOC`、`limit` 與原委託識別碼。新單送單回傳的 ID 或舊單初次查得的 ID 須為非空白字串，才可用於輪詢。歷次回報的 ID、交易對與方向須與該筆委託一致，最終回報須包含這三欄。

Path 1 買單結束時，成交量、成交額與手續費須全為十進位零字串，先前回報過的各欄也須為零字串，才記錄 `aborted`、`ioc_unfilled` 與訂單 ID，略過失敗核算。

原委託量須大於零，舊單須從初次查單或最終回報取得。歷次回報的委託量須以整數單位核對一致，累計成交量不得減少或超過原委託量。即使最終回報才提供原委託量，也須回查先前成交量。Path 2 的原委託量與最終成交量皆須等於本次入帳量按交易單位向下取整後的賣量。

最終成交額與手續費須為非負十進位字串，買單總支出含 USDT 手續費。

沿用提幣紀錄須核實 ID、幣別、完整地址與數量，狀態限 `PENDING`、`PROCESSING`、`WALLET_PROCESSING` 或 `SUCCESS`，若有 `chain` 則須為 `sui`。

新建充幣地址若回傳幣別，須與請求一致。兩條路徑只接受 `walletTxId` 等於交易摘要或摘要加冒號與十進位索引，並逐一核對幣別、地址、狀態及入帳數量。
