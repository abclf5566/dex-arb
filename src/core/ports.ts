import type { Corridor } from './corridors.ts'

export type Levels = readonly (readonly (number | string)[])[]
type Transfer = { currency: string; amount: string; from: 'main' | 'trade'; to: 'main' | 'trade'; clientOid: string }
type Withdrawal = { currency: string; chain: string; amount: string; address: string; remark?: string }
type Account = { currency: string; type: 'main' | 'trade'; available: string; balance?: string }
export interface Order {
    clientOid?: string;
    type?: string;
    timeInForce?: string;
    size?: string;
    funds?: string;
    id: string;
    isActive: boolean;
    dealSize: string;
    dealFunds: string;
    fee: string;
    feeCurrency: string;
    symbol: string;
    side: string;
}

export interface Deposit {
    walletTxId: string;
    status: string;
    amount: string;
    currency: string;
    address: string;
}

export interface ExchangePort {
    singleAccount?: boolean
    listDeposits(currency?: string, startAt?: number): Promise<{ items: Deposit[] }>
    listWithdrawals(currency?: string, startAt?: number): Promise<{ items: {
        id: string; status: string; amount: string; currency?: string; address?: string; chain?: string;
        clientOid?: string; remark?: string; walletTxId?: string
    }[] }>
    orderbook(symbol: string): Promise<{ asks: Levels; bids: Levels }>
    market(symbol: string): Promise<{ baseIncrement?: string; priceIncrement?: string }>
    getAccounts(currency?: string, type?: 'main' | 'trade'): Promise<Account[]>
    getOrderByClientOid(clientId: string, symbol?: string): Promise<Order | null>
    getOrder(id: string, symbol?: string): Promise<Order>
    innerTransfer(input: Transfer): Promise<{ orderId: string }>
    submitWithdrawal(input: Withdrawal): Promise<{ withdrawalId: string }>
    depositAddress(currency: string, owner: string): Promise<string>
    placeOrder(input: OrderRequest): Promise<{ orderId: string }>
}
export type OrderRequest = {
    clientOid: string; symbol: string; side: 'buy' | 'sell'; type: 'market' | 'limit';
    size?: string; funds?: string; price?: string; timeInForce?: string
}
export type AtomicIntent = {
    kind: 'swap' | 'transfer'; owner: string; recipient: string; coinIn: string; coinOut: string;
    amountRaw: bigint; minOutRaw: bigint; protocols: string[]; completeRoute?: unknown; poolId?: string
}
export interface DexPort {
    balance(owner: string, assetId: string): Promise<bigint>
    quote(input: string, output: string, raw: bigint): Promise<{ coinOutRaw: bigint }>
    canonical(assetId: string): string
    buildAtomic(intent: AtomicIntent): Promise<{ bytes: Uint8Array; onChainMinOutRaw: bigint }>
}
export type Factory<T, Options> = (profile: Corridor, options: Options) => T

export function compose<E extends ExchangePort, D extends DexPort, Options>(profile: Corridor,
    exchanges: ReadonlyMap<string, Factory<E, Options>>, chains: ReadonlyMap<string, Factory<D, Options>>, options: Options) {
    const exchange = exchanges.get(profile.exchange), chain = chains.get(profile.chain)
    if (!exchange || !chain) throw Error('unsupported_adapter')
    return { exchange: exchange(profile, options), chain: chain(profile, options) }
}
