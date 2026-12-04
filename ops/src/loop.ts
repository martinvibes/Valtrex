// Follows one dispatch through its whole life, on both chains, and records what happened and when.
// Used by the loop runner and by the scenarios, so every piece of evidence is gathered the same way.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getAbiItem, type Address, type Chain, type Hex, type PublicClient } from "viem";
import { payableBridgeAbi } from "./abis.js";
import { destination, lasna, reader, ROOT, sleep, SYSTEM, toHash, type State } from "./env.js";
import { hubAbi, runnerAbi } from "./generated/abi.js";

export const OUTCOMES = ["", "performed", "not needed", "check failed", "perform failed"] as const;
export const CAUSES = ["", "event", "heartbeat", "follow-up", "manual", "retry"] as const;

const dispatchedEvent = getAbiItem({ abi: hubAbi, name: "Dispatched" });
const settledEvent = getAbiItem({ abi: hubAbi, name: "Settled" });
const abandonedEvent = getAbiItem({ abi: hubAbi, name: "DispatchAbandoned" });
const executedEvent = getAbiItem({ abi: runnerAbi, name: "UpkeepExecuted" });

export type Stamp = { txHash: Hex; block: string; timestamp: number };

export type DispatchTrace = {
  jobId: string;
  dispatchId: string;
  /** Every attempt the hub made; the first is the reactive transaction that noticed the event. */
  attempts: (Stamp & { cause: string; attempt: number; originTxHashReported: Hex | null })[];
  /** The callback transaction on the destination chain that ran the upkeep. */
  callback?: Stamp & { outcome: string; gasUsed: string; replay: boolean };
  /** The reactive transaction in which the hub received the acknowledgement. */
  settled?: Stamp & { outcome: string; roundTripBlocks: number; destinationTxHashReported: Hex | null };
  abandoned?: Stamp & { attempts: number };
  /** Milliseconds after the origin transaction was sent, as observed by this script (polled every ~400 ms). */
  seenMs: { dispatched?: number; callback?: number; settled?: number };
};

export type Clients = {
  L: PublicClient;
  D: PublicClient;
  hub: Address;
  runner: Address;
  destChain: Chain;
};

export function clients(state: State, destId: number): Clients {
  const dest = destination(destId);
  const runner = state.destinations[String(destId)]?.runner?.address;
  if (!state.hub || !runner) throw new Error("Nothing deployed yet. Run `npm run deploy` first.");
  return { L: reader(lasna) as PublicClient, D: reader(dest.chain) as PublicClient, hub: state.hub.address, runner, destChain: dest.chain };
}

const stampCache = new Map<string, number>();
async function timestampOf(client: PublicClient, block: bigint): Promise<number> {
  const key = `${client.chain!.id}:${block}`;
  let ts = stampCache.get(key);
  if (ts === undefined) {
    ts = Number((await client.getBlock({ blockNumber: block })).timestamp);
    stampCache.set(key, ts);
  }
  return ts;
}

async function stamp(client: PublicClient, log: { transactionHash: Hex; blockNumber: bigint }): Promise<Stamp> {
  return { txHash: log.transactionHash, block: log.blockNumber.toString(), timestamp: await timestampOf(client, log.blockNumber) };
}

/** Some public RPCs only serve a short window of logs per request (Base Sepolia: 200 blocks). */
const DEST_LOG_WINDOW = 190n;

/**
 * Waits for the next dispatch of `jobId` with an id above `afterDispatchId`, then follows it until the hub
 * settles or abandons it.
 */
