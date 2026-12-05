// The hub's treasury: REACT in the contract that belongs to no job. It holds the seed, the margin
// added to every bill, and what jobs paid for destination gas. The operator draws on it to keep the
// runner funded; on a testnet it is also how unspent lREACT comes back to the deployer.
//
//   npm run treasury                     show it
//   npm run treasury -- --withdraw       send all of it to the deployer
//   npm run treasury -- --withdraw 0.05  send that much

import { formatEther, parseEther } from "viem";
import { account, lasna, loadState, mined, reader, signer } from "./env.js";
import { hubAbi } from "./generated/abi.js";

const state = loadState();
if (!state.hub) throw new Error("Nothing deployed yet. Run `npm run deploy` first.");
const hub = { address: state.hub.address, abi: hubAbi } as const;
const me = account().address;

async function main() {
  const L = reader(lasna);
  const [treasury, owed, balance] = await Promise.all([
    L.readContract({ ...hub, functionName: "treasury" }),
    L.readContract({ ...hub, functionName: "totalJobBalances" }),
    L.getBalance({ address: hub.address }),
  ]);
  console.log(`Hub ${hub.address} holds ${formatEther(balance)} lREACT: ${formatEther(owed)} owed to jobs, ${formatEther(treasury)} treasury.`);

  const at = process.argv.indexOf("--withdraw");
  if (at < 0) return;
  const wanted = process.argv[at + 1];
  const amount = wanted ? parseEther(wanted) : treasury;
  if (amount === 0n) return console.log("Nothing to withdraw.");
  if (amount > treasury) throw new Error(`The treasury holds only ${formatEther(treasury)} lREACT.`);
  const hash = await signer(lasna).writeContract({ ...hub, functionName: "withdrawTreasury", args: [me, amount] });
  await mined(lasna, hash, `withdrawTreasury: ${formatEther(amount)} lREACT to ${me}`);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
