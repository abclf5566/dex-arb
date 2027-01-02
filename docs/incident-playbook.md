# 事故排查

不明寫入禁重送。

1. 查 `journal` `watch_trade`,`watch_warning`,`execution_error`,`watch_error`,`corridor_paused` 與帳本 `reason`、`detail`。
2. 查 `tradeId` 全史。
3. 用 `reconcile` 預覽或核對 `reference`。
4. 隔離測試重現後修根因。

## 對帳工具

服務環境預覽，授權才加 `--confirm`。持鎖追加，遇 `blockers` 不寫（碼 2），結案回 `already_closed`。

```sh
node scripts/reconcile.ts --trade-id <id>
node scripts/reconcile.ts --trade-id <id> --confirm
node scripts/reconcile.ts --trade-id <id> --ledger /opt/dex-arb/shared/ledger/closed-loop/<venue>.jsonl --manual-realized-usd=<實際損益> --note "<核對依據>"
```

末行閉環限定，預覽加 `--confirm` 才寫，禁手改帳（如 `asset_unknown`）。用 `--order <clientOid>=<訂單ID>`,`--order <幣種>:<clientOid>=<訂單ID>`,`--withdrawal <ID>`,`--tx <digest>` 補證據。

SUI 按分鐘收盤價換算，略粉塵，`--max-dust-usd` 預設 0.05，上限 1。Path 1 回充只計淨 USDT。`sell_back_pending` 先查原單，用 `--order SUI:<clientOid>=<orderId>`。

Path 2 首筆異常報 PM／老闆，停 `dex-arb-watch.service`，將 `shared/watch.env` 的 `WATCH_ARGS` `--paths 1,2` 改 `--paths 1`，重啟核對。該所禁跑 Path 2 閉環或續跑，核實授權後才恢復。

`sui_swap_settled`,`deposit_transfer_pending`,`deposit_transfer_failed` 非充值證明。核雙收據及次筆 `digest` 的充值紀錄，禁另送。實盤先停 `watch`，再用 `--resume-trade-id <id>`。`kucoin_sui_buy_submitted` 和 `kucoin_order_placed` 的 `<tradeId>-buy-sui` 須查 `SUI-USDT`。

## 監控進場

|代碼|檢查|
|---|---|
|`corridor_skipped`|模式或憑證|
|`corridor_paused`,`watch_rejected`|`reason`|
|`live_switches_disabled`|開關與錢包|
|`confirmation_required`|`--live` 須加 `--confirm-live`，禁用 `--dry-run`|
|`rollout_required_*`,`missing_account_binding`|收據與綁定|
|`invalid_watch_budget`,`capital_not_configured`|`--usd` 或 `ARB_TOTAL_USD_CENTS`|
|`watch_daemon_already_running`|另有 `watch`|
|`tick_timeout`|`--tick-timeout-sec`(單所30、多所60秒)|
|`breaker`|虧損或連敗|
|`corridor_cap_exceeded`,`duplicate_or_inflight`,`asset_inflight`|在途交易|
|`asset_paused`,`manual_reconcile_required`|未決交易|
|`ledger_corridor_mismatch`,`incomplete ledger`|走廊與末行|
|`low_inventory`,`watch_skip_balance`|USDT、SUI|
|`transfer_paused`,`native_route_unavailable`,`withdrawal_fee_unavailable`|充提與費用|
|`return_cost_unavailable`|回程費率|
|`route_aborted`|`watch_trade`,`execution_error`|
|`identity`,`token_gate`,`buy_below_minimum`,`withdrawal_min`,`invalid_metadata`|`riskGuard`|
|`edge_or_slippage`,`sell_size_below_min_funds`,`sui_replenish_unavailable`|`marketPlan`|
|`sui_buyback_below_min_funds`,`sui_withdraw_below_min_size`|`suiReplenishPlan`,`path2Replenish`|
|`below_deposit_min_size`,`sell_size_below_lot`|`amounts`,`depositSale`|
|`insufficient_sui_gas_reserve`|`riskGuard`,`concurrencyGuards`|

## 充提內轉委託

|代碼|檢查|
|---|---|
|`poll_timeout`|委託或充提(20min)|
|`receipt timeout`|提幣餘額差|
|`spot_credit_missing`|可用餘額(120s)|
|`inner_transfer_not_credited`|內轉入帳|
|`token_transfer_disabled`,`sui_deposit_disabled`,`sui_withdraw_disabled`|充提開關|
|`withdrawal_terms_changed`|費用與下限|
|`withdrawal_mismatch`,`withdrawal_failed`|提幣紀錄|
|`withdrawal_tx_shortfall`,`withdrawal_tx_failed`|`walletTxId`|
|`deposit_amount_mismatch`|入帳量|
|`deposit_address_missing`,`invalid_deposit_address`|地址|
|`ioc_fill_mismatch`,`order_size_*`,`buy_budget_exceeded`,`invalid_order_*`|委託回報|
|`sell_fill_mismatch`|量、USDT 費、重複 ID|
|`sell_incomplete`,`SellIncompleteError`|`remainingSize`|
|`buy_fill_mismatch`|SUI 成交|
|`unwind_book_empty`,`unwind_price_crash`|盤口|
|`<venue>_below_minimum`,`<venue>_rules_changed`,`<venue>_order_not_found`|規格與查單|

