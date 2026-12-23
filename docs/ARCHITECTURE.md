# KuCoin ↔ Sui 系統架構

研究端計算扣除深度、手續費與提幣成本後的價差。執行端重新驗證交易條件，按資金池派單並追蹤結算。

| 責任 | 模組 |
| --- | --- |
| 行情、報價與訊號 | `src/strategies/kucoin-sui-arb/{index,types,tokens,clients,calculator,evaluator,monitor}.ts` |
| 探索、交易與監控 | `src/execution/kucoin-sui/{index,types,discovery,engine,engineHelpers,kucoinOrder,marketPlan,amounts,concurrencyGuards,closedLoopCapability,kucoinPrivateClient,ledger,riskGuard,socks5Https,suiChecks,suiPtbBuilder,suiSimulation,suiSwapAdapter,watch,watchScanner}.ts` |
| 規則與核算 | `src/rules/{ironRules,validation,circuitBreaker,eip55}.ts`、`src/ledger/accounting.ts` |
| 操作入口 | `src/cli/closedLoopTest.ts`、`scripts/{exec-kucoin-sui,scan-kucoin-sui,verify-hard-gates}.ts` |
| 已退役 | `archive/` 僅供封存，禁止匯入 |

## 行情與交易

KuCoin `/api/v3/currencies` 動態更新代幣資料，預設快取 20 分鐘，只保留 SUI 網路充提皆開放的標的。透過 Sui Mainnet GraphQL 核對 canonical `coinType` 與 `decimals`，再比對 KuCoin `/api/v1/market/orderbook` 的 L2 深度與 Aftermath Multi-DEX Aggregator 報價。

- **Path 1** 用 KuCoin USDT 買入代幣，提至 `sui-test-01`，到帳後在 Sui DEX 換成 SUI。非原子模式保留鏈上 SUI。原子模式將 SUI 送回 KuCoin，賣出換回 USDT。
- **Path 2** 用 `sui-test-01` 的 SUI 在 Sui DEX 換入代幣。透過即時簽名的 KuCoin API 查詢並核准入金地址後轉帳。使用 `--atomic-deposit-ptb` 時先查址，將交換與轉帳合併為同一 PTB。到帳後按 KuCoin L2 bid 賣出。

## 雙槽與防線

`watch.ts` 以固定週期觸發 `watchScanner.ts` 並行掃描，預設每輪逾時 30 秒。依可用餘額動態縮放金額，預留在途資金。`engine.ts` 在背景非同步結算，充提約需 83–90 秒，期間 Path 1 的 KuCoin USDT 槽與 Path 2 的 Sui SUI 槽可並行，共用資源的操作依下列 HF7 規則排隊。

KuCoin 私有請求走 `socks5h://127.0.0.1:10808`。至少保留 0.5 SUI 支付 gas。簽名前以 `simulateTransaction` 模擬，`verifyEffects()` 逐筆核對全部 `balanceChanges`，資料缺漏或異常即拒絕。卡單觸發 `manual_reconcile_required` 時停止派單並人工對帳。

`readBalance()` 以 Sui Mainnet GraphQL `address.balance(coinType:)` 讀取餘額；失敗時錯誤訊息保留 `balance unavailable` 前綴，並附上 HTTP 狀態碼與 GraphQL 錯誤碼（若有）。`engine.ts` 以 `pending` 區分副作用是否已開始：`executeIocOrder()`、`swap()` 與 Path 1 的 USDT 內轉都在送出寫入請求前才設 `pending = true`。`pending === false` 時的任何失敗都只寫入 `aborted`，不記 `realizedUsd`，也不寫入核算檔；`pending === true` 時的失敗仍寫入 `manual_reconcile_required` 與 `failed` 核算，並阻擋後續交易。日誌禁止記錄任何密鑰或簽名憑證。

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

