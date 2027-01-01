# 新增交易所

參考實作：`src/cex/bybit.ts`、`src/cex/bybitApi.ts`（雙帳戶），`src/cex/gate.ts`（單帳戶），`src/cex/bitget.ts`、`src/cex/bitgetApi.ts`（UTA 雙帳戶：`main` 是資金帳戶，`trade` 是統一帳戶；
需 passphrase，幣種資訊為公開端點）。

## 1. 註冊交易所能力

在 `src/cex/registry.ts` 的 `venues` 新增一筆，`Venue` 型別由此推導。鍵名同時是 CCXT 交易所 ID。

下列 registry 欄位都要填。憑證環境變數由 `credentialEnv()` 推導。

| 欄位 | 填寫依據 |
| --- | --- |
| `proxy`、`passphrase`、`options` | 該所使用的代理、是否需要 passphrase、CCXT 初始化選項。需要 passphrase 卻未設 `true`，缺漏的憑證不會被擋下 |
| `separator`、`orderParams` | 交易所的交易對分隔符；走 `unified.ts` 下單的參數，自訂下單填 `null` |
| `success`、`code`、`msg`、`failure` | 依官方 API 判定回應成功與否，並擷取業務碼與錯誤訊息 |
| `missCodes`、`emptyLookup` | 只有 API 明確證明訂單不存在時才算查無訂單 |
| `addressProof` | 地址必須新建時用 `created`；讀回比對即可確認時用 `addressVerified` |
| `requiresCredentials` | 缺憑證時是否跳過該所 |
| `returnSuiToCex` | 單所啟動 watch 時，Path 1 是否預設把 SUI 回充交易所 |
| `preview` | 沒有 API 憑證時，預演使用的公開費率來源 |

選填 `useFetchSpotMarkets: true` 會讓 CCXT 載入市場時只呼叫 `fetchSpotMarkets`。MEXC 用這個設定避免讀取合約市場。

選填 `ipv4Only: true` 會讓公開與私有直連請求只用 IPv4。目前僅 KuCoin 啟用，SOCKS 代理與注入的傳輸不受影響。

先用官方文件核對端點與簽名。文件網址可能改版並轉址到別的產品頁（Bitget 舊 `api-doc` 網址會轉到 UTA 介紹頁），此時改讀目前的文件目錄，並用公開端點的實際回應核對欄位。代理只接受 `direct` 或 `socks5h://127.0.0.1:<port>`。

## 2. 實作轉接器

實作 `src/cex/baseExchange.ts` 的 `SpotExchange`，它繼承 `src/core/ports.ts` 的 `ExchangePort`：

- 行情：`orderbook`、`market`（回 `MarketRules`）、`network`（回 `NetworkStatus`）、`mid`。
- 帳戶與劃轉：`getAccounts`、`innerTransfer`，帳戶統一成 `main`／`trade`。單帳戶交易所設 `singleAccount: true`。
- 委託：`placeOrder`、`getOrder`、`getOrderByClientOid`。
- 充提：`depositAddress`、`submitWithdrawal`、`listDeposits`、`listWithdrawals`。狀態正規化為 `SUCCESS` 等共用值，並填 `walletTxId`。

共用元件：

- 新交易所預設使用 ccxt 統一方法，用原始端點必須註明理由。連線用 `ccxtFactory.ts`，優先走 `unified.ts`。統一方法拿不到實盤必要欄位（例如手續費內扣或外扣、提幣最小額、充提紀錄的 txId）時，才呼叫原始端點，
  並在 `src/cex/*Api.ts` 的呼叫處或上一行寫 `// raw-endpoint: <reason>`。帳戶模式交給 CCXT 偵測；Bitget 會探測 `/api/v3/account/settings`，統一帳戶走 v3。
  探測失敗時 CCXT 會把 `options.uta` 記成 Classic；若後續回 `40085`，這一輪失敗並刪除 `options.uta`，下一輪重新探測。Bitget 市場清單只載入現貨，並在同一個 CCXT 實例上快取 markets 與 currencies 10 分鐘。
  UTA 市價買單的 `qty` 可能是 `0`，委託金額在 `amount`；市價賣與限價單的數量仍在 `qty`。
