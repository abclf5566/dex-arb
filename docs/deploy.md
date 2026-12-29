# 部署與回滾

只由套利錢包執行官在取得授權後執行。以下是執行官提供的現行手動流程。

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

## 上線步驟

1. **驗版本**：本機 `git fetch`，確認 `origin/master` 就是目標 commit、工作區乾淨，並在本機乾淨 worktree 跑過 `npm run check`。
2. **建 release**：把 `git archive <sha>` 解到 `/opt/dex-arb/releases/<短sha>/`（不含 `node_modules`、`.env`、`ledger`），逐檔比對與 commit 一致。
3. **建 6 個 symlink**（在新 release 內，先移除同名的版控檔）：

   | release 內路徑 | 指向 |
   | --- | --- |
   | `.env` | `/opt/dex-arb/shared/.env`（權限 600） |
   | `config/wallets.json` | `/opt/dex-arb/shared/config/wallets.json` |
   | `config/rules.json` | `/opt/dex-arb/shared/config/rules.json` |
   | `src/bots/executor/bot.config.json` | `/opt/dex-arb/shared/config/bot.config.json` |
   | `ledger` | `/opt/dex-arb/shared/ledger`（`*-sui-exec.jsonl`、`*.accounting.json`、`rollout/*.json`） |
   | `node_modules` | `/opt/dex-arb/releases/9cdead7/node_modules` |

   只有 `package.json` 與 `package-lock.json` 和線上版相同時才共用 `node_modules`，否則在新 release 內執行 `npm ci --omit=dev`。`config/chains.json` 與 `config/roadmap.json` 用 release 自帶的版本。
4. **等空檔**：看 `journalctl -u dex-arb-watch.service`，`kucoin-sui`、`gate-sui`、`bybit-sui` 最新 `watch_tick` 為 `activeSlots: 0`，且帳本沒有進行中的交易。最多等約 5 分鐘，不可在交易中重啟。
   **多所模式下 `activeSlots` 恆為 0**（交易由 `coordinator.ts` 持有）。必須同時確認沒有 `scan_deferred_active_trade`、`scanned` 大於 0，並檢查帳本。
5. **原子切換**：`previous` 指向目前的 `current`；用 `ln -sfn` 建暫存連結再以 `mv -T` 取代 `current`；`sudo systemctl restart dex-arb-watch.service`。
6. **驗證**：
   - MainPID 已更換、`ActiveState=active`、`NRestarts=0`，程序 cwd 是新 release。
   - 至少 3 輪 `watch_tick` 各走廊皆 `ready: true`、`mode: live`，`scanned` 合理（依上列順序約 18／21／5），沒有錯誤事件。
   - `sudo systemctl start dex-arb-dashboard.service` 後 `Result=success`，公開 `status.json` 的 `commit` 是新 SHA。

## 回滾

把 `current` 指回 `previous` 所指的 release，重啟服務，再照第 6 步驗證。不要刪舊 release；`9cdead7` 存放共用 `node_modules`，必須保留。若改過走廊設定或帳本格式，回滾前確認舊版能讀。

## 預檢

`node scripts/watch.ts --venue=all --preflight --live --confirm-live --usd 10` 只檢查設定、驗收收據與帳本，不連交易所。拿掉 `--preflight` 就會進入實盤。

## 與 `scripts/deploy-vps.sh` 的差異

現行部署不使用這支腳本。它只建 5 個 symlink、每次在 VPS 執行 `npm ci --omit=dev`、不等空檔、只檢查一筆 `watch_tick`，並會用範本覆寫 systemd 單元。
