import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isValidCanonicalId, verifyTokenIdentity } from '../src/rules/ironRules.ts';

const raw = readFileSync(new URL('../config/chains.json', import.meta.url), 'utf8');
type Asset = { symbol: string; canonicalId: string; decimals: number };
interface Chain { id: string; dexes: { status: string }[]; verifiedTokens: Asset[] }
const { chains }: { chains: Chain[] } = JSON.parse(raw);
const tokens = chains.find(c => c.id === 'kaspa')!.verifiedTokens;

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

test('NACHO identities stay separate across protocols and networks', () => {
  const assets = tokens.filter(t => t.symbol === 'NACHO');
  assert.equal(assets.length, 5);
  for (const a of assets) for (const b of assets) {
    if (a !== b) assert.ok(verifyTokenIdentity('kaspa', a, b).reasons.includes('canonical_id_mismatch'));
  }
  for (const [from,to] of [['evm:202555:', 'evm:38833:'], ['kcc20:', 'krc20:']]) {
    const a = assets.find(t => t.canonicalId.startsWith(from))!;
    const b = {...a, canonicalId: a.canonicalId.replace(from,to)};
    assert.deepEqual(verifyTokenIdentity('kaspa', a, b).reasons, ['canonical_id_mismatch']);
  }
});

test('reject malformed Kaspa ids and incorrect EIP-55 case', () => {
  const hex = 'a'.repeat(64);
  const addr = '0x9a5a144290dffA24C6c7Aa8cA9A62319E60973D8';
  const prefix = 'evm:202555:';
  assert.ok(isValidCanonicalId('kaspa', prefix + addr));
  for (const id of [hex, 'unknown:'+hex, 'kcc20:'+hex+'0', 'krc20:'+hex.slice(1),
    'evm:'+addr, prefix+addr.slice(1), prefix+addr.toLowerCase(),
    prefix+'0x'+addr.slice(2).toUpperCase(), prefix+addr.replace('9a','9A')]) {
    assert.equal(isValidCanonicalId('kaspa', id), false, id);
  }
});

test('Kaspa EVM accepts single-case EIP-55 checksums and numeric addresses', () => {
  for (const chainId of [202555, 38833]) {
    const valid = (address: string) => isValidCanonicalId('kaspa', `evm:${chainId}:${address}`);
    assert.ok(valid('0x' + '1234567890'.repeat(4)));
    for (const digits of [
      '017A33352953A05D6059AFD0B03B408B607B4267',
      '88B91474514313D375E6185D269390C10799D609',
      '6841e2678185792384dc769343c36942403ccf83',
    ]) {
      assert.ok(valid('0x' + digits));
      assert.equal(valid('0X' + digits), false);
      const flipped = digits === digits.toUpperCase() ? digits.toLowerCase() : digits.toUpperCase();
      assert.equal(valid('0x' + flipped), false);
    }
  }
});
