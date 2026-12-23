import { corridorIds } from '../../core/corridors.ts'
export { corridors, ledgerFor } from '../../core/corridors.ts'
import type { Token } from "../../rules/ironRules.ts";
interface Strategy {
  strategyId: string;
  chain: string;
  dexA: string;
  dexB: string;
  tokenOnDexA: Token;
  tokenOnDexB: Token;
  isNew?: boolean;
}
// On-chain researcher bot (scaffold). Read-only: no wallet access, no trades.
// Strategy code is written exclusively via the shared "use-codex-to-write-code" skill (Codex CLI).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verifyTokenIdentity, redactSensitiveData } from "../../rules/ironRules.ts";

export const config: typeof import("./bot.config.json") = JSON.parse(readFileSync(new URL("./bot.config.json", import.meta.url), "utf8"));
export const chains: typeof import("../../../config/chains.json") = JSON.parse(readFileSync(new URL("../../../config/chains.json", import.meta.url), "utf8"));

/** Build a strategy proposal for the coordinator. Token identity must be verified by canonical IDs. */
export function proposeStrategy({ strategyId, chain, dexA, dexB, tokenOnDexA, tokenOnDexB, isNew = true }: Strategy) {
  const identity = verifyTokenIdentity(chain, tokenOnDexA, tokenOnDexB);
  return redactSensitiveData({
    type: "strategy_proposal",
    from: config.botId,
    strategyId,
    chain,
    route: [dexA, dexB],
    isNewStrategy: isNew,
    tokenIdentityVerified: identity.ok,
    tokenIdentity: identity,
    status: identity.ok ? "ready_for_small_test" : "blocked_token_identity_unverified",
  });
}

export function listTargets() {
  return chains.chains.map((c) => ({ chain: c.id, dexes: c.dexes.map((d) => d.id) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ bot: config.botId, corridorIds, mode: "research_only", targets: listTargets() }, null, 2));
}
