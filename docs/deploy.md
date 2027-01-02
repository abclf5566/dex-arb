# 部署與回滾

限授權套利錢包執行官部署。新所在正式目錄跑 `npm run rollout -- checks／contract`，禁複製測試收據。
僅改驗證、Path 1、2 均在 7 天內結算，可用 `npm run rollout -- replay --venue <venue>`。改資金流程或重播遭拒須實盤重跑三關。

## 環境

`grok-arb-2gb`（Ubuntu 24.04，2 GB），帳號 `ubuntu`，Node `v24.24.0`，固定 IP `57.182.164.160`。禁跑 `npm run check` 或完整測試，以免 `tick_timeout`。冒煙只載入 `watch`、看板與閉環入口。`scripts/watch.ts $WATCH_ARGS` 讀 `shared/.env` 和 `shared/watch.env`。

```sh
WATCH_ARGS="--venue=all --interval-sec 5 --concurrency 6 --symbols ALL --paths 1,2 --usd 50 --min-edge-bps 50 \
--live --confirm-live --disable-circuit-breaker --proxy direct"
```

多走廊隔 3 秒啟動，逾時 60 秒（單所 30 秒），可設 `--tick-timeout-sec 90`。KuCoin 回充用 `--return-sui-to-cex`。

`scripts/deploy-vps.sh` 支援 `[<sha>]`、`--dry-run`、`--dry-run-local`、`--status`、`--rollback [<sha>] [--force]`。
`--dry-run` 回 0 仍須看報告。

| 變數 | 預設 |
| --- | --- |
| `IDLE_TIMEOUT_SEC` | 300 |
| `IDLE_QUIET_SEC` | 120（禁 `scan_deferred_active_trade`） |
| `IDLE_TICK_MAX_AGE_SEC` | 120（`watch_tick`） |
| `VERIFY_TIMEOUT_SEC` | 180 |
| `VERIFY_ROUNDS` | 3（下限） |
| `EXPECTED_SCANNED` | `kucoin-sui=14,gate-sui=16,bybit-sui=3,bitget-sui=6,mexc-sui=8`（其餘 > 0） |
| `DASHBOARD_TIMEOUT_SEC` | 120 |
| `VERIFY_MODE` | `live` |
| `DEPLOY_ALLOW_PARKED` | 0（1 略過待對帳交易） |

`mexc-sui` 已啟用，專用錢包 `sui-mexc-01`，實盤須過三關。

## 上線

1. 本機乾淨且 `HEAD=origin/master`，跑 `npm run rollout -- local-checks`。
2. 解開 `git archive <sha>`，逐檔驗 SHA256 後移入 `releases/<短sha>`，寫 `RELEASE_SHA`、`CHECK_PROOF.json`。重用先驗 SHA、`manifest.sha256`、連結與依賴再更新證明。缺證或不符即停。同版不重啟。
3. 依 `package-lock.json` 原檔 SHA256 選快取。未命中時在暫存目錄跑 `npm ci --omit=dev --no-audit --no-fund`，成功才移入。
4. 依表以連結取代同名版控檔。重用時更新依賴連結，驗證或補建執行官設定連結。缺共用設定即停。
5. `ledger/*-sui-exec.jsonl` 須無未決交易。必過走廊須無延後掃描、`tick` 有效且 `activeSlots=0`（多所恆為零）。近期跳過或暫停者免查後兩項。逾時中止。
6. `previous` 指向原版。`ln -sfn` 建暫存連結，`mv -T` 原子替換 `current`，再跑 `sudo systemctl restart dex-arb-watch.service`。
7. `current`、`cwd` 須指新版，`MainPID` 已換、`ActiveState=active`、`NRestarts=0`。必過走廊每輪須 `ready`、模式正確且 `scanned` 達標。跳過、暫停或 `watch_rejected` 即失敗。
8. `sudo systemctl start dex-arb-dashboard.service`，`Result=success`。每 15 秒查公開版本，逾時告警並複查。

根目錄 `/opt/dex-arb/`，部署成功（含同版）按 `RELEASE_SHA` 修改時間（缺時用目錄）保留最新 N 版，N 為 `config/retained-releases.json` 筆數。另保留 `current`、`previous` 及依賴的舊版，不刪共用快取。清理後列出僅倉庫、僅東京有的版本，不改清單。

| 版本內路徑 | 連結目標 |
| --- | --- |
| `.env` | `shared/.env`（600） |
| `config/wallets.json` | `shared/config/wallets.json`（600） |
| `config/rules.json` | `shared/config/rules.json` |
| `src/bots/executor/bot.config.json` | `shared/config/bot.config.json` |
| `ledger` | `shared/ledger` |
| `node_modules` | `shared/node_modules/<package-lock sha256>/` |

