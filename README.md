# dex-arb

CEX 現貨與 Sui 鏈上之間的雙向套利機器人。Node.js 24 + TypeScript，CEX 經 CCXT，DEX 報價與換幣經 Aftermath。

## 狀態

- KuCoin、Gate、Bybit 三所皆已通過三關驗收，在東京 VPS 以單一 `watch` 程序實盤運行。
- Bitget（`bitget-sui`）使用 Bitget UTA；是否進入 `loop` 以 rollout 收據為準。pending 充值只有在該筆數量已出現在資金帳戶流水、
  且 trade 或 main 可用餘額不少於該筆數量時才視為入帳。
- 四所 Path 2 都先把 SUI 換成代幣送回 `sui-test-01`，再以獨立轉帳充值到交易所；入帳以第二筆 digest 認定。
- SUI 換幣允許本次路由內、限額內的中轉幣手續費與退回自己錢包的殘塵，詳見 [交易生命週期](docs/execution-lifecycle.md)。
- [公開看板](https://abclf5566.github.io/dex-arb-dashboard/) 由實盤事件觸發，顯示上次變動時的掃描、餘額與充提限制。相同內容不重複推送。
  內部可選 [本機快照模式](docs/deploy.md#看板快照與發布)，監聽檔案變動。
- 小額閉環驗收上限：KuCoin 每腿 2.5／合計 5 USDT，Gate 每腿 5 USDT（依序執行），Bybit 每腿 6／合計 12 USDT，Bitget 每腿 6／合計 12 USDT。
  以 `src/core/closedLoopCaps.ts` 為準。

## 執行

```sh
npm ci
git config core.hooksPath .githooks
npm run check
```

`npm run check` 執行 16 道硬防線、型別檢查與單元測試。`src/` 或 `scripts/deploy*` 有變更時，
同一組變更須包含相關文件或 `config/roadmap.json`（對照表在 `scripts/maintenance-gates.ts`）；必要文件與 roadmap 也必須有效。檢查依序採用 staged diff、
未提交的工作區變更、`HEAD~1..HEAD`；pre-commit 只檢查 staged diff。

```sh
npm run watch -- --venue=all --dry-run --usd 10 --symbols CETUS,DEEP --max-ticks 1
npm run test:closed-loop
node scripts/export-dashboard.ts --out /tmp/status.json --ledger-dir ledger --watch-snapshot --include-closed-loops
node scripts/reconcile.ts --trade-id <id>
npm run reconcile -- --import-archive <input.json> --corridor kucoin-sui --dry-run
```

封存匯入只讀本機檔案，預設從輸入檔旁的同名目錄下 `archives/` 讀取（可用 `--archive-dir` 指定）。請先預演，停掉監控後移除 `--dry-run` 即寫入既有帳本。

省略 `--venue` 只跑 KuCoin。未加 `--live --confirm-live` 時只預演。Windows 上 `npm run check` 需要 Docker。

Path 1 回充後須核實 SUI-USDT 賣單成交及餘額才能結案。`sell_back_pending` 的處理方式見[對帳工具](docs/incident-playbook.md#對帳工具)。

## 文件

- [AGENTS.md](AGENTS.md)：模組地圖、工作入口與硬規則
- [新增交易所](docs/adding-a-cex.md)｜[交易生命週期](docs/execution-lifecycle.md)｜[事故排查](docs/incident-playbook.md)
- [部署與回滾](docs/deploy.md)｜[驗收清單](docs/REVIEW_CHECKLIST.md)｜[roadmap](config/roadmap.json)
