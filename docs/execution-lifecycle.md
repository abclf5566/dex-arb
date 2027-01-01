# 交易生命週期

以下未標目錄的檔案在 `src/execution/corridor/`。狀態名裡的 `kucoin_` 是歷史名稱，所有交易所共用；交易所看 `corridorId`。

## 帳本

`ledger/<id>-exec.jsonl` 是唯一真相。只能追加，每個 `tradeId` 以最後一筆為準（`src/core/ledger.ts` 的 `latestStates`）。封鎖、額度、熔斷與看板都讀它。
閉環驗收另寫入 `ledger/closed-loop/<venue>.jsonl`（`src/core/closedLoopCaps.ts`），看板發布時一併合併新帳本與仍存在的舊 `/tmp` 帳本。
看板的 `ledger/.dashboard/` 僅存每條走廊的監控快照和可重建的交易摘要，交易引擎不依賴這些檔案。

實盤 `watch` 在取得走廊鎖後啟用快照，每輪結束比較餘額、掃描狀態、掃描幣數、充提限制及 SUI 參考價。變動時非同步寫入快照，價格以上次變更寫入時的價格為基準，
累積漲跌達 0.5% 更新快照。平時每 60 秒只在本機刷新快照，保留 120 秒時效。交易預算仍採可用餘額，看板的 USDT 合計包含凍結額。掃描已讀到的 USDT、
鏈上 SUI 和 SUI 參考價直接共用。同一轉接器在無在途交易且本輪成功時背景更新交易所 SUI，正常間隔 5 分鐘，失敗至少等 60 秒，單走廊最多一個在途查詢。
交易開始或完成時保留餘額樣本與原始取樣時間，丟棄先前發出的查詢結果，待空閒掃描更新。延後掃描只更新心跳與在途標記。
餘額與價格超過 120 秒、交易所 SUI 超過 600 秒即停止估值。取樣和寫檔失敗僅記 `dashboard_snapshot_unavailable`，不影響交易判斷。

正式帳本與預設閉環帳本在實盤紀錄成功 `fsync` 並關檔後，只在結果為 `settled`、`aborted`、`manual_reconcile_required`、`outcome=gas_only` 或 `failed` 且 `realizedUsd` 為有限數值時建立空的 `ledger/dashboard.pending`。
快照首次寫入及其後充提限制或掃描 `ready` 改變時共用此標記。交易中間狀態、預演、餘額、價格、掃描幣數與心跳不單獨通知。每 5 分鐘補查漏發、自訂與舊版帳本，通知失敗不重試交易。

### 看板交易步驟

進行中的交易顯示「進行中（第 N 步）」，未知狀態顯示「進行中」。`manual_reconcile_required` 顯示「需人工對帳」。

