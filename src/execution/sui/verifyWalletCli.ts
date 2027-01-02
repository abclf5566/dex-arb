import { parseArgs } from "node:util";
import { safeStringify } from "../../rules/validation.ts";
import { loadWalletsConfig } from "../../core/walletAddress.ts";
import { verifyWalletAddressMatch } from "./walletKey.ts";

try {
  const { values, positionals } = parseArgs({ options: { wallet: { type: "string" } }, allowPositionals: true });
  const id = values.wallet ?? positionals[0];
  const wallet = loadWalletsConfig().wallets.find(w => w.chain === "sui" && (id === undefined || w.walletId === id));
  const result = wallet ? verifyWalletAddressMatch(wallet) : {ok:false, reasons:["wallet_not_found"]};
  console.log(safeStringify(result));
  process.exitCode = result.ok ? 0 : 1;
} catch {
  console.error("invalid_wallet_config");
  process.exitCode = 1;
}
