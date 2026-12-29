# 驗收與發布

## 每次交付

執行 `npm run check`。八關涵蓋機密、鏈與走廊設定、策略、風控規則、文件、檔案大小、退役碼隔離、測試獨立性，另有型別檢查及全部測試。Windows 經 Docker 使用 Linux 檔案系統測權限、符號連結及部署腳本。commit hook 檢查已暫存的版本。例行檢查不發出實盤請求、不啟動全面安全審計、不重做資金閉環。

## 0.2.0 版本切換

入帳後原定最多三批市價賣出，若終態有剩餘可交易量，連同續賣最多六筆，無跌幅上限。核對各所的 CCXT 簽名請求、報價幣回購金額及每批唯一委託 ID。用隔離測試驗證 2% 邊界、薄盤、部分成交及回應遺失，不要為了測試分批而在實盤製造滑點。兩所都要重新驗收，不可沿用 revision 4 的紀錄。確認送單結果與實際成交量；部分成交的賣單以實際成交量記帳，剩餘量以新委託 ID 有上限續賣（總委託最多 6 筆，不重送原單），達上限仍有可賣餘量才人工對帳並記錄剩餘庫存。兩所各自完成三關後才可實盤。契約驗收共用 `scripts/rollout.ts`，從轉接器取得實際 HTTP 狀態和業務碼。兩所均須核對代幣、SUI 開關、交易步進、合約、可用餘額和地址讀回。不可把一所的驗收檔複製給另一所。兩所沒有共同的跨所總額時，每所各有一個 `--usd` 上限。需要全域本金約束時使用 `ARB_TOTAL_USD_CENTS` 並確認各走廊比例。

## 升級既有 KuCoin／Sui 服務