`engine.ts` 保留兩條路徑的交易順序與風控。`engineHelpers.ts` 集中處理內轉入帳、輪詢、快照及記帳。路徑鎖每 10 秒更新，超過 60 秒才可回收；更新與釋放前比對 inode。

本機預設使用 `socks5h://127.0.0.1:10808`，連線失敗不會改走直連。東京 VPS（13.114.119.8）以 `--proxy direct` 或 `KUCOIN_PROXY=direct` 指定 HTTPS 直連，命令列優先。單筆與監控共用此設定。

1. 每份工作副本先執行 `git config core.hooksPath .githooks`。提交與部署均執行 `npm run check`。部署要求已追蹤檔案及暫存區乾淨，指定其他提交時另建暫時工作樹安裝依賴並檢查。
2. 主機預先安裝 Node.js 24、npm 與 systemd，準備 `/opt/dex-arb/shared/{config,ledger,.env}`。部署帳號須能管理服務、讀取日誌及寫入應用程式目錄。預設值為 `VPS_SSH_HOST=lightsail-kucoin-tokyo`、`VPS_APP_ROOT=/opt/dex-arb`、`VPS_SERVICE=dex-arb-watch.service`、`HEARTBEAT_TIMEOUT_SEC=45`。
3. 以 `scripts/deploy-vps.sh [commit-ish] --dry-run` 預覽，移除 `--dry-run` 才傳送 Git 封存檔。暫存目錄執行 `npm ci --omit=dev`，連結共享檔案後移至 `releases/<short-sha>`。既有版本不覆寫。服務檔有異動時更新並重新載入 systemd。同步完成後執行 `systemctl enable` 啟用服務。
4. 原子切換 `current` 後重啟服務。預設帳本 `ledger/kucoin-sui-exec.jsonl` 經連結寫入共享目錄。服務須為 active，且本次 systemd 啟動識別碼的日誌須出現 `watch_tick`。逾時會切回原版本並重啟；首次部署無舊版時停止服務。
5. 用 `scripts/deploy-vps.sh --status` 檢視結果。用 `scripts/deploy-vps.sh --rollback [release-sha]` 切換至既有版本，省略版本時優先使用 `previous`。回復後同樣檢查心跳。

## KuCoin–Sui 依淨利動態調整滑價

verify 不再因委託簿 VWAP 滑價超過 maxSlippageBps 而拒單，仍保留 1000 bps 異常上限。
淨利已扣除 VWAP 滑價。額外預算為 min(300, floor(edge × 0.7)) bps，兩腿平分，餘數歸 DEX，每腿最多 150 bps。
KuCoin IOC 限價以 VWAP 加（買）或減（賣）kucoinExtraBps，再依 tick 向外取整。DEX 先按 dexSlippageBps 計算最低輸出，入帳路徑再套用 HF8.1 的數量下限。
execution_error 記錄 symbol、path、edgeBps、slippageBps、effectiveSlippageBps，最後一項為限價相對最佳價的總偏移。

## RM-013-HF3

KuCoin 查無訂單時回傳空值。Path 2 賣量向下取整至交易單位，成交不足仍須人工對帳。兩條路徑缺少 Sui 充幣地址時自動建立並驗證。執行紀錄與監看日誌保留遮蔽敏感資訊後的錯誤碼與摘要。

## RM-013-HF4

`createSuiAdapter().build()` 以 canonical `coinType` 辨識 SUI，透過 `readBalanceBreakdown()` 一次讀取總額、物件餘額與地址餘額。三欄都必須是十進位整數字串。地址餘額足夠時沿用 `tx.withdrawal`。否則須有正的 `coinBalance`，且總額至少為 `amountRaw + MAX_GAS_MIST`，未達門檻即拒絕建構交易。

SDK 負責合併 gas 付款來源。Aftermath 交換與轉帳都以 `tx.splitCoins(tx.gas, …)` 拆出輸入金額，避免重複引用 gas 物件。交易意圖仍標記 `funding: 'addressBalance'`。實盤鎖涵蓋建構、模擬與簽送，`verifyEffects()` 仍要求持有人 SUI 淨變動等於 `-amountRaw - gas`。

