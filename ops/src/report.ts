// Turns the recorded loops into a readable report: evidence/<deployment>/LOOPS.md and summary.json.
//
//   npm run report

import { pathToFileURL } from "node:url";
import { formatEther, type Hex } from "viem";
import { destination, lasna, loadState, txUrl } from "./env.js";
import { percentile, readEvidence, summarize, writeEvidence, type BaselineFile, type LoopsFile, type ScenarioRecord } from "./loop.js";

const link = (chainId: number, hash: Hex | undefined) => {
  if (!hash) return "–";
  const chain = chainId === lasna.id ? lasna : destination(chainId).chain;
  return `[\`${hash.slice(0, 10)}…\`](${txUrl(chain, hash)})`;
};

const blocks = (n: bigint) => `${n} block${n === 1n ? "" : "s"}`;

/** Median of raw values, without the two-decimal rounding `summarize` applies to seconds. */
const summarizeRaw = (values: number[]) => percentile(values, 50);
/** Four significant digits: these amounts span from whole tokens down to fractions of a gwei. */
const sig = (x: number) => Number(x.toPrecision(4));
const plain = (x: number) => (x === 0 ? "0" : x < 1e-6 ? x.toFixed(12).replace(/0+$/, "") : String(x));

const row = (label: string, s: ReturnType<typeof summarize>, unit: string) =>
  `| ${label} | ${s.n} | ${s.min}${unit} | **${s.median}${unit}** | ${s.p90}${unit} | ${s.p95}${unit} | ${s.max}${unit} |`;

