# 交易生命週期

## 帳本

`ledger/<id>-exec.jsonl` 只追加，`tradeId` 取末筆。`dryRun: true` 不影響實盤。看板不供風控或對帳。

## 看板步驟

`kucoin_` 共用，`corridorId` 分所。

| 步驟 | Path 1 | Path 2 |
| --- | --- | --- |
| 1 | `planned`、`kucoin_transfer_pending`、`kucoin_order_placed`、`kucoin_order_filled`、`kucoin_withdraw_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` | `planned`、`sui_swap_submitted`、`sui_swap_confirmed`、`sui_swap_settled` |
| 2 | `sui_swap_submitted`、`sui_swap_confirmed` | `deposit_transfer_pending`、`deposit_transfer_failed`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` |
| 3 | `deposit_transfer_pending`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` |
| 4 | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` | `kucoin_sui_buy_submitted`、`kucoin_sui_bought`、`kucoin_sui_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` |

## 派單

watch 自動候選與閉環每腿都經 `runCorridorTrade` 進入同一交易生命週期。閉環指定交易所、路徑、代幣與金額，沿用實盤開關、帳戶綁定、資產鎖、預算及重報價。
閉環預設只規劃。`--execute` 交由 watch 共用槽位及執行用戶端，結果寫入 `ledger/closed-loop/<venue>.jsonl`。`--allow-loss-test` 只放寬利差，須先獲授權。

## Path 1

```text
planned→[kucoin_transfer_pending]→kucoin_order_placed→kucoin_order_filled
→kucoin_withdraw_transfer_pending→withdrawal_submitted→withdrawal_confirmed_onchain
→sui_swap_submitted→sui_swap_confirmed→deposit_transfer_pending→sui_deposit_submitted
→kucoin_deposit_credited→kucoin_sell_transfer_pending→kucoin_sell_submitted
→[sell_slice_filled]→settled (return_to_cex)
```

- watch 依庫存決定是否回充。明確指定 `returnSuiToCex: true` 的候選（含閉環）回充交易所。留在錢包時按 `retain_native` 估值結算。

## Path 2

```text
planned→sui_swap_submitted→sui_swap_confirmed→sui_swap_settled→deposit_transfer_pending→sui_deposit_submitted
→kucoin_deposit_credited→kucoin_sell_transfer_pending→kucoin_sell_submitted→[sell_slice_filled]
→kucoin_sui_buy_submitted→kucoin_sui_bought→kucoin_sui_transfer_pending
→withdrawal_submitted→withdrawal_confirmed_onchain→settled (replenish_native)
```

換幣只回該走廊設定的錢包（`config/corridors/*.json` 的 `wallet`），位元組與 `effects` 禁含充值地址。驗結算後另轉 `balanceChanges` 實收量。

## 核驗

委託、充值與提幣須核對各筆紀錄（`tests/path2-txid-receipt.test.ts`）。

模擬、簽前及執行後用 `verifyEffects` 阻低於 `minOut` 或第三方收款。

Path 2 到帳後若深度不足或均價低於計畫限價 `cexLimitPrice`，先以 `cexLimitPrice` 掛一次 IOC 限價單，未成交餘額在同一輪依深度分批市價賣出。其他情況依深度分批市價賣出。最多六單，下限以下為粉塵。

## 結果

失敗限 `outcome.ts`。

|`state/outcome`|條件與損益|
|---|---|
|`deposit_transfer_failed`|P2 換後轉帳未確認，不計損益，可續跑或對帳。`remainingSize` 記實收。|
|`settled/settled`|P1 用快照差，重疊或多所用本筆資金流。P2 回補扣投入及 `gasPaidMist`(含失敗轉帳)。|
|`aborted/aborted`|動款前失敗、`insufficient_kucoin_usdt` 或 `ioc_unfilled`|
|`aborted/gas_only`|限 P2 換幣 `FAILURE` 且只扣 gas，記 `suiDeltaRaw`(`onchain_tx_failed_gas_only`)。|
|`manual_reconcile_required/partial`|六單未清記 `netUsdt`、`remainingSize`，損益為所得減本金。|
|同上/`manual`|送後其他失敗記 `knownMovements`、已知 `remainingSize`|
|`settled` 或 `aborted/reconciled`|依證據結案。|

本金釋放、資產或走廊暫停及日虧與連敗熔斷依帳本判定（`tests/kucoin-sui-exec.test.ts`）。

核實授權才追加一次終態與損益(出清 `disposition` 填 `manual_reconcile_liquidated`)。

## P2 續跑

限換幣結算後。閉環交由 watch 以原交易 ID、代幣及金額續跑。正式帳本續跑先停 `watch`，鎖全走廊。

```sh
npm run test:closed-loop -- --venue bitget --mode path2 --path2-symbol AIA --usd <原腿金額> --execute --resume-trade-id <id>
npm run exec:kucoin-sui -- --venue <venue> --path 2 --resume-trade-id <id> --live --confirm-live
```

## 簽前重試

簽前逾時可重試，簽後禁止重送（`tests/pre-sign-retry.test.ts`）。

## 延遲

按 `tickId`(ms)。`latency_` 事件含 `quote, dispatch, coordinator, requote, selected_blocked`(`blockedShare`), `tick`(`timedOutShare`), `presign_retry, presign_recovered, presign_exhausted, scan_quote_timeout`(共用計一次), `exec_queue`, `service_backoff, dropped`。

終點不含，`--input -` 或省略讀 stdin。

```sh
node scripts/latency-report.ts --since 2027-01-01T00:00Z --until 2027-01-02T00:00Z --input watch.log --json
```

## 串流派發

串流按資產派發與拆單，限流時優先執行並讓掃描退避（`tests/stream-coordinator.test.ts`）。