| 步驟 | Path 1 | Path 2 |
| --- | --- | --- |
| 1 | `planned`、`kucoin_transfer_pending`、`kucoin_order_placed`、`kucoin_order_filled`、`kucoin_withdraw_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` | `planned`、`sui_swap_submitted`、`sui_swap_confirmed`、`sui_swap_settled` |
| 2 | `sui_swap_submitted`、`sui_swap_confirmed` | `deposit_transfer_pending`、`deposit_transfer_failed`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` |
| 3 | `deposit_transfer_pending`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` |
| 4 | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` | `kucoin_sui_buy_submitted`、`kucoin_sui_bought`、`kucoin_sui_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` |

## 掃描與派單

- `watchScanner.ts` 搭配 `src/core/dynamicSizing.ts`：依可用上限切 25/50/75/100% 檔位，要求最優價 150 bps 內深度至少為下單額 1.5 倍，
  挑符合 `minEdgeBps` 且 `netUsd` 最高者。
- Path 2 淨利已扣 SUI 買回手續費與 SUI 提幣費。
- 多所模式預設由 `coordinator.ts` 與 `src/core/routing.ts` 比較單所與 Path 2 跨所拆單。每所同時只跑一筆，拆單逐腿執行，任一腿未結算即停止。
- 額度（`liveLimits.ts`）：未設 `ARB_TOTAL_USD_CENTS` 時每條走廊以 `--usd` 為在途上限，否則依 `allocationBps` 分配。單筆不超過 100 USDT；
  超過 20 USDT 不需額外確認。
- 簽名、資產、資金與 SUI 預留鎖都在程序內，同一帳戶或錢包只能有一個程序。

## Path 1：CEX 買入 → 鏈上換回 SUI

```text
planned → [kucoin_transfer_pending] → kucoin_order_placed → kucoin_order_filled
→ kucoin_withdraw_transfer_pending → withdrawal_submitted → withdrawal_confirmed_onchain
→ sui_swap_submitted → sui_swap_confirmed → deposit_transfer_pending → sui_deposit_submitted
→ kucoin_deposit_credited → kucoin_sell_transfer_pending → kucoin_sell_submitted
→ [sell_slice_filled] → settled (return_to_cex)
```

1. 限價 IOC 買入，扣費後提幣到錢包。
2. `unwindExit.ts` 換回 SUI：整筆 → 放寬 DEX 滑點（300–500 bps）重試一次 → 拆 2/4/8 份，最多 12 次。只在報價比進場跌逾 50% 時擋下。
3. 另建一筆單純的 SUI 轉帳到交易所，避免交易所漏認複雜 PTB。建置失敗不寫充值標記。
   模擬與簽名前檢查通過後，先以建好的交易 digest 為 `reference` 寫入 `deposit_transfer_pending`，再簽名送出。
   轉帳成功並驗證交易結果後，才以回傳的 digest 寫入 `sui_deposit_submitted`，接著釋放 SUI 預留。
   只有帶 digest 的待送紀錄且結果不明時，保留本金待對帳，禁止重送。
4. `scripts/watch.ts` 在多所模式、啟用串流派發或交易所設定 `returnSuiToCex` 為 true 時會回充 SUI。閉環驗收一律回充。
   手動執行 `scripts/exec-kucoin-sui.ts` 需加 `--return-sui-to-cex`。
   未回充或 SUI 低於 `refillBelowRaw` 時，換回後直接 `settled (retain_native)`，損益含持有 SUI 的估值。

## Path 2：鏈上換幣 → CEX 賣出 → 買回 SUI

```text
planned → sui_swap_submitted → sui_swap_confirmed → sui_swap_settled → deposit_transfer_pending → sui_deposit_submitted
→ kucoin_deposit_credited → kucoin_sell_transfer_pending → kucoin_sell_submitted → [sell_slice_filled]
→ kucoin_sui_buy_submitted → kucoin_sui_bought → kucoin_sui_transfer_pending
→ withdrawal_submitted → withdrawal_confirmed_onchain → settled (replenish_native)
```

1. 四所一律分兩筆交易（`path2Deposit.ts`）。第一筆只把 SUI 換成目標代幣並送回 `sui-test-01`，交易位元組與 effects 都不得含交易所充幣地址。
   第一筆成功且通過 `verifyEffects` 後，記入 `sui_swap_settled`。
   第二筆只做轉帳：以第一筆 effects 中錢包實際收到的該代幣 `balanceChanges` 數量，透過 `transferObjects` 送到交易所充幣地址。
   送出前模擬並驗證只有一個收款方且為該充幣地址、數量相符、gas 合理；簽名前記錄 `deposit_transfer_pending`、預先算出的 digest 與未簽章交易。
   轉帳確認為 `sui_deposit_submitted` 後釋放 SUI 預留。
   第二筆失敗記入 `deposit_transfer_failed`，不是終態，也不視為已充值。交易所入帳（`walletTxId`／recordId）只比對第二筆 digest。
   結算損益與 `gasPaidMist` 包含兩筆以及先前鏈上失敗轉帳的 gas。
2. 從賣出到提交 SUI 提幣全程持有該帳戶資金鎖。
3. `path2Replenish.ts` 用扣費後所得買回 SUI 並提回錢包。SUI 賣價比進場漲逾 50% 時停止。

## 入帳後市價賣出（兩路共用）

`src/cex/orders.ts` 的 `sellCredited` 與 `src/core/exitPlanner.ts`：剩餘量均價比最佳買價低逾 2% 或深度不足時分批，最多三批。部分或零成交時以新 clientOid 續賣，
總計最多 6 筆。**沒有最低賣價。** 低於最小下單量的餘量視為粉塵。

## 成交與到帳認定

| 環節 | 優先 | 退回 |
| --- | --- | --- |
| CEX 委託 | 以 clientOid／訂單 ID 查到的終態成交 | 無 |
| Path 1 換回 SUI | 該筆 digest 的 receipt `balanceChanges`；`verifyEffects` 拒絕但鏈上成功時仍認列 | 無 digest 或 receipt 時用執行結果與錢包餘額差 |
| Path 2 SUI 提回 | 提幣 `SUCCESS` 後，以 `walletTxId` 查 receipt，要求 `SUCCESS` 且錢包 SUI 入帳達標 | 無 `walletTxId` 時用錢包餘額差，有重疊交易時以預期量為上限 |
| Path 1 代幣提幣 | 仍只用錢包餘額差（`pollReceipt`，至少預期量的 99.9%） | — |
| CEX 充幣 | 充幣紀錄的 `walletTxId` 對上獨立充值轉帳的 digest，地址、幣種相符且 `SUCCESS` | 無 |

`verifyEffects`（`suiChecks.ts`）在模擬與執行後各核對一次。換幣允許官方 Aftermath 收費地址收取最多 100 bps，轉帳不允許。簽名前會再模擬一次。

四所的 Path 1 出場與 Path 2 進場共用以下規則。中轉幣是建構該交易時實際使用的 Aftermath 路由中，除輸入與輸出以外的 canonical coin type；
以該路由各分支的 SUI 金額估算價值。

- 官方 Aftermath 收費地址可收取中轉幣手續費。只要含有中轉幣手續費，所有幣別的手續費合計不得超過 `AFTERMATH_FEE_CAP_BPS`（100 bps）。轉帳不允許付費給該地址。
- sender 自己收到的中轉幣殘塵，合計不得超過交易額 10 bps；超過上限、沒有路由或不屬於該路由的幣會被擋下。其他第三方地址收款、低於 minOut 的輸出仍會被擋下。
- 放行的中轉幣殘塵與手續費寫入 stderr 的 `sui_intermediate_credits` JSON 事件，分為 `simulation` 與 `executed`，包含 `coinType`、`amountRaw`、`estimatedBps`，
  以及可從路由內 USDC 估算時的 `estimatedUsd`。

## 結果對照

結算損益在 `settlement.ts` 計算。
結果由 `src/core/outcome.ts` 的 `outcomeRecord` 轉成帳本欄位，失敗分類在 `failureOutcome.ts`。

| 情況 | `state` / `outcome` | `realizedUsd` 與其他欄位 |
| --- | --- | --- |
| 完成 | `settled` / `settled` | Path 2：回補 SUI − 投入 − gas。Path 1：有重疊或多所時用本筆資金流，否則用前後快照差 |
| 送出任何資金動作前失敗 | `aborted` / `aborted` | 不記 |
| USDT 不足、IOC 未成交 | `aborted`（`insufficient_kucoin_usdt`、`ioc_unfilled`） | 不記 |
| **僅 Path 2**：進場換幣 `FAILURE` 且只有錢包 SUI gas 變動 | `aborted` / `gas_only`（`onchain_tx_failed_gas_only`） | gas 變動，另記 `suiDeltaRaw` |
| Path 2 換幣後、確認充值轉帳前失敗 | `deposit_transfer_failed` | 不記損益；可續跑或對帳，`remainingSize` 記第一筆實得數量 |
| 續賣 6 筆後仍有餘量 | `manual_reconcile_required` / `partial` | 實際所得 − 本金，另記 `netUsdt`、`remainingSize` |
| 其他已送出後的失敗，含 Path 1 換回交易失敗 | `manual_reconcile_required` / `manual` | 不記損益。`knownMovements` 記已知資金流，`remainingSize` 記已知餘量 |
| 對帳工具結案 | `settled` 或 `aborted` / `reconciled` | 依證據算出的損益 |

## 終態與封鎖

終態只由 `src/core/ledger.ts` 的 `isTerminal` 定義，額度、帳本檢查、部署空檔與對帳共用。

| 最新狀態 | 終態 | 影響 |
| --- | --- | --- |
| `settled`、`aborted` | 是 | 釋放本金 |
| `failed` 且有 `realizedUsd` | 是 | 釋放本金，計入連續失敗。引擎不會寫入，只供人工對帳 |
| `manual_reconcile_required`、無損益的 `failed`、重啟後殘留的中間狀態 | 否 | 占用本金。有 `assetId` 與 `corridorId` 時只封鎖該資產（`asset_paused`），否則停整條走廊 |

- 熔斷：當日（UTC+8）虧損達 5 USD 或連續 2 次失敗即停走廊；`--disable-circuit-breaker` 可關閉。
- Path 1 回充 SUI 後，`reconcile` 只在查到已結束且成交量與成交金額均大於零的 SUI-USDT 賣單，
  且交易所剩餘 SUI 未超過粉塵上限時，才可按 `return_to_cex` 結案。損益只計成交後扣費的 USDT 淨流量。
  缺少成交證據或餘額超限時回報 `sell_back_pending`，`estimateUsd` 為 `null`，`--confirm` 也無法寫入。
  Path 1 不支援 `--resume-trade-id`。
- 對帳先用 `scripts/reconcile.ts`（見 [incident-playbook.md](incident-playbook.md)）。工具無法結案時才人工處理：核對委託、充提與鏈上 receipt，
  經授權後以同一 `tradeId` 追加一筆終態與實際 `realizedUsd`，沿用原 `corridorId`、`assetId`、`path`、`symbol`、`usd`。
  手動出清的 `disposition` 可填 `manual_reconcile_liquidated`。每個 `tradeId` 只能有一筆終態，之後不得再追加。不刪帳、不重送。
- 預演只寫 `dryRun: true` 的 `planned`，不影響實盤狀態。

## Path 2 續跑

閉環驗收：
`npm run test:closed-loop -- --venue bitget --mode path2 --path2-symbol AIA --usd <原腿金額> --execute --resume-trade-id <id>`

正式帳本（先停止 watch，續跑會取得所有走廊的 watch 鎖）：
`npm run exec:kucoin-sui -- --venue <venue> --path 2 --resume-trade-id <id> --live --confirm-live`

續跑沿用原 tradeId 與既有 clientOid，不重送第一筆。先查第一筆成功 receipt，再查帳本中所有第二筆 digest：
- 第二筆已成功：驗證轉帳內容後繼續查交易所入帳。
- 確認不存在：重新模擬並送出帳本保存的同一筆未簽章交易，digest 相同，鏈上最多執行一次。之前尚未送出轉帳時，建立新的轉帳。
- 第二筆鏈上確定失敗：計入該筆 gas，建立新的轉帳。
- 查詢失敗、缺少 digest、存在多筆不明轉帳，或儲存的交易已過期而模擬失敗：停止並保留待對帳。
- 升級前的舊版 Path 2 只讀原交易並查交易所入帳，不送出新的充值轉帳。

## Path 1 部分成交低於最低提幣量

下單前以 IOC 限價內的預期成交量扣掉提幣費，若低於最低提幣量則不下單並 aborted，原因 `below_withdraw_after_fee`。已成交但扣費後不足時，
先寫 `kucoin_order_filled`，再用新的 clientOid 在原交易所賣回，結案 `aborted` 並寫入實際損益。
賣不掉的殘餘寫入 `remainingSize` 並發出 `partial_fill_residual_inventory` 警示。

## 分路徑閉環與 Path 2 中間狀態續跑

實盤可單獨執行 `--mode path1` 或 `--mode path2`。單一路徑通過後記入 `ledger/rollout/<corridor>.paths.json`，兩條都通過才寫入既有格式的 `loop` 收據。
`unresolved_loop` 只檢查本次要跑的路徑。

`--resume-trade-id` 可從 `sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed`、`sui_deposit_submitted`、已入帳、已劃轉、賣單已成交、
買單已成交或其後的 `manual_reconcile_required` 續跑。續跑跳過進場 edge，保留賣出與買回滑點保護。已存在的 clientOid 先查單，不重下。

單獨跑 Path 1：`npm run test:closed-loop -- --venue bitget --mode path1 --path1-symbol DEEP --usd <金額> --execute`

## 簽名前逾時重試與服務來源標記

- `--exec-quote-timeout-ms` 設定簽名前每次 Aftermath 執行報價與換幣模擬的逾時，預設 5000 ms，範圍 3000–10000 ms（含端點）。
  直接執行、一般監控、跨所路由、串流派發與 Path 1 手動退出均適用，無須啟用 `--stream-dispatch`。
- 執行報價包含進場規劃、重報價、Path 1 各批退出和建置交易時的補查。換幣的首次模擬與簽名前最後一次模擬各自計時。
  到期即取消底層請求，串流報價的等待時間包含限流器排隊。
- 初次規劃僅在 Aftermath 報價逾時時重抓市場資料並重新驗證。
- Path 1 換幣（含 `ctx.retain()` 餘額查詢與 `exitPath1Unwind`）及 Path 2 進場，凡**簽名前**發生報價、路由、RPC、GraphQL 或交易所暫時性逾時／網路錯誤，
  一律以指數退避自動重試（最多 3 次、總時間上限約 60 秒）。每次重試都會重新報價並重新模擬，全部失敗後才進入 `manual_reconcile_required`。
- Sui GraphQL 餘額查詢（含 `ctx.retain()`）與收據讀取維持 10 秒。一般轉帳、Path 2 拆分轉帳及已簽名交易的充值續跑維持原流程與逾時。
  簽送、等待確認與收據輪詢的時限不變，簽名後逾時絕不自動重送。
- 所有逾時與請求失敗錯誤均標明服務來源或主機，例如 `sui-graphql_timeout`、`sui-graphql_request_failed`、
  `aggregator(aftermath.finance)_timeout`、`aggregator(aftermath.finance)_request_failed`、`<venue>_timeout`、`<venue>_REQUEST_FAILED`。

## R0 延遲觀測

watch 以 `tickId`（走廊 ID 加輪次）串起同一輪的 JSON 事件，時間與耗時均用毫秒。
`latency_quote` 記錄各資產與路徑完成估價的時間，無報價時價差為 null。
多交易所或串流派發另有 `latency_dispatch` 與 `latency_coordinator`，記錄提交與開始比較之間的等待。
`latency_requote` 記錄執行前複核結果、原估價時間與 planned 帳本時間，未寫入時為 null。
`latency_tick` 彙整本輪耗時、逾時與截至輪末已觀測到的 Aftermath、GraphQL 錯誤。
每次排定簽名前重試時，`latency_presign_retry` 記錄 tradeId、path、stage、從 1 起算的 attempt、service、遮罩後的 reason 與退避 waitMs。
重試後成功記一筆 `latency_presign_recovered`，次數或時間用盡、重試後失敗記 `latency_presign_exhausted`。簽送後錯誤不計耗盡。
獨立命令在 watch 輪次外將重試事件連同交易所與走廊資訊寫入 stderr，stdout 只輸出單一 JSON 結果。
報表按事件時間分別統計 presignRetries、presignRecovered、presignExhausted。
`latency_scan_quote_timeout` 按 Aftermath 實際掃描請求記錄 asset、path、service、timeoutMs，共用報價只計一次。
報表列出 scanQuoteTimeouts 總次數與 scanQuoteTimeoutsByVenue 分布。
事件非同步批次輸出，緩衝區滿時丟棄最舊事件並以 `latency_dropped` 回報筆數。

報表依事件時間篩選，含起點、不含終點。省略 `--input` 或使用 `--input -` 可讀取標準輸入，支援 journal 前綴。

```sh
node scripts/latency-report.ts --since 2027-01-01T00:00:00Z --until 2027-01-02T00:00:00Z --input watch.log --json
```

## R1 串流派發與實盤優先限流器（--stream-dispatch）

`--stream-dispatch` 預設關閉，關閉時維持舊版整輪掃描後派發，不經實盤優先限流器。
`--coordinator-wait-ms` 設定跨所等待上限，範圍 300–500 ms，預設 400 ms。

- 啟用後，`watchStream.ts` 在 `scanStream` 完成每個資產的估價時立即提交。`streamCoordinator.ts` 依 asset 分組，只有一家可回報時立即放行。
  同一組內每個 venue／asset／path 只留最新報價，超過 1500 ms 即丟棄。至少兩家交易所的 Path 2 合格才呼叫 `splitTrials`。
- 派發時在同一段同步程式碼內鎖定 asset 並佔用資金，中間沒有 `await`。已開始的交易只綁程序停止 signal，單輪掃描逾時不會中止交易。
- 各走廊共用 `src/core/priorityLimiter.ts`，分 `execution` 與 `scan` 兩級。預設 `maxConcurrency=12`，其中 `executionReserve=3` 不可供掃描使用。
  排隊的實盤請求優先於掃描。準備下單時暫停同資產掃描，以 `AbortController` 取消在途與排隊的掃描，其他掃描的併發上限減半。
  `src/execution/corridor/suiClients.ts` 為實盤與掃描各建獨立的 `SuiGraphQLClient`。
- `scripts/latency-report.ts` 依 `latency_exec_queue`（`waitMs`、`kind`）彙整 `execQueueWaitMs` 的 p50／p90／p99。
  啟用 `--stream-dispatch` 時，四條走廊共用同一個限流器。各所的執行重報價、換幣模擬與簽送、實盤餘額查詢都走 `execution` 級，享有保留名額、優先於掃描，並記錄 `latency_exec_queue`。四所的 Aftermath 請求共用併發上限與 429/5xx 退避機制。
  派發後若缺少目標、已停止、資金池不足或資產暫停，會記錄選中後受阻。複核受阻只記在 `latency_requote`。
  `latency_selected_blocked`（`asset`、`path`、`venue`、`reason`、`tickId`）與複核未通過的事件一併計入 `blockedShare`。
  每輪逾時以 `timedOutShare` 為主指標，依 `latency_tick` 中 `timedOut` 為 true 的比例計算。

### R2 並行路徑評估、Aftermath 共用上限與掃描逾時

R2 隨 `--stream-dispatch` 啟用。關閉時恢復逐條路徑評估、整輪掃描後派發與 10 秒掃描報價逾時，不套用共用限流與退避。

- ③ 同一資產的 Path 1 與 Path 2 以 `Promise.allSettled` 同時評估，單邊失敗不影響另一邊。
  每個資產的充提狀態、市場規格與訂單簿只抓一次，每輪只查一次 SUI 中間價。各路徑仍由 `dynamicSizing.ts` 依序評估金額級距。
- 四所的掃描與執行共用 Aftermath 併發上限（`--aftermath-concurrency`，預設 10，最小 2），沿用 `execution` 保留名額與插隊規則。
  收到 HTTP 429／5xx 時，後續掃描請求依連續錯誤次數指數退避，預設從 250 ms 起算，上限 5000 ms，再加入 jitter（取 50%–100%）。
  `latency_tick` 以 `aftermath429`／`aftermath5xx` 分別計數，每次退避另以 `latency_service_backoff` 記錄狀態碼、連續次數與等待毫秒數。
- 掃描報價預設逾時 3.5 秒（`--scan-quote-timeout-ms`，範圍 3000–4000 ms，預設 3500 ms）。
  Aftermath 將掃描取消與逾時合併為 `AbortSignal`，傳入底層 `fetch` 以中止請求。簽名前的執行報價與換幣模擬由獨立的 `--exec-quote-timeout-ms` 控制，預設 5 秒。

### ④ 兩腿並發暫緩與已知競態紀錄

本輪不做 ④，跨所拆單仍逐腿執行。若改為兩腿同時執行，必須先修正以下兩處的競態風險。
`src/execution/corridor/concurrencyGuards.ts`（約第 7–11 行）的 `acquireAssetLock` 與
`src/execution/corridor/engine.ts`（約第 144 行）的 `reserveSuiCapacity` 未將鎖定資產、讀取餘額與佔用 SUI 納入同一個原子臨界區。
引擎在 `await balance(...)` 後才呼叫 `reserveSuiCapacity`，兩腿並發時可能讀到同一個舊餘額而超額佔用。
