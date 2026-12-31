# 事故排查

1. 從 journal 找 `watch_trade`、`watch_warning`、`execution_error`、`watch_error`、`corridor_paused`。
2. 到 `ledger/<id>-exec.jsonl` 取出該 `tradeId` 全部紀錄。`reason` 多半是 `execution_failed`，真正的錯誤在 `detail`。
3. 用 `scripts/reconcile.ts` 預覽證據，或用各步的 `reference` 查交易所委託、充提與鏈上 receipt。
   狀態語意與對帳方式見 [execution-lifecycle.md](execution-lifecycle.md)。
4. 先寫重現問題的隔離測試，再修根因。

未標目錄的檔案在 `src/execution/corridor/`。

## 對帳工具

在與服務相同的目錄和環境下執行。`src/ops/reconcile.ts` 只讀帳本、委託、充提、receipt 與事發當分鐘的 K 線收盤價，不下單、不提幣、不建址。

```sh
node scripts/reconcile.ts --trade-id <id>            # 預覽，不寫入
node scripts/reconcile.ts --trade-id <id> --confirm  # 取得授權後追加終態
```

- Path 1 回充 SUI 後只計扣費後的 USDT 淨流量。缺少已結束的 SUI-USDT 賣單成交證據或剩餘 SUI 超過粉塵上限時，
  `sell_back_pending` 阻擋結案且不估價。先核對原單，勿重送。確認賣出後可用 `--order SUI:<clientOid>=<orderId>` 補查。
  `--resume-trade-id` 僅限 Path 2。
- 其他情況的損益 = USDT 淨流 + SUI 淨流 × 當時價格。粉塵不計價，上限預設 0.05 USD，`--max-dust-usd` 最多 1。
- `--order <clientOid>=<訂單ID>`：補查不到的委託，例如 Gate 已結束的賣單。
- `--order <幣種>:<clientOid>=<訂單ID>`、`--withdrawal <ID>`：納入人工出清的委託與提幣。
- `--tx <digest>`：補帳本沒記的交易，例如 `unwind_slice` 事件裡較早的分批。
- 有 `blockers` 就不寫入（`--confirm` 時結束碼 2）。寫入時持有該路徑的鎖；已終結的交易回 `already_closed`，不重複寫。
- 委託或提幣確定沒送出、紀錄已過保存期、代幣已下架時工具無法結案，改走人工對帳。

閉環帳本中 `manual_reconcile_required` 的交易若無法自動對帳（例如舊紀錄缺 `assetId`，工具回報 `asset_unknown`），先核實資金與實際損益並取得授權，
再追加人工結案紀錄：

```sh
node scripts/reconcile.ts --trade-id <id> --ledger /opt/dex-arb/shared/ledger/closed-loop/<venue>.jsonl --manual-realized-usd=<實際損益> --note "<核對依據>"
# 確認預覽後，加上 --confirm 寫入；不要手動編輯帳本
```

此選項只用於閉環帳本，已結案的交易不會重複寫入。

### Path 2 上線後驗證異常

每所第一筆實盤 Path 2 的兩段 digest、第二筆 digest 與 walletTxId／recordId 的比對，或入帳時間若有異常，
依 `c437008` 的豁免條件先停用該所 Path 2 並回報 PM／老闆。目前 `--paths` 是所有交易所共用的參數，corridor 設定也沒有單一所的 Path 2 開關。
最小做法：等到該筆交易不再執行中或按緊急程度立即停止 `dex-arb-watch.service`，
把 `/opt/dex-arb/shared/watch.env` 的 `WATCH_ARGS` 中 `--paths 1,2` 改成 `--paths 1`，再啟動服務並確認四所只跑 Path 1；同時不要對該所執行閉環 Path 2 或續跑。
這會一併停止其他所的 Path 2。完成核對並取得授權後才恢復。

## 啟動與監控

