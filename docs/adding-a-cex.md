# 新增交易所

參考實作：`src/cex/bybit.ts`、`src/cex/bybitApi.ts`（雙帳戶），`src/cex/gate.ts`（單帳戶）。

## 1. 註冊交易所能力

在 `src/cex/registry.ts` 的 `venues` 新增一筆，`Venue` 型別由此推導。鍵名同時是 CCXT 交易所 ID。

| 欄位 | 用途 |
| --- | --- |
| `proxy`、`passphrase`、`options` | 預設代理、是否需要 passphrase、CCXT 初始化選項 |
| `separator`、`orderParams` | 交易對分隔符；走 `unified.ts` 下單時的參數，自訂下單填 `null` |
| `success`、`code`、`msg`、`failure` | 成功判定與原始業務碼、訊息的擷取 |
| `missCodes`、`numericCode`、`emptyLookup`、`missMessage` | 查無訂單的證據 |
| `addressProof` | `created`（須新建地址）或 `addressVerified`（讀回比對） |
| `requiresCredentials` | 為 `true` 時缺憑證即跳過該所 |
| `atomicDeposit` | 單所啟動時是否預設加 `--atomic-deposit-ptb` |
| `preview`、`feeReader` | 預演費率來源；`feeReader` 以延遲 import 回傳 `FeeSource`（`feeManager.ts`） |

環境變數自動推導為 `<VENUE>_API_KEY`、`<VENUE>_API_SECRET`、`<VENUE>_FEE_KEY`、`<VENUE>_FEE_SECRET`（需要時加 `_PASSPHRASE`）與 `<VENUE>_PROXY`。代理只接受 `direct` 或 `socks5h://127.0.0.1:<port>`。

## 2. 實作轉接器

實作 `src/cex/baseExchange.ts` 的 `SpotExchange`，它繼承 `src/core/ports.ts` 的 `ExchangePort`：

- 行情：`orderbook`、`market`（回 `MarketRules`）、`network`（回 `NetworkStatus`）、`mid`。
- 帳戶與劃轉：`getAccounts`、`innerTransfer`，帳戶統一成 `main`／`trade`。單帳戶交易所設 `singleAccount: true`。
- 委託：`placeOrder`、`getOrder`、`getOrderByClientOid`。
- 充提：`depositAddress`、`submitWithdrawal`、`listDeposits`、`listWithdrawals`。狀態正規化為 `SUCCESS` 等共用值，並填 `walletTxId`。

共用元件：

- 連線用 `ccxtFactory.ts`，優先走 `unified.ts`。CCXT 統一方法會遺失精度、原始業務碼或帳戶語意時，才在轉接器內用原生方法並寫明理由。
- 精度與查單用 `orderRules` 或 `contextualOrders`、`precision.ts`。
- 充幣地址與提幣目的地檢查用 `src/adapters/sui.ts` 的 `suiTransfers`。
- 探索代幣把資料整理成 `CurrencyNetwork` 後交給 `resolveSuiTargets`。
- 錯誤與限流用 `errors.ts`、`rateLimiter.ts`。只有冪等讀取可重試。
- 查無訂單時呼叫 `onLookupMiss`；新建地址時呼叫 `onAddressCreated`。一般 404 或缺欄位不算查無訂單。
- 預演模式（`live: false`）的私有呼叫須以 `private_disabled` 拒絕。

## 3. 接線

1. 在 `src/adapters/index.ts` 的 `exchanges` 註冊 `create` 與 `discover`。
2. 新增 `config/corridors/<id>.json`。
3. 在 `src/core/closedLoopCaps.ts` 新增該走廊的 `legUsd`、`totalUsd`、`sequential`。額度要高於該所最小下單額。未登記會報 `missing_loop_policy`。
4. 新增共用 CEX 模組時登記到 `scripts/maintenance-gates.ts` 的 `sharedCex`。把新金鑰名稱加入 `scripts/publish-dashboard.sh` 的機密比對清單。

### 走廊欄位（`src/core/corridors.ts`）

