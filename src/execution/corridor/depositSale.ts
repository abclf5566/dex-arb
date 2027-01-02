import type { ExchangePort } from '../../core/ports.ts'
import { clientOid } from '../../core/ledger.ts'
import type { SellMarket } from '../../core/exitPlanner.ts'
import { sellCredited, type OrderContext } from '../../cex/orders.ts'
import { normalizeSuiHexAddress } from '../../core/walletAddress.ts'
import { decimal, floorToLot, validateDepositAmount } from './amounts.ts'
import { matchesDepositDigest, type moveFunds } from './engineHelpers.ts'
import { checkSellFunds } from './marketPlan.ts'

type SaleMarket = SellMarket & { currency: string; limitPrice: number }
type SaleContext = {
    path: 1 | 2; k: ExchangePort; id: string; start: number; orders: OrderContext
    plan: { depositPrecision?: number }; depositSince?: number
    poll: OrderContext['poll']
    record: (state: 'kucoin_sell_transfer_pending') => unknown
    move: (x: Parameters<typeof moveFunds>[3]) => ReturnType<typeof moveFunds>
}
export function depositSale({ path, k, id, start, depositSince, orders, plan, poll, record, move }: SaleContext) {
    async function credit(currency:string,recipient:string,digest:string,output:bigint,decimals:number){
        const deposit=await poll(async()=> (await k.listDeposits(currency,depositSince ?? start)).items.find(x=>x.currency===currency&&
            matchesDepositDigest(x.walletTxId, digest)&&
            normalizeSuiHexAddress(x.address)===recipient&&x.status==='SUCCESS'))
        return validateDepositAmount(deposit.amount, output, decimals, plan.depositPrecision)
    }
    async function prepareSale(creditedRaw: bigint, market: SaleMarket, skipTransfer = false) {
        const { currency, decimals, lot, minSize, minFunds } = market
        const sellableRaw = floorToLot(creditedRaw, lot)
        if (sellableRaw < lot || sellableRaw < minSize) throw Error('sell_size_below_lot')
        checkSellFunds(sellableRaw, decimals, market.limitPrice, minFunds)
        // Path 2 transfers the whole credit. Atomic Path 1 leaves unsellable SUI in main.
        if (!skipTransfer) {
            const amount = decimal(path === 1 ? sellableRaw : creditedRaw, decimals)
            record('kucoin_sell_transfer_pending')
            await move({ clientOid: clientOid(id, path === 1 ? 'p1-in-sui' : 'p2-in-tok'), currency, from: 'main', to: 'trade', amount })
        }
        return async () => {
            const netUsdtRaw = await sellCredited(orders, path === 2 ? { ...market, floorPrice: market.limitPrice } : market, sellableRaw)
            return { recovered: Number(netUsdtRaw) / 1e18, netUsdtRaw, dust: creditedRaw - sellableRaw }
        }
    }
    return { credit, prepareSale }
}
