export function decimal(n: bigint, d: number) {
    if (d === 0) return String(n)
    const s = n.toString().padStart(d + 1, '0')
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '')
}
export const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)
export function raw(value: string, d: number) {
    if (!isDecimal(value)) throw Error('invalid_decimal')
    const [whole, f = ''] = value.split('.')
    if (/[1-9]/.test(f.slice(d))) throw Error('decimal_precision_exceeded')
    return BigInt(whole + f.padEnd(d, '0').slice(0, d))
}

export function baseLot(increment: string | undefined, decimals: number) {
    try {
        const lot = raw(increment ?? '', decimals)
        if (lot > 0n) return lot
    } catch { /* Reject non-decimal and sub-unit increments alike. */ }
    throw Error('invalid_increment')
}

export function floorToLot(amount: bigint, lot: bigint) {
    return amount / lot * lot
}

// Only numeric metadata may use exponent notation. Round minimums up and available funds down.
export function scaledUnits(value: number | string, decimals: number, roundUp: boolean) {
    const [amount, exponent = '0'] = typeof value === 'number' ? String(value).split('e') : [value]
    if (!isDecimal(amount)) throw Error('invalid_decimal')
    const [whole, fraction = ''] = amount.split('.')
    const digits = BigInt(whole + fraction)
    const shift = decimals + Number(exponent) - fraction.length
    if (shift >= 0) return digits * 10n ** BigInt(shift)
    const divisor = 10n ** BigInt(-shift)
    return (roundUp ? digits + divisor - 1n : digits) / divisor
}
export const toRawUnits = (amount: number, decimals: number) =>
    Number.isFinite(amount) && amount > 0 ? scaledUnits(amount, decimals, false) : 0n
