let warned = false

// Old watch.env files may still pass this flag. Accept it so the service can start.
export function warnDeprecatedDepositFlag() {
    if (warned) return
    warned = true
    console.error(JSON.stringify({ event: 'deprecated_option_ignored', option: '--atomic-deposit-ptb',
        message: 'Path 2 always uses separate swap and deposit transactions. Remove --atomic-deposit-ptb; see --return-sui-to-cex for manual Path 1.' }))
}
