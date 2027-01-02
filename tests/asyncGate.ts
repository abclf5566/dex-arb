export function gate() {
    let open!: () => void
    const pending = new Promise<void>(resolve => {
        open = resolve
    })
    return { open, pending, wait: () => pending }
}
