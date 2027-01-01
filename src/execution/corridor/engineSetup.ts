import { retryContext } from './preSignRetry.ts'
import { execQuoteTimeout } from './execTimeout.ts'
import { primary, type MockExchange } from '../../adapters/index.ts'
import { ledgerFor, type Corridor } from '../../core/corridors.ts'
import { tradeId } from '../../core/ledger.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import { consumeClosedLoopCapability, type ClosedLoopCapability } from './closedLoopCapability.ts'
import type { SpotCreditWait } from './engineHelpers.ts'
import { loadPolicy, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, type verify } from './riskGuard.ts'
import type { readBalance, readTxReceipt } from './suiSwapAdapter.ts'
import type { Path1Request, KucoinSuiExecConfig, SuiAdapter } from './types.ts'

export interface Dependencies {
    streamDispatch?: boolean
    execQuoteTimeoutMs?: number
    preSignRetryDelayMs?: number
    corridor?: Corridor; testCapitalCents?: number; sharedWallet?:boolean;
    closedLoop?: ClosedLoopCapability; resumeDeposit?: boolean; testPolicy?: ReturnType<typeof loadPolicy>; config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4]; kucoin?: MockExchange; sui?: SuiAdapter; balance?: typeof readBalance;
    readTx?: typeof readTxReceipt; timeoutMs?: number; intervalMs?: number; spotCredit?: SpotCreditWait;
}

export function engineSetup(path: 1 | 2, r: Path1Request, deps: Dependencies) {
    const execQuoteTimeoutMs = execQuoteTimeout(deps.execQuoteTimeoutMs)
    const c = { ...defaults, ...deps.config };
    const returnSuiToCex=r.returnSuiToCex??c.returnSuiToCex===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now();
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance||deps.corridor && deps.corridor!==primary))throw Error('test_requires_mocks')
    const cap = deps.closedLoop
    if (cap !== undefined) consumeClosedLoopCapability(cap, path, r, file, (deps.corridor??primary).id)
    else if (!dryRun && !deps.testPolicy && file !== ledgerFor(deps.corridor ?? primary)) throw Error('live_ledger_override_forbidden')
    c.proxyUrl = proxyFor((deps.corridor??primary).exchange,deps.config?.proxyUrl)
    const policy = dryRun ? undefined : deps.testPolicy ?? loadPolicy()
    if(!dryRun){
        if(!policy?.enabled||policy.owner!==c.whitelistedSuiAddress) throw Error('live_switches_disabled')
    }
    const profileId = (deps.corridor ?? primary).id
    const bucketKey = profileId === primary.id ? r.symbol : profileId + ':' + r.symbol
    const id = cap?.tradeId ?? r.tradeId ?? tradeId(path, bucketKey, r.usd, Math.floor(start/60000))
    const context = retryContext.getStore()
    if (context) context.trade = { tradeId:id, path, corridor:profileId, venue:(deps.corridor ?? primary).exchange }
    return { c, execQuoteTimeoutMs, returnSuiToCex, dryRun, start, file, cap, policy, id }
}