export async function followDispatch(
  c: Clients,
  opts: { jobId: bigint; afterDispatchId: bigint; lasnaFrom: bigint; destFrom: bigint; sentAt: number; timeoutMs?: number; onPhase?: (phase: string) => void },
): Promise<DispatchTrace | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  const since = () => Date.now() - opts.sentAt;
  let trace: DispatchTrace | null = null;
  let destFrom = opts.destFrom;

  const scanCallback = async (t: DispatchTrace, late = false) => {
    if (t.callback) return;
    const id = BigInt(t.dispatchId);
    const head = await c.D.getBlockNumber();
    while (destFrom <= head) {
      const to = destFrom + DEST_LOG_WINDOW < head ? destFrom + DEST_LOG_WINDOW : head;
      const executed = await c.D.getLogs({ address: c.runner, event: executedEvent, args: { jobId: opts.jobId, dispatchId: id }, fromBlock: destFrom, toBlock: to });
      const first = executed.find((e) => !e.args.replay) ?? executed[0];
      if (first) {
        t.callback = {
          ...(await stamp(c.D, first)),
          outcome: OUTCOMES[first.args.outcome!] ?? String(first.args.outcome),
          gasUsed: first.args.gasUsed!.toString(),
          replay: first.args.replay!,
        };
        // Found only after the settlement was seen: the moment it was noticed says nothing useful.
        if (!late) t.seenMs.callback = since();
        opts.onPhase?.(t.callback.outcome);
        return;
      }
      if (to >= head) return;
      destFrom = to + 1n; // nothing in a full window: never look at it again
    }
  };

  while (Date.now() < deadline) {
    // 1. the hub's own record: attempts, then settlement or abandonment
    const dispatched = await c.L.getLogs({ address: c.hub, event: dispatchedEvent, args: { jobId: opts.jobId }, fromBlock: opts.lasnaFrom });
    for (const log of dispatched) {
      const id = log.args.dispatchId!;
      if (id <= opts.afterDispatchId) continue;
      if (!trace) {
        trace = { jobId: opts.jobId.toString(), dispatchId: id.toString(), attempts: [], seenMs: { dispatched: since() } };
        opts.onPhase?.(`dispatch ${id}`);
      }
      if (id.toString() !== trace.dispatchId) continue;
      if (trace.attempts.some((a) => a.txHash === log.transactionHash)) continue;
      trace.attempts.push({
        ...(await stamp(c.L, log)),
        cause: CAUSES[log.args.cause!] ?? String(log.args.cause),
        attempt: log.args.attempt!,
        originTxHashReported: log.args.originTxHash ? toHash(log.args.originTxHash) : null,
      });
      if (log.args.attempt! > 1) opts.onPhase?.(`retry, attempt ${log.args.attempt}`);
    }

    if (trace) {
      const id = BigInt(trace.dispatchId);

      // 2. the callback on the destination chain
      await scanCallback(trace);

      // 3. the acknowledgement arriving back at the hub
      const from = BigInt(trace.attempts[0]!.block);
      const [settled] = await c.L.getLogs({ address: c.hub, event: settledEvent, args: { jobId: opts.jobId, dispatchId: id }, fromBlock: from });
      if (settled) {
        trace.settled = {
          ...(await stamp(c.L, settled)),
          outcome: OUTCOMES[settled.args.outcome!] ?? String(settled.args.outcome),
          roundTripBlocks: settled.args.roundTripBlocks!,
          destinationTxHashReported: settled.args.destinationTxHash ? toHash(settled.args.destinationTxHash) : null,
        };
        trace.seenMs.settled = since();
        // The acknowledgement can only exist because the callback ran, so it is there to be found
        // even if this script first noticed the settlement.
        for (let i = 0; i < 25 && !trace.callback; i++) {
          await scanCallback(trace, true);
          if (!trace.callback) await sleep(400);
        }
        opts.onPhase?.("settled");
        return trace;
      }
      const [abandoned] = await c.L.getLogs({ address: c.hub, event: abandonedEvent, args: { jobId: opts.jobId, dispatchId: id }, fromBlock: from });
      if (abandoned) {
        trace.abandoned = { ...(await stamp(c.L, abandoned)), attempts: abandoned.args.attempts! };
        opts.onPhase?.("abandoned");
        return trace;
      }
    }
    await sleep(400);
  }
  return trace;
}