- 交易所若只給小數位數（Bitget `pricePrecision` 等），要先換算成步進值再填 `MarketRules`。
- 精度與查單用 `orderRules` 或 `contextualOrders`、`precision.ts`。
- 充幣地址與提幣目的地檢查用 `src/adapters/sui.ts` 的 `suiTransfers`。
- 探索代幣把資料整理成 `CurrencyNetwork` 後交給 `resolveSuiTargets`。
- 錯誤與限流用 `errors.ts`、`rateLimiter.ts`。只有冪等讀取可重試。
- 查無訂單時呼叫 `onLookupMiss`；新建地址時呼叫 `onAddressCreated`。一般 404 或缺欄位不算查無訂單。
- 預演模式（`live: false`）可用同一組 API 憑證呼叫唯讀私有端點；下單、撤單、提幣、劃轉與會建立地址的呼叫須以 `private_disabled` 拒絕。

## 3. 接線

1. 在 `src/adapters/index.ts` 的 `exchanges` 註冊 `create` 與 `discover`。
2. 新增 `config/corridors/<id>.json`。
3. 在 `src/core/closedLoopCaps.ts` 新增該走廊，額度依該所最小下單額決定。
4. 新增共用 CEX 模組時登記到 `scripts/maintenance-gates.ts` 的 `sharedCex`。看板發布腳本依 `[A-Z]+_API_(KEY|SECRET|PASSPHRASE)` 比對環境變數值，不必再手寫清單。
5. 在 `deploy/expected-scanned.json` 加入該走廊的 `scanned` 下限，並同步 `tests/deploy-plan.test.ts` 與 [deploy.md](deploy.md) 的預設值。
6. 看板依 `registry.ts` 與走廊設定自動列出新交易所，只需確認缺憑證時不會讓匯出失敗。

走廊設定沒有交易對白名單。掃描標的由 `discover` 依交易所幣種資料、Sui 鏈合約地址與上線中的 USDT 交易對動態產生，再以鏈上 metadata 取得 decimals。交易所列出但沒有現貨交易對的幣不會被掃描。
每個合約地址都要用 `https://graphql.mainnet.sui.io/graphql` 的 `coinMetadata` 核對，並與其他走廊已使用的 canonical coin type 比對，不可只比對 ticker。

### 走廊欄位（`src/core/corridors.ts`）

以下欄位皆為必填。

| 欄位 | 規則 |
| --- | --- |
| `id` | 與檔名相同，穩定且唯一；帳本為 `ledger/<id>-exec.jsonl` |
| `adapterRevision` | 正整數，協定或資金語意改變時加 1 |
| `exchange`、`chain` | `registry.ts` 的鍵；`chain` 目前只有 `sui` |
| `account` | 由各轉接器檢查（KuCoin `main`、Gate `spot`、Bybit `unified`、Bitget 與 MEXC `spot`） |
| `wallet` | 目前只接受 `sui-test-01` |
| `allocationBps` | 1–10000，啟用中的走廊合計不超過 10000。新走廊預設 2500；合計會超過 10000 時先請老闆決定分配 |
| `nativeFloorRaw`、`refillBelowRaw` | MIST 整數字串；後者不得小於前者 |

另可設定布林值 `enabled`，省略時視為啟用。設為 `false` 時仍檢查欄位與路由唯一性，分配額度不計入合計。`budget()` 和明確指定該所的實盤 watch 會拒絕執行。
`--venue=all` 在檢查憑證前先以 `corridor_disabled` 跳過停用走廊。

ID 類欄位限 `[a-z0-9-]`。`(exchange, account, chain, wallet)` 不可重複。設定檔只放非機密資料。

