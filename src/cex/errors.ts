import { missCode, policyFor, supportedVenue, credentialNames } from './registry.ts'

export class OrderNotFoundError extends Error {
    readonly status:number
    readonly code:string
    constructor(source:ExchangeError) {
        super(source.message)
        this.status=source.status
        this.code=source.code
    }
}
export const isOrderNotFound = (error:unknown):error is OrderNotFoundError => error instanceof OrderNotFoundError

const credentialPattern =
/(X-MEXC-APIKEY|KC-API-[A-Z-]+|X-BAPI-[A-Z-]+|[A-Z]+_(?:API|FEE)_[A-Z_]+|apiSecret|apiKey|secret|passphrase|signature|privateKey|\bSIGN\b)["'\s:=]+[^",\s}]+/gi

export function redactCredentials(text:string, sensitiveValues:readonly string[]) {
    return [...sensitiveValues].filter(Boolean).sort((a,b)=>b.length-a.length).reduce((s,v)=>s.replaceAll(v,'[redacted]'),text)
        .replace(credentialPattern, '[redacted]')
        .replace(/sui(?:priv)key1[a-z0-9]+/gi,'[redacted]')
}

export function redactErrorMessage(err:unknown, sensitiveValues:readonly string[] = []) {
    const names = [...credentialNames, 'SUI_ARB_TEST_01_PRIVATE_KEY']
    const message=err instanceof Error ? err.message : typeof err==='string' ? err : 'unknown_error'
    return redactCredentials(message,[...sensitiveValues,...names.map(name=>process.env[name]??'')])
}

export function withRedactedErrors<A extends unknown[],R>(operation:(...args:A)=>Promise<R>) {
    return async (...args:A):Promise<R>=>{
        try {return await operation(...args)}
        catch(error){throw Error(redactErrorMessage(error))}
    }
}

export class ExchangeError extends Error {
    readonly status:number
    readonly code:string
    readonly missing:boolean
    readonly retryAfter?:number
    constructor(venue:string,status:number,code:unknown,msg:unknown,delay?:number,values:readonly string[]=[]) {
        const rawCode=String(code??'')
        const safeCode=/^-?[A-Z0-9_]{1,64}$/.test(rawCode) && !values.some(v=>v && rawCode.includes(v)) ? rawCode : ''
        const detail=typeof msg==='string' ? redactCredentials(msg,values).slice(0,80) : ''
        const reason='status='+status+(safeCode?', code='+safeCode:'')+(detail?', msg='+detail:'')
        const policy = supportedVenue(venue) ? policyFor(venue) : undefined
        super(policy ? policy.failure(safeCode || 'REQUEST_FAILED', reason) : venue + '_REQUEST_FAILED')
        this.status=status
        this.code=safeCode
        this.missing = !!policy && !!safeCode && missCode(policy, status, code) && (policy.missMessage?.(msg) ?? true)
        this.retryAfter=delay
    }
}