## RM-013-HF5

`swap()` 將交換送出紀錄延後至 `adapter.signAndExecute`。路徑鎖與 gas 檢查通過後，僅在 `!transferredInput` 時，於呼叫 `backend.signAndExecute` 前設定 `pending = true` 並記錄 `sui_swap_submitted`，避免 Path 2 分開轉帳時重複記錄。Path 2 建構或模擬失敗只記 `aborted`，不產生虧損紀錄，也不阻擋後續派單。Path 1 已在 KuCoin 寫入後，或任一路徑開始簽送後，失敗仍記 `manual_reconcile_required`。

`executeIocOrder()` 對新單先驗鎖再設定 `pending`。若同一 `clientOid` 已有訂單，驗鎖前即設為 `true`。Path 1 補足 USDT 差額時，`moveFunds()` 讀取帳戶餘額後，透過回呼先驗鎖再設定 `pending`，隨即執行內轉。錯誤明細 `detail` 先遮蔽敏感資訊，再保留前 480 個字元。

## RM-013-HF6

查單與輪詢共用判定條件，僅接受實際 HTTP 404，或 HTTP 200／400 搭配 `400100` 與完整的查無訂單訊息。先判定再遮蔽、截斷錯誤摘要。輪詢連續第 6 次查無訂單才拋錯，查到訂單即歸零，其他錯誤立即拋出。

兩條路徑在初次查單與每次輪詢時，若回傳 `timeInForce`、`type` 或 `clientOid`，須分別符合 `IOC`、`limit` 與原委託識別碼。新單送單回傳的 ID 或舊單初次查得的 ID 須為非空白字串，才可用於輪詢。歷次回報的 ID、交易對與方向須與該筆委託一致，最終回報須包含這三欄。

Path 1 買單結束時，成交量、成交額與手續費須全為十進位零字串，先前回報過的各欄也須為零字串，才記錄 `aborted`、`ioc_unfilled` 與訂單 ID，略過失敗核算。

原委託量須大於零，舊單須從初次查單或最終回報取得。歷次回報的委託量須以整數單位核對一致，累計成交量不得減少或超過原委託量。即使最終回報才提供原委託量，也須回查先前成交量。Path 2 的原委託量與最終成交量皆須等於本次入帳量按交易單位向下取整後的賣量。

最終成交額與手續費須為非負十進位字串，買單總支出含 USDT 手續費。

沿用提幣紀錄須核實 ID、幣別、完整地址與數量，狀態限 `PENDING`、`PROCESSING`、`WALLET_PROCESSING` 或 `SUCCESS`，若有 `chain` 則須為 `sui`。

新建充幣地址若回傳幣別，須與請求一致。兩條路徑只接受 `walletTxId` 等於交易摘要或摘要加冒號與十進位索引，並逐一核對幣別、地址、狀態及入帳數量。

## RM-013-HF7｜雙路徑併發與小額閉環

`concurrencyGuards.ts` 的狀態限於同一 Node 程序。路徑檔案鎖照常運作。不同帳本或程序不共用風控紀錄，測試與正式監控不可同時操作同一錢包。

1. 實盤通過 `verify()` 後，以正規化錢包地址與完整 canonical coinType 取得資產鎖。相同資產回報 `asset_inflight`，不寫入 `planned`。
2. 首次動用資金前，從錢包餘額扣除政策保留額及所有在途預留額。Path 1 預留 0.1 SUI，Path 2 預留輸入量加 0.1 SUI，分開轉帳時再加 0.1 SUI。餘額不足記 `aborted`。結束時釋放預留額與資產鎖。
3. Path 1 從檢查 USDT 差額至確認內轉入帳，與兩路徑的賣單查詢、送出及輪詢共用佇列，避免把賣款當成內轉入帳。`assertCanCommit()` 在內轉、新買單或 Path 2 首次簽送前重讀帳本。即使已內轉，發現待人工對帳仍禁止新買單。
4. Sui 簽名鎖覆蓋建構、模擬、簽送及 `waitForTransaction`。簽送成功後先保存交易摘要，再等候 GraphQL 確認交易可見，時限 15 秒。等待失敗時，`manual_reconcile_required` 的 `reference` 保留該次交換或轉帳的摘要。
5. 核算檔以同目錄唯一暫存檔寫入，權限為 0600，再以 rename 原子替換。寫入失敗時移除本次新增的記憶體紀錄，允許同一筆交易重試。