帳戶對應：引擎把充值入帳的帳戶視為 `main`，交易帳戶視為 `trade`。雙帳戶交易所要確認充值預設入帳到哪個帳戶。Bitget UTA 仍保留資金帳戶，預設充值入帳資金帳戶，可改成統一帳戶；v3 劃轉裡資金帳戶是 `spot`，統一帳戶是 `uta`。後台須把充值入帳帳戶維持在資金帳戶，
否則引擎在 `main` 等不到入帳。提幣預設依 funding → otc → uta 扣款，轉接器指定 `accountType: funding`，與引擎先把賣出所得轉回 `main` 的流程一致。

## 4. 契約測試

`tests/venue-contract.test.ts` 與 `tests/cex.test.ts` 會自動涵蓋新走廊，不得豁免。另為該所補測試（參考 `tests/bybit.test.ts`）：代理與憑證隔離、精度邊界、帳戶與劃轉、地址讀回、充提開關、查無單證據、讀取限流、寫入不重送、預演權限、缺憑證跳過。

### MEXC 唯讀契約確認

`mexc-sui` 在東京 Stage 2 確認後仍維持 `enabled: false`。啟用前須先取得額度分配決定，設定變更後重新跑三關。
提幣目的地須在白名單，遇到 `10212` 時先在交易所後台核對，禁止重送結果不明的請求。

單帳戶交易所（`singleAccount`）的現貨餘額可標為 `trade`（Gate）或 `main`（MEXC）。
`moveFunds()` 等待入帳與 `fundUsdtTrade()` 檢查可用 USDT 時，都優先讀取同幣種的 `trade`，缺少該列才讀取 `main`。兩列同時存在時只採用 `trade`，不加總餘額，也不在 `main` 與 `trade` 之間內轉。

東京 Stage 2 實測結果

- 提幣網路代碼為 `netWork: "SUI"`，充值地址回應則使用 `network: "Sui"`。只用 `coin` 查詢 `GET /api/v3/capital/deposit/address`，在本機比對 `network` 或 `netWork`，忽略大小寫。
- 若有多個符合條件的 SUI 充值地址，將十六進位字母轉為小寫並在左側補零至 64 位，選取正規化後最小的地址，回傳原始字串。選擇不受回應順序影響。
  找不到符合條件的地址時，拋出 `deposit_address_missing`，不會建立地址。入帳須同時核對所選收款地址與交易 digest。
- `baseSizePrecision` 為 0 表示沒有最低下單數量。數量步長由 `baseAssetPrecision` 決定，最低下單金額取自 `quoteAmountPrecision`，市價單優先採用 `quoteAmountPrecisionMarket`。
- 以 `orderId` 或 `origClientOrderId` 查無訂單時，均回傳 HTTP 400、`-2013`、`Order does not exist.`。HTTP 503 不算查無訂單。
- 已成交訂單缺少完整手續費時，以 `orderId` 查詢 `GET /api/v3/myTrades`，最多查三次。只加總同單、同幣種的原始 `commission`，僅接受基礎幣或 USDT，混幣、MX 或資料不全時報錯。
- Part A 當次可掃描 12 種代幣，包括 TRUTH、CETUS、US、WAL、BLUE、MIU、MMT、TAKE、NAVX、DEEP、MAGMA、AIA。

經授權驗收時，先執行 `npm run rollout -- checks --venue mexc`，再由 `npm run rollout -- contract --venue mexc --symbol <TOKEN> --create-address` 寫入 Stage 2 契約驗收收據。

經授權重跑唯讀檢查時，在東京 VPS 設好 `MEXC_API_KEY` 與 `MEXC_API_SECRET`，執行 `node scripts/mexc-contract-test.ts`。腳本對 MEXC 只用 GET，另向公開 Sui GraphQL 端點送出唯讀 POST，不寫驗收收據。
輸出含出口 IP、餘額和充值地址，只在受控環境檢視。`apiKeyInfo` 回傳 HTTP 200、`730002 Parameter error` 時只記警告。請核對帳戶權限，若歷史紀錄無法證明充值入帳 SPOT，登入網頁確認。
逐幣核對 canonical coin type、鏈上 decimals、充提狀態、費率、最小額與 USDT 市場。GraphQL 查詢失敗時保留待確認狀態。

