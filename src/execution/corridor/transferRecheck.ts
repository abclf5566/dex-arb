import { assertTransfers } from './transferGate.ts'
import { liveWithdrawalTerms } from './path2Replenish.ts'
import type { verify } from './riskGuard.ts'

type Plan = Awaited<ReturnType<typeof verify>>
export function transferRecheck(path: 1 | 2, plan: Plan, marketData: Parameters<typeof assertTransfers>[0], atomic: () => boolean) {
    const { t, min, fee, amount } = plan
    const checkTransfers = async () => {
        const {token,native} = await assertTransfers(marketData,t,path,atomic())
        if (path===1 && (!String(token.withdrawalMinFee??'').trim() || !String(token.withdrawalMinSize??'').trim()))
            throw Error('withdrawal_terms_changed')
        if (path === 1 && (Number(token.withdrawalMinFee)!==fee || Number(token.withdrawalMinSize)!==min)) throw Error('withdrawal_terms_changed')
        if (path === 2 && plan.replenish) liveWithdrawalTerms(native, plan.replenish, amount)
    }
    return checkTransfers
}
