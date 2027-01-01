# 部署與回滾

只由套利錢包執行官在取得授權後執行。

## 環境

- 主機 `grok-arb-2gb`（固定 IP `57.182.164.160`），Ubuntu 24.04，使用者 `ubuntu`（免密碼 sudo），Node v24.24.0。
- **記憶體 2 GB。禁止在 VPS 跑 `npm run check` 或完整測試**，會讓線上 watch 出現 `tick_timeout`。VPS 上只做 smoke check。
- `/opt/dex-arb/releases/<短sha>` 放各版本，`current` 與 `previous` 是指向版本目錄的 symlink。

| 單元 | 內容 |
| --- | --- |
| `dex-arb-watch.service` | 執行 `scripts/watch.ts $WATCH_ARGS`，讀 `shared/.env` 與 `shared/watch.env` |
| `dex-arb-dashboard.timer` | 每 5 分鐘檢查漏發、快照過期與推送失敗 |
| `dex-arb-dashboard.path` | 交易結果或掃描、充提狀態變動建立 `shared/ledger/dashboard.pending` 時喚醒發布服務 |
| `dex-arb-dashboard.service` | 預設合併 30 秒後執行 `scripts/publish-dashboard.sh`，讀 `shared/dashboard.env`，推送到公開看板倉庫 |

範本在 `deploy/`，watch 預設為預演。看板 deploy key 在 `/opt/dex-arb/shared/dashboard_deploy_key`。線上 `/opt/dex-arb/shared/watch.env` 的參數：

```sh
WATCH_ARGS="--venue=all --interval-sec 5 --concurrency 6 --symbols ALL --paths 1,2 --usd 50 --min-edge-bps 50 \
--live --confirm-live --disable-circuit-breaker --proxy direct"
```

多走廊從第 0 秒起每隔 3 秒啟動一條，tick 預設逾時 60 秒，單走廊維持 30 秒。
若仍逾時，可在 `WATCH_ARGS` 加入 `--tick-timeout-sec 90`。部署驗證等不到首輪結果時，可調高 `VERIFY_TIMEOUT_SEC`。

修改 CLI 參數解析時須保持這組參數可用。上線 Path 2 兩段交易版本時，執行官從 `/opt/dex-arb/shared/watch.env` 的 `WATCH_ARGS` 移除 `--atomic-deposit-ptb`。若舊參數仍存在，
嚴格模式的 CLI 不會因它啟動失敗：每個程序忽略該參數並發出一次 `deprecated_option_ignored` 警告。Path 2 一律分兩筆交易；多所 watch 與 Gate、Bybit、Bitget 單所 watch 的 Path 1 回充行為不變。
若單獨執行 KuCoin watch 或手動指令原本靠舊旗標回充 Path 1，改用 `--return-sui-to-cex`。

部署移除 20 USDT 確認規則的版本後，執行官從 `/opt/dex-arb/shared/watch.env` 的 `WATCH_ARGS` 移除 `--confirm-over-limit`。舊旗標仍會被接受並忽略，每個程序警告一次。實盤仍須 `--live --confirm-live`；
單筆金額由 `--usd`、資金配置、深度動態 sizing 與 100 USDT 硬上限控制。
程式不再讀取 `maxAutoExecuteUsdt` 與 `overThresholdPolicy`，東京 `shared` 設定檔保留這兩個舊欄位不影響執行。

## 指令

在本機 checkout 執行，目標必須是 HEAD 且等於 `origin/master`。

```sh
scripts/deploy-vps.sh --dry-run        # 本機完整檢查、印出計畫，再唯讀檢查 VPS 現況
scripts/deploy-vps.sh --dry-run-local  # 只在本機，不連 VPS
scripts/deploy-vps.sh [<sha>]
scripts/deploy-vps.sh --status
scripts/deploy-vps.sh --rollback [<sha>] [--force]   # 省略 SHA 時回到 previous
```

`--dry-run` 把檢查程式從 stdin 交給 VPS 上的 node 執行，不寫檔、不取鎖、不動服務。它讀 symlink、帳本、journal、`systemctl show` 與公開看板，輸出 `node_modules` 是否共用、目前是否空檔，以及把驗證標準套在線上版本的結果。
發現問題時仍以 0 結束，請看輸出內容。