快取內用 `node_modules -> .` 解析間接依賴。

本機從 Git 產生 `REPLAY_HISTORY.json`（完整 SHA、各走廊 revision 最新 commit 至部署版的檔案差異），新建、重用皆寫入。無 `.git` 時 `rollout replay` 核對 `RELEASE_SHA` 後用此檔。無法解析報 `cannot_resolve_receipt_revision`。

`rollout` 讀版本 `.env`，缺時讀 `shared/.env`，皆缺仍繼續。不覆寫或輸出環境值。缺帳戶綁定報 `missing_account_binding`。

`liveHealth` 列目標版 `stage`（含回滾、`--dry-run`）。KuCoin、Gate、Bybit 或 `shared/ledger/rollout/<corridor>.json` 為 `stage=loop` 者必過（`required`）。`optional` 列 `status=`、`idle.optional`，允許 `corridor_skipped`、`corridor_paused`，免查 `tick`、`scanned`。缺走廊列 `status=absent`。

各所首筆 Path 2 記兩筆 `digest`、gas、入帳時間（UTC+8）。第二筆須符 `walletTxId`／`recordId`，異常停該所 Path 2 並回報。

新閉環按兩市場下單下限與提幣下限（Path 1 目標幣、Path 2 SUI，按賣一價）調高金額，超限中止，續跑維持原額。
閉環預設 `ledger/closed-loop/<venue>.jsonl`，禁進 git。`--ledger` 優先於 `CLOSED_LOOP_LEDGER_DIR`（限絕對路徑）。`--include-closed-loops` 合併各所共用閉環帳本並去重。自訂用 `scripts/export-dashboard.ts --closed-loop-ledger <檔案>`。

## 回滾

- `--rollback` 預設回 `previous`。先驗設定與帳本相容性。舊版不支援分筆須先處理 `sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed` 並確認可讀。勿刪舊版。
- 非 `active` 或全無近期 `tick` 即回滾，未決只告警。部分缺 `tick` 不擋。未決、近期延後掃描或 `activeSlots>0`，等 300 秒後中止。`--force` 略過等待。
- 步驟 7、8 任一失敗自動回滾，略過待對帳，逾時仍切回告警。重驗回非零碼。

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

`.path` 閒置為 `waiting`。`PathExists` 須符 `LEDGER_DIR`。回滾至無標記版前執行 `sudo systemctl disable --now dex-arb-dashboard.path`，保留 `timer`。

- 看板只讀本機快照。所內 SUI 有效 600 秒，其餘 120 秒。必過走廊缺值、過期或交易中則 `capital.totalUsd` 為 `null`。
- 交易結果、首份快照、充提或掃描狀態改變寫 `ledger/dashboard.pending`。心跳不觸發發布。共用 `dashboard.env` 的 `DASHBOARD_COALESCE_SEC` 預設 30，timer 每 5 分鐘補查。
- 匯出、抓取、推送限 40、20、25 秒，含等待限 180 秒。只推三個公開檔與遠端原有 `.github/`，禁止洩密。`main` 未變才推單一提交，失敗下輪重抓，禁止強推。相同略過，遠端確認才記 `DASHBOARD_DIR/.published`，重同步先移走再啟動。遠端已有提交但缺少紀錄時也會拒絕發布。遇 `dashboard_remote_unknown` 須核對來源與內容，確認可覆蓋才將完整 SHA 獨行追加至 `DASHBOARD_DIR/.published-commits`。
- `journalctl -u dex-arb-dashboard.service` 查 `dashboard_export_seconds`、`total_seconds`。核對 `status.json` 版本、`watch.complete`、`oldest`、`missing` 與 `watch.scans`。查 `operations.corridors[].state` 和 `reason`。
異常只停看板 `path`、`timer`。

金鑰為 `/opt/dex-arb/shared/dashboard_deploy_key`。複製 `deploy/dashboard-pages.yml` 至看板庫 `.github/workflows/pages.yml`，在 `main` 觸發 Pages 的 `workflow_dispatch`。

### 本機預覽

```sh
preview=$(mktemp -d)
cp dashboard/index.html "$preview/"
echo "$preview"
node scripts/export-dashboard.ts --follow --ledger-dir ledger --include-closed-loops --out "$preview/status.json"
```

另跑 `python3 -m http.server 8787 --bind 127.0.0.1 --directory <輸出目錄>`。遠端限授權 SSH 隧道，用畢關閉。
