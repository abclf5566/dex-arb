// Closed-loop acceptance caps per corridor. Gate checks each leg on its own (sequential), so its total equals its leg cap.
const caps: Record<string, { legUsd: number; totalUsd: number }> = {
    'kucoin-sui': { legUsd: 2.5, totalUsd: 5 },
    'gate-sui': { legUsd: 5, totalUsd: 5 },
    // Bybit spot minOrderAmt is 5 USDT for Sui pairs, so each leg needs headroom above 5.
    'bybit-sui': { legUsd: 6, totalUsd: 12 }
}

export function closedLoopCaps(corridorId = 'kucoin-sui') {
    return caps[corridorId] ?? caps['kucoin-sui']
}
