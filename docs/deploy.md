# 部署與回滾

限授權套利錢包執行官部署。禁止複製或手填驗收收據。

## 走廊驗收與 canary

新走廊須在正式目錄依序通過 `checks`、`contract` 與兩路實盤閉環。建立地址及動用資金前須取得明確授權。
閉環使用專用帳本，只有加上 `--execute` 並通過結算驗證才會寫入 `loop` 收據。試跑只做規劃。

```sh
npm run rollout -- checks --venue <venue>
npm run rollout -- contract --venue <venue> --symbol A --create-address
npm run test:closed-loop -- --venue <venue> --mode both --path1-symbol A --path2-symbol B --usd N --execute
```

既有走廊升版改用 canary，無須逐版重跑專用閉環。保留原有 `loop` 收據，重跑 `checks` 會覆寫收據並清除分路進度。
收據須有效且綁定相同錢包地址和交易所 API 金鑰。缺件或綁定不符會阻擋啟動，須重新驗收。

- `watch_start` 的 `rollout` 為 `loop` 表示收據符合本版，使用正常額度。
- 舊版收據啟動 `canary`，額度取正常預算與走廊 `loop.legUsd` 的較小值，KuCoin 為 2.5 美元，Gate 為 5 美元。
- 監控沿用現有交易條件與停機規則。若要交易失敗即停，請勿使用 `--disable-circuit-breaker`。沒有機會或只結算一路時，持續限額監控。
- 各路只計首筆實盤紀錄為本版 `planned` 的首次結算，交易 ID 存於 `ledger/rollout/<id>.paths.json`。啟動與結算時會清除不符的進度。
  兩路均結算且 ID 相異時，自動寫入本版 `loop` 收據、清除進度並恢復正常額度。查 `canary_promoted` 的 `limitCents` 確認。

## 環境

`grok-arb-2gb`（Ubuntu 24.04，2 GB），帳號 `ubuntu`，Node `v24.24.0`，固定 IP `57.182.164.160`。
禁跑 `npm run check` 或完整測試，以免 `tick_timeout`。
冒煙只載入 `watch`、看板與閉環入口。`scripts/watch.ts $WATCH_ARGS` 讀 `shared/.env` 和 `shared/watch.env`。

```sh
WATCH_ARGS="--venue=all --interval-sec 5 --concurrency 6 --symbols ALL --paths 1,2 --usd 50 --min-edge-bps 50 \
--live --confirm-live --proxy direct"
```

多走廊隔 3 秒啟動，逾時 60 秒（單所 30 秒），可設 `--tick-timeout-sec 90`。KuCoin 回充用 `--return-sui-to-cex`。

`scripts/deploy-vps.sh` 支援 `[<sha>]`、
`--prepare-only [<sha>]`、`--dry-run`、`--dry-run-local`、`--status`、`--rollback [<sha>] [--force]`。
`--prepare-only` 印出預備版本路徑供 replay 使用，再以相同 SHA 執行一般部署即可切換。
`--dry-run` 回 0 仍須看報告。

| 變數 | 預設 |
| --- | --- |
| `IDLE_TIMEOUT_SEC` | 300 |
| `IDLE_QUIET_SEC` | 120（禁 `scan_deferred_active_trade`） |
| `IDLE_TICK_MAX_AGE_SEC` | 120（`watch_tick`） |
| `VERIFY_TIMEOUT_SEC` | 180 |
| `VERIFY_ROUNDS` | 3（下限） |
| `EXPECTED_SCANNED` | 依各走廊 `expectedScanned` 產生，可用 `id=數量` 覆寫 |
| `DASHBOARD_TIMEOUT_SEC` | 120 |
| `VERIFY_MODE` | `live` |
| `DEPLOY_ALLOW_PARKED` | 0（1 略過待對帳交易） |

`mexc-sui` 已啟用，專用錢包 `sui-mexc-01`，首次實盤須過三關。

## 上線

部署檢查的提交與 `origin/master` 相同，故 `src/` 淨增量為 0；Windows 的 Docker 檢查透過 `ARB_SRC_BASE_LINES` 接收基準行數，缺少時檢查失敗。

部署時驗證封存檔、重用版本、依賴快取與共用設定連結（`tests/deploy-vps.test.ts`）。

根目錄 `/opt/dex-arb/`。清理後只在保留數量超過清單長度時警告，額外保留的 current、previous 和依賴版本不計入。

