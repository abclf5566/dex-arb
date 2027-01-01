# 新增交易所

## 1. 註冊交易所能力

依官方文件與公開回應核對端點、簽名、欄位。用 CCXT ID 註冊於 `registry.ts` 的 `venues`。`credentialEnv()` 推導憑證變數。

| 欄位 | 用途 |
| --- | --- |
| `proxy`, `passphrase`, `options` | 限 `direct` 或 `socks5h://127.0.0.1:<port>`。需密語設 `true`，另填 CCXT 選項。 |
| `separator`, `orderParams` | 交易對分隔符、`unified.ts` 參數（自訂下單填 `null`） |
| `success`, `code`, `msg`, `failure` | 判定成敗、取業務碼與訊息 |
| `missCodes`, `emptyLookup` | 查無單須有明確證據 |
| `addressProof` | 建址用 `created`，讀回用 `addressVerified` |
| `requiresCredentials` | 缺憑證時是否跳過該所 |
| `returnSuiToCex` | 單所 `watch` 的 Path 1 是否預設回充 SUI |
| `preview` | 無憑證時的公開費率來源 |

MEXC 用 `useFetchSpotMarkets: true`。KuCoin 的 `ipv4Only: true` 只限直連。

## 2. 實作轉接器

依 `baseExchange.ts` 實作 `SpotExchange`（繼承 `ExchangePort`）。參考 `src/cex/` 的 `bybit.ts`、`bybitApi.ts`、`gate.ts`、`bitget.ts`、`bitgetApi.ts`。

| 介面 | 方法 |
| --- | --- |
| 行情 | `orderbook`, `market` (`MarketRules`), `network` (`NetworkStatus`), `mid` |
| 帳戶 | `getAccounts`, `innerTransfer` |
| 委託 | `placeOrder`, `getOrder`, `getOrderByClientOid` |
| 充提 | `depositAddress`, `submitWithdrawal`, `listDeposits`, `listWithdrawals` |

- 用 `ccxtFactory.ts` 連線，優先用 `unified.ts`。只有缺實盤必要欄位才用原始端點，在 `*Api.ts` 呼叫處或上一行註明 `// raw-endpoint: <reason>`。
- 小數位須轉步進值。精度與查單用 `precision.ts` 和 `orderRules` 或 `contextualOrders`。查無單時呼叫 `onLookupMiss`，一般 404 或缺欄位不足為證。
- 用 `suiTransfers` 核對充提目的地，建址時呼叫 `onAddressCreated`。填入 `walletTxId`，統一狀態為 `SUCCESS` 等。
- 只重試冪等讀取，結果不明的寫入禁止重送。預演（`live: false`）可用原憑證讀私有資料，下單、撤單、提幣、劃轉及建址須回 `private_disabled`。
- 雙帳戶充值進 `main`，交易用 `trade`。Bitget UTA 亦同，v3 劃轉用 `spot`／`uta`，提幣前轉回 `main` 並指定 `accountType: funding`。`markets` 僅快取現貨，效期 10 分鐘。CCXT 用 `/api/v3/account/settings` 偵測帳戶，遇 `40085` 就結束本輪並清除 `options.uta`，下輪重查。市價買單看 `amount`（`qty` 可能為 0），其餘看 `qty`。

## 3. 接線

1. 在 `adapters/index.ts` 註冊 `create` 和 `discover`。以 `resolveSuiTargets` 篩選 `CurrencyNetwork`，限有 Sui 合約且 USDT 現貨交易中的幣。用 `https://graphql.mainnet.sui.io/graphql` 的 `coinMetadata` 核對 `decimals`，跨走廊比對 `canonical coin type`，不憑代號辨識。
2. 新增 `config/corridors/<id>.json`，依最低下單額設定 `src/core/closedLoopCaps.ts`。共用模組登記於 `scripts/maintenance-gates.ts` 的 `sharedCex`。
3. 將 `scanned` 下限同步到 `deploy/expected-scanned.json`、`tests/deploy-plan.test.ts` 和 [部署文件](deploy.md)。看板共用取樣，缺憑證仍須可匯出，匯出禁連交易所。

### 走廊欄位

只填公開資料。ID 限 `[a-z0-9-]`，`exchange`、`account`、`chain`、`wallet` 的組合不得重複。

| 必填欄位 | 規則 |
| --- | --- |
| `id` | 唯一且同檔名，帳本為 `ledger/<id>-exec.jsonl`。 |
| `adapterRevision` | 須為正整數。協定或資金語意改變時加 1 並重跑三關。 |
| `exchange`, `chain`, `wallet` | `exchange` 填註冊鍵，`chain` 填 `sui`。`wallet` 選用已啟用的 Sui 錢包。`mexc-sui` 用 `sui-mexc-01`，未註冊則失敗。 |
| `account` | KuCoin 用 `main`，Bybit 用 `unified`，Gate、Bitget、MEXC 用 `spot`。 |
| `allocationBps` | 1–10000，預設 2500。啟用合計限 10000，超額先請老闆分配。 |
| `nativeFloorRaw`, `refillBelowRaw` | MIST 整數字串，後者不得較小 |

