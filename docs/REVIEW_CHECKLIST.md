# 交接與發布前安全審查契約

鏈上套利研究員於交接前逐項自查，套利錢包執行官於發布前獨立複核。兩階段均以本頁為唯一審查清單。任何未通過或無法確認的項目均阻擋放行。

## 自動檢查

執行 `npm run check`，確認下列八項 Hard Gates 全過、`tsc --noEmit` 零錯誤且全部測試通過。

1. Secret hygiene 掃描密鑰、助記詞與敏感日誌。
2. Chain config integrity 排除可用 DEX 與已驗證代幣中的待核對資料。
3. Strategy isolation 驗證策略入口、模組契約與錢包引用。
4. Rules config 核對 20 USDT 上限、禁用名稱配對、禁止記錄私鑰與未核准外轉。
5. Docs & Roadmap sync 檢查兩份文件、README 與路線圖 JSON。
6. Module size & readability 限制來源檔 300 行，非註解且無網址的程式行最多 160 字元。
7. Archive boundary 禁止現役程式引用封存模組。
8. Live-config-independent tests 排除測試直接依賴實盤設定與固定開關值。

## 人工複核

- [ ] 研究員以鏈上 canonical token ID（Sui 的完整 `coinType`）及 `decimals` 核對交易所與 DEX 兩端。禁止以名稱或 ticker 配對。
- [ ] 執行官對外部 txKind / PTB 先執行 `simulateTransaction`，確認 `verifyEffects()` 遍歷所有 `balanceChanges`，逐筆比對持有人、收款地址、幣種、數量、方向與 gas。缺漏、額外異動或模擬失敗一律拒簽。
- [ ] 以隔離環境確認 `liveTradingEnabled=true` 與 `false` 都能通過測試。程式提交不得改動 `config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json` 或 `ledger/`。
- [ ] 退役或 No-Go 模組在同一提交移入 `archive/`，確認 `src/` 與 `scripts/` 零匯入。核對架構、指令與路線圖符合本次變更。

## 必填交接紀錄（固定五行）

```text
Commit hash: <完整雜湊>
Changed files: <變更路徑>
Docs & roadmap sync: <同步內容>
Archive status: <封存項目與引用檢查結果>
Verification results: <八項結果、型別錯誤數、測試通過數與人工複核結果>
```

## RM-013 第一階段｜發布前後

- [ ] 版本內的 `config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json` 依序連結至 `/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}`，保留版本內的 `config/chains.json` 與 `config/roadmap.json`。
- [ ] 部署與回復前確認三個共享檔及 `shared/ledger` 目錄齊全，`shared/.env` 與 `shared/config/wallets.json` 必須是一般檔案，禁止符號連結，權限須為 `chmod 600`。查詢狀態時即使沒有心跳紀錄也能完成。
- [ ] 服務以 `User=ubuntu`、`Group=ubuntu` 執行，300 秒內最多啟動 5 次。`WATCH_ARGS` 預設含 `--dry-run`。實盤參數可在 `/opt/dex-arb/shared/watch.env` 設定 `WATCH_ARGS=...`，或使用 systemd 的 `/etc/systemd/system/dex-arb-watch.service.d/override.conf`。部署不覆寫這兩個檔案。
- [ ] 連線前驗證 `VPS_SSH_HOST`，只允許英數字與 `._@-`，首字元不可為 `-`。

- [ ] 每份工作副本執行一次 `git config core.hooksPath .githooks`，確認提交前的 `npm run check` 失敗會阻擋提交。
- [ ] 複核 `engineHelpers.ts` 的路徑鎖、快照與帳務測試，確認測試不依賴實盤設定。
- [ ] 確認東京 VPS（13.114.119.8）使用 `--proxy direct` 或 `KUCOIN_PROXY=direct`，本機保留 SOCKS5 預設值。
- [ ] 確認共享目錄及服務預演參數，執行 `scripts/deploy-vps.sh [commit-ish] --dry-run`，核對版本後才移除預覽旗標部署。
- [ ] 以 `scripts/deploy-vps.sh --status` 核對 `current`、服務狀態與新 `watch_tick`。若自動回復，確認舊版已重啟；手動回復使用 `scripts/deploy-vps.sh --rollback [release-sha]`。
