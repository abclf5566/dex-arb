# 部署與回滾

限獲授權的套利錢包執行官部署。
新所收據（`npm run rollout -- checks／contract`）須在正式目錄重建，禁複製測試收據。

## 環境

`grok-arb-2gb`（Ubuntu 24.04，2 GB），帳號 `ubuntu`，Node `v24.24.0`，固定 IP `57.182.164.160`。禁跑 `npm run check` 或完整測試，以免 `tick_timeout`。冒煙只載入 `watch`、看板與閉環入口。`scripts/watch.ts $WATCH_ARGS` 讀 `shared/.env` 和 `shared/watch.env`。

```sh
WATCH_ARGS="--venue=all --interval-sec 5 --concurrency 6 --symbols ALL --paths 1,2 --usd 50 --min-edge-bps 50 \
--live --confirm-live --disable-circuit-breaker --proxy direct"
```

多走廊隔 3 秒啟動，逾時 60 秒（單所 30 秒），可設 `--tick-timeout-sec 90`。KuCoin 回充用 `--return-sui-to-cex`。

`--atomic-deposit-ptb`、`--confirm-over-limit` 已忽略，每程序報一次 `deprecated_option_ignored`。

```sh
scripts/deploy-vps.sh --dry-run
scripts/deploy-vps.sh --dry-run-local
scripts/deploy-vps.sh [<sha>]
scripts/deploy-vps.sh --status
scripts/deploy-vps.sh --rollback [<sha>] [--force]
```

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

`mexc-sui` 已啟用，使用專用錢包 `sui-mexc-01`。正式實盤須通過三關。

## 上線

1. 本機乾淨且 `HEAD=origin/master`。執行 `npm run rollout -- local-checks`。
2. 解開 `git archive <sha>`，逐檔驗 SHA256 後移入 `releases/<短sha>`，寫 `RELEASE_SHA`、`CHECK_PROOF.json`。重用先驗 SHA、`manifest.sha256`、連結與 `node_modules` 再更新證明。缺證明或不符即停。同版不重啟。
3. 依賴（含開發）與 `package-lock.json` 相同才共用 `node_modules`，否則跑 `npm ci --omit=dev`。
4. 移除同名版控檔，依表連結。
5. `ledger/*-sui-exec.jsonl` 須無未決交易。必過走廊須無延後掃描、`tick` 有效且 `activeSlots=0`（多所恆為零）。近期跳過或暫停者免查後兩項。逾時中止。
6. `previous` 指向原版。`ln -sfn` 建暫存連結，`mv -T` 原子替換 `current`，再跑 `sudo systemctl restart dex-arb-watch.service`。
7. `current`、`cwd` 須指新版，`MainPID` 已換、`ActiveState=active`、`NRestarts=0`。必過走廊每輪須 `ready`、模式正確且 `scanned` 達標。跳過、暫停或 `watch_rejected` 即失敗。
8. `sudo systemctl start dex-arb-dashboard.service`，`Result=success`。每 15 秒查公開版本，逾時告警並複查。

根目錄 `/opt/dex-arb/`，須保留 `9cdead7`。

| 版本內路徑 | 連結目標 |
| --- | --- |
| `.env` | `shared/.env`（600） |
| `config/wallets.json` | `shared/config/wallets.json`（600） |
| `config/rules.json` | `shared/config/rules.json` |
| `src/bots/executor/bot.config.json` | `shared/config/bot.config.json` |
| `ledger` | `shared/ledger` |
| `node_modules` | `/opt/dex-arb/releases/9cdead7/node_modules` |

部署、回滾及 `--dry-run` 的 `liveHealth` 依目標版列 `stage`。KuCoin、Gate、Bybit 或 `shared/ledger/rollout/<corridor>.json` 為 `stage=loop` 者必過（`required`）。`optional` 列 `status=`，也列入 `idle.optional`，允許 `corridor_skipped`、`corridor_paused`，免查 `tick` 和 `scanned`。版本缺走廊列 `status=absent`。