`enabled` 預設為 `true`。停用後仍驗證欄位與唯一性，額度不計入總和。`budget()` 和指定該所的實盤會拒絕執行，`--venue=all` 在查憑證前以 `corridor_disabled` 跳過。

## 4. 契約測試

`tests/venue-contract.test.ts` 和 `tests/cex.test.ts` 不得豁免。另測代理與憑證隔離、精度邊界、帳戶劃轉、地址讀回、充提開關、查無單證據、讀取限流、禁止重送、預演權限及缺憑證行為。

### MEXC 唯讀契約確認

`mexc-sui` 維持 `enabled: false`，核定分配後才可啟用並重跑三關。遇 `10212` 先核對提幣白名單。

- 單帳戶須設 `singleAccount: true`。`moveFunds()` 和 `fundUsdtTrade()` 先讀 `trade`（Gate），缺列才讀 `main`（MEXC），禁止加總或內轉。
- `GET /api/v3/capital/deposit/address` 只傳 `coin`。提幣用 `netWork: "SUI"`，充值地址回傳 `network: "Sui"`。本機比對 `network` 或 `netWork`，忽略大小寫。地址轉小寫並左補零至 64 位後，回傳最小者的原字串。無地址報 `deposit_address_missing`，禁止建址。入帳須核對所選地址與 `digest`。
- `baseSizePrecision` 為 0 表示無最低數量。步長看 `baseAssetPrecision`，最低金額看 `quoteAmountPrecision`，市價單優先用 `quoteAmountPrecisionMarket`。
- 用 `orderId` 或 `origClientOrderId` 查無單須見 HTTP 400、`-2013`、`Order does not exist.`，503 不算。成交費用不全時用 `orderId` 查 `GET /api/v3/myTrades`，最多三次。只加總同單同幣原始 `commission`，限基礎幣或 USDT，混幣、MX 或缺資料皆報錯。

經授權後在東京 VPS 設 `MEXC_API_KEY` 和 `MEXC_API_SECRET`，執行 `node scripts/mexc-contract-test.ts`。不寫收據。出口 IP、餘額和地址只限受控環境檢視。`apiKeyInfo` 回 HTTP 200、`730002 Parameter error` 只告警。核對權限，歷史不足時登入確認充值進 `SPOT`。逐幣核對身分、精度、充提、費率、最小額及市場，GraphQL 失敗時保留待確認狀態。

授權後依序執行 `npm run rollout -- checks --venue mexc`、`npm run rollout -- contract --venue mexc --symbol <TOKEN> --create-address`。

## 5. 缺憑證時跳過

`requiresCredentials: true` 時，實盤與 `--dry-run` 共用憑證。缺憑證時回 `<venue>_credentials_missing`，未選模式時回 `explicit_dry_run_required`。`--venue=all` 記錄 `corridor_skipped` 並繼續，單所則拒絕。

## 6. 三關驗收

先停同帳戶其他實盤。限乾淨本機或 CI 跑完整測試。VPS 沿用服務目錄、帳號、環境。

| 關 | 指令 | 寫入的證據 |
| --- | --- | --- |
| 1a 本機 | `npm run rollout -- local-checks --proof /tmp/proof.json` | SHA 證明（無收據） |
| 1b `checks`（VPS） | `npm run rollout -- checks --venue <venue> [--proof <file>]` | `passed`、`sha`、`adapterRevision`。重設走廊進度，例行發版勿跑 |
| 2 `contract` | `npm run rollout -- contract --venue <venue> --symbol TOKEN --create-address` | `miss`、`lot`、`tick`、`balances`、`created`／`addressVerified` |
| 3 `loop` | `npm run test:closed-loop -- --venue <venue> --mode both --path1-symbol A --path2-symbol B --usd N --execute` | 兩筆已結算的 `tradeId` |

- 第 2、3 關須先取得授權。`addressProof: 'created'` 要選尚未建址的代幣。
- 第 3 關先不加 `--execute` 預演。每腿遵守下限。允許虧損才加 `--allow-loss-test`。
- 禁止手填、複製驗收紀錄或用 mock 解鎖。`scripts/deploy-vps.sh` 產出 `CHECK_PROOF.json`。VPS 只核對 `RELEASE_SHA`、證明、版本、走廊設定、共用設定與憑證。
- 閉環用 `ledger/closed-loop/<venue>.jsonl`，可設 `CLOSED_LOOP_LEDGER_DIR`，優先採用 `--ledger <絕對路徑>`。禁用正式帳本，有未決交易先對帳。Path 1 必須 `return_to_cex`，`verifyLoop` 核對兩腿完整序列後才升級。
- 達 `loop` 後須通過[部署驗證](deploy.md)。

### 收據升級

`ledger/rollout/<id>.json` 只存當前階段。收據綁定走廊設定雜湊，第 2 關起也綁錢包地址與 API Key。變更後須重跑三關。閉環實盤須達 `contract`，正式實盤須達 `loop`。
