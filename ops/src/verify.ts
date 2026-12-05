// Publishes the source of every deployed contract so the explorers can show it.
//
//   npm run verify
//
// Reactive Lasna is verified through Sourcify, which is what Reactive's documentation prescribes and
// what Reactscan reads; Base Sepolia through Sourcify and Blockscout. None of them needs an API key.
// Each attempt is independent: one failing does not stop the others, and the script can be run again.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { destination, lasna, loadState, ROOT } from "./env.js";

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const d = state.destinations[String(destId)] ?? {};
if (!state.hub) throw new Error("Nothing deployed yet.");

type Target = { label: string; address: string; contract: string; chainId: number; creationTx?: string };
const vendor = "src/vendor/chainlink-contracts-1.4.0/src/v0.8/automation";
const targets: Target[] = [
  { label: "ValtrexHub", address: state.hub.address, contract: "src/ValtrexHub.sol:ValtrexHub", chainId: lasna.id, creationTx: state.hub.txHash },
  ...(d.runner ? [{ label: "ValtrexRunner", address: d.runner.address, contract: "src/ValtrexRunner.sol:ValtrexRunner", chainId: destId, creationTx: d.runner.txHash }] : []),
  ...(d.monitor ? [{ label: "ERC20BalanceMonitor", address: d.monitor.address, contract: `${vendor}/upkeeps/ERC20BalanceMonitor.sol:ERC20BalanceMonitor`, chainId: destId }] : []),
  ...(d.controlMonitor ? [{ label: "ERC20BalanceMonitor (baseline control)", address: d.controlMonitor.address, contract: `${vendor}/upkeeps/ERC20BalanceMonitor.sol:ERC20BalanceMonitor`, chainId: destId }] : []),
  ...(d.counter ? [{ label: "UpkeepCounter", address: d.counter.address, contract: `${vendor}/testhelpers/UpkeepCounter.sol:UpkeepCounter`, chainId: destId }] : []),
  ...(d.logCounter ? [{ label: "LogUpkeepCounter", address: d.logCounter.address, contract: `${vendor}/testhelpers/LogUpkeepCounter.sol:LogUpkeepCounter`, chainId: destId }] : []),
  ...Object.entries(state.eventSources ?? {}).map(([chain, e]) => ({ label: "UpkeepCounter (event source)", address: e.address, contract: `${vendor}/testhelpers/UpkeepCounter.sol:UpkeepCounter`, chainId: Number(chain) })),
  // A forwarder exists once its job has run for the first time.
  ...Object.values(state.jobs).map((j) => ({ label: `UpkeepForwarder (job ${j.jobId})`, address: j.forwarder, contract: "src/UpkeepForwarder.sol:UpkeepForwarder", chainId: destId })),
];

/** The exact compiler an artifact was built with, such as 0.8.30+commit.73712a01. Vendored Chainlink code uses an older one. */
function compilerOf(contract: string) {
  const [file, name] = contract.split(":") as [string, string];
  const json = JSON.parse(readFileSync(resolve(ROOT, "contracts", "out", file.split("/").pop()!, `${name}.json`), "utf8"));
  return json.metadata.compiler.version as string;
}

/** The project compiles Chainlink's vendored code without the IR pipeline, as a second profile; forge must be told which one a contract used. */
const profileOf = (contract: string) => ["--compilation-profile", contract.startsWith("src/vendor/") ? "vendored" : "default"];

const forge = (args: string[]) => execFileSync("forge", args, { cwd: resolve(ROOT, "contracts"), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });

const SOURCIFY = process.env.SOURCIFY ?? "https://sourcify.dev/server";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sourcify, through its current API. forge's own Sourcify client still speaks the retired one and gets
 * back a page it cannot parse, so forge only prepares the compiler input here.
 */
async function sourcify(t: Target): Promise<string> {
  const seen = await fetch(`${SOURCIFY}/v2/contract/${t.chainId}/${t.address}`).then((r) => r.json() as Promise<{ match?: string | null }>);
  if (seen.match) return `already verified (${seen.match})`;
  const compilerVersion = compilerOf(t.contract);
  const stdJsonInput = JSON.parse(forge(["verify-contract", t.address, t.contract, "--chain-id", String(t.chainId), "--compiler-version", compilerVersion, ...profileOf(t.contract), "--show-standard-json-input"]));
  const res = await fetch(`${SOURCIFY}/v2/verify/${t.chainId}/${t.address}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stdJsonInput, compilerVersion, contractIdentifier: t.contract, ...(t.creationTx ? { creationTransactionHash: t.creationTx } : {}) }),
  });
  const submitted = (await res.json()) as { verificationId?: string; message?: string };
  if (!submitted.verificationId) throw new Error(submitted.message ?? `Sourcify answered ${res.status}`);
  for (let i = 0; i < 45; i++) {
    await pause(4_000);
    const job = (await fetch(`${SOURCIFY}/v2/verify/${submitted.verificationId}`).then((r) => r.json())) as { isJobCompleted?: boolean; contract?: { match?: string | null }; error?: { message?: string } };
    if (!job.isJobCompleted) continue;
    if (job.contract?.match) return `verified (${job.contract.match})`;
    throw new Error(job.error?.message ?? "Sourcify found no match");
  }
  throw new Error("Sourcify did not finish in three minutes");
}

function blockscout(t: Target): string {
  const out = forge(["verify-contract", t.address, t.contract, "--chain-id", String(t.chainId), "--compiler-version", compilerOf(t.contract), ...profileOf(t.contract), "--watch", "--verifier", "blockscout", "--verifier-url", process.env.DEST_BLOCKSCOUT ?? "https://base-sepolia.blockscout.com/api/"]);
  return /already verified/i.test(out) ? "already verified" : (out.trim().split("\n").filter(Boolean).pop() ?? "submitted");
}

const verifiers: Record<number, { name: string; run: (t: Target) => string | Promise<string> }[]> = {
  [lasna.id]: [{ name: "Sourcify", run: sourcify }],
  [destId]: [
    { name: "Sourcify", run: sourcify },
    { name: "Blockscout", run: blockscout },
  ],
};

let failed = 0;
for (const t of targets) {
  for (const v of verifiers[t.chainId] ?? []) {
    process.stdout.write(`${t.label} on ${t.chainId === lasna.id ? lasna.name : dest.chain.name} via ${v.name}: `);
    try {
      console.log(await v.run(t));
    } catch (e) {
      failed++;
      const err = e as { stderr?: string; stdout?: string; message: string };
      console.log(`FAILED\n    ${(err.stderr || err.stdout || err.message).trim().split("\n").slice(-3).join("\n    ")}`);
    }
  }
}
console.log(failed ? `\n${failed} attempt(s) failed; they can be retried by running this again.` : "\nAll verification attempts went through.");
