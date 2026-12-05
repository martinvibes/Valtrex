// Buys lREACT for the deployer from Reactive's faucet contract: testnet ETH sent to it on the
// destination chain comes back as lREACT on Lasna, 100 for 1, within a minute or so.
//
//   npm run faucet -- 0.005    send 0.005 ETH, receive 0.5 lREACT

import { formatEther, parseEther } from "viem";
import { faucetAbi } from "./abis.js";
import { account, destination, lasna, mined, reader, signer, sleep } from "./env.js";

const dest = destination(Number(process.env.DEST_CHAIN ?? 84532));

async function main() {
  const value = parseEther(process.argv[2] ?? "");
  if (!dest.faucet) throw new Error(`${dest.chain.name} has no lREACT faucet.`);
  const me = account().address;
  const L = reader(lasna);
  const before = await L.getBalance({ address: me });
  const hash = await signer(dest.chain).writeContract({ address: dest.faucet, abi: faucetAbi, functionName: "request", args: [me], value });
  await mined(dest.chain, hash, `faucet request for ${formatEther(value)} ETH`);
  process.stdout.write("  waiting for the lREACT to arrive on Reactive Lasna");
  for (let i = 0; i < 90; i++) {
    await sleep(2_000);
    const now = await L.getBalance({ address: me });
    if (now > before) return console.log(`\n  ✓ ${formatEther(now - before)} lREACT arrived; the wallet holds ${formatEther(now)}.`);
    process.stdout.write(".");
  }
  throw new Error("Nothing arrived in three minutes. The request is on-chain; check the balance again later.");
}

main().catch((e) => {
  console.error(`\n✗ ${e.shortMessage ?? e.message}`);
  process.exit(1);
});