export function writeReport(): string {
  const state = loadState();
  const file = readEvidence<LoopsFile | null>("loops.json", null);
  if (!file || file.loops.length === 0) throw new Error("No loops recorded yet. Run `npm run loops -- 30` first.");
  const baseline = readEvidence<BaselineFile | null>("baseline.json", null);
  const scenarios = readEvidence<ScenarioRecord[]>("scenarios.json", []);
  const dest = destination(file.originChainId);

  const loops = file.loops;
  const done = loops.filter((l) => l.result === "performed" && l.trace?.callback && l.trace.settled);
  const retries = loops.reduce((n, l) => n + Math.max(0, (l.trace?.attempts.length ?? 1) - 1), 0);
  const hashReported = done.filter((l) => l.trace!.attempts[0]!.originTxHashReported?.toLowerCase() === l.origin.txHash.toLowerCase()).length;
  const callbackHashReported = done.filter((l) => l.trace!.settled!.destinationTxHashReported?.toLowerCase() === l.trace!.callback!.txHash.toLowerCase()).length;

  const eventToPerformedSec = done.map((l) => l.trace!.callback!.timestamp - l.origin.timestamp);
  const eventToPerformedBlocks = done.map((l) => Number(BigInt(l.trace!.callback!.block) - BigInt(l.origin.block)));
  const eventToReactionSec = done.map((l) => l.trace!.attempts[0]!.timestamp - l.origin.timestamp);
  const eventToSettledSec = done.map((l) => l.trace!.settled!.timestamp - l.origin.timestamp);
  const hubRoundTripBlocks = done.map((l) => l.trace!.settled!.roundTripBlocks);
  const wallMinedToPerformed = done.filter((l) => l.trace!.seenMs.callback !== undefined).map((l) => (l.trace!.seenMs.callback! - l.origin.minedSeenMs) / 1000);

  const eth = (wei: string) => Number(formatEther(BigInt(wei)));
  const costed = done.filter((l) => l.cost);
  const jobCharged = costed.map((l) => eth(l.cost!.jobCharged));
  const hubSpent = costed.map((l) => eth(l.cost!.hubSpent));
  const callbackFee = costed.map((l) => eth(l.cost!.callbackFee));
  const finishedRuns = file.runs.filter((r) => r.finished && r.loops > 0);
  const allInReact = finishedRuns.reduce((a, r) => a + eth(r.hubSpentTotal!), 0) / Math.max(1, finishedRuns.reduce((a, r) => a + r.loops, 0));
  const allInEth = finishedRuns.reduce((a, r) => a + eth(r.runnerSpentTotal!), 0) / Math.max(1, finishedRuns.reduce((a, r) => a + r.loops, 0));

  const summary = {
    deployment: file.deployment,
    generated: new Date().toISOString(),
    hub: file.hub,
    runner: file.runner,
    monitor: file.monitor,
    jobId: file.jobId,
    originChainId: file.originChainId,
    loops: {
      attempted: loops.length,
      performed: done.length,
      toppedUp: loops.filter((l) => l.toppedUp).length,
      missed: loops.filter((l) => l.result === "missed").length,
      abandoned: loops.filter((l) => l.result === "abandoned").length,
      timedOut: loops.filter((l) => l.result === "timeout").length,
      retries,
      originHashOnHub: hashReported,
      callbackHashOnHub: callbackHashReported,
    },
    latency: done.length
      ? {
          eventToPerformedSec: summarize(eventToPerformedSec),
          eventToPerformedBlocks: summarize(eventToPerformedBlocks),
          eventToReactionSec: summarize(eventToReactionSec),
          eventToSettledSec: summarize(eventToSettledSec),
          hubRoundTripBlocks: summarize(hubRoundTripBlocks),
          wallMinedToPerformedSec: wallMinedToPerformed.length ? summarize(wallMinedToPerformed) : null,
        }
      : null,
    cost: costed.length
      ? {
          jobChargedReact: sig(summarizeRaw(jobCharged)),
          hubSpentReact: sig(summarizeRaw(hubSpent)),
          callbackFeeEth: sig(summarizeRaw(callbackFee)),
          allInReactPerLoop: finishedRuns.length ? sig(allInReact) : null,
          allInEthPerLoop: finishedRuns.length ? sig(allInEth) : null,
        }
      : null,
    baseline:
      baseline && baseline.loops.some((l) => l.performed)
        ? {
            periodSec: baseline.periodSec,
            pollsMade: baseline.pollsMade,
            eventToPerformedSec: summarize(baseline.loops.filter((l) => l.performed).map((l) => l.performed!.timestamp - l.origin.timestamp)),
          }
        : null,
  };
  writeEvidence("summary.json", summary);

  // ------------------------------------------------------------ markdown
  const md: string[] = [];
  md.push(`# Loop evidence: ${file.deployment}`);
  md.push("");
  md.push(`Generated by \`npm run report\` (in \`ops/\`) from [loops.json](loops.json). Every hash below is a real transaction; follow the links.`);
  md.push("");
  md.push(`| | |`);
  md.push(`|---|---|`);
  md.push(`| Hub (reactive contract) | \`${file.hub}\` on ${lasna.name} (chain ${lasna.id}) |`);
  md.push(`| Runner (callback contract) | \`${file.runner}\` on ${dest.chain.name} (chain ${dest.chain.id}) |`);
  md.push(`| Upkeep | Chainlink \`ERC20BalanceMonitor\`, unmodified, at \`${file.monitor}\` |`);
  md.push(`| Job | ${file.jobId}, woken by WETH \`Transfer(from = ${state.deployer})\` |`);
  md.push("");
  md.push(`## Result`);
  md.push("");
  md.push(
    `**${done.length} of ${loops.length} loops** ran end to end: origin event, reaction on Reactive, callback that performed the upkeep, acknowledgement settled on the hub. ` +
      `${summary.loops.toppedUp} of ${loops.length} left the watched wallet topped up. ` +
      `${retries === 0 ? "No dispatch needed a retry." : `${retries} dispatch attempt(s) were retries.`}` +
      (summary.loops.missed + summary.loops.abandoned + summary.loops.timedOut > 0
        ? ` Not completed: ${summary.loops.missed} never dispatched, ${summary.loops.abandoned} abandoned, ${summary.loops.timedOut} unsettled when the script stopped waiting.`
        : ""),
  );
  md.push("");
  if (summary.latency) {
    const l = summary.latency;
    md.push(`## Latency`);
    md.push("");
    md.push(`| measured from the origin event to… | n | min | median | p90 | p95 | max |`);
    md.push(`|---|---|---|---|---|---|---|`);
    md.push(row(`…the upkeep being performed, in ${dest.chain.name} blocks`, l.eventToPerformedBlocks, ""));
    md.push(row(`…the upkeep being performed, by ${dest.chain.name} block timestamps`, l.eventToPerformedSec, " s"));
    md.push(row(`…the hub's reaction on Reactive, by block timestamps of two chains`, l.eventToReactionSec, " s"));
    md.push(row(`…the hub settling the acknowledgement, by block timestamps of two chains`, l.eventToSettledSec, " s"));
    if (l.wallMinedToPerformedSec) md.push(row(`…the upkeep being performed, as watched by the script (wall clock)`, l.wallMinedToPerformedSec, " s"));
    md.push("");
    md.push(
      `The first two rows compare blocks of one chain, so they share one clock and cannot be skewed; their resolution is one block. ` +
        `Rows that mix two chains' timestamps are only as good as those chains' clocks. The wall-clock row is limited by how often the script polls (about every 0.4 s). ` +
        `Percentiles use linear interpolation between ranks.`,
    );
    md.push("");
    md.push(`The hub also measures each round trip itself, in its own blocks from dispatch to acknowledgement: median ${l.hubRoundTripBlocks.median}, p95 ${l.hubRoundTripBlocks.p95}, max ${l.hubRoundTripBlocks.max}.`);
    md.push("");
  }
  if (summary.baseline) {
    const b = summary.baseline;
    md.push(`## Baseline: the same upkeep run by a polling keeper`);
    md.push("");
    md.push(
      `For comparison, [baseline.json](baseline.json) records the same event answered by an ordinary keeper bot: a script that calls \`checkUpkeep\` every ${b.periodSec} s and sends \`performUpkeep\` when it returns true. ` +
        `It drove an identical \`ERC20BalanceMonitor\` at \`${baseline!.monitor}\` while the Valtrex job was paused, so the two never competed for the same event.`,
    );
    md.push("");
    md.push(`| event → upkeep performed | n | min | median | p90 | p95 | max |`);
    md.push(`|---|---|---|---|---|---|---|`);
    if (summary.latency) md.push(row(`Valtrex (event-driven)`, summary.latency.eventToPerformedSec, " s"));
    md.push(row(`Keeper polling every ${b.periodSec} s`, b.eventToPerformedSec, " s"));
    md.push("");
    md.push(
      `The poller made ${b.pollsMade} RPC calls to serve ${baseline!.loops.length} events; at this period it makes ${Math.round(86400 / b.periodSec).toLocaleString("en-US")} a day whether or not anything happens. ` +
        `Polling faster narrows the gap and raises that number. Valtrex does nothing at all between events.`,
    );
    md.push("");
  }
  if (summary.cost) {
    const k = summary.cost;
    md.push(`## Cost`);
    md.push("");
    md.push(`| per loop (median) | |`);
    md.push(`|---|---|`);
    md.push(`| Paid by the hub to Reactive for its two reactions | ${plain(k.hubSpentReact)} lREACT |`);
    md.push(`| Charged by the hub to the job's prepaid balance | ${plain(k.jobChargedReact)} lREACT |`);
    md.push(`| Paid by the runner for the callback | ${plain(k.callbackFeeEth)} ETH |`);
    if (k.allInReactPerLoop !== null) md.push(`| All-in, whole run divided by loops (includes timer ticks between loops) | ${plain(k.allInReactPerLoop)} lREACT + ${plain(k.allInEthPerLoop!)} ETH |`);
    md.push("");
  }
  if (scenarios.length) {
    md.push(`## Other behaviours exercised on-chain`);
    md.push("");
    for (const s of scenarios) {
      md.push(`### ${s.name}`);
      md.push("");
      md.push(s.summary);
      md.push("");
      for (const t of s.txs) md.push(`- ${t.label}: ${link(t.chainId, t.txHash)}`);
      for (const n of s.notes ?? []) md.push(`- ${n}`);
      md.push("");
    }
  }
  md.push(`## Every loop`);
  md.push("");
  md.push(`| # | origin event (${dest.chain.name}) | reaction (Reactive) | callback (${dest.chain.name}) | settlement (Reactive) | event → performed | result |`);
  md.push(`|---|---|---|---|---|---|---|`);
  for (const l of loops) {
    const t = l.trace;
    const took = t?.callback ? `${t.callback.timestamp - l.origin.timestamp} s / ${blocks(BigInt(t.callback.block) - BigInt(l.origin.block))}` : "–";
    const attempts = t && t.attempts.length > 1 ? ` (${t.attempts.length} attempts)` : "";
    md.push(
      `| ${l.n} | ${link(l.origin.chainId, l.origin.txHash)} | ${link(lasna.id, t?.attempts[0]?.txHash)} | ${link(l.origin.chainId, t?.callback?.txHash)} | ${link(lasna.id, t?.settled?.txHash)} | ${took} | ${l.result}${attempts} |`,
    );
  }
  md.push("");
  return writeEvidence("LOOPS.md", md.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(`Wrote ${writeReport()}`);
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
