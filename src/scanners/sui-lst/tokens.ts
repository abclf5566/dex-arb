import { isDeepStrictEqual } from "node:util"
import config from '../../../config/chains.json' with { type: 'json' }
import { verifyTokenIdentity } from '../../rules/ironRules.ts'
import { SUI, USDC } from '../sui/tokensAndSpec.ts'
import type { SuiToken } from '../sui/types.ts'
export { SUI, USDC }

export function validateLstTokenIdentity(token:SuiToken, coinType:string, decimals:number){
  return verifyTokenIdentity('sui',token,{coinType,decimals}).ok
}

export const HASUI = {
  "symbol": "haSUI",
  "coinType": "0xbde4ba4c2e274a60ce15c1cfff9e5c42e41654ac8b6d906a57efa4bd3c29f47d::hasui::HASUI",
  "decimals": 9,
  "stakingObjects": {
    "packageId": "0xbde4ba4c2e274a60ce15c1cfff9e5c42e41654ac8b6d906a57efa4bd3c29f47d",
    "stakingObjectId": "0x47b224762220393057ebf4f70501b6e657c3e56684737568439a04f80849b2ca"
  }
} as const
export const AFSUI = {
  "symbol": "afSUI",
  "coinType": "0xf325ce1300e8dac124071d3152c5c5ee6174914f8bc2161e88329cf579246efc::afsui::AFSUI",
  "decimals": 9,
  "stakingObjects": {
    "packageId": "0x7f6ce7ade63857c4fd16ef7783fed2dfc4d7fb7e40615abdb653030b76aef0c6",
    "vaultObjectId": "0x2f8f6d5da7f13ea37daa397724280483ed062769813b6f31e9788e59cc88994d",
    "safeObjectId": "0xeb685899830dd5837b47007809c76d91a098d52aabbf61e8ac467c59e5cc4610"
  }
} as const
export const VSUI = {
  "symbol": "vSUI",
  "coinType": "0x549e8b69270defbfafd4f94e17ec44cdbdd99820b33bda2278dea3b9a32d3f55::cert::CERT",
  "decimals": 9,
  "stakingObjects": {
    "packageId": "0x68d22cf8bdbcd11ecba1e094922873e4080d4d11133e2443fddda0bfd11dae20",
    "stakePoolObjectId": "0x2d914e23d82fedef1b5f56a32d5c64bdcc3087ccfea2b4d6ea51a71f587840e5",
    "metadataObjectId": "0x680cd26af32b2bde8d3361e804c53ec1d1cfe24c7f039eb7f549e8dfde389a60"
  }
} as const
export const lstTokens = [HASUI, AFSUI, VSUI] as const
const verified = config.chains.find(c=>c.id==='sui')?.verifiedTokens
export function assertValidChainToken(token: SuiToken) {
  const entry = verified?.find(t => validateLstTokenIdentity(token, t.canonicalId, t.decimals))
  if (!entry) throw Error('Unverified Sui token')
  if ('stakingObjects' in token && (!('stakingObjects' in entry) ||
      !isDeepStrictEqual(token.stakingObjects, entry.stakingObjects))) {
    throw Error('Unverified staking objects')
  }
}
for (const token of [SUI, USDC, ...lstTokens]) assertValidChainToken(token)
