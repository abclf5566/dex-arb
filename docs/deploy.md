# 部署與回滾

只由套利錢包執行官在取得授權後執行。

## 環境

- 主機 `lightsail-kucoin-tokyo`（`13.114.119.8`），Ubuntu 24.04，使用者 `ubuntu`（免密碼 sudo），Node v24.24.0。
- **只有 412 MB RAM（另有 1 GB swap）。禁止在 VPS 跑 `npm run check` 或完整測試**，會讓線上 watch 出現 `tick_timeout`。VPS 上只做 smoke check。
- `/opt/dex-arb/releases/<短sha>` 放各版本，`current` 與 `previous` 是指向版本目錄的 symlink。

| 單元 | 內容 |
| --- | --- |
| `dex-arb-watch.service` | 執行 `scripts/watch.ts $WATCH_ARGS`，讀 `shared/.env` 與 `shared/watch.env` |
| `dex-arb-dashboard.timer` | 每 2 分鐘觸發 `dex-arb-dashboard.service` |
| `dex-arb-dashboard.service` | 執行 `scripts/publish-dashboard.sh`，讀 `shared/dashboard.env`，推送到公開看板倉庫 |

範本在 `deploy/`，watch 預設為預演。看板 deploy key 在 `/opt/dex-arb/shared/dashboard_deploy_key`。線上 `/opt/dex-arb/shared/watch.env` 的參數：

```sh
WATCH_ARGS="--venue=all --interval-sec 5 --concurrency 6 --symbols ALL --paths 1,2 --usd 50 --min-edge-bps 50 --live --confirm-live --confirm-over-limit --disable-circuit-breaker --atomic-deposit-ptb --proxy direct"
```

修改 CLI 參數解析時須保持這組參數可用。

## 指令

在本機 checkout 執行，目標必須是 HEAD 且等於 `origin/master`。

```sh
scripts/deploy-vps.sh --dry-run      # 跑完整檢查並印出計畫，不連 VPS
scripts/deploy-vps.sh [<sha>]
scripts/deploy-vps.sh --status
scripts/deploy-vps.sh --rollback [<sha>]   # 省略時回到 previous
```

| 環境變數 | 預設 | 用途 |
| --- | --- | --- |
| `IDLE_TIMEOUT_SEC` | 300 | 等空檔上限 |
| `IDLE_QUIET_SEC` | 30 | 這段時間內不得有 `scan_deferred_active_trade` |
| `VERIFY_TIMEOUT_SEC` | 180 | 驗證上限 |
| `VERIFY_ROUNDS` | 3 | 每條走廊連續健康輪數，最少 3 |
| `EXPECTED_SCANNED` | 無 | 各走廊 `scanned` 下限，例如 `kucoin-sui:10,gate-sui:10,bybit-sui:3`；未列者須大於 0 |
| `VERIFY_MODE` | `live` | 預期的 `watch_tick.mode` |
| `DEPLOY_ALLOW_PARKED` | 0 | 設 1 時略過待對帳交易 |

## 上線步驟

判斷邏輯在 `src/ops/deployPlan.ts`，VPS 端步驟在 `src/ops/deployRemote.ts`，隨每次部署或回滾上傳。

1. **驗版本**：確認工作區乾淨、目標是 `origin/master`，在本機跑 `npm run rollout -- local-checks`（內含完整 `npm run check`），產出綁定 SHA 的證明。
2. **建 release**：把 `git archive <sha>` 解到暫存目錄，逐檔比對 sha256，再移入 `/opt/dex-arb/releases/<短sha>/`，並寫入 `RELEASE_SHA` 與 `CHECK_PROOF.json`。
3. **node_modules**：只比對 `dependencies`、`devDependencies` 與 `package-lock.json`。三者與線上版相同就共用線上版的 `node_modules`，否則在新 release 內執行 `npm ci --omit=dev`。`description`、`scripts` 的變動不影響。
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
6. **等空檔**：`ledger/*-sui-exec.jsonl` 沒有未終結的 `tradeId`、近期沒有 `scan_deferred_active_trade`、各走廊最新 `activeSlots` 為 0。多所模式下 `activeSlots` 恆為 0，不能只看它。逾時就中止，不切換。
7. **原子切換**：`previous` 指向目前的 `current`；用 `ln -sfn` 建暫存連結再以 `mv -T` 取代 `current`；`sudo systemctl restart dex-arb-watch.service`。腳本不改 systemd 單元。
8. **驗證**：`current` 與程序 cwd 是新 release，MainPID 已更換、`ActiveState=active`、`NRestarts=0`；每條未略過的走廊連續 3 輪 `ready: true`、`mode: live`、`scanned` 達標；沒有 `corridor_paused` 或 `watch_rejected`；`sudo systemctl start dex-arb-dashboard.service` 後 `Result=success`。公開 `status.json` 的 `commit` 仍需人工確認。

## 回滾

驗證失敗時腳本自動切回舊版、重啟並重新驗證，然後以非零結束。回滾前會等進行中的交易，逾時仍會回滾並警告。

不要刪舊 release；`9cdead7` 存放共用 `node_modules`，必須保留。若改過走廊設定或帳本格式，回滾前確認舊版能讀。

## 預檢

`node scripts/watch.ts --venue=all --preflight --live --confirm-live --usd 10` 只檢查設定、驗收收據與帳本，不連交易所。拿掉 `--preflight` 就會進入實盤。