| 代碼 | 位置 | 查什麼 |
| --- | --- | --- |
| `corridor_skipped` | `scripts/watch.ts` `selectWatchCorridors` | 缺該所憑證或未指定模式 |
| `corridor_paused`、`watch_rejected` | `scripts/watch.ts` | 看 `reason` |
| `live_switches_disabled` | `liveLimits.ts`、`riskGuard.ts` `loadPolicy` | 三份共用設定的實盤開關與錢包 |
| `confirmation_required` | `scripts/exec-kucoin-sui.ts` | 實盤缺 `--confirm-live`，或同時指定 `--live` 與 `--dry-run` |
| `rollout_required_*`、`missing_account_binding` | `src/core/rollout.ts` | 驗收收據、走廊設定或 API Key 是否變動 |
| `invalid_watch_budget`、`capital_not_configured` | `liveLimits.ts`、`src/core/corridors.ts` | `--usd` 或 `ARB_TOTAL_USD_CENTS` |
| `watch_daemon_already_running` | `src/core/watchLock.ts` | 是否有另一個 watch |
| `tick_timeout` | `watchTiming.ts`（由 `watch.ts` 記為 `watch_error`） | 單輪超過 `--tick-timeout-sec`（預設 30 秒）；查 VPS 記憶體、限流、Aftermath |
| `breaker` | `watch.ts`、`riskGuard.ts` | 當日虧損或連續失敗 |
| `corridor_cap_exceeded`、`duplicate_or_inflight`、`asset_inflight` | `src/core/engine.ts`、`src/core/concurrency.ts` | 在途或待對帳交易 |
| `asset_paused`、`manual_reconcile_required` | `src/core/corridors.ts` `exposure`、`src/core/ledger.ts` | 帳本中未終結的交易 |
| `ledger_corridor_mismatch`、`incomplete ledger` | `src/core/corridors.ts`、`src/core/ledger.ts` | 帳本混入其他走廊或最後一行不完整 |
| `low_inventory`、`watch_skip_balance` | `watchFunding.ts`、`watch.ts` | USDT 與 SUI 水位 |
| `transfer_paused`、`native_route_unavailable`、`withdrawal_fee_unavailable` | `watchScanner.ts` | 交易所充提開關與提幣費 |
| `return_cost_unavailable` | `src/strategies/kucoin-sui-arb/calculator.ts` | SUI 回程費率 |
| `route_aborted` | `coordinator.ts` | 同時間的 `watch_trade` 或 `execution_error` |

## 進場檢查

| 代碼 | 位置 |
| --- | --- |
| `identity`、`token_gate`、`buy_below_minimum`、`withdrawal_min`、`invalid_metadata` | `riskGuard.ts` |
| `edge_or_slippage`、`sell_size_below_min_funds`、`sui_replenish_unavailable` | `marketPlan.ts` |
| `sui_buyback_below_min_funds`、`sui_withdraw_below_min_size` | `suiReplenishPlan.ts`、`path2Replenish.ts` |
| `below_deposit_min_size`、`sell_size_below_lot` | `amounts.ts`、`depositSale.ts` |
| `insufficient_sui_gas_reserve` | `riskGuard.ts`、`concurrencyGuards.ts` |

## 充提與劃轉

| 代碼 | 位置 | 查什麼 |
| --- | --- | --- |
| `poll_timeout` | `engineHelpers.ts` `pollUntil` | 預設 20 分鐘；依前一個狀態查委託、充幣或提幣 |
| `receipt timeout` | `suiChecks.ts` `pollReceipt` | Path 1 提幣是否到帳，餘額差是否被其他交易干擾 |
| `spot_credit_missing` | `engineHelpers.ts` `moveFunds` | 單帳戶交易所 120 秒內未入可用餘額 |
| `inner_transfer_not_credited` | `engineHelpers.ts` `moveFunds` | 內轉是否到帳 |
| `token_transfer_disabled`、`sui_deposit_disabled`、`sui_withdraw_disabled` | `transferGate.ts` | 交易所暫停充提 |
| `withdrawal_terms_changed` | `transferRecheck.ts`、`path2Replenish.ts` | 提幣費或最小量變動 |
| `withdrawal_mismatch`、`withdrawal_failed` | `engine.ts`、`path2Replenish.ts` | 提幣紀錄 |
| `withdrawal_tx_shortfall`、`withdrawal_tx_failed` | `path2Replenish.ts`、`suiChecks.ts` | `walletTxId` 對應的鏈上入帳 |
| `deposit_amount_mismatch` | `amounts.ts` | 充幣入帳量 |
| `deposit_address_missing`、`invalid_deposit_address` | `src/adapters/sui.ts`、`src/cex/kucoin.ts`、`riskGuard.ts` | 充幣地址 |

### Path 2 充值轉帳未完成