| 版本內路徑 | 連結目標 |
| --- | --- |
| `.env` | `shared/.env`（600） |
| `config/wallets.json` | `shared/config/wallets.json`（600） |
| `config/rules.json` | `shared/config/rules.json` |
| `src/bots/executor/bot.config.json` | `shared/config/bot.config.json` |
| `ledger` | `shared/ledger` |
| `node_modules` | `shared/node_modules/<package-lock sha256>/` |

快取內用 `node_modules -> .` 解析間接依賴。

部署附帶重播歷史，`rollout` 載入環境值時不覆寫或輸出（`tests/rollout-checks.test.ts`）。

`liveHealth` 分別檢查必過與選填走廊（`tests/deploy-stage.test.ts`）。

各所首筆 Path 2 記兩筆 `digest`、gas、入帳時間（UTC+8）。第二筆須符 `walletTxId`／`recordId`，異常停該所 Path 2 並回報。

`depositCreditTimeoutMin` 是入帳告警門檻，KuCoin 30 分鐘、Gate 與 Bitget 15 分鐘、Bybit 與 MEXC 10 分鐘。
調整前以同一筆交易的 digest 核對帳本提交時間與交易所入帳時間，按交易所留存延遲樣本。逾時只告警，禁止據此重送。

閉環預設 `ledger/closed-loop/<venue>.jsonl`，禁進 git。`--ledger` 優先於 `CLOSED_LOOP_LEDGER_DIR`（限絕對路徑）。
看板預設讀取並去重閉環帳本，損益另列，保留 `--include-closed-loops` 相容舊指令。
自訂用 `scripts/export-dashboard.ts --closed-loop-ledger <檔案>`。

## 回滾

- `--rollback` 預設回 `previous`。先驗設定與帳本相容性。舊版不支援分筆須先處理 `sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed` 並確認可讀。勿刪舊版。

## 補證（40 碼 SHA 以目錄名開頭）

```sh
git switch --detach <sha>
npm run rollout -- local-checks --proof /tmp/CHECK_PROOF.json
git rev-parse HEAD >/tmp/RELEASE_SHA
scp /tmp/CHECK_PROOF.json /tmp/RELEASE_SHA grok-arb-2gb:/opt/dex-arb/releases/<短sha>/
```

`node scripts/watch.ts --venue=all --preflight --live --confirm-live --usd 10` 移除 `--preflight` 即實盤。

## 看板快照與發布

核對 `override`，僅 `service` 變更才安裝。

```sh
sudo install -m 0644 deploy/dex-arb-dashboard.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl restart dex-arb-watch.service
sudo systemctl restart dex-arb-dashboard.{path,timer}
systemctl status --no-pager dex-arb-dashboard.{path,timer}
```

`.path` 閒置為 `waiting`。`PathExists` 須符 `LEDGER_DIR`。
回滾至無標記版前執行 `sudo systemctl disable --now dex-arb-dashboard.path`，保留 `timer`。

- 看板合併交易與狀態變更事件，心跳不觸發發布（`tests/dashboard-events.test.ts`）。
- 匯出、抓取、推送限 40、20、25 秒，含等待限 180 秒。只推三個公開檔與遠端原有 `.github/`，禁止洩密。
  `main` 未變才推單一提交，失敗下輪重抓，禁止強推。相同略過，遠端確認才記 `DASHBOARD_DIR/.published`，重同步先移走再啟動。
  遠端已有提交但缺少紀錄時也會拒絕發布。
  遇 `dashboard_remote_unknown` 須核對來源與內容，確認可覆蓋才將完整 SHA 獨行追加至 `DASHBOARD_DIR/.published-commits`。
- `journalctl -u dex-arb-dashboard.service` 查 `dashboard_export_seconds`、`total_seconds`。
  核對 `status.json` 版本、`watch.complete`、`oldest`、`missing` 與 `watch.scans`。
  查 `operations.corridors[].state` 和 `reason`。
異常只停看板 `path`、`timer`。

金鑰為 `/opt/dex-arb/shared/dashboard_deploy_key`。複製 `deploy/dashboard-pages.yml` 至看板庫 `.github/workflows/pages.yml`，
在 `main` 觸發 Pages 的 `workflow_dispatch`。

### 本機預覽

```sh
preview=$(mktemp -d)
cp dashboard/index.html "$preview/"
echo "$preview"
node scripts/export-dashboard.ts --follow --ledger-dir ledger --include-closed-loops --out "$preview/status.json"
```

另跑 `python3 -m http.server 8787 --bind 127.0.0.1 --directory <輸出目錄>`。遠端限授權 SSH 隧道，用畢關閉。