保留原共享設定和帳本。KuCoin revision 5 已更新入帳後賣出規則，先確認舊版沒有未結委託、在途或待對帳交易，再在受控環境重新完成以下三關。舊版驗收紀錄不適用。不要刪除或偽造驗收紀錄。核對 [README 預檢](../README.md#升級前)，確認額度來源與交易模式。預檢只讀設定與帳本，不用它代替實盤驗收，也不要把 `--preflight` 寫入常駐服務。

服務啟動後檢查 `watch_start` 的 mode 和 source。掃描逾時或餘額讀取失敗會送出 `ready=false`，部署腳本不接受這種心跳。相容既有回滾版本時，舊版沒有 ready 欄位的心跳仍有效。正常心跳只代表監控循環正在運作，實際下單狀態另查 `watch_trade`、`execution_error` 及帳本。

## 新所、新鏈、協定或帳戶異動

以下是目前 KuCoin／Sui 的流程。先停用同帳戶其他實盤執行者，使用同一份受控工作目錄、操作者帳戶及持久化 ledger。使用 Node.js 24 與完整開發依賴。`npm ci --omit=dev` 的純執行環境缺少型別檢查工具。驗收用相同版本的獨立工作副本，切勿在運作中的 release 裝依賴。

1. 由負責人執行 `npm run rollout -- checks`，完成八關、型別與全測試後才建立第一階段紀錄。這會重新開始該走廊驗收，例行發版請使用 `npm run check`。
2. 取得帳戶持有人明確授權後，選擇支援 Sui 且尚未建立 MAIN 地址的代幣。執行 `npm run rollout -- contract --symbol TOKEN --create-address`，把 TOKEN 換成核准代幣。這會真實建立地址。必須以隨機 clientOid 驗到查無訂單回碼、實讀雙端餘額、最小單位和 tick，並在建立後重新查到同一地址。既有地址不算建立證據。失敗先查原因，不反覆建立。驗證 HF 查單使用正確的 symbol。若回碼變動須調整轉接器再驗，不能把任意 404 視為無單。
3. 經資金授權，確認開關、原有地址白名單、充提最低量、gas、額度來源及兩端水位。各走廊都能使用 `--usd` 走廊上限或 `ARB_TOTAL_USD_CENTS` 總本金分配。先執行 README 的閉環預演。真實驗收命令在下方，兩腿各限 1 至 2.5 USDT，合計上限 5 USDT。交易可能損失本金或支付費用。不得自動加碼或為通過而放寬風控。

```sh
npm run test:closed-loop -- --mode both --path1-symbol CETUS --path2-symbol DEEP --usd 2 --atomic-deposit-ptb --execute
```

範例代幣不保證當前額度能通過。Linux 閉環預設帳本分開保存。KuCoin 沿用 `/tmp/dex-arb-closed-loop-test.jsonl`，Gate 沿用 `/tmp/dex-arb-gate-loop.jsonl`，Bybit 使用 `/tmp/dex-arb-bybit-sui-loop.jsonl`，執行前另查舊共用檔是否仍有 Bybit 未決交易。各走廊可指定正式 ledger 外的持久化絕對路徑。務必保留同份測試帳本。有未決交易先對帳。若 Path 1 自動留底、資產未入帳、缺任一轉帳或賣單、任一路徑未結算，均不放行。

驗收紀錄在 `ledger/rollout/<id>.json`，僅記當前階段，綁定設定摘要、帳戶和錢包識別。設定變更、API Key 輪替或提升 adapterRevision 後須重驗。這是本機作業紀錄，應限制寫入權限。禁止複製其他帳戶的紀錄或手改。通過後仍需原有實盤開關和 `--live --confirm-live`。敏感資料由操作者注入，不寫入版本庫。

## Bybit 走廊

`bybit-sui` 的預演只使用 `BYBIT_FEE_KEY` 和 `BYBIT_FEE_SECRET` 讀取交易費及充提資訊。實盤契約另需授權。驗證 FUND 與 UNIFIED 餘額、SUI 網路地址回讀、步進及查無單證據。即時與歷史查詢成功時都必須明確回傳空陣列，或取得註冊表允許的查無單錯誤。缺少欄位不得放行。獲准的雙向閉環每腿最多 6 USDT，合計最多 12 USDT，兩腿均結算後才能放行。

## Gate 走廊

Gate revision 5 使用獨立的 `gate-sui` 設定、交易帳本與驗收紀錄。先執行 `npm run rollout -- checks --venue gate`，不會重設 KuCoin 驗收。Gate 私有 API 使用 `GATE_API_KEY` 和 `GATE_API_SECRET`。正式啟動須保留實盤開關及白名單。未設定總本金時以該走廊原始 `--usd` 為在途上限。禁止把金鑰寫進命令列或版本庫。

1. 取得授權後，以 `npm run rollout -- contract --venue gate --symbol CETUS --create-address` 驗證查無訂單、費率、餘額、交易步進與 SUI 網路地址。Gate 用讀取地址端點取得並再次比對地址，僅證明地址可取得，無法證明是首次建立。若需要 tag 或費率無法確定，不放行。
2. 先以 `npm run test:closed-loop -- --venue gate --mode both --usd 5 --atomic-deposit-ptb` 預演。預演需要前述費率估值。確認兩個交易對當時的最小下單、入金、提幣量和地址。另取得動用資金的明確授權後，才可加上 `--execute`。同次驗收依序完成 A、B，各 1 至 5 USDT，兩次名目合計最多 10 USDT。若 A 未結算、低水位留底或缺回充賣出紀錄，不得放行。B 需買回並確認錢包實收。未確認款項先人工對帳。
3. 使用 `--venue=gate --preflight` 檢查正式設定。Gate 私有 API、扣費方式和真實閉環未驗證前，維持未放行。禁止因缺少費率或額度自行補零、加碼或繞過驗收。聯合模式如只有一所符合條件，另一所仍可獨立執行。

## 東京發布與回滾

由套利錢包執行官在乾淨 Linux 工作副本執行 `scripts/deploy-vps.sh --dry-run`。確認版本、共享設定、驗收紀錄及 watch.env，獲授權後才正式發布。保留 `/opt/dex-arb/shared/` 的 .env、config、ledger、watch.env 和 systemd override。服務使用 ubuntu 帳戶，預設預演。檢查每條走廊的 watch_tick、asset_paused、corridor_paused。腳本會在心跳逾時時回滾。查詢用 `scripts/deploy-vps.sh --status`，授權回滾用 `scripts/deploy-vps.sh --rollback <release>`。舊版不認識新的走廊限制，回滾前需關閉實盤並完成對帳。
