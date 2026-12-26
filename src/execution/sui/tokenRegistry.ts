function token(symbol: string, decimals: number, coinType: string) {
  return Object.freeze({ symbol, decimals, coinType })
}

export const SUI = token("SUI", 9, "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI")
export const USDC = token("USDC", 6, "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC")
export const USDSUI = token("USDSUI", 6, "0x44f838219cf67b058f3b37907b655f226153c18e33dfcd0da559a844fea9b1c1::usdsui::USDSUI")
export const WAL = token("WAL", 9, "0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL")
export const DEEP = token("DEEP", 6, "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP")
export const CETUS = token("CETUS", 9, "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS")

const tokens = [SUI, USDC, USDSUI, WAL, DEEP, CETUS]

export function resolveVerifiedSuiToken(coinType: string) {
  if (typeof coinType !== "string") return null;
  const match = /^0x([a-fA-F0-9]{1,64})(::\w+::\w+)$/.exec(coinType);
  if (!match) return null;
  const canonical = "0x" + match[1].toLowerCase().padStart(64, "0") + match[2];
  const token = tokens.find(entry => entry.coinType === canonical);
  return token ? {...token} : null;
}