`npm run test:closed-loop` 啟動 `src/cli/closedLoopTest.ts`。預設預演 CETUS 與 DEEP 各 2 USDT。檢查每筆上限 2.5、合計上限 5 USDT、標的與帳本後，再由 `discoverKucoinSuiTargets` 解析兩端資產。每條路徑使用獨立隨機交易識別碼，透過原執行引擎並行處理並保留各自結果。只有 `--execute` 可要求實盤，原有授權仍須通過。

`closedLoopCapability.ts` 簽發凍結的程序內物件。引擎在首次非同步操作前核對物件身分、交易識別碼、路徑、標的、金額與帳本，隨即將該授權標記為已用。帳本須為絕對路徑，預設為 `/tmp/dex-arb-closed-loop-test.jsonl`。報價前後解析符號連結，拒絕正式帳本目錄。

帳本以 `O_NOFOLLOW` 開啟，拒絕寫入指向其他檔案的符號連結。

監控掃描與 `verify()` 僅取委託簿的 `asks` 和 `bids`。閉環 Path 2 另以授權金額除以 SUI 中間價，核對交換輸入的 MIST 數量。

僅明確指定 `--allow-loss-test` 才略過淨利門檻比較。資產身分、充提、報價、委託簿滑價上限與模擬檢查不變。一般實盤仍禁止覆寫帳本，`guard()` 強制 `minEdgeBps >= 10`。

`src/rules/validation.ts` 提供不讀取磁碟政策的身分、目的地與遮蔽函式，`ironRules.ts` 保留原有匯出與授權邏輯。

## RM-013-HF8｜KuCoin 入帳精度與閉環滑價

Path 1 僅在原子入帳時並行查詢 SUI，Path 2 沿用標的幣資料。鏈上單位仍依註冊表的 `decimals` 換算。

當入帳精度為小於 `decimals` 的非負整數時，令 `unit = 10 ** (decimals - precision)`。實收量須為正數，且等於鏈上全額 `output` 或整數運算的 `output / unit * unit`。其餘精度要求原始單位完全相等。
額外短少、超收、零入帳或格式錯誤皆記 `deposit_amount_mismatch` 並轉人工對帳。Path 1 併發核算採實收 SUI。

僅通過一次性授權且指定 `--allow-loss-test` 的小額閉環，才對 `kucoinExtraBps` 與 `dexSlippageBps` 各套用 `maxSlippageBps` 下限。每腿上限 150 bps，重算總預算上限 300 bps。實際可用的 DEX 滑價仍受 HF8.1 入帳量下限約束。帳本保留實際 `edgeBps`。正式交易下限為零。

## RM-013-HF8.1｜入帳前風控

`clients.ts` 只採用 `/api/v3/currencies/{currency}` 的頂層 `data.precision`，須為非負整數。實測鏈上送出 3.056950444 SUI，KuCoin 入帳 3.05695044 SUI，符合由 9 位向下截斷至 8 位的規則。提幣精度不參與入帳估算或核對。

`watchScanner.ts` 和 `verify()` 共用 `amounts.ts` 的整數運算。兩路徑都要求 `baseIncrement` 為正且能用標的幣的鏈上單位精確表示，否則掃描跳過該標的，執行前驗證回報 `invalid_increment`。

