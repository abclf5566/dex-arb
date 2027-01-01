# 交易生命週期

## 帳本

`ledger/<id>-exec.jsonl` 只追加， `tradeId` 取末筆。`dryRun: true` 不影響實盤。看板不供風控或對帳。

## 看板步驟

`kucoin_` 共用，`corridorId` 分所。

| 步驟 | Path 1 | Path 2 |
| --- | --- | --- |
| 1 | `planned`、`kucoin_transfer_pending`、`kucoin_order_placed`、`kucoin_order_filled`、`kucoin_withdraw_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` | `planned`、`sui_swap_submitted`、`sui_swap_confirmed`、`sui_swap_settled` |
| 2 | `sui_swap_submitted`、`sui_swap_confirmed` | `deposit_transfer_pending`、`deposit_transfer_failed`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` |
| 3 | `deposit_transfer_pending`、`sui_deposit_submitted`、`unreferenced_deposit_cleared` | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` |
| 4 | `kucoin_deposit_credited`、`kucoin_sell_transfer_pending`、`kucoin_sell_submitted`、`sell_slice_filled` | `kucoin_sui_buy_submitted`、`kucoin_sui_bought`、`kucoin_sui_transfer_pending`、`withdrawal_submitted`、`withdrawal_confirmed_onchain` |

## 派單

25/50/75/100% 取達 `minEdgeBps` 且 `netUsd` 最高者。150 bps 內深度須達 1.5 倍。P2 扣回購和提幣費。走廊限 `--usd` 或按 `allocationBps` 分配 `ARB_TOTAL_USD_CENTS`。單筆限 100 USDT。

帳戶、錢包各限一程序，每所限一筆。跨所逐腿結算，未結即停。並行前先修 `acquireAssetLock`與 `reserveSuiCapacity`競態。

## Path 1

```text
planned → [kucoin_transfer_pending] → kucoin_order_placed → kucoin_order_filled
→ kucoin_withdraw_transfer_pending → withdrawal_submitted → withdrawal_confirmed_onchain
→ sui_swap_submitted → sui_swap_confirmed → deposit_transfer_pending → sui_deposit_submitted
→ kucoin_deposit_credited → kucoin_sell_transfer_pending → kucoin_sell_submitted
→ [sell_slice_filled] → settled (return_to_cex)
```

- IOC 估扣費後未達提幣下限跳過(`below_withdraw_after_fee`)。實缺先記成交，換號原所賣回並記損益。餘量報 `partial_fill_residual_inventory`。
- 整筆失敗用 300–500 bps 滑點重試一次，再拆 2/4/8 份，共限 12 次。跌逾 50% 即停。
- 多所、串流、`returnSuiToCex` 或閉環回充，手動 `--return-sui-to-cex`。不回充或低於 `refillBelowRaw` 按 `retain_native` 估值結算。

## Path 2

```text
planned → sui_swap_submitted → sui_swap_confirmed → sui_swap_settled → deposit_transfer_pending → sui_deposit_submitted
→ kucoin_deposit_credited → kucoin_sell_transfer_pending → kucoin_sell_submitted → [sell_slice_filled]
→ kucoin_sui_buy_submitted → kucoin_sui_bought → kucoin_sui_transfer_pending
→ withdrawal_submitted → withdrawal_confirmed_onchain → settled (replenish_native)
```

換幣只回 `sui-test-01`，位元組與 `effects` 禁含充值地址。驗結算後另轉 `balanceChanges` 實收量。賣出至提交提幣須鎖帳戶資金。用淨所得買回，漲逾 50% 即停。

## 核驗

模擬另轉須核唯一收款址、量及 gas。建置失敗不記，簽前記 `digest`(P2 另存未簽交易)，驗證成功才記提交並解預留。不明寫入禁重送。

|環節|證據|
|---|---|
|委託|以 `clientOid` 或訂單 ID 查終態成交|
|充值|地址、幣種須符，`SUCCESS` 的 `walletTxId`／`recordId` 須匹配轉帳 `digest`|
|P1 提幣|錢包增量須達預期 99.9%。|
|P1 換回|按成功收據 `balanceChanges` 認列。缺 `digest` 或收據才用執行結果和餘額差。|
|P2 提幣|提幣和 `walletTxId` 收據須 `SUCCESS` 且入帳達標。缺 ID 才用餘額差，重疊時最多認預期量。|

