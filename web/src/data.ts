// What the build bundled from deployments/ and evidence/ (see scripts/data.mjs). All of it is a record
// of transactions that happened; the console reads the chain itself for anything live.
import raw from "./data/bundle.json";

export type Hex = `0x${string}`;
type Deployed = { address: Hex; txHash: Hex; block: string };
type Stamp = { txHash: Hex; block: string; timestamp: number };

export type Trace = {
  jobId: string;
  dispatchId: string;
  attempts: (Stamp & { cause: string; attempt: number; originTxHashReported: Hex | null })[];
  callback?: Stamp & { outcome: string; gasUsed: string; replay: boolean };
  settled?: Stamp & { outcome: string; roundTripBlocks: number; destinationTxHashReported: Hex | null };
  abandoned?: Stamp & { attempts: number };
  seenMs: { dispatched?: number; callback?: number; settled?: number };
};

export type LoopRecord = {
  n: number;
  origin: Stamp & { chainId: number; minedSeenMs: number };
  trace: Trace | null;
  result: string;
  toppedUp: boolean;
};

type Stats = { n: number; min: number; median: number; p90: number; p95: number; max: number; mean: number };

export type Bundle = {
  name: string;
  deployment: {
    deployer?: Hex;
    cron?: string;
    hub?: Deployed;
    destinations: Record<string, { runner?: Deployed; monitor?: Deployed; counter?: Deployed; logCounter?: Deployed; controlMonitor?: Deployed; weth?: Hex }>;
    jobs: Record<string, { jobId: string; txHash: Hex; forwarder: Hex; target: Hex }>;
  } | null;
  summary: {
    generated: string;
    loops: { attempted: number; performed: number; toppedUp: number; missed: number; abandoned: number; timedOut: number; retries: number };
    latency: { eventToPerformedSec: Stats; eventToPerformedBlocks: Stats; eventToReactionSec: Stats; eventToSettledSec: Stats; hubRoundTripBlocks: Stats } | null;
    cost: { jobChargedReact: number; hubSpentReact: number; callbackFeeEth: number; allInReactPerLoop: number | null; allInEthPerLoop: number | null } | null;
    baseline: { periodSec: number; pollsMade: number; eventToPerformedSec: Stats } | null;
  } | null;
  loops: { loops: LoopRecord[] } | null;
  baseline: { periodSec: number; pollsMade: number; monitor: Hex; loops: { n: number; origin: Stamp; performed?: Stamp; noticedAfterMs?: number }[] } | null;
  scenarios: { name: string; summary: string; jobId?: string; txs: { label: string; chainId: number; txHash: Hex }[] }[] | null;
};

export const bundle = raw as unknown as Bundle;
export const DEST_CHAIN_ID = 84532;
export const deployed = bundle.deployment?.hub ? bundle.deployment : null;
export const dest = deployed?.destinations[String(DEST_CHAIN_ID)] ?? null;
/** True when the bundled deployment is a rehearsal on local forks rather than the public testnets. */
export const isRehearsal = bundle.name !== "testnet";