| 環境變數 | 預設 | 用途 |
| --- | --- | --- |
| `IDLE_TIMEOUT_SEC` | 300 | 等空檔上限 |
| `IDLE_QUIET_SEC` | 120 | 這段時間內不得有 `scan_deferred_active_trade` |
| `IDLE_TICK_MAX_AGE_SEC` | 120 | 各走廊最新 `watch_tick` 的最大年齡 |
| `VERIFY_TIMEOUT_SEC` | 180 | 驗證上限 |
| `VERIFY_ROUNDS` | 3 | 每條走廊連續健康輪數，最少 3 |
| `EXPECTED_SCANNED` | `kucoin-sui=14,gate-sui=16,bybit-sui=3,bitget-sui=6,mexc-sui=8` | 各走廊 `scanned` 下限。見 `deploy/expected-scanned.json`，容許少量下架。設定後整組取代，未列的走廊須大於 0 |
| `DASHBOARD_TIMEOUT_SEC` | 120 | 事後確認公開看板的等待上限 |
| `VERIFY_MODE` | `live` | 預期的 `watch_tick.mode` |
| `DEPLOY_ALLOW_PARKED` | 0 | 設 1 時略過待對帳交易 |

`mexc-sui` 在 Stage 1 設為 `enabled: false`，未達 `loop` 時列為選填。全所監控會記錄 `corridor_skipped`，原因為 `corridor_disabled`。此時不要求 tick，既有走廊仍合計使用 10000 bps。
[完成 MEXC 唯讀契約確認](adding-a-cex.md#mexc-唯讀契約確認)並取得新的額度分配決定後才可啟用。通過三關後，每輪至少要掃描 8 個標的。

## 上線步驟

判斷邏輯在 `src/ops/deployPlan.ts`，讀取在 `src/ops/deployHost.ts`，切換在 `src/ops/deployRemote.ts`，隨每次部署或回滾上傳。

1. **驗版本**：確認工作區乾淨、目標是 `origin/master`，在本機跑 `npm run rollout -- local-checks`（內含完整 `npm run check`），產出綁定 SHA 的證明。
2. **建 release**：把 `git archive <sha>` 解到暫存目錄，逐檔比對 sha256，再移入 `/opt/dex-arb/releases/<短sha>/`，並自動寫入 `RELEASE_SHA`（完整 SHA）與 `CHECK_PROOF.json`。證明缺少或 SHA 不符就中止。
   若 release 目錄已存在且 `RELEASE_SHA` 相同，依本次上傳的 `manifest.sha256` 重新驗證檔案雜湊，並檢查全部共用 symlink 與 `node_modules`；驗證通過才以本次證明覆寫 `CHECK_PROOF.json` 並沿用該目錄，失敗就中止。
   該版本已在執行時不重啟。`RELEASE_SHA` 不同或缺少就中止。
3. **node_modules**：只比對 `dependencies`、`devDependencies` 與 `package-lock.json`。三者與線上版相同就共用線上版的 `node_modules`，否則在新 release 內執行 `npm ci --omit=dev`。
   `description`、`scripts` 的變動不影響。
4. **smoke check**：在 VPS 只載入 `watch`、看板與閉環入口，不執行。
5. **symlink**（先移除同名的版控檔）：

   | release 內路徑 | 指向 |
   | --- | --- |
   | `.env` | `/opt/dex-arb/shared/.env`（權限 600） |
   | `config/wallets.json` | `/opt/dex-arb/shared/config/wallets.json`（權限 600） |
   | `config/rules.json` | `/opt/dex-arb/shared/config/rules.json` |
   | `src/bots/executor/bot.config.json` | `/opt/dex-arb/shared/config/bot.config.json` |
   | `ledger` | `/opt/dex-arb/shared/ledger`（`*-sui-exec.jsonl`、`rollout/*.json`） |
   | `node_modules` | 共用的 `node_modules`，目前在 `/opt/dex-arb/releases/9cdead7/node_modules` |

   `config/chains.json` 與 `config/roadmap.json` 用 release 自帶的版本。
6. **等空檔**（部署時）：`ledger/*-sui-exec.jsonl` 沒有未終結的 `tradeId`、近 2 分鐘沒有 `scan_deferred_active_trade`、線上版每條走廊在 2 分鐘內都有 `watch_tick` 且 `activeSlots` 為 0。
   缺 `watch_tick` 或缺 `activeSlots` 一律視為不空閒。空檔只檢查必過走廊：選填走廊（rollout 未達 `loop`，或近期最後狀態是 `corridor_skipped`／`corridor_paused`）不列入 tick 與延後掃描判斷，
   但仍列在 `idle.optional`。被跳過的走廊永遠不會有 tick，列入就會一直等到逾時。多所模式下 `activeSlots` 恆為 0，不能只看它。逾時就中止，不切換。
7. **原子切換**：`previous` 指向目前的 `current`；用 `ln -sfn` 建暫存連結再以 `mv -T` 取代 `current`；`sudo systemctl restart dex-arb-watch.service`。腳本不改 systemd 單元。
8. **驗證**：`current` 與程序 cwd 是新 release，MainPID 已更換、`ActiveState=active`、`NRestarts=0`；每條預期走廊（release 內的走廊加上 `EXPECTED_SCANNED` 所列）連續 3 輪 `ready: true`、
   `mode: live`、`scanned` 達標；預期走廊出現 `corridor_skipped`，或有 `corridor_paused`、`watch_rejected` 即失敗。
   - 必過與否依 rollout 收據判斷（`src/ops/deployStage.ts`）。收據在 `/opt/dex-arb/shared/ledger/rollout/<corridor>.json`，也就是 `<release>/ledger/rollout/`，看 `stage` 欄位。
     `stage` 為 `loop` 的走廊必過。`kucoin-sui`、`gate-sui`、`bybit-sui` 是基準清單，即使收據讀不到也必過。其餘走廊在 `stage` 未達 `loop`、收據不存在或讀不到時列為選填：允許 `corridor_skipped`、
     `corridor_paused`，不檢查 `scanned` 下限，也不要求 tick。輸出會列出每條走廊的 `required`／`optional` 與 stage，選填走廊另列 `status=`，
     例如 `bitget-sui: optional (stage=none) status=corridor_skipped:bitget_credentials_missing`。`--dry-run` 的 `liveHealth` 也會列出這些欄位。
     判斷對象是被檢查的那個 release：`EXPECTED_SCANNED` 或預期清單裡有、但該 release 沒有這條走廊時（例如舊版沒有 `bitget-sui`），視為選填並標 `status=absent`，不算錯誤。dry-run 與回滾後的驗證都用這套分類，
     收據同樣讀 `shared/ledger/rollout`。
9. **看板**：`sudo systemctl start dex-arb-dashboard.service` 後 `Result=success`。到這裡就算上線成功。
   `status.json` 的 `operations.corridors[]` 另有 `state` 與 `reason`：憑證未設定為 `skipped`（例如 `bitget_credentials_missing`），
   未達 `loop` 為 `paused`（`rollout_required_loop`），其餘為 `active`。只寫固定代碼，不寫任何機密或環境變數值。看板走廊表會顯示狀態欄。
10. **事後確認**：每 15 秒讀一次 https://abclf5566.github.io/dex-arb-dashboard/status.json，看 `commit` 是否等於新短 SHA，最多 120 秒。GitHub Pages 快取最長 10 分鐘，所以沒對上只警告，不回滾，稍後人工再看一次。

每所第一筆實盤 Path 2 要記錄兩段交易的 txDigest、兩筆 gas，確認第二筆 txDigest 等於交易所的 walletTxId／recordId，並記錄入帳時間（UTC+8）。任何一所異常，先停用該所 Path 2 並回報，見 [事故排查](incident-playbook.md)。

## 閉環帳本

預設為 `ledger/closed-loop/<venue>.jsonl`，東京機上即 `/opt/dex-arb/shared/ledger/closed-loop/<venue>.jsonl`。
可用環境變數 `CLOSED_LOOP_LEDGER_DIR`（絕對目錄）或 CLI `--ledger <絕對路徑>` 覆寫，CLI 優先；看板也要設定相同的環境變數。看板發布時帶 `--include-closed-loops`，合併新目錄與仍存在的舊 `/tmp` 帳本，同一筆交易只算一次。
自訂帳本可用 `scripts/export-dashboard.ts --closed-loop-ledger <檔案>` 合併。帳本不進 git。

搬遷時先確認沒有閉環測試在執行，以 `ubuntu` 身分：

```sh
umask 077
install -d -m 700 /opt/dex-arb/shared/ledger/closed-loop
cd /opt/dex-arb/shared/ledger/closed-loop
for pair in kucoin:dex-arb-closed-loop-test gate:dex-arb-gate-loop bybit:dex-arb-bybit-sui-loop bitget:dex-arb-bitget-sui-loop mexc:dex-arb-mexc-sui-loop; do
  venue=${pair%%:*}; old=/tmp/${pair#*:}.jsonl
  [ -e "$old" ] || continue
  if [ -e "$venue.jsonl" ]; then echo "目標已存在，停止：$venue.jsonl"; break; fi
  cp -p "$old" "$venue.jsonl" && cmp "$old" "$venue.jsonl"
done
```

其他用 `--ledger` 建立的自訂 `/tmp/*.jsonl` 另存到備份目錄，不要直接併入；需要時用 `--closed-loop-ledger` 個別檢查。確認看板與對帳無誤後，保留舊檔直到重開機自然清除。舊檔若有未決交易而新帳本沒有，
執行閉環測試會回報 `closed_loop_legacy_ledger_migration_required`。回滾到舊版前，舊版仍讀寫 `/tmp`，要先核對新目錄中後來新增的紀錄。

## 回滾

規則只有一條：`previous` 永遠指向剛離開的版本。

- **自動回滾**：第 8、9 步失敗時，依下方回滾空檔規則等待（略過待對帳交易，逾時仍回滾並警告），把 `previous` 指向失敗的版本以供追查，再把 `current` 切回舊版、重啟並重做第 8、9 步，最後以非零結束。
- **手動回滾**：`scripts/deploy-vps.sh --rollback [<sha>]` 依下方回滾空檔規則等待，把 `previous` 指向目前版本，再切到目標並做第 8、9 步。失敗時同樣自動切回。
- 回滾後再執行一次不帶 SHA 的 `--rollback` 會切回剛才離開的版本。要退到更早的版本請指定 SHA。

回滾到 `9ae52f9` 之前的版本（例如 `41e4bab`）時，必須同時在 `/opt/dex-arb/shared/watch.env` 處理以下參數，並讓服務重新啟動後載入新參數。手動回滾請在執行回滾前先改好；自動回滾後立即補改並重啟。

- `--confirm-over-limit`：加回 `WATCH_ARGS`，否則超過 20 USDT 的交易會被拒絕。若東京 `shared` 目錄的 `config/rules.json` 或 `config/bot.config.json` 已刪除舊欄位，也須經老闆授權後補回，舊版讀不到時會拒絕實盤。
- 在 `41e4bab`，正式環境的 `--venue=all` 啟用 router，`scripts/watch.ts` 自動加上 `--atomic-deposit-ptb`。
  Path 2 會在同一筆 PTB 把換幣產出直接送到交易所充值地址，Path 1 也會回充 SUI，錢包不會留下這筆 SUI。
  Gate、Bybit、Bitget 單所模式也會依 `atomicDeposit` 自動加上旗標。只有單獨執行 KuCoin 才需手動加回。`c437008` 起忽略此旗標。

回滾至 `b862e69` 之前的版本時，部署程式會嘗試先更新 `shared/dashboard-pages` 的 `origin/main`。
若舊版推送仍因 `stale info` 被拒，確認遠端提交來源後，用看板部署金鑰手動更新追蹤分支。

```sh
sudo -u ubuntu env GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=8 -o IdentitiesOnly=yes -i /opt/dex-arb/shared/dashboard_deploy_key" \
  git -C /opt/dex-arb/shared/dashboard-pages fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
```

舊版 `--live-balances` 匯出會逐一查詢所有交易所，在舊主機上負載較高。

回滾空檔規則：

- 服務不是 `active`，或所有走廊都沒有近期 `watch_tick`：立即回滾。帳本若有未終結交易只發出警告。
- 服務運行中：只有部分走廊缺 `watch_tick` 不擋。有未終結交易、近期 `scan_deferred_active_trade` 或 `activeSlots` 大於 0 時最多等 5 分鐘，逾時中止。加 `--force` 可略過等待。

回滾到不支援 Path 2 兩段交易的版本前，先處理所有 `sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed`，並確認舊版能讀取這些狀態。不要刪舊 release；`9cdead7` 存放共用 `node_modules`，
必須保留。若改過走廊設定或帳本格式，回滾前確認舊版能讀。

## 補寫手動部署的證明

手動部署的 release 沒有 `CHECK_PROOF.json` 時，只有要重跑第 1 關才需要補。

```sh
# 本機：checkout 到該 release 的 commit
git switch --detach <sha>
npm run rollout -- local-checks --proof /tmp/CHECK_PROOF.json
git rev-parse HEAD >/tmp/RELEASE_SHA
scp /tmp/CHECK_PROOF.json /tmp/RELEASE_SHA grok-arb-2gb:/opt/dex-arb/releases/<短sha>/
```

`RELEASE_SHA` 必須是完整 40 碼，且開頭與目錄名相同。

## 預檢

`node scripts/watch.ts --venue=all --preflight --live --confirm-live --usd 10` 只檢查設定、驗收收據與帳本，不連交易所。拿掉 `--preflight` 就會進入實盤。

## 看板快照與發布

由執行官在空檔先部署會保留遠端 `.github/` 的新版發布器。版本 symlink 不會安裝 systemd 單元。核對 override 後，只有 service 單元有改動才從新版目錄執行以下指令。

```sh
sudo install -m 0644 deploy/dex-arb-dashboard.service /etc/systemd/system/ && sudo systemctl daemon-reload
```

帳本與快照的通知程式在 watch 內執行，切版後須重啟 watch，再重啟看板 path 和 timer。

```sh
sudo systemctl restart dex-arb-watch.service
sudo systemctl restart dex-arb-dashboard.path dex-arb-dashboard.timer
systemctl status --no-pager dex-arb-dashboard.path dex-arb-dashboard.timer
```

Pages 切換順序如下。

1. 確認新版發布器已上線，舊版發布程序已結束。
2. 將 `deploy/dashboard-pages.yml` 以 `.github/workflows/pages.yml` 推到**看板倉庫**的 `main`。核對遠端差異與來源後，將該提交完整 SHA 另起一行追加至 `DASHBOARD_DIR/.published-commits`，以通過未知提交檢查。
3. 將看板倉庫 Settings → Pages 的來源改為 GitHub Actions。
4. 在 Actions 對 `main` 手動執行 `pages` 的 `workflow_dispatch`，確認部署成功。後續推送至 `main` 會自動部署。

回滾至不會消費 `dashboard.pending` 的舊版前，先 `sudo systemctl disable --now dex-arb-dashboard.path`，以免標記一直存在觸發重啟，保留原本 timer。驗證新版本時，`.path` 應在無待辦時顯示 `waiting`。若改用不同共享目錄，
`PathExists` 與 `LEDGER_DIR` 必須指向同一帳本目錄。

- 實盤帳本只在交易結果落盤後通知，包含 `settled`、`aborted`、`manual_reconcile_required`、`outcome=gas_only` 或有有限數值 `realizedUsd` 的 `failed`。中間狀態不通知。
  快照首次寫入及其後充提限制或掃描 `ready` 變動才通知。餘額、幣價與掃描幣數由每 5 分鐘的 timer 補查，也會隨其他事件更新。詳見[交易生命週期](execution-lifecycle.md#帳本)。
- systemd 啟動發布器前預設等 30 秒，可在 `shared/dashboard.env` 設定 `DASHBOARD_COALESCE_SEC`。期間共用同一標記。取鎖後先移除標記才讀資料，發布中的新事件留給下一輪。定時補查也處理服務異常、台北跨日與驗收收據變動。
  輸入未變時略過帳本和損益重算，僅時間、記憶體或掃描耗時變化時不重寫輸出。
- `--watch-snapshot` 與舊名 `--live-balances` 僅讀本機。`watch.scans` 顯示事件取樣時間、是否完成、耗時、掃描幣數與受限或未確認的充提方向。快照心跳、USDT、鏈上 SUI、價格在匯出時有效 120 秒，交易所 SUI 有效 10 分鐘。
  共用錢包和參考價各取最新一筆。必跑走廊缺值、快照過期或有在途交易時，`capital.totalUsd` 為 `null`。看板顯示取樣時間與缺漏，不回退到舊餘額。兩個旗標都省略時保留原有的離線帳本檢視。
- 在 `ledger/.dashboard/` 下按來源檔記錄已讀位移及每筆實盤交易的最新狀態。冷啟動分段讀取，追加時檢查舊末端與檔案身分，只解析新行。輪替、縮短、快取損壞時重建。若帳本末行不完整，沿用上次成功發布的檔案，下一輪重試。勿公開快取、帳本或工作目錄。
- 公開端由 `scripts/publish-dashboard.sh` 加互斥鎖，匯出、抓取、推送分別限時 40、20、25 秒，systemd 上限含等待共 180 秒。暫存 Git 索引只加入三個公開檔案與抓取到的遠端 `main` 原有的整個 `.github/`，不從應用倉庫加入 workflow。限定 `main` 仍為該版本才推送單一提交。若推送確認遺失、抓取失敗或有人並行推送，
  下一輪重新抓取。不要手動強推。只有遠端確認成功才記錄 `.published`，內容相同時會在建立 Git 倉庫前退出。若遠端被外部變更，需要重新同步時，移走 `DASHBOARD_DIR/.published` 再啟動一次 service。
  若出現 `dashboard_remote_unknown`，先人工確認遠端內容與來源，確認可覆蓋後再將完整 SHA 另起一行追加至 `DASHBOARD_DIR/.published-commits`。
- 已移除每小時 8+2 次配額及 `dashboard_deferred`。公開頁可見時每分鐘檢查內容，每 30 秒以瀏覽器時鐘更新資料時間，超過 10 分鐘轉紅。內容未變時取樣時間可能不變，請查本機快照與 journal 確認服務狀態。
- 驗收時查看 `journalctl -u dex-arb-dashboard.service` 的 `dashboard_export_seconds`、`total_seconds` 與失敗訊息，核對公開 `status.json` 的版本、`watch.complete`、`oldest`、
  `missing` 及各走廊時間。至少比較前後各 30 分鐘的掃描逾時率、中位數、看板 CPU 與主機 CPU steal。若發布異常，先暫停看板 path 與 timer 排查，保留交易與對帳。

### 本機近即時檢視

選用 `--follow` 監聽快照、帳本及驗收收據，在 250 毫秒內合併多筆通知，每分鐘補查檔案和時效。瀏覽器可見時每 5 秒檢查本機內容，資料有變才重繪。這個模式沒有 Git 推送或網路監聽埠。只在需要觀察時使用，請在版本目錄用有權讀取快照的帳戶執行。

```sh
preview=$(mktemp -d)
cp dashboard/index.html "$preview/"
echo "$preview"
node scripts/export-dashboard.ts --follow --ledger-dir ledger --include-closed-loops --out "$preview/status.json"
```

如要用瀏覽器檢視，在另一終端用 `python3 -m http.server 8787 --bind 127.0.0.1 --directory <上面輸出的目錄>`，僅提供該目錄。遠端僅經已授權的 SSH 隧道連入。停止觀察時結束兩個程序。版本切換後要重開預覽。東京預設維持單次匯出，不常駐預覽程序。

### 正式帳本更正與 Path 1 退出

- 已結算 Path 1 交易之追加式更正使用 `scripts/reconcile.ts --correct-settled`，卡住庫存之 Path 1 退出使用 `scripts/exec-kucoin-sui.ts --exit-path1-trade-id`（均預設預覽、加 `--confirm` 才執行）；完整指令與錯誤代碼見 [incident-playbook.md](incident-playbook.md)。
