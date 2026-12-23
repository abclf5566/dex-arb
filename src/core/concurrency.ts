import { utimesSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
export function acquirePathLock(lock: string) {
    mkdirSync(dirname(lock), { recursive: true });
    const existing = statSync(lock, { throwIfNoEntry: false });
    if (existing) {
        if (!existing.isDirectory() || Date.now() - existing.mtimeMs <= 60000)
            throw Error('concurrent_lock');
        rmdirSync(lock);
    }
    try {
        mkdirSync(lock);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST')
            throw Error('concurrent_lock');
        throw Error('lock_unavailable')
    }
    const acquired = statSync(lock);
    function assertLock(){
        if(statSync(lock,{throwIfNoEntry:false})?.ino!==acquired.ino) throw Error('lock_lost')
        const now=new Date()
        utimesSync(lock,now,now)
    }
    let lost = false
    const pulse = setInterval(() => {
        try { assertLock() }
        catch { lost = true }
    }, 10000)
    function release() {
        clearInterval(pulse)
        if (statSync(lock, { throwIfNoEntry: false })?.ino === acquired.ino)
            rmdirSync(lock);
    }
    return { assertLock, release, isLost: () => lost };
}

const assets = new Set<string>()
const reservations = new Map<string, bigint>()

function once(release: () => void) {
    let held = true
    return () => {
        if (!held) return
        held = false
        release()
    }
}

export function acquireResource(key: string) {
    if (assets.has(key)) throw Error('asset_inflight')
    assets.add(key)
    return once(() => assets.delete(key))
}

export function reserved(key: string) { return reservations.get(key) ?? 0n }

export function reserve(key: string, amount: bigint, available: bigint, minimum: bigint, error = 'insufficient_capacity') {
    if (amount <= 0n || minimum < 0n || available < minimum + reserved(key) + amount) throw Error(error)
    reservations.set(key, reserved(key) + amount)
    return once(() => {
        const remaining = reserved(key) - amount
        if (remaining) reservations.set(key, remaining)
        else reservations.delete(key)
    })
}

const tails = new Map<string, Promise<void>>()
export function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (tails.get(key) ?? Promise.resolve()).then(work)
    const clear = () => { if (tails.get(key) === tail) tails.delete(key) }
    const tail = next.then(clear, clear)
    tails.set(key, tail)
    return next
}