各所首筆 Path 2 記兩筆 `digest`、gas、入帳時間（UTC+8）。第二筆須符 `walletTxId`／`recordId`，異常停該所 Path 2 並回報。

閉環帳本預設 `ledger/closed-loop/<venue>.jsonl`（東京為 `/opt/dex-arb/shared/ledger/closed-loop/<venue>.jsonl`），禁進 git。`--ledger` 優先於 `CLOSED_LOOP_LEDGER_DIR`（皆絕對路徑）。`--include-closed-loops` 合併 `/tmp` 去重。自訂用 `scripts/export-dashboard.ts --closed-loop-ledger <檔案>`。舊帳未決報 `closed_loop_legacy_ledger_migration_required`。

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
sudo systemctl restart dex-arb-dashboard.path dex-arb-dashboard.timer
systemctl status --no-pager dex-arb-dashboard.path dex-arb-dashboard.timer
```

`.path` 閒置為 `waiting`。`PathExists` 須符 `LEDGER_DIR`。回滾至無標記版前執行 `sudo systemctl disable --now dex-arb-dashboard.path`，保留 `timer`。

- `watch` 持鎖每 60 秒刷新 `ledger/.dashboard/`。餘額、掃描、幣數、充提或價格（累計 0.5%）變動即更新。USDT 含凍結額。閒置且掃描成功才查所內 SUI，每走廊限一筆，隔 5 分鐘，失敗等至少 60 秒。交易保留原樣本與時間，捨棄舊查詢。延後掃描只改心跳及在途標記。失敗記 `dashboard_snapshot_unavailable`。
- `--watch-snapshot` 和 `--live-balances` 只讀本機。所內 SUI 有效 600 秒，其餘 120 秒。必過走廊缺值、過期或交易中則 `capital.totalUsd` 為 `null`。
- 正式及預設閉環實盤 `fsync` 關檔後，僅 `settled`、`aborted`、`manual_reconcile_required`、`outcome=gas_only` 或 `realizedUsd` 有限的 `failed` 建立 `ledger/dashboard.pending`。首份快照、充提或 `ready` 改變也通知。通知失敗不重試交易。
- `shared/dashboard.env` 的 `DASHBOARD_COALESCE_SEC` 預設 30。`scripts/publish-dashboard.sh` 持鎖先清標記再讀，新事件留至下輪。`timer` 每 5 分鐘補查。時間、心跳、記憶體、耗時不觸發發布。末行不全保留舊版，下輪重試。
- 匯出、抓取、推送限 40、20、25 秒，含等待限 180 秒。只推三個公開檔與遠端原有 `.github/`，禁止洩密。`main` 未變才推單一提交，失敗下輪重抓，禁止強推。相同略過，遠端確認才記 `DASHBOARD_DIR/.published`，重同步先移走再啟動。遇 `dashboard_remote_unknown` 須核對來源與內容，確認可覆蓋才將完整 SHA 獨行追加至 `DASHBOARD_DIR/.published-commits`。
- `journalctl -u dex-arb-dashboard.service` 查 `dashboard_export_seconds`、`total_seconds`。核對 `status.json` 版本、`watch.complete`、`oldest`、`missing` 與 `watch.scans`。`operations.corridors[]` 的 `state`／`reason` 為 `skipped`／`bitget_credentials_missing`、`paused`／`rollout_required_loop` 或 `active`。異常只停看板 `path`、`timer`。

金鑰為 `/opt/dex-arb/shared/dashboard_deploy_key`。複製 `deploy/dashboard-pages.yml` 至看板庫 `.github/workflows/pages.yml`，在 `main` 觸發 Pages 的 `workflow_dispatch`。

### 本機預覽

```sh
preview=$(mktemp -d)
cp dashboard/index.html "$preview/"
echo "$preview"
node scripts/export-dashboard.ts --follow --ledger-dir ledger --include-closed-loops --out "$preview/status.json"
```

另跑 `python3 -m http.server 8787 --bind 127.0.0.1 --directory <輸出目錄>`。遠端限授權 SSH 隧道，用畢關閉。