1. 原子 Path 1 要求 SUI 網路開放充幣。掃描每輪只查一次 SUI 資料，執行前重新查詢。按 SUI 預計入帳量取整至可賣量，再計算淨利。非原子 Path 1 留存鏈上 SUI，沿用完整報價及依實際輸入縮放的滑價下限。
2. Path 2 先按標的幣精度估算入帳量，再與 `orderBounds()` 共用 `floorToLot()`，按交易單位向下取整。只以可賣量計算委託簿成交均價與淨利。
3. `planOutput()` 回傳核准入帳量或可賣量 `sellableRaw`，並向上取整至第一個可容納該量的入帳單位，得到 `requiredOutputRaw`。若無截斷，入帳單位為 1。預計入帳為零、賣量不足一個交易單位，或此下限低於收款幣種 Sui 網路的 `depositMinSize`，都在動用資金前拒絕。最低入金額向上換算至鏈上單位，缺漏或 `null` 時略過，格式無效時拒絕。
4. `swapMinOut()` 取滑價下限與 `ceil(requiredOutputRaw × input / plan.amount)` 的較大值。Path 1 以鏈上到帳增量與實際買入量的較小值作為輸入。IOC 按限價計算委託量，即使全數成交也可能少於報價輸入。若實際輸入高於預估淨量，下限也按比例提高。Path 2 使用完整報價輸入，保留原下限。僅 `allowNegativeEdge === true` 可套用閉環滑價預算下限，數量檢查一律保留。
5. `verifyEffects()` 在模擬及成交後核對最低輸出。非原子 Path 2 在分開轉帳前再檢查一次。若成交輸出不足，資產留在錢包，記錄 `manual_reconcile_required`、`swap_output_below_minimum` 與交換摘要。到帳核對通過後才將去除多餘小數零的實收量從 main 內轉至 trade，並按交易單位向下取整賣出。

## RM-013-HF13｜市價平倉與閃崩保護

unwindSlippage.ts 提供 guardMarketSell() 與 guardMarketBuy()，分別檢查即時買盤與 SUI-USDT 賣盤的深度成交均價是否落在 unwindSlippageBps 範圍內。engine.ts 的 sellDeposit() 在檢查後呼叫 kucoinMarketOrder.ts 的 executeMarketOrder()，送出單筆市價賣單，並以 marketSellProceeds() 核對全額成交與 USDT 手續費。unwindSellLimit() 已刪除。

## RM-013-HF14｜Path 2 的 SUI → SUI 閉環

suiReplenishPlan.ts 的 fetchSuiReplenishMarket() 讀取 KuCoin SUI 提幣設定與 SUI-USDT 賣盤，estimateReplenish() 計算回補後的淨利。marketPlan.ts 在 Path 2 以該淨利取代原本的 USDT 淨利，缺少回補市場資料時丟出 sui_replenish_unavailable。path2Replenish.ts 的 submitSuiReplenishment() 執行 SUI-USDT 市價買回、trade → main 內轉與 SUI 提幣，並在輪詢前記錄 withdrawalId；confirmSuiReturn() 確認提幣成功與鏈上增量。engine.ts 從標的幣賣出到 SUI 提幣送出都持有 serializeKucoinFundsMutation，避免 Path 1 動用中間的 USDT；settle() 在 Path 2 以鏈上實收 SUI 差額計算損益。

## RM-013-HF12｜提幣到帳後的平倉滑價

unwindSlippage.ts 提供 unwindSlippageBps()、unwindFloor()、unwindSwap() 與 unwindSellLimit()。riskGuard.guard() 驗證可選的 unwindSlippageBps（預設與上限皆為 200）。engine.ts 的 swap() 在 Path 1 呼叫 unwindSwap()，取得即時 Aftermath 路由並計算放寬後的 minOutRaw；Path 2 的交換不變。sellDeposit() 在可賣量與最低委託金額檢查之後，以 unwindSellLimit() 依即時買盤決定 IOC 賣出限價。進場門檻與 swapMinOut() 本身未修改。

