import { corridorIds } from '../../core/corridors.ts'
export { corridors, ledgerFor } from '../../core/corridors.ts'
interface Trade {
  walletId: string;
  strategyId: string;
  amountUsdt: number | string;
  userConfirmed?: boolean;
}
type State = { evaluations: number; lastStatus: string | null };
interface Proposal {
  strategyId: string;
  chain: string;
  tokenIdentityVerified: boolean;
  pools?: string[];
}
// Coordinator bot (scaffold). Routes proposals, emits alerts, gates >20 USDT trades.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { evaluateTradeApproval, redactSensitiveData } from "../../rules/ironRules.ts";

export const config: typeof import("./bot.config.json") = JSON.parse(readFileSync(new URL("./bot.config.json", import.meta.url), "utf8"));

export class Coordinator {
  knownStrategies: Set<string>;
  knownPools: Set<string>;
  state: Map<string, Map<string, State>>;
  alerts: { type: string; policy: string }[];
  pendingConfirmations: Trade[];
  constructor() {
    this.knownStrategies = new Set();
    this.knownPools = new Set();
    this.state = new Map(); // walletId -> Map(strategyId -> { trades, lastStatus })
    this.alerts = [];
    this.pendingConfirmations = [];
  }

  /** Handle a researcher proposal: new strategies/pools produce alerts only (never block by themselves). */
  handleProposal(proposal: Proposal) {
    const alerts = [];
    const isNewStrategy = !this.knownStrategies.has(proposal.strategyId);
    if (isNewStrategy) {
      this.knownStrategies.add(proposal.strategyId);
      alerts.push({ type: "new_strategy", policy: "alert_only", strategyId: proposal.strategyId, chain: proposal.chain });
    }
    for (const pool of proposal.pools ?? []) {
      if (!this.knownPools.has(pool)) {
        this.knownPools.add(pool);
        alerts.push({ type: "new_pool", policy: "alert_only", pool, chain: proposal.chain });
      }
    }
    this.alerts.push(...alerts);
    return redactSensitiveData({
      forwardToExecutor: proposal.tokenIdentityVerified === true,
      blockedReason: proposal.tokenIdentityVerified === true ? null : "token_identity_unverified",
      alerts,
    });
  }

  /** Gate a trade for a wallet x strategy. > 20 USDT requires explicit user confirmation. */
  gateTrade({ walletId, strategyId, amountUsdt, userConfirmed = false }: Trade) {
    const isNewStrategy = !this.knownStrategies.has(strategyId);
    const approval = evaluateTradeApproval({ amountUsdt, isNewStrategy });
    this.alerts.push(...approval.alerts);
    let status;
    if (approval.decision === "reject") status = "rejected";
    else if (approval.requiresUserConfirmation && userConfirmed !== true) {
      status = "awaiting_user_confirmation";
      this.pendingConfirmations.push({ walletId, strategyId, amountUsdt });
    } else status = "cleared_for_dry_run";
    this.#track(walletId, strategyId, status);
    return { walletId, strategyId, status, approval };
  }

  #track(walletId: string, strategyId: string, status: string) {
    if (!this.state.has(walletId)) this.state.set(walletId, new Map());
    const m = this.state.get(walletId)!;
    const s = m.get(strategyId) ?? { evaluations: 0, lastStatus: null };
    s.evaluations++;
    s.lastStatus = status;
    m.set(strategyId, s);
  }

  snapshot() {
    const out: Record<string, Record<string, State>> = {};
    for (const [w, m] of this.state) out[w] = Object.fromEntries(m);
    return out;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ bot: config.botId, corridorIds,
    newStrategyPolicy: config.newStrategyPolicy, maxAutoExecuteUsdt: config.maxAutoExecuteUsdt }, null, 2));
}
