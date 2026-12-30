const warned = new Set<string>()

// Old watch.env files may still pass deprecated flags. Accept them so the service can start.
export function warnDeprecatedDepositFlag() {
    warn("--atomic-deposit-ptb",
        "Path 2 always uses separate swap and deposit transactions. Remove --atomic-deposit-ptb; see --return-sui-to-cex for manual Path 1.")
}

export function warnDeprecatedConfirmOverLimitFlag() {
    warn("--confirm-over-limit", "This option no longer has any effect. Remove --confirm-over-limit.")
}

function warn(option: string, message: string) {
    if (warned.has(option)) return
    warned.add(option)
    console.error(JSON.stringify({ event: "deprecated_option_ignored", option, message }))
}
