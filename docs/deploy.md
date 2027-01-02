# 部署與回滾

限授權套利錢包執行官部署。建立地址及動用資金須另取得明確授權。

## 實盤預檢

部署在本機執行 `npm run check`，核對工作區與提交後寫入 `CHECK_PROOF.json`。遠端核對 SHA 和通過結果。
部署驗證讀取受檢版本的走廊設定，`enabled` 未填或為 `true` 時必須通過。缺憑證而跳過的啟用走廊會使驗證失敗。

- 用 `watch_start` 的 `source` 與 `limitCents` 核對正常額度。設定 `ARB_TOTAL_USD_CENTS` 時按 `allocationBps` 分配，否則取 `--usd`。單筆最高 100 USDT。
- 閉環預設只規劃。授權後加 `--execute` 交由 watch 執行，與自動交易共用路徑槽位、限流器、執行報價和資金檢查。
- `--direct` 在呼叫程序中執行。直接動款前先停同帳戶的 watch，以免跨程序競用資金。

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
`--prepare-only` 印出預備版本路徑，再以相同 SHA 執行一般部署即可切換。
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

`mexc-sui` 已啟用，專用錢包 `sui-mexc-01`。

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

`liveHealth` 分別檢查必過與選填走廊（`tests/deploy-stage.test.ts`）。

各所首筆 Path 2 記兩筆 `digest`、gas、入帳時間（UTC+8）。第二筆須符 `walletTxId`／`recordId`，異常停該所 Path 2 並回報。

`depositCreditTimeoutMin` 是入帳告警門檻，KuCoin 30 分鐘、Gate 與 Bitget 15 分鐘、Bybit 與 MEXC 10 分鐘。
調整前以同一筆交易的 digest 核對帳本提交時間與交易所入帳時間，按交易所留存延遲樣本。逾時只告警，禁止據此重送。

閉環預設 `ledger/closed-loop/<venue>.jsonl`，禁進 git。`--ledger` 優先於 `CLOSED_LOOP_LEDGER_DIR`（限絕對路徑）。實盤限該走廊的設定檔名，或隔離的 `closed-loop` 目錄下的 JSONL 檔。
看板預設讀取並去重閉環帳本，損益另列，保留 `--include-closed-loops` 相容舊指令。
自訂用 `scripts/export-dashboard.ts --closed-loop-ledger <檔案>`。

## 回滾

- `--rollback` 預設回 `previous`。先驗設定與帳本相容性。舊版不支援分筆須先處理 `sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed` 並確認可讀。勿刪舊版。

## 啟動前檢查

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
