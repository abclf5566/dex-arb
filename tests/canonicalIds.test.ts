import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyTokenIdentity } from '../src/rules/validation.ts';

const raw = readFileSync(new URL('../config/chains.json', import.meta.url), 'utf8');
type Asset = { symbol: string; canonicalId: string; decimals: number };
interface Chain { id: string; dexes: { status: string }[]; verifiedTokens: Asset[] }
const { chains }: { chains: Chain[] } = JSON.parse(raw);

test('audited venues and canonical tokens', () => {
  assert.doesNotMatch(raw, /PLACEHOLDER|to_verify/);
  for (const { id, dexes, verifiedTokens } of chains) {
    for (const dex of dexes) assert.ok(['usable','watch','discard'].includes(dex.status));
    for (const token of verifiedTokens) {
      assert.ok(verifyTokenIdentity(id, token, token).ok, token.canonicalId);
      const check = (other: Parameters<typeof verifyTokenIdentity>[2]) => verifyTokenIdentity(id, token, other).reasons;
      assert.deepEqual(check({...token, decimals: token.decimals + 1}), ['decimals_mismatch']);
      assert.deepEqual(check(token.canonicalId), ['missing_decimals_dex_b']);
      assert.deepEqual(verifyTokenIdentity(id, token.canonicalId, token).reasons, ['missing_decimals_dex_a']);
      for (const decimals of [-1,256,1.5,'9']) assert.ok(check({...token, decimals}).length);
    }
  }
});
