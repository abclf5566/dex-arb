# 新增交易所

新增相容交易所只需兩個檔案，轉接器 `src/cex/<exchange>.ts` 和走廊設定 `config/corridors/<id>.json`。

## 1. 核對協定與能力

依官方文件與公開回應核對端點、簽名、欄位。`exchange` 用 CCXT ID，`credentialEnv()` 推導憑證。預設用同名協定。沿用其他協定時，設定 `protocol` 為 `registry.ts` 的協定鍵，須核對下表前四列完全相容。新協定須另實作登錄表函式。後四列填入走廊的 `capabilities`。

| 欄位 | 用途 |
| --- | --- |
| `proxy`, `passphrase`, `options` | 限 `direct` 或 `socks5h://127.0.0.1:<port>`。需密語設 `true`，另填 CCXT 選項。 |
| `separator`, `orderParams` | 交易對分隔符、`unified.ts` 參數（自訂下單填 `null`） |
| `success`, `code`, `msg`, `failure` | 判定成敗、取業務碼與訊息 |
| `missCodes`, `emptyLookup` | 查無單須有明確證據 |
| `addressProof` | `depositVerified` 核對充值合約，`addressVerified` 讀回地址 |
| `requiresCredentials` | 缺憑證時是否跳過該所 |
| `returnSuiToCex` | 單所 `watch` 的 Path 1 是否預設回充 SUI |
| `preview` | 無憑證時的公開費率來源 |

精度來源見 MEXC 的 `useFetchSpotMarkets` 與 Bitget 的 `spotMarketsOnly`，搭配 `marketSharing`。

## 2. 實作轉接器

依 `baseExchange.ts` 實作 `SpotExchange`（繼承 `ExchangePort`）。

| 介面 | 方法 |
| --- | --- |
| 行情 | `orderbook`, `market` (`MarketRules`), `network` (`NetworkStatus`), `mid` |
| 帳戶 | `getAccounts`, `innerTransfer` |
| 委託 | `placeOrder`, `getOrder`, `getOrderByClientOid` |
| 充提 | `depositAddress`, `submitWithdrawal`, `listDeposits`, `listWithdrawals` |

- 用 `ccxtFactory.ts` 連線，優先用 `unified.ts`。只有缺實盤必要欄位才用原始端點，在 `*Api.ts` 呼叫處或上一行註明 `// raw-endpoint: <reason>`。
- 用 `suiTransfers` 核對充提目的地。填入 `walletTxId`，統一狀態為 `SUCCESS` 等。
- 雙帳戶充值進 `main`，Bitget UTA 提幣前轉回 `main`（`tests/bitget.test.ts`）。

## 3. 接線

1. 匯出同名工廠與探索函式，核對鏈上 ID 和 `decimals`（`tests/venue-contract.test.ts`）。
2. 依最低下單額設定 `loop.legUsd`、`loop.totalUsd` 與 `loop.sequential`。僅 Bybit 加 `checkKucoinLedger: true`。
3. 設 `expectedScanned` 為掃描下限，部署自動產生清單。新增走廊設 `baseline: false`，僅舊三所無收據仍必過。看板禁連交易所。

### 走廊欄位

只填公開資料。ID 限 `[a-z0-9-]`，`exchange`、`account`、`chain`、`wallet` 的組合不得重複。

| 必填欄位 | 規則 |
| --- | --- |
| `id` | 唯一且同檔名，帳本為 `ledger/<id>-exec.jsonl`。 |
| `adapterRevision` | 須為正整數。協定或資金語意改變時加 1 並重跑三關。 |
| `exchange`, `chain`, `wallet` | 依序填註冊鍵、`sui`、已註冊且啟用的 Sui 錢包 ID。 |
| `account` | KuCoin 用 `main`，Bybit 用 `unified`，Gate、Bitget、MEXC 用 `spot`。 |
| `allocationBps` | 1–10000。共用同一 Sui 錢包的啟用走廊合計不得超過 10000。 |
| `nativeFloorRaw`, `refillBelowRaw` | MIST 整數字串，後者不得較小 |

## 4. 契約測試

`tests/venue-contract.test.ts` 和 `tests/cex.test.ts` 不得豁免。另測代理與憑證隔離、精度邊界、帳戶劃轉、地址讀回、充提開關、查無單證據、讀取限流、禁止重送、預演權限及缺憑證行為。

用 `node --test tests/venue-contract.test.ts` 離線驗證全部走廊。經授權後以現有憑證跑 `npm run probe-venue -- --venue mexc-sui`（亦可填 `mexc`）。唯讀 JSON 列出合約比對、精度、下限、費率與充提狀態。未提供的確認數與風控欄位回傳 null。無收據。

### MEXC 注意事項

遇 `10212` 先核對提幣白名單。

## 6. 三關驗收

先停同帳戶其他實盤。限乾淨本機或 CI 跑完整測試。VPS 沿用服務目錄、帳號、環境。

| 關 | 指令 | 寫入的證據 |
| --- | --- | --- |
| 1a 本機 | `npm run rollout -- local-checks --proof /tmp/proof.json` | SHA 證明（無收據） |
| 1b `checks`（VPS） | `npm run rollout -- checks --venue <venue> [--proof <file>]` | `passed`、`sha`、`adapterRevision`。重設走廊進度，例行發版勿跑 |
| 2 `contract` | `npm run rollout -- contract --venue <venue> --symbol TOKEN --create-address` | `miss`、`lot`、`tick`、`balances`、`depositVerified`／`addressVerified` |
| 3 `loop` | `npm run test:closed-loop -- --venue <venue> --mode both --path1-symbol A --path2-symbol B --usd N --execute` | 兩筆已結算的 `tradeId` |

- 第 2、3 關須先取得授權。KuCoin 可重用地址，無址才建。V3 須讀回同鏈、同幣、主帳戶、空 memo、同址及相符合約。
- 第 3 關先不加 `--execute` 預演。每腿遵守下限。允許虧損才加 `--allow-loss-test`。
- 獨立測試目錄的 `src/bots/executor/bot.config.json` 預設為 `dry_run`。執行官未提供實盤設定時，實盤閉環會報 `live_switches_disabled`。
- 禁止手填、複製驗收紀錄或用 mock 解鎖。`scripts/deploy-vps.sh` 產出 `CHECK_PROOF.json`。VPS 只核對 `RELEASE_SHA`、證明、版本、走廊設定、共用設定與憑證。
- 達 `loop` 後須通過[部署驗證](deploy.md)。
