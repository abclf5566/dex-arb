# 驗收清單

## 每次交付

- [ ] 本機與乾淨 worktree 的 `npm run check` 全過，含文件路徑檢查。
- [ ] 沒有金鑰、`.env`、`config/wallets.json`、`ledger/`，也沒改受保護設定。
- [ ] 改 `src/` 須在同一 commit 更新 `config/roadmap.json`（改文件不能取代）；改 `scripts/deploy*` 須同步 `docs/deploy.md` 或路線圖；同一事實只有一份，沒有修訂歷史。
- [ ] 停用的程式、測試與 npm script 已刪除。
- [ ] 修 bug 附上會在修正前失敗的回歸測試。

## 交易與資金改動

- [ ] 成交與到帳用本筆 receipt 或交易所紀錄認定，並測過共用錢包並行交易的情況。
- [ ] 寫入前先記帳；結果不明不重送。只有確定未動用資金才記 `aborted`。
- [ ] 鎖與 SUI 預留在所有路徑都會釋放，且不重複扣減。
- [ ] 既有帳本仍可讀。協定或資金語意改變時已提升 `adapterRevision`。
  - 不升級 `adapterRevision` 的豁免條件與前例見 `AGENTS.md` 和 `config/roadmap.json` 的 `adapterRevisionExemptions`。
- [ ] 沒有明顯增加每輪的外部請求數。

## 新交易所或重驗

- [ ] 依 [adding-a-cex.md](adding-a-cex.md) 完成接線、契約測試與三關。
- [ ] 各走廊獨立驗收，沒有沿用或手改收據。

## 交接內容

1. commit SHA 與乾淨的 `git status`。
2. 改動範圍與主要檔案。
3. 測試結果。
4. 對實盤的影響：是否需重啟、重驗、新環境變數或設定，舊帳本相容性。
5. 上線後要確認的指標與未驗事項。依 [deploy.md](deploy.md) 上線。
