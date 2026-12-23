import type { OrderRequest } from '../core/ports.ts'
import type { KucoinSymbolInfo as Rules } from '../strategies/kucoin-sui-arb/types.ts'
import { baseLot, decimal, raw, floorToLot } from '../execution/kucoin-sui/amounts.ts'

function align(value: string | undefined, increment: string | undefined, up = false) {
    const units = raw(value ?? '', 18), step = baseLot(increment, 18)
    const result = floorToLot(units + (up ? step - 1n : 0n), step)
    if (result <= 0n) throw Error('invalid_order_size')
    return decimal(result, 18)
}
export function quantize(order: OrderRequest, rules: Rules): OrderRequest {
    if (order.type === 'market' && order.side === 'buy') {
        if (order.size || order.price) throw Error('invalid_market_order')
        return { ...order, funds: align(order.funds, rules.quoteIncrement) }
    }
    if (order.funds || (order.type === 'market' && order.price)) throw Error('invalid_order')
    const size = align(order.size, rules.baseIncrement)
    if (order.type === 'market') return { ...order, size }
    return { ...order, size, price: align(order.price, rules.priceIncrement, order.side === 'sell') }
}
