export function wrapMock<T extends object, K extends keyof T>(obj: T, key: K,
    replace: (original: NonNullable<T[K]>) => NonNullable<T[K]>): void {
    obj[key] = replace(obj[key] as NonNullable<T[K]>) as T[K]
}