## 5. 缺憑證時跳過

`requiresCredentials: true` 的交易所在 `--venue=all` 下缺憑證時，`scripts/watch.ts` 記錄 `corridor_skipped`，其餘走廊照常運行：

- 實盤或缺憑證的 `--dry-run`：`<venue>_credentials_missing`
- 兩者都沒指定：`explicit_dry_run_required`

單獨指定該所則直接拒絕。`--dry-run` 與實盤使用同一組 API 憑證。

## 6. 三關驗收

在與服務相同的工作目錄、帳號和環境下執行，先停掉同帳戶的其他實盤程序。

| 關 | 指令 | 寫入的證據 |
| --- | --- | --- |
| 1a 本機 | `npm run rollout -- local-checks --proof /tmp/proof.json` | 不寫收據。在乾淨的 checkout 跑完整 `npm run check`，產出綁定 commit SHA 的證明 |
| 1b `checks`（VPS） | `npm run rollout -- checks --venue <venue> [--proof <file>]` | `passed`、`sha`、`adapterRevision`。會重設該走廊進度，例行發版不要執行 |
| 2 `contract` | `npm run rollout -- contract --venue <venue> --symbol TOKEN --create-address` | `miss`、`lot`、`tick`、`balances`、`created`／`addressVerified` |
| 3 `loop` | `npm run test:closed-loop -- --venue <venue> --mode both --path1-symbol A --path2-symbol B --usd N --execute` | 兩筆已結算的 tradeId |

- 第 2、3 關須先取得授權。`addressProof: 'created'` 要選尚未建址的代幣。
- 第 3 關先不加 `--execute` 預演。每腿下限依 `src/core/closedLoopCaps.ts`。允許虧損的驗收可加 `--allow-loss-test`。
- 閉環帳本預設在 `ledger/closed-loop/<venue>.jsonl`，可用 `CLOSED_LOOP_LEDGER_DIR` 或優先的 `--ledger <絕對路徑>` 覆寫。不可使用正式執行帳本。有未決交易先對帳。
- 閉環中的 Path 1 一律走 `return_to_cex`。`verifyLoop` 核對兩腿完整狀態序列後才升級到 `loop`。
- 走廊設定一旦加入 `config/corridors/`，下一次部署就會把它列為預期走廊。必過走廊出現 `corridor_skipped` 或 `corridor_paused` 時部署驗證失敗並回滾。
  部署驗證依 rollout 收據判斷：收據 `stage` 未達 `loop`（含收據不存在）的新走廊列為選填，允許 `corridor_skipped`／`corridor_paused`，也不檢查 `scanned` 下限，並在輸出列出 `optional (stage=...)`。
  所以第 1 關的程式可以先部署。該走廊通過第 3 關、收據變成 `loop` 後，就和其他走廊一樣必過。細節見 [deploy.md](deploy.md)。
- 第 1 關分兩段。完整測試只在本機或 CI 跑；`scripts/deploy-vps.sh` 會自動產出證明並放進 release 的 `CHECK_PROOF.json`，手動部署的補寫方式見 [deploy.md](deploy.md)。VPS 上的 `checks` 不跑測試，
  只核對 release 的 `RELEASE_SHA` 與證明相符、`adapterRevision` 與走廊設定未變、共用設定可讀、該所憑證齊全，通過才寫收據。

### 收據升級

收據在 `ledger/rollout/<id>.json`，只保存目前階段，依序 `checks` → `contract` → `loop`。它綁定整份走廊設定的雜湊，第 2 關起再綁定錢包地址與 API Key。改動走廊任何欄位或輪替 API Key 都會失效，須從第 1 關重來。
實盤閉環要求 `contract`，正式實盤要求 `loop`。
