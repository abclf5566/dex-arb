// Single-block Keccak-256 specialized to the 40 ASCII address digits.
const rotations = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const constants = [
  1n,0x8082n,0x800000000000808an,0x8000000080008000n,
  0x808bn,0x80000001n,0x8000000080008081n,0x8000000000008009n,
  0x8an,0x88n,0x80008009n,0x8000000an,0x8000808bn,
  0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,
  0x8000000000008002n,0x8000000000000080n,0x800an,0x800000008000000an,
  0x8000000080008081n,0x8000000000008080n,0x80000001n,0x8000000080008008n
];
function rotate(v: bigint, bits: number) {
  return BigInt.asUintN(64, (v << BigInt(bits)) | (v >> BigInt(64 - bits)));
}

export function isChecksummedAddress(address: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  const digits = address.slice(2);
  const block = Buffer.alloc(136);
  block.write(digits.toLowerCase());
  block[40] = 1;
  block[135] = 128;
  const a = Array<bigint>(25).fill(0n);
  for (let i = 0; i < 17; i++) a[i] = block.readBigUInt64LE(i*8);
  for (const rc of constants) {
    const parity = [0,1,2,3,4].map(x => a[x]^a[x+5]^a[x+10]^a[x+15]^a[x+20]);
    const b: bigint[] = [];
    for (let i = 0; i < 25; i++) {
      const x = i%5, y = Math.floor(i/5);
      const delta = parity[(x+4)%5] ^ rotate(parity[(x+1)%5], 1);
      b[y + 5*((2*x+3*y)%5)] = rotate(a[i]^delta, rotations[i]);
    }
    for (let row = 0; row < 25; row += 5) {
      for (let x = 0; x < 5; x++) {
        a[row+x] = b[row+x] ^ (~b[row+(x+1)%5] & b[row+(x+2)%5]);
      }
    }
    a[0] ^= rc;
  }
  for (let i = 0; i < 4; i++) block.writeBigUInt64LE(a[i], i*8);
  const hash = block.toString("hex", 0, 32);
  return [...digits].every((c,i) => c === (parseInt(hash[i],16) >= 8 ? c.toUpperCase() : c.toLowerCase()));
}