## 鏈上

|代碼|檢查|
|---|---|
|`simulation_failed_before_sign`|價格|
|`onchain_tx_failed_gas_only`,`failedTxGasDeltaMist`|`reference`（Path 1 須對帳）|
|`swap_output_below_minimum`|`minOutRaw`|
|`slippage_exceeded`|`unwind_swap_quote`|
|`insufficient_balance`,`insufficient_coins`,`sui_execution_failed`,`incomplete_effects`|餘額與節點|
|`balance unavailable`,`tx receipt unavailable`|GraphQL|
|`unwind_exit_exhausted`,`unwind_zero_output`|`unwind_slice`|
|`unwind_balance_mismatch`|鏈上成交|
|`invalid effects: <reason>`|原因|
|`tx_failed_or_gas`|失敗或 gas 超出 ±0.1 SUI|
|`owner_sui_gas_mismatch`|SUI 與 gas 不符|
|`spent_input_mismatch`|支出不符|
|`transfer_mismatch`,`output_below_min`|轉帳不符|
|`owner_output_mismatch`|輸出留錢包|
|`unexpected_owner_debit`|多扣他幣|
|`unexpected_recipient_coin`|多收他幣|
|`unexpected_credit`|收款方、幣別或費用違規|
|`unexpected_owner_credit`|中轉幣或殘塵違規|

末兩項只用 `createSuiAdapter(false)` 和公開地址模擬，以原路由跑 `verifyEffects`，核對 `balanceChanges`。未授權勿出清。

## 驗收

|代碼|位置|
|---|---|
|`unverified_order_miss`,`transfer_contract_unverified`,`need_unprovisioned_asset`,`deposit_readback_mismatch`,`dirty_checkout`,`local_checkout_required`,`run_from_release_root`|`scripts/rollout.ts`|
|`invalid_total_usd`,`invalid_leg_usd`,`production_ledger_forbidden`|`closedLoopCapability.ts`|
|`release_sha_unknown`,`invalid_check_proof`,`check_*_mismatch`,`check_config_invalid`,`incomplete_loop`,`unresolved_loop`,`invalid_rollout_evidence`|`src/core/rollout.ts`|
|`unresolved_production_trade`,`invalid_live_loop`|`src/cli/closedLoopTest.ts`|

## Path 1 更正

正式帳本禁用 `--manual-realized-usd`（`production_ledger_forbidden`）。SUI 賣單終態全成才追加 `settlement_correction`，不重計。

```sh
node scripts/reconcile.ts --correct-settled c3dddabbb68a504161a0b832 --ledger /opt/dex-arb/shared/ledger/kucoin-sui-exec.jsonl --order SUI:c3dddabbb68a504161a0b832-sell=6b35a2a983188b00074966ce --reason "CHIRP SUI sold manually after 400006 stall"
node scripts/reconcile.ts --correct-settled c3dddabbb68a504161a0b832 --ledger /opt/dex-arb/shared/ledger/kucoin-sui-exec.jsonl --order SUI:c3dddabbb68a504161a0b832-sell=6b35a2a983188b00074966ce --reason "CHIRP SUI sold manually after 400006 stall" --confirm
```

`correction_requires_path1`, `correction_requires_settled`, `order_client_oid_mismatch`, `order_unfilled`, `order_partially_filled`, `duplicate_settlement_correction`。

## Path 1 退出

提幣到帳先停 `watch`。預覽不簽、不記帳、不建址，Gate `depositAddress: null`。確認後鎖 `watch`、Path 1，換回 SUI，gas 留 ≥0.5 SUI，另轉已驗地址，到帳後市價賣出。可續跑。

```sh
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 0263919ccb9f4e269b2dea19 --venue gate
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id 0263919ccb9f4e269b2dea19 --venue gate --confirm
```

`exit_path1_only`, `exit_state_mismatch`, `no_wallet_inventory`, `insufficient_gas_reserve`, `exit_cap_exceeded`, `already_closed`。

### KuCoin US 舊標記

```sh
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id <id> --venue kucoin
```

若 `sui_deposit_submitted` 或 `deposit_transfer_pending` 缺 `reference` 且後無確認轉帳，查標記前 120 秒起（含）。看 `unreferencedDeposit.decision`,`evidence` 和 `blockers`。`blocked` 時留本金，不簽不記帳。

|代碼|原因|
|---|---|
|`unreferenced_deposit_onchain_match`|錢包轉原生 SUI 至充值址|
|`unreferenced_deposit_cex_match`|SUI 充值（含待入帳、失敗）|
|`unreferenced_deposit_check_failed`|地址未驗、查敗或逾時、缺頁、時間或資料不明|

雙方查全無匹配才算 `clear`。核對交易、地址、gas，獲授權才確認。

```sh
node scripts/exec-kucoin-sui.ts --exit-path1-trade-id <id> --venue kucoin --confirm
```

確認、重跑必重查。轉前僅追加一次 `unreferenced_deposit_cleared`，存標記時間及雙方證據。待送有 `digest` 須對帳，禁重送。已提交續查入帳或賣出（`not_applicable`）。
