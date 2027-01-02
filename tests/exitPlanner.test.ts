import test from 'node:test'
import assert from 'node:assert/strict'
import { nextSell, validBids } from '../src/core/exitPlanner.ts'
import { executePath2, loadRecords } from '../src/execution/corridor/index.ts'
import { fixture, second } from './closedLoopFixture.ts'

const market = {symbol:'DEEP-USDT', decimals:2, lot:5n, minSize:10n, minFunds:3}

test('exit trigger is current bid vs whole remaining VWAP, strictly greater than 2%', () => {
    const size = (p:number) => nextSell(validBids([[p,5],[100,5]]), 1000n, market, 3)
    for (const [case0, case1] of [[96, 1000n], [95.99, 500n]] as const) assert.equal(size(case0), case1, 'case: ' + [case0, case1].map(String).join(', '))
    for (const [case0, case1, case2, case3] of [[1, 100, 3, 1000n], [100, 0.01, 3, 330n], [100, 0.01, 1, 1000n]] as const) assert.equal(nextSell([[case0,case1]], 1000n, market, case2), case3, 'case: ' + [case0, case1, case2, case3].map(String).join(', '))
    assert.throws(() => validBids([[' ',10],[1,0],['1x',1]]), /unwind_book_empty/)
})

test('enforce lot and minimums on both sides of a split or sell the unsplittable balance once', () => {
    for (const [case0, case1, case2] of [[9.9, 1000n, 690n], [1, 500n, 500n]] as const) assert.equal(nextSell([[1,case0]], case1, market, 3), case2, 'case: ' + [case0, case1, case2].map(String).join(', '))
    assert.equal(nextSell([[10,8]], 1000n, {...market, minSize:303n}, 3), 695n)
})

for (const mode of ['recovered','thin','partial','empty','lost','zero'] as const) {
    test('Path 2 rereads only after a full fill, second book or response ' + mode, async t => {
        const f = fixture(t)
        const api = f.deps.publicClients
        const book = api.fetchKucoinOrderbook
        let reads = 0
        api.fetchKucoinOrderbook = async symbol => {
            const rows = loadRecords(f.ledgerPath)
            if (symbol !== market.symbol || !rows.some(r=>r.state==='kucoin_deposit_credited')) return book(symbol)
            assert.equal(rows.filter(r=>r.state==='sell_slice_filled').length, reads++)
            if (reads === 1) return { bids:[[4,1],[3,100]], asks:[] }
            if (mode === 'empty') return { bids:[], asks:[] }
            return { bids: mode === 'recovered' ? [[4,100]] : [[4,0.6],[3,100]], asks:[] }
        }
        const get = f.kucoin.getOrder
        f.kucoin.getOrder = async id => {
            const fill = await get(id)
            if (!id.endsWith('-sell2')) return fill
            if (mode === 'lost') throw Error('unconfirmed')
            if (mode === 'partial' || mode === 'zero') return {...fill,dealSize:mode==='zero'?'0':'0.3'}
            return fill
        }
        const result = await executePath2({...second,returnSuiToCex:true},f.deps)
        const orders = [...f.orders.values()]
        const sales = orders.filter(x=>x.side==='sell')
        const buys = orders.filter(x=>x.side==='buy')
        const rows = loadRecords(f.ledgerPath).filter(r=>r.state==='sell_slice_filled')
        assert.equal(reads,mode==='thin'?3:mode==='partial'?4:2)
        assert.equal(rows[0].remainingSize,'1.2')
        assert.equal(rows[0].netUsdt,'0.998')
        const planned = mode==='partial' ? ['second-sell','second-sell2','second-sell3','second-sell4'] : ['second-sell','second-sell2','second-sell3']
        assert.deepEqual(sales.map(x=>x.clientOid),planned.slice(0,sales.length))
        if (mode==='recovered' || mode==='thin' || mode==='partial') {
            assert.equal(result.state,'settled',result.detail)
            assert.deepEqual(sales.map(x=>x.size),mode==='thin'?['1','0.6','0.6']:mode==='partial'?['1','0.6','0.6','0.3']:['1','1.2'])
            if (mode==='partial') assert.deepEqual(sales.map(x=>x.clientOid),['second-sell','second-sell2','second-sell3','second-sell4'])
            assert.equal(rows.at(-1)?.remainingSize,'0')
            if (mode!=='partial') assert.deepEqual(buys.map(x=>x.funds),[mode==='thin'?'2.194':'2.196'])
            else assert.equal(buys.length,1)
        } else {
            assert.equal(result.state,'manual_reconcile_required')
            assert.equal(rows.length,1)
            assert.equal(f.events.filter(e=>e==='sell').length,mode==='empty'?1:2)
            assert.equal(buys.length,0)
            assert.ok(!f.events.includes('withdraw-sui'))
        }
    })
}
