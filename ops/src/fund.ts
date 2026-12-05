// Adds lREACT to a job's prepaid balance. Anyone may fund any job; this sends from the deployer.
//
//   npm run fund -- 1 0.05    add 0.05 lREACT to job 1

import { formatEther, parseEther } from "viem";
import { lasna, loadState, mined, reader, signer } from "./env.js";
import { hubAbi } from "./generated/abi.js";

const state = loadState();
if (!state.hub) throw new Error("Nothing deployed yet. Run `npm run deploy` first.");
const hub = { address: state.hub.address, abi: hubAbi } as const;

async function main() {
  const [id, value] = process.argv.slice(2);
  if (!id || !value) throw new Error("Usage: npm run fund -- <job id> <lREACT>");
  const jobId = BigInt(id);
  const amount = parseEther(value);
  const L = reader(lasna);
  const before = await L.readContract({ ...hub, functionName: "getJob", args: [jobId] });
  if (before.cancelled) throw new Error(`Job ${jobId} is cancelled; funding it would only be refunded.`);
  const hash = await signer(lasna).writeContract({ ...hub, functionName: "fundJob", args: [jobId], value: amount });
  const receipt = await mined(lasna, hash, `fundJob: ${formatEther(amount)} lREACT to job ${jobId}`);
  // Read at the block the transaction is in: the public RPC is several nodes, and another may be a block behind.
  const after = await L.readContract({ ...hub, functionName: "getJob", args: [jobId], blockNumber: receipt.blockNumber });
  console.log(`Job ${jobId} holds ${formatEther(after.balance)} lREACT and is ${after.active ? "active" : "switched off (resume it once it is above the floor)"}.`);
}

main().catch((e) => {
  console.error(`\n✗ ${e.shortMessage ?? e.message}`);
  process.exit(1);
});
