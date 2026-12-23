# KuCoin ↔ Sui 跨場套利

使用 Node.js 24 與嚴格模式 TypeScript。RM-012C 提供雙向交易引擎，RM-012D 串接即時行情與鏈上交換，RM-012E 讓兩個資金池獨立掃描與結算。掃描器產生紙上訊號，執行器另行檢查實盤開關、額度、地址與模擬結果。

先執行 `npm ci`。操作前閱讀[系統架構與守護程序](docs/ARCHITECTURE.md)，交接及發布依循[安全審查清單](docs/REVIEW_CHECKLIST.md)。

| 指令 | 用途 |
| --- | --- |
| `npm run scan:kucoin-sui -- --once` | 掃描一輪 |
| `npm run exec:kucoin-sui -- --path 1 --symbol NAVX --usd 10 --dry-run` | 預演單筆交易 |
| `npm run test:closed-loop` | 預演小額雙路徑，使用獨立帳本 |
| `npm run check` | 依序執行下列三項檢查 |
| `npm run verify:gates` | 八項硬性檢查 |
| `npm run typecheck` | 執行 tsc --noEmit |
| `npm test` | 執行 Node 測試套件 |

```text
archive/                         已退役程式
config/roadmap.json              里程碑
docs/                            架構與審查契約
scripts/*.ts                     CLI 與硬性檢查
src/execution/kucoin-sui/        交易、風控與結算
src/strategies/kucoin-sui-arb/   行情與訊號
src/rules/                       共用規則
src/ledger/                      損益核算
tests/*.test.ts                  自動化測試
```

## RM-013 第一階段｜提交與東京部署

- `scripts/exec-kucoin-sui.ts` 比對 `import.meta.url` 與 `process.argv[1]` 的實際路徑（realpath），透過 `/opt/dex-arb/current` 符號連結啟動也會執行 `runCli()`。每次部署或回復都執行 `systemctl enable`，讓服務在 VPS 重開機後自動啟動。
- 版本內的 `config/wallets.json`、`config/rules.json`、`src/bots/executor/bot.config.json` 依序連結至 `/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}`，保留版本內的 `config/chains.json` 與 `config/roadmap.json`。
- 部署與回復前確認三個共享檔及 `shared/ledger` 目錄齊全，`shared/.env` 與 `shared/config/wallets.json` 必須是一般檔案，禁止符號連結，權限須為 `chmod 600`。查詢狀態時即使沒有心跳紀錄也能完成。
- 服務以 `User=ubuntu`、`Group=ubuntu` 執行，300 秒內最多啟動 5 次。`WATCH_ARGS` 預設含 `--dry-run`。實盤參數可在 `/opt/dex-arb/shared/watch.env` 設定 `WATCH_ARGS=...`，或使用 systemd 的 `/etc/systemd/system/dex-arb-watch.service.d/override.conf`。部署不覆寫這兩個檔案。
- 連線前驗證 `VPS_SSH_HOST`，只允許英數字與 `._@-`，首字元不可為 `-`。

每份工作副本執行一次 `git config core.hooksPath .githooks`。之後每次提交前會執行 `npm run check`，失敗時會中止提交。修正後重新提交。

`suiChecks.ts` 的 `readBalance()` 以 Sui GraphQL `balance(coinType:)` 查詢餘額，失敗時在 `balance unavailable` 後附上 HTTP 狀態碼與 GraphQL 錯誤碼。`engine.ts` 在任何下單、內轉、提幣或鏈上交易送出前（`pending === false`）若發生唯讀前置失敗，一律記為 `aborted`，不記虧損、不寫入 `manual_reconcile_required`；副作用開始後（`pending === true`）的失敗仍記為 `manual_reconcile_required` 並寫入 `failed` 核算。

`engine.ts` 負責雙向交易流程，鎖定、輪詢、快照及記帳由 `engineHelpers.ts` 處理。本機預設經 SOCKS5 連線，東京 VPS（13.114.119.8）以 `--proxy direct` 或 `KUCOIN_PROXY=direct` 直連 KuCoin。

| 指令 | 用途 |
| --- | --- |
| `scripts/deploy-vps.sh --dry-run` | 檢查 HEAD 並預覽部署，不連線 |
| `scripts/deploy-vps.sh` | 部署 HEAD |
| `scripts/deploy-vps.sh <commit-ish>` | 檢查並部署指定版本 |
| `scripts/deploy-vps.sh --status` | 查看版本、服務狀態與最新心跳 |
| `scripts/deploy-vps.sh --rollback` | 切回上一版 |
| `scripts/deploy-vps.sh --rollback <release-sha>` | 切至指定的既有版本 |

部署採用不可變版本目錄，透過 `current` 原子切換。服務預設以 10 USDT 預演，重啟後若未收到新心跳，會自動切回上一版。首次部署前請依架構文件準備共享目錄。

