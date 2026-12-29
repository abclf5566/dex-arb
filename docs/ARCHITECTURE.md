# 走廊與共用引擎

```text
config/corridors/*.json
  └─ scripts/watch.ts → supervise → 每條走廊一個 watch loop
       ├─ CEX registry → 盤口、規格、帳戶、委託、充提、劃轉
       ├─ DEX registry → 資產識別、餘額、報價、原子建構與確認
       └─ lifecycle → 重查額度 → planned → 執行 → settled / aborted / manual_reconcile_required
```

`src/core` 是所有 Bot 的共用邊界。`ports.ts` 定義合約，`engine.ts` 負責交易生命週期，`ledger.ts` 負責追加事件與風控統計，`dynamicSlippage.ts` 分配滑點，`concurrency.ts` 管理互斥和預留。`corridors.ts` 管配置、金額與隔離。`rollout.ts` 管三關。執行層直接匯入共用帳本、盤口和滑點模組。內部估價使用 `cexLimitPrice`、`cexExtraBps` 和 `effectiveSlippageBps`。Path 2 每個候選量只模擬一次賣出與回購，掃描與執行各自讀取新盤口。

目前有 KuCoin、Gate、Bybit（第 1 關 Adapter 就緒，採 `FUND`↔`UNIFIED` 雙帳戶模型，`--venue=all` 缺金鑰時優雅降級僅跑 KuCoin+Gate）三個交易所及 Sui 鏈。`src/execution/kucoin-sui` 仍含現有雙向交易的特有步驟、Sui PTB、提幣與入帳驗證。`src/strategies/kucoin-sui-arb` 使用 KuCoin 公開深度和 Aftermath 路由。此版沒有改成 WebSocket 或全鏈池掃描。新鏈需實作自己的最終性、gas 和原子交易，並將目前仍綁 Sui 的探索、估價與結算能力抽成共用介面，才能與既有交易所組合。

Sui 掃描與執行共用 `src/execution/sui/tokenRegistry.ts` 的六種固定代幣。只有明列的合約能通過這份清單，動態發現的走廊代幣仍另行驗證。SUI 和 USDC 本位的 PTB 外掛各自指定狀態、基礎資產和目標，透過 `src/strategies/suiPtb.ts` 共用建構邏輯。雙向 CEX 路徑的報價與計算集中在 `kucoin-sui-arb/calculator.ts`。

## 擴充步驟

1. **先檢查已註冊的兩端。** 兩端都相容時新增一份走廊 JSON，並在 `src/core/closedLoopCaps.ts` 明訂驗收額度、順序和獨立帳本。檔名與 `id` 相同，ID 必須穩定且唯一。參考 [現行設定](../config/corridors/kucoin-sui.json)。同一交易所帳戶和鏈上錢包組合禁止重複。配置只放非機密資料。
2. **新增交易所。** 在 `src/cex/` 實作繼承 `ExchangePort` 的 `SpotExchange`，在 `src/cex/registry.ts` 宣告 CCXT ID、代理、認證方式、回應驗證、查單證據、建址要求與費率來源。在 `src/adapters/index.ts` 的 `Record<Venue, Adapter>` 一次註冊 `create` 與 `discover`。型別檢查會攔截漏接，`tests/venue-contract.test.ts` 檢查共用入口、帳本隔離與看板遮罩。統一主帳戶和交易帳戶語意，提供深度、精度、委託、按客戶端 ID 查單、查成交、內轉、提幣、充提歷史和自動建址。用最小單位整數向下取數量，買入限價向下、賣出限價向上，市價買按報價幣步進。缺規格即拒絕。保留 HTTP 狀態和原始業務碼，僅對已確認的查無訂單回應回傳空值。限流只重試冪等讀取。
3. **新增鏈。** 實作 `DexPort`，核對合約、精度、池、餘額、收款人、鏈上最低輸出和實際異動。以鏈和錢包為簽名鎖鍵，不能只鎖簽名動作。註冊到 `src/adapters/index.ts` 的對應 Map。新能力在共用合約上擴充，禁止把既有交易所名稱寫入共用核心。
4. **新增策略。** 依 [策略契約](../src/strategies/README.md) 建立外掛。所有 Bot 共讀 `corridors` 與 `ledgerFor`。Researcher 產生候選，Coordinator 檢查核准，Executor 才能透過 lifecycle 執行。這三個入口仍是角色骨架，實際監控由 watch 負責。
5. **測試與驗收。** 參照 [隔離測試](../tests/corridors.test.ts)，覆蓋精度邊界、未知訂單、建址失敗、鎖遺失、低水位、兩路搶額度、重啟對帳與三關拒絕條件。在轉接層加入真端點驗收，依 [上線清單](REVIEW_CHECKLIST.md) 完成。勿複製整個雙向引擎。

