# Strategy plugins

Create a kebab-case folder with an index.ts exporting the named fields and functions in contract.ts. Match the id to the folder and register the module in registry.ts. Each plugin owns its pairs and trade sizes.

For a Sui address-balance strategy, reuse [suiPtbStrategy](suiPtb.ts) and select assets from the [token registry](../execution/sui/tokenRegistry.ts). Keep the strategy ID, status and target list in the plugin.

Sui plugins also export ptbFundingSource, evaluate and buildPtbSpec. Scans include paused strategies for dry runs. Use isStrategyStatusActive to check active status separately.

Run npm run check to validate wallet coverage, plugin exports, TypeScript and tests.

All bots use [the corridor extension rules](../../AGENTS.md). Keep credentials, retries, locks, capital allocation and execution outside the strategy.
