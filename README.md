# dex-arb

CEX 現貨與 Sui 鏈上之間的雙向套利機器人。Node.js 24 + TypeScript，CEX 經 CCXT，DEX 報價與換幣經 Aftermath。

## 狀態

- KuCoin、Gate、Bybit 三所皆已通過三關驗收，在東京 VPS 以單一 `watch` 程序實盤運行。
- Bitget（`bitget-sui`）已改走 Bitget UTA（CCXT 統一方法），第 1、2 關已通過，收據在 contract；第 3 關的兩條閉環測試路徑均已結算；是否晉升 `loop` 以 rollout 收據為準。私有下單前會載入現貨精度。pending 充值只有在該筆數量已出現在資金帳戶流水、且 trade 或 main 可用餘額不少於該筆數量時才視為入帳。資金已在 trade 且 main 不足時，main→trade 劃轉為 no-op。停在 `sui_deposit_submitted` 的 Path 2 用 `--mode path2 --resume-trade-id <id> --execute` 續跑。新交易的續跑規則見[交易生命週期](docs/execution-lifecycle.md)；續跑跳過進場 edge 閘門，損益改讀原鏈上交易的 balanceChanges 與 gas。第 3 關可單獨跑 Path 1 或 Path 2，兩條路徑收據都通過才晉升 loop；unresolved_loop 只擋同一路徑。Path 1 部分成交且扣提幣費後低於最低提幣量時，先記 fill，再賣回並 aborted。Bitget 市價買的委託金額讀 amount；對帳把 `<tradeId>-buy-sui` 的 `kucoin_order_placed` 視為 SUI 回補單；缺 `BITGET_API_*` 時自動跳過，不影響其他走廊。
- 四所 Path 2 都先把 SUI 換成代幣送回 `sui-test-01`，再以獨立轉帳充值到交易所；入帳以第二筆 digest 認定。
- SUI 換幣允許本次路由內、限額內的中轉幣手續費與退回自己錢包的殘塵，詳見 [交易生命週期](docs/execution-lifecycle.md)。
- Bitget Path 1 CETUS `3467ecc313fd015be4ed3a85` 已於 2026-12-30 13:54（UTC+8）結案，損益 -2.943335 USDT；KuCoin `500ac1075ed492172f66e45b` 也已結案，損益 -1.444317 USDT。
- 公開看板已上線：https://abclf5566.github.io/dex-arb-dashboard/
- 小額閉環驗收上限：KuCoin 每腿 2.5／合計 5 USDT，Gate 每腿 5 USDT（依序執行），Bybit 每腿 6／合計 12 USDT，Bitget 每腿 6／合計 12 USDT。以 `src/core/closedLoopCaps.ts` 為準。

## 執行

```sh
npm ci
git config core.hooksPath .githooks
npm run check
```

`npm run check` 執行 16 道硬防線、型別檢查與單元測試。

```sh
npm run watch -- --venue=all --dry-run --usd 10 --symbols CETUS,DEEP --max-ticks 1
npm run test:closed-loop
node scripts/export-dashboard.ts --out /tmp/status.json --ledger-dir ledger --include-closed-loops
node scripts/reconcile.ts --trade-id <id>
```

省略 `--venue` 只跑 KuCoin。未加 `--live --confirm-live` 時只預演。Windows 上 `npm run check` 需要 Docker。

## 文件

- [AGENTS.md](AGENTS.md)：模組地圖、工作入口與硬規則
- [新增交易所](docs/adding-a-cex.md)｜[交易生命週期](docs/execution-lifecycle.md)｜[事故排查](docs/incident-playbook.md)
- [部署與回滾](docs/deploy.md)｜[驗收清單](docs/REVIEW_CHECKLIST.md)｜[roadmap](config/roadmap.json)
