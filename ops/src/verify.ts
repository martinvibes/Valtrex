// Publishes the source of every deployed contract so the explorers can show it.
//
//   npm run verify
//
// Reactive Lasna is verified through Sourcify, which is what Reactive's documentation prescribes and
// what Reactscan reads; Base Sepolia through Sourcify and Blockscout. None of them needs an API key.
// Each attempt is independent: one failing does not stop the others, and the script can be run again.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { destination, lasna, loadState, ROOT } from "./env.js";

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const d = state.destinations[String(destId)] ?? {};
if (!state.hub) throw new Error("Nothing deployed yet.");

type Target = { label: string; address: string; contract: string; chainId: number };
const vendor = "src/vendor/chainlink-contracts-1.4.0/src/v0.8/automation";
const targets: Target[] = [
  { label: "ValtrexHub", address: state.hub.address, contract: "src/ValtrexHub.sol:ValtrexHub", chainId: lasna.id },
  ...(d.runner ? [{ label: "ValtrexRunner", address: d.runner.address, contract: "src/ValtrexRunner.sol:ValtrexRunner", chainId: destId }] : []),
  ...(d.monitor ? [{ label: "ERC20BalanceMonitor", address: d.monitor.address, contract: `${vendor}/upkeeps/ERC20BalanceMonitor.sol:ERC20BalanceMonitor`, chainId: destId }] : []),
  ...(d.controlMonitor ? [{ label: "ERC20BalanceMonitor (baseline control)", address: d.controlMonitor.address, contract: `${vendor}/upkeeps/ERC20BalanceMonitor.sol:ERC20BalanceMonitor`, chainId: destId }] : []),
  ...(d.counter ? [{ label: "UpkeepCounter", address: d.counter.address, contract: `${vendor}/testhelpers/UpkeepCounter.sol:UpkeepCounter`, chainId: destId }] : []),
  ...(d.logCounter ? [{ label: "LogUpkeepCounter", address: d.logCounter.address, contract: `${vendor}/testhelpers/LogUpkeepCounter.sol:LogUpkeepCounter`, chainId: destId }] : []),
  ...Object.entries(state.eventSources ?? {}).map(([chain, e]) => ({ label: "UpkeepCounter (event source)", address: e.address, contract: `${vendor}/testhelpers/UpkeepCounter.sol:UpkeepCounter`, chainId: Number(chain) })),
  // A forwarder exists once its job has run for the first time.
  ...Object.values(state.jobs).map((j) => ({ label: `UpkeepForwarder (job ${j.jobId})`, address: j.forwarder, contract: "src/UpkeepForwarder.sol:UpkeepForwarder", chainId: destId })),
];

const verifiers: Record<number, { name: string; args: string[] }[]> = {
  [lasna.id]: [{ name: "Sourcify", args: ["--verifier", "sourcify", ...(process.env.LASNA_SOURCIFY ? ["--verifier-url", process.env.LASNA_SOURCIFY] : [])] }],
  [destId]: [
    { name: "Sourcify", args: ["--verifier", "sourcify"] },
    { name: "Blockscout", args: ["--verifier", "blockscout", "--verifier-url", process.env.DEST_BLOCKSCOUT ?? "https://base-sepolia.blockscout.com/api/"] },
  ],
};

let failed = 0;
for (const t of targets) {
  for (const v of verifiers[t.chainId] ?? []) {
    process.stdout.write(`${t.label} on ${t.chainId === lasna.id ? lasna.name : dest.chain.name} via ${v.name}: `);
    try {
      const out = execFileSync("forge", ["verify-contract", t.address, t.contract, "--chain-id", String(t.chainId), "--watch", ...v.args], {
        cwd: resolve(ROOT, "contracts"),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 180_000,
      });
      const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
      console.log(/already verified/i.test(out) ? "already verified" : line || "submitted");
    } catch (e) {
      failed++;
      const err = e as { stderr?: string; stdout?: string; message: string };
      console.log(`FAILED\n    ${(err.stderr || err.stdout || err.message).trim().split("\n").slice(-3).join("\n    ")}`);
    }
  }
}
console.log(failed ? `\n${failed} attempt(s) failed; they can be retried by running this again.` : "\nAll verification attempts went through.");
