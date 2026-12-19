Each strategy lives in an isolated `<id>/` folder with an `index.mjs` entry point.
Export a kebab-case `id` matching the folder, a `chain` (`sui`, `kaspa`, or `solana`),
a non-empty `dexes` array of non-empty strings, and functions `dryRunQuote` and `buildPlan`.
