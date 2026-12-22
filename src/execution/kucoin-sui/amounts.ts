import { currencyPrecision, SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { KucoinChainStatus } from '../../strategies/kucoin-sui-arb/types.ts'

export function decimal(n: bigint, d: number) {
    if (d === 0) return String(n)
    const s = n.toString().padStart(d + 1, '0');
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
}
export const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^\d+(\.\d+)?$/.test(value);
export function raw(value: string, d: number) {
    if (!isDecimal(value)) throw Error();
    const [whole, f = ''] = value.split('.');
    if (/[1-9]/.test(f.slice(d))) throw Error();
    return BigInt(whole + f.padEnd(d, '0').slice(0, d));
}

export function validateDepositAmount(amount: string, output: bigint, decimals: number, precision?: number) {
    let creditedRaw: bigint
    try { creditedRaw = raw(amount, decimals) }
    catch { throw Error('deposit_amount_mismatch') }
    if (creditedRaw <= 0n || (creditedRaw !== output && creditedRaw !== expectedDepositRaw(output, decimals, precision))) {
        throw Error('deposit_amount_mismatch')
    }
    return { amount: decimal(creditedRaw, decimals), creditedRaw }
}

export function baseLot(increment: string | undefined, decimals: number) {
    try {
        const lot = raw(increment ?? '', decimals)
        if (lot > 0n) return lot
    } catch { /* Reject non-decimal and sub-unit increments alike. */ }
    throw Error('invalid_increment')
}

export function baseMinSizeRaw(value: string | undefined, decimals: number, lot: bigint): bigint {
    if (value === undefined) return lot
    let minimum: bigint
    try { minimum = raw(value, decimals) }
    catch { throw Error('invalid_base_min_size') }
    if (minimum <= 0n) throw Error('invalid_base_min_size')
    return minimum > lot ? minimum : lot
}

function depositUnit(decimals: number, precision?: number) {
    const places = currencyPrecision(precision) ?? decimals
    return 10n ** BigInt(Math.max(0, decimals - places))
}

export function expectedDepositRaw(output: bigint, decimals: number, precision?: number) {
    const unit = depositUnit(decimals, precision)
    const credit = output / unit * unit
    if (credit <= 0n) throw Error('deposit_amount_mismatch')
    return credit
}

export function floorToLot(amount: bigint, lot: bigint) {
    return amount / lot * lot
}

function minimumDepositRaw(value: KucoinChainStatus['depositMinSize'], decimals: number) {
    if (value == null) return 0n
    // Numeric metadata may stringify in exponential notation. Keep string amounts exact.
    const [amount, exponent] = typeof value === 'number' ? String(value).split('e') : [value]
    if (!isDecimal(amount)) throw Error('invalid_deposit_min_size')
    const [whole, fraction = ''] = amount.split('.')
    const digits = BigInt(whole + fraction)
    const shift = decimals + Number(exponent ?? 0) - fraction.length
    if (shift >= 0) return digits * 10n ** BigInt(shift)
    const divisor = 10n ** BigInt(-shift)
    return (digits + divisor - 1n) / divisor
}

export function planOutput(path: 1 | 2, output: bigint, tokenDecimals: number, lot: bigint,
    chain?: KucoinChainStatus | null, minBaseSizeRaw = lot) {
    if (path === 1 && chain === undefined) return { sellableRaw: output, requiredOutputRaw: 0n, depositPrecision: undefined, minimumOutputRaw: 0n }
    if (chain?.isDepositEnabled !== true) throw Error('sui_deposit_disabled')
    const decimals = path === 1 ? SUI_TOKEN.decimals : tokenDecimals
    const depositPrecision = currencyPrecision(chain.precision)
    const credit = expectedDepositRaw(output, decimals, depositPrecision)
    const sellableRaw = floorToLot(credit, lot)
    if (sellableRaw < lot || sellableRaw < minBaseSizeRaw) throw Error('sell_size_below_lot')
    // A whole lot can fall between two credit units. The first usable credit is the next unit.
    const unit = depositUnit(decimals, depositPrecision)
    const requiredOutputRaw = (sellableRaw + unit - 1n) / unit * unit
    if (requiredOutputRaw < minimumDepositRaw(chain.depositMinSize, decimals)) throw Error('below_deposit_min_size')
    const floor = minBaseSizeRaw > lot ? minBaseSizeRaw : lot
    const aligned = (floor + lot - 1n) / lot * lot
    const depositMin = minimumDepositRaw(chain.depositMinSize, decimals)
    const minimumOutputRaw = [(aligned + unit - 1n) / unit * unit, depositMin].reduce((a, b) => a > b ? a : b)
    return { sellableRaw, requiredOutputRaw, depositPrecision, minimumOutputRaw }
}