## KuCoin–Sui 依淨利動態調整滑價

verify 不再因委託簿 VWAP 滑價超過 maxSlippageBps 而拒單，仍保留 1000 bps 異常上限。
淨利已扣除 VWAP 滑價。額外預算為 min(300, floor(edge × 0.7)) bps，兩腿平分，餘數歸 DEX，每腿最多 150 bps。
KuCoin IOC 限價以 VWAP 加（買）或減（賣）kucoinExtraBps，再依 tick 向外取整。DEX 先按 dexSlippageBps 計算最低輸出，入帳路徑再套用 HF8.1 的數量下限。
execution_error 記錄 symbol、path、edgeBps、slippageBps、effectiveSlippageBps，最後一項為限價相對最佳價的總偏移。

## RM-013-HF3

KuCoin 查無訂單時回傳空值。Path 2 賣量向下取整至交易單位，成交不足仍須人工對帳。兩條路徑缺少 Sui 充幣地址時自動建立並驗證。執行紀錄與監看日誌保留遮蔽敏感資訊後的錯誤碼與摘要。

## RM-013-HF4

Path 2 交換與 SUI 轉帳優先使用 `addressBalance`。若地址餘額不足，可透過 `tx.gas` 合併使用地址餘額與 `Coin<SUI>`。此時總額須足以支付輸入金額並預留 0.1 SUI 的 gas 預算，否則在建構交易前回報 `insufficient_balance`。

## RM-013-HF5

Path 2 在建構或模擬交易時失敗，會記為 `aborted`，不計入虧損，也不會停止派單。交換通過路徑鎖與 gas 檢查後，才在呼叫 `backend.signAndExecute` 前設定 `pending = true` 並記錄 `sui_swap_submitted`。`!transferredInput` 可避免非原子轉帳重複記錄交換。Path 1 已在 KuCoin 寫入後，或任一路徑開始簽送後，失敗仍須人工對帳（`manual_reconcile_required`）。

`executeIocOrder()` 送出新單前先驗鎖，再設定 `pending`。若已查到同一筆委託，驗鎖前就保留 `pending = true`。Path 1 補足 USDT 差額的內轉也先驗鎖再設定 `pending`。錯誤明細 `detail` 遮蔽敏感資訊後最多保留 480 個字元。

## RM-013-HF6

送單後僅對 HTTP 404 或 KuCoin 明確回報查無訂單的情形連續重試，最多 5 次。Path 1 的 IOC 買單結束時，須歷次查單資料一致，且成交量、成交額與手續費最終皆為零、先前若有回報也皆為零，才記為 `aborted`（`ioc_unfilled`）。即使已內轉 USDT，也不計虧損、不阻擋下一筆交易。

買單部分成交時按實際淨買量繼續。Path 2 賣單的原委託量與最終成交量都須等於本次按交易單位向下取整的賣量。訂單 ID 無效、原委託量缺失、為零或回報不一致、累計成交量減少或超過委託量、最終成交額或手續費格式異常、提幣紀錄無法核實或賣量不符時，均須人工對帳。

## RM-013-HF7｜小額閉環測試

`src/cli/closedLoopTest.ts` 預設只預演。以下指令會探索標的、核對鏈上識別碼與精度、重新報價，並將通過檢查的計畫寫入測試帳本。

```sh
npm run test:closed-loop
npm run test:closed-loop -- --mode path1 --symbol CETUS --usd 2
npm run test:closed-loop -- --mode both --path1-symbol CETUS --path2-symbol DEEP --path1-usd 2 --path2-usd 2 --atomic-deposit-ptb
```

- 預設模式為 `both`，Path 1 使用 CETUS，Path 2 使用 DEEP。兩條路徑並行，分別回報結果。單路徑可指定 `--mode path1` 或 `--mode path2`。雙路徑禁止重複標的。
- `--usd` 預設每筆 2 USDT，可用各路徑的金額覆寫。每筆須大於 0 且最多 2.5 USDT，合計最多 5 USDT。
- 預設帳本為 `/tmp/dex-arb-closed-loop-test.jsonl`。`--ledger` 須使用絕對路徑，禁止直接或透過符號連結指向正式 `ledger/`。
- `--proxy` 僅接受預設 SOCKS5 代理或 `direct`。`--atomic-deposit-ptb` 預設關閉。只有明確指定 `--execute` 且通過原有實盤授權才會動用真實資金。
- `--allow-loss-test` 會接受低於利潤門檻甚至負報酬的報價，可能虧損。此旗標不會啟動交易。每筆授權限指定交易識別碼、路徑、標的、金額與隔離帳本使用一次。正式交易仍強制最低門檻至少 10 bps。
- 如簽送後等待 Sui 交易可見時逾時，請用 `manual_reconcile_required` 紀錄的 `reference` 查核鏈上交易。
- `concurrencyGuards.ts` 在同一程序內互斥相同資產、預留錢包 SUI，並依序處理 USDT 補款與賣單。勿讓同一錢包同時由其他程序交易。任一路徑未成功時程序回傳非零狀態，重試前請先核對兩筆結果及帳本。