// ---------------------------------------------------------------- records
export type LoopRecord = {
  run: string;
  n: number;
  origin: Stamp & { chainId: number; minedSeenMs: number };
  trace: DispatchTrace | null;
  result: string;
  /** Whether the watched wallet was back at its top-up level once the loop settled. */
  toppedUp: boolean;
  /** Wei. What the job was charged, what the hub really paid Reactive, and what the callback cost the runner. */
  cost: { jobCharged: string; hubSpent: string; callbackFee: string } | null;
};

export type LoopsFile = {
  deployment: string;
  hub: Address;
  runner: Address;
  monitor: Address;
  jobId: string;
  originChainId: number;
  runs: { started: string; finished?: string; loops: number; hubSpentTotal?: string; runnerSpentTotal?: string }[];
  loops: LoopRecord[];
};

// ------------------------------------------------------------------ money
export type Money = { jobBalance: bigint; hubBalance: bigint; runnerReserve: bigint; runnerBalance: bigint };

/** What a loop can spend: the job's prepaid balance, the hub's REACT, and the runner's prepaid callback fees. */
export async function money(c: Clients, jobId: bigint, callbackProxy: Address): Promise<Money> {
  const [job, hubBalance, runnerReserve, runnerBalance] = await Promise.all([
    c.L.readContract({ address: c.hub, abi: hubAbi, functionName: "getJob", args: [jobId] }),
    c.L.getBalance({ address: c.hub }),
    c.D.readContract({ address: callbackProxy, abi: payableBridgeAbi, functionName: "reserves", args: [c.runner] }),
    c.D.getBalance({ address: c.runner }),
  ]);
  return { jobBalance: job.balance, hubBalance, runnerReserve, runnerBalance };
}

export async function debts(c: Clients, callbackProxy: Address) {
  const [hubDebt, runnerDebt] = await Promise.all([
    c.L.readContract({ address: SYSTEM, abi: payableBridgeAbi, functionName: "debt", args: [c.hub] }),
    c.D.readContract({ address: callbackProxy, abi: payableBridgeAbi, functionName: "debt", args: [c.runner] }),
  ]);
  return { hubDebt, runnerDebt };
}

// --------------------------------------------------------------- evidence
export const DEPLOYMENT = process.env.DEPLOYMENT ?? "testnet";
export const evidenceDir = resolve(ROOT, "evidence", DEPLOYMENT);

export function readEvidence<T>(name: string, fallback: T): T {
  const path = resolve(evidenceDir, name);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

export function writeEvidence(name: string, value: unknown) {
  const path = resolve(evidenceDir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
  return path;
}

// ------------------------------------------------------------------ stats
/** Percentile by linear interpolation between the two nearest ranks (the usual spreadsheet definition). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

export function summarize(values: number[]) {
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: values.length,
    min: round(Math.min(...values)),
    median: round(percentile(values, 50)),
    p90: round(percentile(values, 90)),
    p95: round(percentile(values, 95)),
    max: round(Math.max(...values)),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length),
  };
}

/** The same event answered by an ordinary keeper bot that polls checkUpkeep on a fixed period. */
export type BaselineFile = {
  deployment: string;
  monitor: Address;
  chainId: number;
  periodSec: number;
  /** RPC calls the poller made over the whole run, most of them finding nothing to do. */
  pollsMade: number;
  started: string;
  finished?: string;
  /** `noticedAfterMs`: when the poll that found the work was made, counted from this script seeing the origin transaction mined. */
  loops: { n: number; origin: Stamp; performed?: Stamp; noticedAfterMs?: number }[];
};

export type ScenarioRecord = {
  name: string;
  ran: string;
  summary: string;
  jobId?: string;
  /** Labelled transactions, in the order they happened. */
  txs: { label: string; chainId: number; txHash: Hex }[];
  traces?: DispatchTrace[];
  notes?: string[];
};