模擬、簽前及執行後用 `verifyEffects` 阻低於 `minOut` 或第三方收款。僅換幣可付官方 Aftermath，跨幣共限 100 bps。中轉幣限路由內非輸入輸出幣，按分支 SUI 估值，`sender` 殘塵共限 10 bps。放行記 `sui_intermediate_credits`。

深度不足或均價低於最佳買價逾 2% 時市賣至多三批。換號續賣，限六單，無底價。下限以下為粉塵。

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

`settled`、`aborted` 或有 `realizedUsd` 的人工 `failed` 才釋放本金，後者計連敗。否則僅停資產(`asset_paused`)，缺 `assetId` 或 `corridorId` 就停走廊。UTC+8 日虧達 5 USD 或連敗兩次即停走廊，用 `--disable-circuit-breaker` 關閉。

P1 回充須核對終態 `SUI-USDT` 賣單，量額皆正且只剩粉塵，僅計淨 USDT。否則報 `sell_back_pending`，`estimateUsd` 為 `null`，`--confirm` 無效。核實授權才追加一次終態與損益(出清 `disposition` 填 `manual_reconcile_liquidated`)。

## P2 續跑

限換幣結算後。實盤先停 `watch`，鎖全走廊。

```sh
npm run test:closed-loop -- --venue bitget --mode path2 --path2-symbol AIA --usd <原腿金額> --execute --resume-trade-id <id>
npm run exec:kucoin-sui -- --venue <venue> --path 2 --resume-trade-id <id> --live --confirm-live
```

核對 `swapDigest`、`receivedRaw`、`depositTransferDigest`。沿用 `tradeId`，舊 `clientOid` 只查。跳過進場門檻，仍防滑點。

首筆只驗成功收據。查次筆各 `digest`，驗證成功查入帳。確未上鏈才重模擬送原交易。未送或鏈上確定失敗才新建。查詢失敗、缺 `digest`、多筆不明或過期模擬失敗停查帳。舊版只查原交易和入帳。

```sh
npm run test:closed-loop -- --venue bitget --mode path1 --path1-symbol DEEP --usd <金額> --execute
```

`unresolved_loop` 只查所選路徑。分路寫入 `ledger/rollout/<corridor>.paths.json`，兩路通過才寫 `loop`。

## 簽前重試

執行報價、換幣模擬各限 `--exec-quote-timeout-ms`(5000，3000–10000)，串流含排隊，逾時取消。GraphQL 餘額、收據限 10 秒。初始規劃僅報價逾時重試。兩路進場及 P1 退出簽前遇暫時網路錯誤或逾時，指數退避重報價、模擬，限三次約 60 秒。耗盡待對帳，簽後不重送。

`sui-graphql_timeout`、`sui-graphql_request_failed`、`aggregator(aftermath.finance)_timeout`、`aggregator(aftermath.finance)_request_failed`、`<venue>_timeout`、`<venue>_REQUEST_FAILED`。

## 延遲

按 `tickId`(ms)。`latency_` 事件含 `quote, dispatch, coordinator, requote, selected_blocked`(`blockedShare`), `tick`(`timedOutShare`), `presign_retry, presign_recovered, presign_exhausted, scan_quote_timeout`(共用計一次), `exec_queue`, `service_backoff, dropped`。

終點不含，`--input -` 或省略讀 stdin。

```sh
node scripts/latency-report.ts --since 2027-01-01T00:00Z --until 2027-01-02T00:00Z --input watch.log --json
```

## 串流派發(`--stream-dispatch`)

預設逐路掃描(10 秒)，整輪派發。R2 並行評估兩路。

- 按資產派發，單所即派。`--coordinator-wait-ms` 400(300–500)。每所每路取 1500 ms 內最新價。P2 至少兩所合格才拆單。同步鎖資產與資金，掃描逾時不停交易。
- GraphQL 分流。`priorityLimiter` 設 `maxConcurrency=12`、`executionReserve=3`，實盤優先。下單前取消並暫停同資產掃描，其餘併發減半。
- Aftermath 共用 `--aftermath-concurrency`(10，至少 2)。`429/5xx` 分記 `aftermath429`、`aftermath5xx`，後續掃描指數退避 250–5000 ms，再取 50%–100%。`--scan-quote-timeout-ms` 3500(3000–4000)，取消或逾時即中止。