## RM-013-HF8｜KuCoin 入帳精度與閉環滑價

KuCoin 入帳須為正數，且等於鏈上全額或按幣種精度向下截斷的金額。例如鏈上送出 11.123456789 SUI，精度為 8 時可接受原額或 11.12345678 SUI。精度缺漏、無效或不低於鏈上精度時須全額相符。其餘情況轉人工對帳。

小額閉環指定 `--allow-loss-test` 時，KuCoin IOC 額外滑價與 DEX 滑價各以 `maxSlippageBps`（預設 50 bps）為下限，每腿最多 150 bps。負淨利報價仍記錄原值。正式監控沿用原有淨利門檻與滑價公式。

## RM-013-HF8.1｜入帳前風控

監控掃描與執行前驗證共用入帳量計算，只採用 KuCoin 幣種的 `precision`。兩條路徑都要求交易單位 `baseIncrement` 為正數且可用標的幣的鏈上單位精確表示。

- Path 1 原子入帳須確認 SUI 充幣開放，按預計入帳後可賣的 SUI 數量計算淨利。非原子 Path 1 保留鏈上 SUI，沿用完整報價和原滑價公式。
- Path 2 將預計入帳量按交易單位向下取整，以可賣量計算淨利。入帳核對通過後按實收量內轉，再按交易單位賣出。

動用資金前，若核准入帳量或可賣量所需的最低鏈上輸出低於收款網路的 `depositMinSize`，即拒絕交易。該欄缺漏或為 `null` 時略過此項。

原子 Path 1 按實際交換輸入與報價輸入的比例調整入帳下限，向上取整至鏈上最小單位，再與滑價下限取較大值。Path 2 使用完整報價輸入，維持核准可賣量的下限。零入帳、賣量不足一個交易單位或模擬輸出不足都會阻止簽送，`--allow-loss-test` 也不例外。

非原子 Path 2 若交換成交量低於下限，資產留在錢包，停止後續轉帳並記錄 `manual_reconcile_required`。請依 `reference` 查核交換摘要。

## RM-013-HF13｜入帳後市價賣出與盤口閃崩保護

KuCoin 入帳後的賣回（原子 Path 1 的 SUI-USDT，以及 Path 2 的標的幣）不再使用 IOC 限價單。可賣量與最低委託金額檢查後，guardMarketSell() 讀取即時買盤：買盤為空時丟出 unwind_book_empty；最佳買價或整筆可賣量在底線（進場最佳買價下修 unwindSlippageBps，預設與上限 200）以上的深度之成交均價低於底線時丟出 unwind_price_crash。兩者都在送單前發生，交易進入 manual_reconcile_required。通過後以單筆 type: 'market' 賣單賣出全部可賣量，因此不會再出現 IOC 部分成交後剩餘部位滯留。市價單不重送：已存在的 clientOid 直接沿用，未全額成交、手續費幣別不是 USDT 或委託資料不符仍 fail-closed。HF12 的 IOC 限價放寬函式 unwindSellLimit() 已移除。

## RM-013-HF14｜Path 2 賣成 USDT 後買回 SUI 並提回 sui-test-01

Path 2 的淨利改以 SUI → SUI 計算。verify() 與 watch 掃描在評估 Path 2 時讀取 KuCoin SUI 的 Sui 網路設定（withdrawalMinFee、withdrawalMinSize、withdrawPrecision）與 SUI-USDT 賣盤；SUI 提幣未開放或資料無效時不評估 Path 2。estimateReplenish() 以可賣量的淨 USDT 賣款在 SUI-USDT 賣盤買回 SUI，扣除 SUI-USDT taker 費、KuCoin SUI 提幣費（動態讀取 withdrawalMinFee，主網實測為 0.5 SUI）與提幣精度截斷，再與花費的 SUI 及 gas 比較得到淨利基點。此淨利須達 minEdgeBps 才派單，最低輸出邊界的逐級下修也以同一淨利判斷。

執行時，標的幣市價賣出取得淨 USDT 後，在同一把 KuCoin 資金鎖內：以實際淨 USDT（向下取整至 quoteIncrement）送出 SUI-USDT 市價買單（送單前 guardMarketBuy() 檢查賣盤非空且成交均價不高於進場最佳賣價上修 unwindSlippageBps 的上限），把買到的 SUI 從 trade 內轉至 main，再將該批 SUI 提至 sui-test-01。提幣前先查既有提幣紀錄避免重複，withdrawalId 在開始輪詢前寫入帳本。確認 KuCoin 提幣 SUCCESS 且鏈上 SUI 增量達到預期後，以鏈上實收 SUI 減去花費的 SUI 與 gas 結算，並在帳本記錄 suiDeltaRaw。任何一步失敗都進入 manual_reconcile_required。