`sui_swap_settled`、`deposit_transfer_pending`、`deposit_transfer_failed` 都不是已充值。先看帳本中的 `swapDigest`、`receivedRaw`、`depositTransferDigest`，
分別查兩筆鏈上 receipt，並以第二筆 digest 查交易所充值紀錄。若第二筆尚未上鏈，代幣留在我方錢包。不要手動另送一筆，
依 [Path 2 續跑](execution-lifecycle.md#path-2-續跑) 執行 `--resume-trade-id <id>`；正式帳本續跑前先停止 watch。
無法續跑時（例如原轉帳過期）用 `scripts/reconcile.ts` 預覽證據，再交負責人決定。

## CEX 委託

| 代碼 | 位置 | 查什麼 |
| --- | --- | --- |
| `ioc_fill_mismatch`、`order_size_*`、`buy_budget_exceeded`、`invalid_order_*` | `src/cex/orders.ts` | 委託回報與送單內容 |
| `sell_fill_mismatch` | `src/cex/orders.ts` | 賣單數量、手續費幣別（須為 USDT）、重複訂單 ID |
| `sell_incomplete`（`SellIncompleteError`） | `src/cex/orders.ts` `sellCredited` | 續賣用盡，看 `remainingSize` |
| `buy_fill_mismatch` | `path2Replenish.ts` `marketBuyReceived` | SUI 買回成交 |
| `unwind_book_empty`、`unwind_price_crash` | `src/core/exitPlanner.ts`、`unwindSlippage.ts` | 盤口為空或價格劇變 |
| `<venue>_below_minimum`、`<venue>_rules_changed`、`<venue>_order_not_found` | `src/cex/baseExchange.ts` | 交易所規格與查單 |

## 鏈上

| 代碼 | 位置 | 查什麼 |
| --- | --- | --- |
| `simulation_failed_before_sign` | `engine.ts` | 簽名前再模擬失敗，通常是價格移動 |
| `onchain_tx_failed_gas_only`、`failedTxGasDeltaMist` | `failureOutcome.ts` | 看 `reference` 的鏈上錯誤。Path 1 會留在待對帳，代幣仍在錢包 |
| `swap_output_below_minimum` | `suiChecks.ts`、`engine.ts` | 輸出低於 `minOutRaw` |
| `slippage_exceeded` | `unwindSlippage.ts`、`suiPtbBuilder.ts` | 看 `unwind_swap_quote` 事件 |
| `insufficient_balance`、`insufficient_coins`、`sui_execution_failed`、`incomplete_effects` | `suiChecks.ts`、`suiSwapAdapter.ts` | 餘額與 Sui 節點回應 |
| `balance unavailable`、`tx receipt unavailable` | `suiChecks.ts` | Sui GraphQL |
| `unwind_exit_exhausted`、`unwind_zero_output` | `unwindExit.ts` | 逐筆看 `unwind_slice` 的 `reason` |
| `unwind_balance_mismatch` | `unwindExit.ts` `remaining` | 退回餘額差時持幣少於預期；查實際鏈上成交 |

### `invalid effects: <reason>`（`suiChecks.ts` `verifyEffects`）

| reason | 意義 |
| --- | --- |
| `tx_failed_or_gas` | 交易失敗或 gas 超出 ±0.1 SUI |
| `owner_sui_gas_mismatch` | 錢包 SUI 變動不等於 gas |
| `spent_input_mismatch` | 實際支出與預期不符 |
| `transfer_mismatch`、`output_below_min` | 轉帳內容或收款量不符 |
| `owner_output_mismatch` | 收款人是他人時輸出留在錢包 |
| `unexpected_owner_debit` | 錢包被扣其他幣 |
| `unexpected_recipient_coin` | 收款人收到其他幣 |
| `unexpected_credit` | 非官方地址收款、轉帳被收費、Aftermath 收到不在路由內的幣，或 Aftermath 費用超過 100 bps |
| `unexpected_owner_credit` | sender 收到的其他幣不是本次路由的中轉幣，或殘塵合計超過上限 |

遇到上述兩種錯誤時，用 `createSuiAdapter(false)` 以錢包公開地址建構同樣的換幣，只做模擬並以建構時使用的路由呼叫 `verifyEffects`。
檢查 `balanceChanges` 中每個地址的 canonical coin type 與數量，區分 sender 收到的殘塵和 Aftermath 收費地址收到的中轉幣手續費；
規則見 [交易生命週期](execution-lifecycle.md)。不要只憑錢包現有的殘塵判斷原因。處於 `manual_reconcile_required` 的交易維持不動，等負責人決定後才出清。

## 驗收

| 代碼 | 位置 |
| --- | --- |
| `unverified_order_miss`、`transfer_contract_unverified`、`need_unprovisioned_asset`、`deposit_readback_mismatch` | `scripts/rollout.ts` |
| `invalid_total_usd`、`invalid_leg_usd`、`production_ledger_forbidden` | `closedLoopCapability.ts` |
| `release_sha_unknown`、`invalid_check_proof`、`check_*_mismatch`、`check_config_invalid` | `src/core/rollout.ts` |
| `dirty_checkout`、`local_checkout_required`、`run_from_release_root` | `scripts/rollout.ts` |
| `incomplete_loop`、`unresolved_loop`、`invalid_rollout_evidence` | `src/core/rollout.ts` |
| `unresolved_production_trade`、`invalid_live_loop` | `session.ts`、`src/cli/closedLoopTest.ts` |

Path 2 回補 SUI 會同時寫入 `kucoin_sui_buy_submitted` 與 `kucoin_order_placed`，兩者 reference 都是 `<tradeId>-buy-sui`。
對帳以這個 clientOid 後綴認定該筆是 SUI-USDT 買單，不會拿到代幣市場查單。事件名稱維持舊的 `kucoin_*` 前綴，既有帳本不用改寫。

## 已結算 Path 1 交易追加式更正（`--correct-settled`）

當 Path 1 交易過早結算、實際 SUI 賣單已在交易所全部成交時，透過追加 `settlement_correction` 紀錄修正損益；原帳本位元組不變，看板與 `riskStats` 自動以更正紀錄取代原紀錄、不重複計算。

- 預覽（不寫入）：
  ```sh
  node scripts/reconcile.ts --correct-settled c3dddabbb68a504161a0b832 --ledger /opt/dex-arb/shared/ledger/kucoin-sui-exec.jsonl --order SUI:c3dddabbb68a504161a0b832-sell=6b35a2a983188b00074966ce --reason "CHIRP SUI sold manually after 400006 stall"
  ```
- 確認寫入（持有 path lock，僅在賣單已結束且全數成交時追加）：
  ```sh
  node scripts/reconcile.ts --correct-settled c3dddabbb68a504161a0b832 --ledger /opt/dex-arb/shared/ledger/kucoin-sui-exec.jsonl --order SUI:c3dddabbb68a504161a0b832-sell=6b35a2a983188b00074966ce --reason "CHIRP SUI sold manually after 400006 stall" --confirm
  ```
- 常見阻擋／錯誤：`correction_requires_path1`、`correction_requires_settled`、`order_client_oid_mismatch`、`order_unfilled`、`order_partially_filled`、`duplicate_settlement_correction`。`--manual-realized-usd` 對正式帳本仍維持 `production_ledger_forbidden`。

## Path 1 卡住庫存退出（`--exit-path1-trade-id`）

當 Path 1 提領已到帳錢包但因逾時進入 `manual_reconcile_required`（或中間階段中斷）時，先停監控再執行四階段冪等退出（換成 SUI → 獨立轉帳至交易所已驗證充值地址 → 等待入帳 → 市價賣回 USDT 並結算，保留至少 0.5 SUI gas）：

- 預覽（不簽名、不寫帳本；Gate 預覽因不建立地址回傳 `depositAddress: null`，確認時從設定／轉接器讀取已驗證地址）：
  ```sh
  node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 0263919ccb9f4e269b2dea19 --venue gate
  ```
- 確認執行（持有 watch 與 path1 鎖，中斷後重跑會從最後完成階段接續）：
  ```sh
  node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 0263919ccb9f4e269b2dea19 --venue gate --confirm
  ```
- 常見錯誤：`exit_path1_only`、`exit_state_mismatch`、`no_wallet_inventory`、`insufficient_gas_reserve`、`exit_cap_exceeded`、`already_closed`。

### KuCoin US 舊版充值標記缺少 digest

舊版可能在建置交易前就寫入 `sui_deposit_submitted`。若該筆交易有缺少 `reference` 的
`sui_deposit_submitted` 或 `deposit_transfer_pending`，且後續沒有已確認的轉帳，預覽與確認共用同一套判斷。
兩者都從標記時間往前 120 秒開始查核，含起點。先停監控，再預覽 US 交易。

```sh
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 91f54532c710b3c97a8a7298 --venue kucoin
```

查看 `unreferencedDeposit.decision`、`evidence` 與 `blockers`。若狀態為 `blocked`，保留本金待對帳，確認模式也會在寫帳或簽名前停止。

- `unreferenced_deposit_onchain_match` 表示錢包送出的交易中，交易所充值地址有原生 SUI 正向餘額變動。
- `unreferenced_deposit_cex_match` 表示交易所已有 SUI 充值紀錄，包含尚未入帳或失敗的紀錄。
- `unreferenced_deposit_check_failed` 表示無法驗證充值地址、查詢失敗或逾時、時間戳不明、分頁不完整或資料無法判讀。依證據中的錯誤查明原因。

兩邊查核完整且無匹配時才會顯示 `clear`。核對交易、充值地址與 gas 預留並取得執行授權後，才可確認。

```sh
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 91f54532c710b3c97a8a7298 --venue kucoin --confirm
```

確認會重新查核，並在轉帳前追加一次 `unreferenced_deposit_cleared`，保留原標記時間與兩側證據。
若寫完此列就中斷，重跑仍須通過兩項查核，也不會重複寫入。已有 digest 的 `deposit_transfer_pending` 須先對帳，禁止重送。
已有 digest 的 `sui_deposit_submitted` 直接接續入帳或賣出階段，此時舊標記查核為 `not_applicable`。
