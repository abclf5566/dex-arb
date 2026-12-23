# 驗收與發布

## 每次交付

執行 `npm run check`。八關涵蓋機密、鏈與走廊設定、策略、風控規則、文件、檔案大小、退役碼隔離、測試獨立性，另有型別檢查及全部測試。Windows 經 Docker 使用 Linux 檔案系統測權限、符號連結及部署腳本。commit hook 檢查已暫存的版本。例行檢查不發出實盤請求、不啟動全面安全審計、不重做資金閉環。

## 升級既有 KuCoin／Sui 服務

沿用原本的共享設定、帳本和實盤授權。原版走廊沒有驗收紀錄時可用 existing 模式，無須額外建立檔案。若曾執行 rollout 並已有紀錄，必須完成剩餘階段。不要刪除或偽造驗收紀錄。核對 [README 預檢](../README.md#升級前)，確認額度來源與交易模式。預檢只讀設定與帳本，不用它代替實盤驗收，也不要把 `--preflight` 寫入常駐服務。

服務啟動後檢查 `watch_start` 的 mode 和 source。掃描逾時或餘額讀取失敗會送出 `ready=false`，部署腳本不接受這種心跳。相容既有回滾版本時，舊版沒有 ready 欄位的心跳仍有效。正常心跳只代表監控循環正在運作，實際下單狀態另查 `watch_trade`、`execution_error` 及帳本。

## 新所、新鏈、協定或帳戶異動

以下是目前 KuCoin／Sui 的流程。先停用同帳戶其他實盤執行者，使用同一份受控工作目錄、操作者帳戶及持久化 ledger。使用 Node.js 24 與完整開發依賴。`npm ci --omit=dev` 的純執行環境缺少型別檢查工具。驗收用相同版本的獨立工作副本，切勿在運作中的 release 裝依賴。

1. 由負責人執行 `npm run rollout -- checks`，完成八關、型別與全測試後才建立第一階段紀錄。這會重新開始該走廊驗收，例行發版請使用 `npm run check`。
2. 取得帳戶持有人明確授權後，選擇支援 Sui 且尚未建立 MAIN 地址的代幣。執行 `npm run rollout -- contract --symbol TOKEN --create-address`，把 TOKEN 換成核准代幣。這會真實建立地址。必須以隨機 clientOid 驗到查無訂單回碼、實讀雙端餘額、最小單位和 tick，並在建立後重新查到同一地址。既有地址不算建立證據。失敗先查原因，不反覆建立。原有查單路徑仍是 KuCoin 舊版，若回碼變動須調整轉接器再驗。
3. 經資金授權，確認開關、原有地址白名單、充提最低量、gas、額度來源及兩端水位。新走廊須設定 `ARB_TOTAL_USD_CENTS`。先執行 README 的閉環預演。真實驗收命令在下方，兩腿各限 1 至 2.5 USDT，合計上限 5 USDT。交易可能損失本金或支付費用。不得自動加碼或為通過而放寬風控。

```sh
npm run test:closed-loop -- --mode both --path1-symbol CETUS --path2-symbol DEEP --usd 2 --atomic-deposit-ptb --execute
```

範例代幣不保證當前額度能通過。預設獨立帳本在 Linux 的 `/tmp/dex-arb-closed-loop-test.jsonl`，可指定正式 ledger 外的持久化絕對路徑。務必保留同份測試帳本。有未決交易先對帳。若 Path 1 自動留底、資產未入帳、缺任一轉帳或賣單、任一路徑未結算，均不放行。

驗收紀錄在 `ledger/rollout/<id>.json`，僅記當前階段，綁定設定摘要、帳戶和錢包識別。設定變更、API Key 輪替或提升 adapterRevision 後須重驗。這是本機作業紀錄，應限制寫入權限。禁止複製其他帳戶的紀錄或手改。通過後仍需原有實盤開關和 `--live --confirm-live`。敏感資料由操作者注入，不寫入版本庫。

## 東京發布與回滾

由套利錢包執行官在乾淨 Linux 工作副本執行 `scripts/deploy-vps.sh --dry-run`。確認版本、共享設定、驗收紀錄及 watch.env，獲授權後才正式發布。保留 `/opt/dex-arb/shared/` 的 .env、config、ledger、watch.env 和 systemd override。服務使用 ubuntu 帳戶，預設預演。檢查每條走廊的 watch_tick、asset_paused、corridor_paused。腳本會在心跳逾時時回滾。查詢用 `scripts/deploy-vps.sh --status`，授權回滾用 `scripts/deploy-vps.sh --rollback <release>`。舊版不認識新的走廊限制，回滾前需關閉實盤並完成對帳。