## RM-013-HF12｜Path 1 提幣到帳後的平倉滑價容忍

進場前的檢查不變：verify() 仍要求淨利基點達 minEdgeBps（至少 10），KuCoin 進場 IOC 限價與 Path 2 進場交換仍沿用原本的動態滑價預算。

Path 1 在提幣到帳後，標的幣已在 Sui 上，交換改為以實際到帳量重新向 Aftermath 取得即時路由，不再沿用進場前的舊路由。最低輸出取 unwindFloor 與即時報價下修 dexSlippageBps 後的值兩者較大者。unwindFloor 取進場報價按實際輸入比例換算後下修 unwindSlippageBps（預設 200，可由執行設定調整，範圍 1 至 200）的值，與按比例換算的最低可賣輸出 minimumOutputRaw 兩者的較大值。即時報價低於 unwindFloor 時丟出 slippage_exceeded，交易進入 manual_reconcile_required；模擬與鏈上 balance::split 也以同一個最低輸出檢查實際成交量。

KuCoin 入帳後的 IOC 賣回（原子 Path 1 的 SUI-USDT，以及 Path 2 的標的幣）先檢查可賣量，再讀取即時買盤。最佳買價仍不低於計畫限價時沿用計畫限價；最佳買價低於計畫限價、但仍在進場最佳買價下修 unwindSlippageBps 的範圍內時，限價改為即時最佳買價再下修 unwindSlippageBps 並向下取整至 tick；跌幅超過此範圍時丟出 unwind_price_crash，買盤為空時丟出 unwind_book_empty，兩者都進入 manual_reconcile_required。

## RM-013-HF11｜KuCoin 429 退避重試與 watch 掃描節流

KuCoin 私有 API 的唯讀 `GET`（入帳、訂單、提幣、帳戶、入帳地址查詢）遇到 HTTP 429 或回應碼 `429001`／`429000` 時，以 1s、2s、4s、8s 加抖動退避重試，最多 4 次，並尊重 `Retry-After`。下單、提幣、內轉、建立入帳地址等 `POST` 寫入遇到 429 不重送，立即失敗。公開行情 `GET` 與代幣探索同樣有限次重試。

`pollUntil()` 在輪詢中遇到暫時性 429 時不中止在途交易，改在剩餘期限內指數退避後繼續輪詢；其他錯誤照常拋出，期限到仍以原本方式逾時。

`watchScanner.ts` 以號誌限制每個 tick 同時進行的 KuCoin 請求數不超過 `concurrency`。`watch` 在有交易執行中、且沒有任何路徑可派單時，略過該 tick 的 KuCoin 掃描與代幣更新，記錄 `scan_deferred_active_trade`，仍輸出 `watch_tick` 心跳；另一條路徑仍可派單時照常掃描，但並行度降為最多 2。

## RM-013-HF10.1｜交換允許未用完的輸入零頭退回

部分 Aftermath 路由（例如 DeepBook）會把未用完的輸入零頭退回錢包。`verifyEffects()` 對交換只要求實際投入大於 0 且不超過 `amountRaw`，輸出仍須達最小輸出。轉帳仍須精確移動指定數量。單獨結算依前後餘額差計算，退回的零頭會反映在餘額中。

## RM-013-HF10｜Path 2 最小輸出保留 DEX 滑價空間

允許虧損的小額閉環測試不再把鏈上最小輸出提高到報價可賣量的交易單位邊界。最小輸出改取滑價下限與最低可賣量的較大值，最低可賣量同時滿足交易單位、`baseMinSize` 與最低入金額。正式交易只在較低交易單位的可賣量仍達 `minEdgeBps` 且通過最低委託金額時，才逐級下修該邊界；否則維持原邊界。

## RM-013-HF9｜原子 Path 1 完成 USDT → USDT 閉環

啟用 `--atomic-deposit-ptb` 時，Path 1 在 KuCoin 用 USDT 買幣並提至 Sui，在同一筆 PTB 交換並將 SUI 送回 KuCoin。確認入帳後，只將符合交易單位的 SUI 從 main 轉至 trade，以 SUI-USDT IOC 限價單賣回 USDT。零頭留在 main。賣單未全額成交或手續費幣別不是 USDT 時，須人工對帳。

`watchScanner` 和 `riskGuard.verify()` 依同一份計算規則評估 SUI-USDT 買盤深度、可賣量、手續費與 gas，並檢查最低賣量和限價委託金額。非原子 Path 1 仍保留鏈上 SUI。