## RM-013-HF11｜KuCoin 限流處理

`kucoinRateLimit.ts` 提供 `isKucoinRateLimitError()`、退避時間計算與唯讀請求重試。`kucoinPrivateClient.ts` 只對 `GET` 重試 429；`POST` 寫入維持 fail-closed。`engineHelpers.ts` 的 `pollUntil()` 捕捉 429 並在期限內退避續輪詢，`credit()`、提幣與訂單輪詢因此不會因單次 429 進入 `manual_reconcile_required`。`watchScanner.ts` 限制 KuCoin 同時請求數；`watch.ts` 在交易執行中且無可派單路徑時延後掃描。

## RM-013-HF10.1｜`verifyEffects()` 的輸入核對

`suiChecks.ts` 計算 `spentIn = -(owner 的 coinIn 變化 + 輸入為 SUI 時的 gas)`。`kind === 'transfer'` 仍要求 `spentIn === amountRaw`。`kind === 'swap'` 允許 `0 < spentIn <= amountRaw`，以接受 DeepBook 路由退回的未用輸入零頭；超出輸入或沒有投入仍丟出 `invalid effects`。最小輸出檢查不變。兩路徑重疊時，Path 2 以計畫輸入量估算 SUI 支出，退回零頭不會被扣回，估算偏保守。

## RM-013-HF10｜最小輸出與交易單位邊界

`planOutput()` 另外回傳最低可賣輸出 `minimumOutputRaw`。`planMarketQuote()` 在 `allowNegativeEdge === true` 時，將 `requiredOutputRaw` 降為該最低可賣輸出，因此 `swapMinOut()` 保留完整 `dexSlippageBps`。正式模式從報價可賣量逐級減去一個交易單位，只有每一級的淨利基點仍達門檻且金額足夠時才採用較低邊界；超過 4096 個交易單位時維持原邊界。

## RM-013-HF9｜原子 Path 1 的 USDT 結算

`atomicDepositPtb === true` 時，Path 1 先查驗 KuCoin 的 SUI 入金地址，再用 USDT 買入標的並提至 Sui。交換標的和把 SUI 轉至入金地址共用一筆 PTB。KuCoin 入帳、內轉與賣出各自需要確認。

- `src/execution/kucoin-sui/marketPlan.ts` 供 `watchScanner.ts` 和 `riskGuard.ts` 共用。按入帳精度截斷，再依 `baseIncrement` 向下取整。用可賣量逐檔吃 SUI-USDT 買盤，從預計賣款扣除 taker 費與 gas，計算相同的淨利基點。賣量須達 `baseMinSize` 且至少一個交易單位，按賣單限價計算的金額須達 `minFunds` 和 `quoteMinSize`。低於 `minEdgeBps` 的報價可供觀察，正式交易禁止派單。
- `engine.ts` 核對摘要、地址、幣別和實收量後再檢查賣量與金額。例如鏈上送出 3.056950444 SUI，入帳 3.05695044 SUI，交易單位 0.1 SUI，僅將 3 SUI 從 main 轉至 trade，剩餘 0.05695044 SUI 留在 main。
- `src/execution/kucoin-sui/kucoinOrder.ts` 共用 IOC 查單、送單、輪詢與成交核對。買賣分用 `-buy`、`-sell` 委託識別碼。兩路徑的賣單從查單至輪詢完成都經過 `serializeUsdtTradeMutation`，與 Path 1 的 USDT 補款共用佇列。內轉失敗、賣單未全額成交、賣出費用幣別非 USDT 或查單重試耗盡都記為 `manual_reconcile_required`。
- 單獨結算採用 USDT、鏈上 SUI 與 KuCoin SUI 的前後餘額差。兩路徑重疊時，Path 1 用實際賣款減 USDT 賣出費與買入總支出，再以 SUI 中間價折算入帳零頭與鏈上 gas 的淨差額，避免混入 Path 2 的賣款。
