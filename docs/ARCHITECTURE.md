# KuCoin ↔ Sui 系統架構

研究端計算扣除深度、手續費與提幣成本後的價差。執行端重新驗證交易條件，按資金池派單並追蹤結算。

| 責任 | 模組 |
| --- | --- |
| 行情、報價與訊號 | `src/strategies/kucoin-sui-arb/{index,types,tokens,clients,calculator,evaluator,monitor}.ts` |
| 探索、交易與監控 | `src/execution/kucoin-sui/{index,types,discovery,engine,kucoinPrivateClient,ledger,riskGuard,socks5Https,suiChecks,suiPtbBuilder,suiSimulation,suiSwapAdapter,watch,watchScanner}.ts` |
| 規則與核算 | `src/rules/{ironRules,circuitBreaker,eip55}.ts`、`src/ledger/accounting.ts` |
| 操作入口 | `scripts/{exec-kucoin-sui,scan-kucoin-sui,verify-hard-gates}.ts` |
| 已退役 | `archive/` 僅供封存，禁止匯入 |

## 行情與交易

KuCoin `/api/v3/currencies` 動態更新代幣資料，預設快取 20 分鐘，只保留 SUI 網路充提皆開放的標的。透過 Sui Mainnet GraphQL 核對 canonical `coinType` 與 `decimals`，再比對 KuCoin `/api/v1/market/orderbook` 的 L2 深度與 Aftermath Multi-DEX Aggregator 報價。

- **Path 1** 用 KuCoin USDT 買入代幣，提至 `sui-test-01`，到帳後在 Sui DEX 換成 SUI。
- **Path 2** 用 `sui-test-01` 的 SUI 在 Sui DEX 換入代幣。透過即時簽名的 KuCoin API 查詢並核准入金地址後轉帳。使用 `--atomic-deposit-ptb` 時先查址，將交換與轉帳合併為同一 PTB。到帳後按 KuCoin L2 bid 賣出。

## 雙槽與防線

`watch.ts` 以固定週期觸發 `watchScanner.ts` 並行掃描，預設每輪逾時 30 秒。依可用餘額動態縮放金額，預留在途資金。`engine.ts` 在背景非同步結算，充提約需 83–90 秒，期間 Path 1 的 KuCoin USDT 槽與 Path 2 的 Sui SUI 槽可並行，互不等待。

KuCoin 私有請求走 `socks5h://127.0.0.1:10808`。至少保留 0.5 SUI 支付 gas。簽名前以 `simulateTransaction` 模擬，`verifyEffects()` 逐筆核對全部 `balanceChanges`，資料缺漏或異常即拒絕。卡單觸發 `manual_reconcile_required` 時停止派單並人工對帳。日誌禁止記錄任何密鑰或簽名憑證。

## 操作

先預演一輪，確認後才可在實盤設定與超額交易均獲授權時執行第二行。

```sh
npm run exec:kucoin-sui -- --watch --symbols ALL --paths 1,2 --usd 10 --interval-sec 10 --max-ticks 1 --dry-run
npm run exec:kucoin-sui -- --watch --symbols ALL --paths 1,2 --usd 50 --interval-sec 10 --live --confirm-live --confirm-over-limit >> ledger/kucoin-sui-watch.log 2>&1
```

以 Ctrl+C 或向 Node 程序送 SIGTERM 停止，等候程序釋放 `ledger/kucoin-sui-exec.jsonl.watch.lock`。若鎖仍在，先核對 PID 與未結訂單，勿直接刪鎖。用 `tail -n 50 ledger/kucoin-sui-watch.log ledger/kucoin-sui-exec.jsonl` 比對監控事件與交易狀態。
