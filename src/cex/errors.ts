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

export function redactCredentials(text:string, sensitiveValues:readonly string[]) {
    return [...sensitiveValues].filter(Boolean).sort((a,b)=>b.length-a.length).reduce((s,v)=>s.replaceAll(v,'[redacted]'),text)
        .replace(
            /(KC-API-[A-Z-]+|X-BAPI-[A-Z-]+|[A-Z]+_API_[A-Z_]+|apiSecret|apiKey|secret|passphrase|signature|privateKey|\bSIGN\b)["'\s:=]+[^",\s}]+/gi,
            '[redacted]')
        .replace(/sui(?:priv)key1[a-z0-9]+/gi,'[redacted]')
}

export function redactErrorMessage(err:unknown, sensitiveValues:readonly string[] = []) {
    const names=['BYBIT_FEE_KEY','BYBIT_FEE_SECRET','BYBIT_API_KEY','BYBIT_API_SECRET',
        'GATE_FEE_KEY','GATE_FEE_SECRET','KUCOIN_FEE_KEY','KUCOIN_FEE_SECRET','KUCOIN_FEE_PASSPHRASE',
        'GATE_API_KEY','GATE_API_SECRET','KUCOIN_API_KEY','KUCOIN_API_SECRET','KUCOIN_API_PASSPHRASE','SUI_ARB_TEST_01_PRIVATE_KEY']
    const message=err instanceof Error ? err.message : typeof err==='string' ? err : 'unknown_error'
    return redactCredentials(message,[...sensitiveValues,...names.map(name=>process.env[name]??'')])
}

export function withRedactedErrors<A extends unknown[],R>(operation:(...args:A)=>Promise<R>) {
    return async (...args:A):Promise<R>=>{
        try {return await operation(...args)}
        catch(error){throw Error(redactErrorMessage(error))}
    }
}

// Never classify a KuCoin parameter error as an order miss from the numeric code alone.
function missingOrder(venue:string,status:number,code:unknown,msg:unknown) {
    if (![200,400,404].includes(status))return false
    if (venue==='gate')return code==='ORDER_NOT_FOUND' || code==='CLIENT_ID_NOT_FOUND'
    if (venue==='bybit')return String(code)==='110001'
    if (venue!=='kucoin'||code!=='400100'||typeof msg!=='string')return false
    return /^(?:the\s+)?order\s+(?:does\s+)?not\s+exist\.?$/i.test(msg.trim()) ||
        /^(?:order_not_exist|(?:validation\.queryOrder\.)?orderNotExist)$/i.test(msg.trim())
}

export class ExchangeError extends Error {
    readonly status:number
    readonly code:string
    readonly missing:boolean
    readonly retryAfter?:number
    constructor(venue:string,status:number,code:unknown,msg:unknown,delay?:number,values:readonly string[]=[]) {
        const rawCode=String(code??'')
        const safeCode=/^[A-Z0-9_]{1,64}$/.test(rawCode) && !values.some(v=>v && rawCode.includes(v)) ? rawCode : ''
        const detail=typeof msg==='string' ? redactCredentials(msg,values).slice(0,80) : ''
        const reason='status='+status+(safeCode?', code='+safeCode:'')+(detail?', msg='+detail:'')
        const message=venue==='kucoin' ? 'KuCoin request failed ('+reason+')'
            : venue==='bybit' ? 'bybit_'+(safeCode||'REQUEST_FAILED')+' ('+reason+')'
            : venue+'_'+(safeCode||'REQUEST_FAILED')
        super(message)
        this.status=status
        this.code=safeCode
        this.missing=!!safeCode && missingOrder(venue,status,code,msg)
        this.retryAfter=delay
    }
}