| 欄位 | 規則 |
| --- | --- |
| `id` | 與檔名相同，穩定且唯一；帳本為 `ledger/<id>-exec.jsonl` |
| `adapterRevision` | 正整數，協定或資金語意改變時加 1 |
| `exchange`、`chain` | `registry.ts` 的鍵；`chain` 目前只有 `sui` |
| `account` | 由各轉接器檢查（KuCoin `main`、Gate `spot`、Bybit `unified`） |
| `wallet` | 目前只接受 `sui-test-01` |
| `allocationBps` | 1–10000，全部走廊合計不超過 10000 |
| `nativeFloorRaw`、`refillBelowRaw` | MIST 整數字串；後者不得小於前者 |

ID 類欄位限 `[a-z0-9-]`。`(exchange, account, chain, wallet)` 不可重複。設定檔只放非機密資料。

## 4. 契約測試

`tests/venue-contract.test.ts` 與 `tests/cex.test.ts` 會自動涵蓋新走廊，不得豁免。另為該所補測試（參考 `tests/bybit.test.ts`）：代理與憑證隔離、精度邊界、帳戶與劃轉、地址讀回、充提開關、查無單證據、讀取限流、寫入不重送、預演權限、缺憑證跳過。

## 5. 缺憑證時跳過

`requiresCredentials: true` 的交易所在 `--venue=all` 下缺憑證時，`scripts/watch.ts` 記錄 `corridor_skipped`，其餘走廊照常運行：

- 實盤缺 `_API_`：`<venue>_credentials_missing`
- `--dry-run` 缺 `_FEE_`：`<venue>_fee_credentials_missing`
- 兩者都沒指定：`explicit_dry_run_required`

單獨指定該所則直接拒絕。預演不借用實盤金鑰。

## 6. 三關驗收

在與服務相同的工作目錄、帳號和環境下執行，先停掉同帳戶的其他實盤程序。

| 關 | 指令 | 寫入的證據 |
| --- | --- | --- |
| 1a 本機 | `npm run rollout -- local-checks --proof /tmp/proof.json` | 不寫收據。在乾淨的 checkout 跑完整 `npm run check`，產出綁定 commit SHA 的證明 |
| 1b `checks`（VPS） | `npm run rollout -- checks --venue <venue> [--proof <file>]` | `passed`、`sha`、`adapterRevision`。會重設該走廊進度，例行發版不要執行 |
| 2 `contract` | `npm run rollout -- contract --venue <venue> --symbol TOKEN --create-address` | `miss`、`lot`、`tick`、`balances`、`created`／`addressVerified` |
| 3 `loop` | `npm run test:closed-loop -- --venue <venue> --mode both --path1-symbol A --path2-symbol B --usd N --atomic-deposit-ptb --execute` | 兩筆已結算的 tradeId |

- 第 2、3 關須先取得授權。`addressProof: 'created'` 要選尚未建址的代幣。
- 第 3 關先不加 `--execute` 預演。每腿至少 1 USDT。允許虧損的驗收可加 `--allow-loss-test`。
- 閉環帳本預設在 `/tmp`，可用 `--ledger` 指定正式 `ledger/` 以外的絕對路徑。有未決交易先對帳。
- 閉環中的 Path 1 一律走 `return_to_cex`。`verifyLoop` 核對兩腿完整狀態序列後才升級到 `loop`。
- 第 1 關分兩段。完整測試只在本機或 CI 跑；`scripts/deploy-vps.sh` 會自動產出證明並放進 release 的 `CHECK_PROOF.json`，手動部署的補寫方式見 [deploy.md](deploy.md)。VPS 上的 `checks` 不跑測試，只核對 release 的 `RELEASE_SHA` 與證明相符、`adapterRevision` 與走廊設定未變、共用設定可讀、該所憑證齊全，通過才寫收據。

### 收據升級

收據在 `ledger/rollout/<id>.json`，只保存目前階段，依序 `checks` → `contract` → `loop`。它綁定整份走廊設定的雜湊，第 2 關起再綁定錢包地址與 API Key。改動走廊任何欄位或輪替 API Key 都會失效，須從第 1 關重來。實盤閉環要求 `contract`，正式實盤要求 `loop`。
