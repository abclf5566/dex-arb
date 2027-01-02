import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync('dashboard/index.html', 'utf8')
const helpers = html.slice(html.indexOf('  function tradeStep('), html.indexOf('  function refreshAge('))
const { tradeStep, tradeStatus, dataAge } = Function(helpers + '\nreturn { tradeStep, tradeStatus, dataAge }')()

test('trade status follows each path and hides internal progress states', () => {
    const paths = [
        [
            'planned kucoin_transfer_pending kucoin_order_placed kucoin_order_filled kucoin_withdraw_transfer_pending '
                + 'withdrawal_submitted withdrawal_confirmed_onchain',
            'sui_swap_submitted sui_swap_confirmed',
            'deposit_transfer_pending sui_deposit_submitted unreferenced_deposit_cleared',
            'kucoin_deposit_credited kucoin_sell_transfer_pending kucoin_sell_submitted sell_slice_filled'
        ],
        [
            'planned sui_swap_submitted sui_swap_confirmed sui_swap_settled',
            'deposit_transfer_pending deposit_transfer_failed sui_deposit_submitted unreferenced_deposit_cleared',
            'kucoin_deposit_credited kucoin_sell_transfer_pending kucoin_sell_submitted sell_slice_filled',
            'kucoin_sui_buy_submitted kucoin_sui_bought kucoin_sui_transfer_pending withdrawal_submitted withdrawal_confirmed_onchain'
        ]
    ]
    paths.forEach((steps, i) => steps.forEach((states, j) => {
        for (const state of states.split(' ')) {
            assert.equal(tradeStep(i + 1, state), j + 1, state)
            assert.equal(tradeStatus(i + 1, state), '進行中（第 ' + (j + 1) + ' 步）')
        }
    }))
    for (const [case0, case1, case2] of [[1, 'unknown', '進行中'], [2, 'manual_reconcile_required', '需人工對帳']] as const) assert.equal(tradeStatus(case0, case1), case2, 'case: ' + [case0, case1, case2].map(String).join(', '))
    for (const state of ['settled', 'aborted', 'failed']) assert.equal(tradeStatus(1, state), state)
    assert.match(html, /stateBadge\(t.path, t.state\)/)
})

test('age rounds down and turns red strictly after ten minutes, including Taipei fallback', () => {
    const generatedAt = Date.UTC(2026, 11, 27, 4)
    const age = (ms: number) => dataAge({ generatedAt }, generatedAt + ms)
    for (const [case0, case1] of [[59999, '資料時間：0 分鐘前'], [600000, '資料時間：10 分鐘前']] as const) assert.deepEqual(age(case0), { text: case1, stale: false }, 'case: ' + [case0, case1].map(String).join(', '))
    assert.deepEqual(age(600001), { text: '資料時間：10 分鐘前', stale: true })
    assert.deepEqual(dataAge({ generatedAtTaipei: '2026-12-27 12:00:00 UTC+8' }, generatedAt + 600001), age(600001))
})
