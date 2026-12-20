import { setTimeout as delay } from 'node:timers/promises'
import { SOL, SOLANA_LST_TOKENS, SPL_TOKEN_PROGRAM_ID, SPL_STAKE_POOL_PROGRAM_ID, MARINADE_PROGRAM_ID, encodeBase58 } from './tokens.ts'
import type { OnChainSolanaLstRate, SolanaEpochInfo } from './types.ts'

function rate(n:bigint, d:bigint) {
  const value = Number(n * 1_000_000_000n / d) / 1e9
  if (!(value > .5 && value < 5)) throw Error('Invalid exchange rate')
  return value
}

export function decodeSplStakePool(data:Uint8Array, ownerProgram:string, expectedPoolMint:string) {
  if (ownerProgram !== SPL_STAKE_POOL_PROGRAM_ID || data.length < 419 || data[0] !== 1) throw Error('Invalid stake pool')
  const poolMint = encodeBase58(data.subarray(162,194))
  if (poolMint !== expectedPoolMint) throw Error('Pool mint mismatch')
  const view = new DataView(data.buffer,data.byteOffset,data.length)
  const totalLamports = view.getBigUint64(258,true)
  const poolTokenSupply = view.getBigUint64(266,true)
  const lastUpdateEpoch = view.getBigUint64(274,true)
  if (!totalLamports || !poolTokenSupply) throw Error('Empty pool')
  const exchangeRate = rate(totalLamports,poolTokenSupply)

  let offset = 330
  function take(size:number) {
    if (offset + size > data.length) throw Error('Truncated stake pool')
    offset += size
    return offset - size
  }
  function fee() {
    const d = view.getBigUint64(take(8),true)
    const n = view.getBigUint64(take(8),true)
    if (n > d) throw Error('Invalid pool fee')
    return d ? Number(n * 10_000_000n / d) / 1000 : 0
  }
  function option(read:()=>unknown) {
    const tag = data[take(1)]
    if (tag > 1) throw Error('Invalid Option tag')
    if (tag) read()
  }
  const pubkey = () => take(32)
  fee() // epoch
  option(fee)
  option(pubkey)
  option(pubkey)
  fee() // stake deposit
  const stakeWithdrawalFeeBps = fee()
  option(fee)
  take(1) // stake referral
  option(pubkey)
  fee() // SOL deposit
  take(1) // SOL referral
  option(pubkey)
  const solWithdrawalFeeBps = fee()
  if (stakeWithdrawalFeeBps >= 10000 || solWithdrawalFeeBps >= 10000)
    throw Error('Invalid stake pool withdrawal fee')
  option(fee)
  return { protocol:'spl_stake_pool' as const, poolMint,totalLamports,poolTokenSupply,lastUpdateEpoch,
    exchangeRate,stakeWithdrawalFeeBps,solWithdrawalFeeBps,delayedUnstakeFeeBps:stakeWithdrawalFeeBps }
}

export function decodeMarinadeState(data:Uint8Array, ownerProgram:string, expectedMsolMint:string) {
  if (ownerProgram !== MARINADE_PROGRAM_ID || data.length < 618 ||
      Buffer.from(data.subarray(0,8)).toString('hex') !== 'd8926b5e684bb6b1') throw Error('Invalid Marinade state')
  const poolMint = encodeBase58(data.subarray(8,40))
  if (poolMint !== expectedMsolMint) throw Error('mSOL mint mismatch')
  const view = new DataView(data.buffer,data.byteOffset,data.length)
  const u64 = (i:number) => view.getBigUint64(i,true)
  const msolSupply = u64(504)
  const price = u64(512)
  const virtualStaked = u64(376) + u64(226) + u64(568) + u64(496) - u64(528)
  const delayedUnstakeFeeBps = view.getUint32(609,true)/100
  if (!msolSupply || !price || virtualStaked <= 0n || data[608] > 1 || delayedUnstakeFeeBps >= 10000)
    throw Error('Invalid Marinade balances or flags')
  const exchangeRate = rate(price,0x100000000n)
  const virtualRate = Number(virtualStaked * 1_000_000_000n / msolSupply)/1e9
  if (Math.abs(virtualRate-exchangeRate)/exchangeRate > .01) throw Error('Virtual rate mismatch')
  return { protocol:'marinade' as const,poolMint,msolSupply,exchangeRate,virtualRate,delayedUnstakeFeeBps,
    lpMinFeeBps:view.getUint32(464,true),lpMaxFeeBps:view.getUint32(460,true),paused:data[608] === 1 }
}

export async function fetchSolanaLstOnChainRates(rpcUrl='https://api.mainnet-beta.solana.com') {
  async function rpc(method:string, params:unknown[]) {
    for (let attempt=0;;attempt++) {
      const response = await fetch(rpcUrl,{signal:AbortSignal.timeout(15_000),method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
      if (attempt<3 && (response.status===429 || response.status>=500)) {
        await response.body?.cancel()
        await delay(500 * 2**attempt)
        continue
      }
      if (!response.ok) throw Error('RPC HTTP '+response.status)
      const body = await response.json()
      if (body.error || !body.result) throw Error('RPC failed '+method)
      return body.result
    }
  }
  const {epoch,slotIndex,slotsInEpoch} = await rpc('getEpochInfo',[])
  if (![epoch,slotIndex,slotsInEpoch].every(n=>Number.isSafeInteger(n) && n>=0) || !slotsInEpoch) throw Error('Invalid epoch')
  const epochInfo:SolanaEpochInfo = {epoch,slotIndex,slotsInEpoch,conservativeLockupHours:48,
    remainingEpochHours:Math.max(0,(slotsInEpoch-slotIndex)*.4/3600)}
  const tokens = [SOL,...SOLANA_LST_TOKENS]
  const pools = (await rpc('getMultipleAccounts',[SOLANA_LST_TOKENS.map(t=>t.poolAccount),{encoding:'base64'}])).value
  const mints = (await rpc('getMultipleAccounts',[tokens.map(t=>t.mint),{encoding:'jsonParsed'}])).value
  for (const [i,t] of tokens.entries()) {
    const mint = mints[i]
    if (mint?.owner !== SPL_TOKEN_PROGRAM_ID || mint.data?.parsed?.type !== 'mint' ||
        mint.data.parsed.info?.decimals !== 9) throw Error('Unverified mint '+t.mint)
  }
  const rates = new Map<string,OnChainSolanaLstRate>()
  for (const [i,t] of SOLANA_LST_TOKENS.entries()) {
    const pool = pools[i]
    if (pool?.data?.[1] !== 'base64') throw Error('Missing pool '+t.poolAccount)
    const decode = t.protocol === 'marinade' ? decodeMarinadeState : decodeSplStakePool
    rates.set(t.mint,decode(Buffer.from(pool.data[0],'base64'),pool.owner,t.mint))
  }
  return {epochInfo,rates}
}
