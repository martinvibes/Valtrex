// Shows the hub's limits, or changes the smallest balance a job may hold and still run.
//
//   npm run limits                   show them
//   npm run limits -- --floor 0.06   a job is switched off below 0.06 lREACT
//
// The floor should be at least what one loop is charged. A job below that could be woken for a loop
// it cannot pay for in full, and the difference would come out of the hub's own funds.

import { formatEther, parseEther } from "viem";
import { lasna, loadState, mined, reader, signer } from "./env.js";
import { hubAbi } from "./generated/abi.js";

const state = loadState();
if (!state.hub) throw new Error("Nothing deployed yet. Run `npm run deploy` first.");
const hub = { address: state.hub.address, abi: hubAbi } as const;

async function main() {
  const L = reader(lasna);
  const [retryAfterBlocks, maxAttempts, floor, premium] = await Promise.all([
    L.readContract({ ...hub, functionName: "retryAfterBlocks" }),
    L.readContract({ ...hub, functionName: "maxAttempts" }),
    L.readContract({ ...hub, functionName: "minJobBalance" }),
    L.readContract({ ...hub, functionName: "premiumPerMille" }),
  ]);
  console.log(`Retry after ${retryAfterBlocks} blocks, give up after ${maxAttempts} attempts, job floor ${formatEther(floor)} lREACT, premium ${premium / 10}%.`);
  const at = process.argv.indexOf("--floor");
  if (at < 0) return;
  const wanted = parseEther(process.argv[at + 1] ?? "");
  if (wanted === floor) return console.log("The floor is already that.");
  const hash = await signer(lasna).writeContract({ ...hub, functionName: "setLimits", args: [retryAfterBlocks, maxAttempts, wanted, premium] });
  await mined(lasna, hash, `setLimits: a job needs at least ${formatEther(wanted)} lREACT`);
}

main().catch((e) => {
  console.error(`\n✗ ${e.shortMessage ?? e.message}`);
  process.exit(1);
});