## CEX 接線與升級

公開與私有端點均透過 CCXT 4.5.98。共用設定在 `src/cex/ccxtFactory.ts`，私有客戶端按交易所與連線設定重用。三所透過 `unified.ts` 讀取盤口。KuCoin 和 Gate 共用 fetchTradingFee、createOrder，Gate 查單使用 fetchOrder。Bybit 使用 CCXT 原生 v5 方法保留 marketUnit、FUND／UNIFIED 帳戶和 retCode。以交易對 ID 和本次訂單規格註冊現貨市場，避免另拉全市場或探測帳戶模式。同所同交易對的規格設定與送單依序執行，避免非同步格式化時套到其他委託的步進。送單前比對 CCXT 格式化結果與整數取整金額，精度改變就拒絕。費率與查單仍驗證 info 原始欄位。KuCoin HF 查單須區分明確空值與省略欄位。帳戶、V2 內轉、地址、充提與網路狀態等使用 [CCXT 交易所原生方法](https://github.com/ccxt/ccxt/wiki/manual#implicit-api-methods)，保留金額字串、原始委託 ID 與充提網路欄位。單一 KuCoin 交易對規格透過 CCXT 的 request 讀取。Aftermath 與 Sui GraphQL 保留鏈上介面。充提複查、精度取整、白名單、滑點、鎖及帳本仍由本專案負責。

KuCoin revision 5 使用 [HF 下單](https://www.kucoin.com/docs-new/rest/spot-trading/orders/add-order)、[按 clientOid 查單](https://www.kucoin.com/docs-new/rest/spot-trading/orders/get-order-by-clientoid)。內轉使用 V2 POST /api/v2/accounts/inner-transfer，請求帶 clientOid、currency、from、to、amount（from/to 為小寫 main/trade），回應 data.orderId；不使用需要 Universal Transfer 權限的 V3 universal-transfer。查單會帶入交易對，將 active 對應到引擎的 isActive。只有 HF 查單回 HTTP 200 且 `data` 明確為 `null`，或符合舊版查無訂單業務碼與訊息的回應，才能視為不存在。一般 404、省略 `data` 的成功回應和缺失狀態全部拒絕。讀取限流可退避，寫入不自動重試。私有連線沿用 direct 或本機 SOCKS5 的遠端 DNS。新版驗收紀錄須綁定同一轉接器版本、金鑰及錢包，不能沿用舊版免驗收啟動模式。

`src/cex/baseExchange.ts` 提供共用行情型別、精度快照與查單輪詢。Gate 與 Bybit 透過 `src/adapters/sui.ts` 共用 Sui 地址輪詢及提幣目的地驗證，並共用 `contextualOrders` 保存查單上下文。所有委託經 `orders.ts` 共用查單、記帳、送單、輪詢和成交核對，精度由 `precision.ts` 統一處理。舊帳本的事件名稱為相容性保留，走廊 ID 才是場地識別。Sui 的回補與入帳核對留在執行層。

`ccxtFactory.ts` 依交易所、公開或私有權限、代理方式重用 CCXT 實例。公開請求不帶金鑰，私有請求使用該交易所的環境變數。金鑰不符時拒絕重用舊連線。CLI、watch、實盤執行、契約驗收及小額閉環均使用 `proxyFor`。測試傳輸獨立於生產快取。

`errors.ts` 按單次回應判斷 HTTP 狀態和原始業務碼。KuCoin HF 查單在 HTTP 200 回 `{"code":"200000","data":null}` 時視為無單：按 clientOid 查單回傳空值並記錄該狀態與業務碼，按訂單 ID 查單拋出查無訂單錯誤；`data` 省略或為其他空值不算無單，帳戶、下單、地址等非查單呼叫仍拒絕。舊版 KuCoin 需 400100 且訊息明確指向無單，Gate 需 ORDER_NOT_FOUND（按數字訂單 ID 查單）或 CLIENT_ID_NOT_FOUND（按 `t-` 客製訂單 ID 查單），且 HTTP 狀態必須是 200、400 或 404。Gate 契約驗收同樣接受這兩個查無回碼。Gate 首次讀取新幣種充幣地址時會非同步產生地址，回傳 SUI 項目 `obtain_failed` 為 1 且地址為空；此時最多讀取五次，每次間隔 1500 毫秒，仍未取得或地址為空即拒絕。幣種不符、缺少無 payment_id 的 SUI 項目時立即拒絕，不重讀。KuCoin 契約驗收接受 HTTP 200 的 `200000` 或舊版 `400100` 查無回碼。一般 404 不視為無單。已提交委託查無結果時最多再查五次，仍未確認則進入對帳。限流由 `rateLimiter.ts` 統一處理，僅冪等讀取重試，使用 1、2、4、8 秒退避加隨機延遲，並採計秒數型 Retry-After，最多 30 秒。CCXT 內部自動重試關閉，避免重複重試。新增交易所時須補上專屬業務碼和授權驗收測試。

未宣告總本金時使用 `source=watch_usd`，金額最多小數兩位。每條走廊獨立計額，單次拆單另有總額限制。watch 保留最初的 `--usd`，每次派單按可用金額縮小，執行時以原上限重讀帳本。單筆 CLI 以該次 `--usd` 為上限。小額閉環使用獨立帳本。各走廊上限由 `src/core/closedLoopCaps.ts` 單一來源提供，CLI 檢查、實盤閉環檢查與閉環證據核對共用。KuCoin 兩腿共用上限，每腿最多 2.5 USDT、合計最多 5 USDT；Gate 逐腿驗收，每腿最多 5 USDT；Bybit 兩腿並行，每腿最多 6 USDT、`mode both` 合計最多 12 USDT（Bybit 現貨 Sui 交易對最小下單額為 5 USDT）。`source=allocation` 使用已配置的總本金及走廊比例。

## 跨所路由

`--venue=all` 讓所有可用走廊共用 `coordinator.ts`。每輪最多等待其他交易所 2 秒，未收到對方資料時獨立評估。比較結果只對本輪到齊的資料有效。每次選一個方案，使用中的場地和同合約會被鎖住。單所等待入帳時另一所仍可掃其他資產。兩腿都要單獨通過利差、額度及流動性檢查。

`src/core/routing.ts` 以每腿預估淨利加總再除以總本金計算整體收益率。單所與拆單共用 `ladder`，100 USDT 已有合格報價時直接沿用。300 USDT 淨利非正或低於前檔即停止。相同走廊和金額的估價只在本輪重用，第二腿衝擊修正及執行前的報價獨立計算。路徑 B 先按 Sui coinType 及 decimals 分組，再配對不同交易所，測試 25/75、50/50、75/25 和兩種順序。每腿各計 gas、成交深度、提幣費和精度。第二次 swap 使用獨立報價與合計輸入報價減第一腿輸出兩者較小值，屬於價格衝擊估算，無法精確預測池狀態。兩筆交易不具跨所原子性。首筆必須完成，下一筆重新驗證市場、網路和餘額。單腿失敗即結束本次方案，已完成的交易不會撤銷。

交易精度短期快取，充提狀態每輪重讀。暫停的幣仍參與網路狀態檢查。代幣充提兩向都要開放，A 回充另查 SUI 入金，B 另查 SUI 出金。新買單、鏈上簽送和提幣前再查。若已成交才停提，須人工對帳。重新開放只恢復候選，不會自動重送未決交易。

Gate revision 5 透過 `src/cex/gateApi.ts` 呼叫 CCXT 的公開與私有方法。共用 `precision.ts` 做整數量化。Gate spot 使用單帳戶核對可用額，不送 KuCoin 式內轉。帳本保留歷史狀態名稱，交易所由 corridorId 判定。Gate 的客製訂單 ID 只能查待成交委託，已送單後必須使用 Gate 訂單 ID 輪詢，未知結果禁止重送。參考 [Gate 現貨](https://www.gate.com/docs/developers/apiv4/en/spot/)、[錢包](https://www.gate.com/docs/developers/apiv4/en/wallet/) 與 [CCXT 手冊](https://github.com/ccxt/ccxt/wiki/manual)。

## 兩條路徑

- Path 1 用所選交易所的 USDT 限價 IOC 買入，實際成交量扣費後內轉提幣，到帳後刷新報價換回 SUI。若啟用 atomic 且水位足夠，先把 SUI 換回機器人錢包，再另送一筆只含拆分與轉帳的乾淨 SUI 轉帳到交易所 SUI 充幣地址，以第二筆 digest 匹配到帳，再內轉賣出。拆成兩筆是為了避免 KuCoin、Gate 等交易所的入帳索引漏掃 STEAMM/Suilend 等複雜 DEX PTB。換回成功後先記錄 `sui_swap_confirmed`，送出轉帳前記錄 `sui_deposit_submitted`；轉帳失敗或中斷一律進入人工對帳，不會沿用換回的 digest，也不會重送。回充路徑預留兩筆交易的 gas，並在 SUI 回充轉帳確認後立即釋放 `reservedSui`。低水位時以錢包為收款人，不再賣出，損益含持有 SUI 的估值，不能當成已收回的 USDT；小額閉環驗收（`deps.closedLoop`）跳過 `retain_native`，強制走完 `return_to_cex` 以供 `verifyLoop` 核對。
- Path 2 在鏈上把 SUI 換成代幣並於最後一筆鏈上轉帳確認後立即釋放 `reservedSui`（避免在 CEX 輪詢期間與並行 Path 1 雙重扣減 SUI 水位，未上鏈前仍持有預留並由 `finally` 冪等清理），充到主帳戶，內轉後賣出。賣單、買回 SUI、劃轉與提交提幣連續持有帳戶資金鎖。交易所回報成功後，優先以提幣紀錄 `walletTxId`（Bybit `txID`、Gate `txid`、KuCoin `walletTxId`，自動剝離 `:index`）透過 Sui GraphQL `readTxReceipt` 驗證 `status === 'SUCCESS'` 與 `owner` 的 canonical SUI `balanceChanges >= minExpected`（免疫並行 Path 1 回充或另一筆 Path 2 扣款造成的餘額負差）；僅在查無 `walletTxId` 或未注入 `readTx` 時退回錢包增量（重疊期間以預期回補量為可認列上限）。實際收益以淨回補 SUI 扣除投入和 gas 計算。
- 兩路各有一個 slot。同一輪合併共用的 SUI 市場請求。單一代幣盤口失敗只跳過該幣。派單前重取市場資料和實際數量，並驗證深度、成本和最低輸出。

### 入帳後的市價賣出

兩條路徑由 `prepareSale` 核對本次入帳、數量步進及交易所最低下單要求。`src/cex/orders.ts` 先用 clientOid 查單，已有委託時直接核對成交。只有確認查無委託才重讀該所買盤。有效買盤的價格和數量都必須是有限正數。核心 exitPlanner.ts 與掃描共用 orderbook.ts 的逐檔成交模擬。以最新最高買價為基準，剩餘量 VWAP 低逾 2% 或可見深度不足時分批。每批優先使用最佳買價下方 2% 內可見量，至少按剩餘批數均分並向下取整。調整批量讓本批與尾批符合步進、最小數量及估算最低金額。無法分兩筆或已是第三筆時，有有效買盤就送出全餘量，不設價格下限。

批次沿用整筆資金鎖。以 sell、sell2、sell3 產生獨立 clientOid，每筆送單前記錄數量。每批全成才寫入 sell_slice_filled，保存已售量、扣費後 USDT、剩餘量，再重新讀盤。單筆完成沿用原帳本流程。Path 2 使用整數累加扣費後收入，只回購一次。進場保留限價 IOC，Gate 市價單帶交易所需要的 ioc 有效期，沒有掛限價賣單。

無有效買盤時不送單。回應不明或讀取失敗一律停下對帳。部分成交或零成交的市價賣出保留實際成交量、成交額與手續費，剩餘可賣量以新的確定性 clientOid 續賣，原委託不重送；每批全成才推進批次，總委託數上限 `MAX_SELL_ORDERS`（6）。剩餘量低於步進、最小數量或最低金額時視為粉塵並停止。達到上限仍有可賣餘量時拋出 `SellIncompleteError`，進入 `manual_reconcile_required`，帳本記錄實際 `netUsdt`、`remainingSize`，`realizedUsd` 為實際所得減本金，不再記 `-usd`。Path 2 未確認賣出全額前不得啟動回購。Path 1 鏈上換回 SUI 的 `unwindSlippageBps` 預設與上限為 5000 bps，只防空池或相對進場報價跌逾 50%，`minOutRaw` 仍相對最新報價保留 DEX 滑點緩衝；每次呼叫在 stderr 記錄 `unwind_swap_quote`。Path 2 買回 SUI 使用獨立的 `PATH2_SUI_BUYBACK_SPIKE_CAP_BPS`（5000 bps），只防空盤或賣價漲逾 50%，不受 `unwindSlippageBps` 設定影響。

Path 2 的 `evaluatePath2` 從賣出所得扣除回程買回 SUI 的 SUI-USDT taker 費與該所即時 SUI 提幣費，`netProfitBpsRaw`、`triggered` 與紙上結算都使用扣費後數值；紙上監控每輪讀取 SUI 提幣費與 SUI-USDT taker 費，`marketPlan.ts` 把回補市場的即時費率傳入。執行 edge 仍由 `estimateReplenishEdge` 以回補後 SUI 計算，不重複扣費。Path 1 到帳後的鏈上出場在 `src/execution/kucoin-sui/unwindExit.ts`：整筆換回、一次放寬滑點的新報價重試、再按 2/4/8 份拆批，最多 12 次嘗試，累計 SUI 輸出與 gas 後只做一次 SUI 回充轉帳。`src/execution/kucoin-sui/suiChecks.ts` 的 `verifyEffects` 允許 `swap` 交易將 `coinIn` 或 `coinOut` 的 Aftermath 費用／粉塵（不逾各自基準 `AFTERMATH_FEE_CAP_BPS`，預設 100 bps，可由 `verifyEffects` 第三參數覆寫）入帳至 `aftermathFeeReceiver`（`transfer` 一律禁止），並於失敗時輸出具體 `invalid effects: <reason>` 診斷碼。引擎在簽名 wrapper 完成 gas、充提與鎖檢查後、標記 pending 前，對同一份 bytes 再模擬一次；模擬不成功即以 `simulation_failed_before_sign` 中止，不簽名。`unwindExit.ts` 以執行 digest 讀取該筆交易 receipt，用錢包 canonical coinType 的 `balanceChanges` 計算 `soldRaw` 與 `suiReceivedRaw`；鏈上成功但 `verifyEffects` 拒絕時，同樣以 `onSubmitted` 記錄的 digest 認列成交。所有已認列成交都有 receipt 時，剩餘量以 `input - soldRaw` 計算，不看共用錢包餘額；沒有 digest 或 receipt 時才退回錢包餘額差。執行失敗且已有 digest 時，若 receipt 為 `FAILURE` 且 balanceChanges 只有錢包 SUI，記為 `aborted`，`realizedUsd` 為該 SUI gas 變動乘以 SUI 中價。

## 失敗與本金

| 事件 | 行為 |
| --- | --- |
| `asset_paused` | 依走廊和合約 ID 排除該資產的兩個方向，繼續排名。新 tick 讀取帳本，已對帳即恢復。 |
| `manual_reconcile_required` | 可能已扣款或送出，保留本金。核對委託、成交、提幣 ID、鏈上 digest、入帳及雙端餘額，經授權後以同交易 ID 追加最終狀態和實際損益。不得刪帳、重送或把暫估損失當成結算。 |
| `corridor_paused` | 無法定位的舊帳、帳本損壞、遺失鎖或熔斷，只停該走廊。其餘 watcher 繼續。全部停止且無正常完成者才回傳 2。 |
| `low_inventory` | 檢查交易所可用 USDT 和扣除並發預留的 SUI。Path 1 在報價前和提幣到帳再檢查留底。Path 2 扣除 gas 緩衝及錢包設定和走廊保留量中較高者。 |
| `corridor_cap_exceeded` | 有總本金時，美分上限等於總本金乘 allocationBps 除以 10000 向下取整。雙路共用一桶，預留和待對帳皆占用。只在短鎖內重讀帳本與記錄 planned。 |

每條走廊使用 `ledger/<id>-exec.jsonl` 和相鄰的會計檔，舊 KuCoin 檔名不變。監控鎖、路徑鎖和預算鎖落在檔案系統。簽名、資產、資金與原生幣預留在程序內共享，禁止多程序對同一帳戶同時操作。歷史紀錄為單走廊追加檔，沒有跨主機分散式協調。生產資金仍以歷史事件、交易所與鏈上回執共同對帳。


## 費率來源與有效期

新增交易所在轉接器實作 `FeeSource` 並透過 `registry.ts` 註冊，禁止在 `feeReader.ts` 寫所別分支。`scripts/gate-fee-watch.ts` 僅保留指定幣種的限次快照預演。全市場探索由 `scripts/watch.ts` 使用轉接器註冊表處理。

`feeManager.ts` 統一固定費檢核、現貨費率與快取。預演明確使用 `--dry-run` 且有專用憑證時，`feeReader.ts` 的 Worker 只接收費率與幣種網路查詢。只傳入對應憑證及代理設定，掃描端只取標準化結果。Worker 屬同程序，並非獨立的安全邊界。實盤執行建立新的轉接器直接讀取帳戶費率，不使用預演快取。每個交易對使用普通 taker 費率，不預先扣除優惠。

- Gate 使用 [Wallet](https://www.gate.com/docs/developers/apiv4/en/wallet/) 的 /wallet/fee 及 /wallet/withdraw_status。預演將提幣費清單共用五分鐘，逐幣核對 SUI。多鏈不借用其他鏈或幣種預設費率。
- KuCoin 走 [trade-fees](https://www.kucoin.com/docs-new/rest/account-info/trade-fee/get-actual-fee-spot-margin/)，提幣使用 [公開幣種資料](https://www.kucoin.com/docs-new/rest/spot-trading/market-data/get-currency)。withdrawFeeRate 必須明確為零才使用 withdrawalMinFee。
- Bybit 明確指定 `--dry-run` 或使用閉環預演時，透過 `BYBIT_FEE_KEY` 和 `BYBIT_FEE_SECRET` 查費率、幣種與充提狀態。`--venue=all` 缺少所需憑證時記錄 `corridor_skipped`，不借用實盤金鑰。
- 預演帳戶交易費按交易所及交易對快取三十分鐘。市場資料最多快取三十秒。充提開關每輪查詢，成交簿、DEX 報價與執行前複核不共用長期快取。刷新失敗不沿用過期費率。

## 動態多檔下單與盤口深度安全倍數（全走廊共用）

`src/core/dynamicSizing.ts` 為 `kucoin-sui`、`gate-sui`、`bybit-sui` 共用的純模組，由 `src/execution/kucoin-sui/watchScanner.ts` 統一呼叫：

1. **候選檔位**：依各走廊可用上限切出 `25% / 50% / 75% / 100%`（過濾低於交易所 `minFunds`、最低提幣量與最小下單門檻的檔位）。
2. **深度安全倍數前置篩選（0 額外 API）**：計算盤口最優價起算 `depthBandBps`（預設 `150 bps`）內的可成交美元深度（Path 1 看賣盤 `asks`、Path 2 看買盤 `bids`），僅保留 `availableDepthUsd >= tierUsd * depthSafetyMultiplier`（預設 `1.5×`）的檔位；大檔不足自動降檔，全檔不足記 `depthBlocked` 並跳過 DEX 報價。`route.available` 同步受限於 `maxSafeUsd`，確保跨所拆單（`splitTrials`）亦遵守深度防線。
3. **兩段式數學上界短路（保護東京機 RPC / Aftermath 限流）**：先對最小合格檔位做 1 次 DEX 探針報價，結合固定成本（提幣費 + Sui gas）攤薄至最大合格檔位的理論最高 `edgeBps` 上界；若上界仍低於 `minEdgeBps`，立即短路（常態無利差幣種每路徑僅 1 次 DEX 請求）；達標才展開其餘合格檔位並挑選符合 `minEdgeBps` 且 `netUsd` 最高的檔位。`watch_tick` 同步輸出 `bestUsd` 與 `depthBlocked`。

## 即時看板

看板與交易路徑分離，只讀不寫帳本。`src/dashboard/exportStatus.ts` 以 `latestStates` 取每筆實盤交易的最新狀態，排除 dryRun，依已註冊走廊彙總交易，Bybit 沒有餘額資料與帳本快照時省略對應欄位。資金優先使用傳入的即時餘額，缺少時取各帳本最新的 `after` 快照：交易所餘額以 18 位原始整數、錢包 SUI 以 MIST 儲存。輸出只含白名單欄位，原因文字經 `redactErrorMessage` 並截為 80 字。`assertNoSecrets` 是失敗即關閉的外洩閘門。發布腳本只提交 `index.html`、`status.json`、`.nojekyll`，歷史固定一個 commit。
