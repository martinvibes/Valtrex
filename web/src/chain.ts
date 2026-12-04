import { createPublicClient, createWalletClient, custom, defineChain, http, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { deployed, dest, DEST_CHAIN_ID, isRehearsal } from "./data";
import { hubAbi, runnerAbi } from "./generated/abi";
import { chainName, LASNA_ID, LASNA_NAME } from "./links";

export { addressUrl, chainName, txUrl } from "./links";

const env = import.meta.env;

export const lasna = defineChain({
  id: LASNA_ID,
  name: LASNA_NAME,
  nativeCurrency: { name: "Lasna REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [env.VITE_LASNA_RPC ?? "https://lasna-rpc.rnk.dev/"] } },
  blockExplorers: { default: { name: "Reactscan", url: "https://lasna.reactscan.net" } },
  testnet: true,
});

export const baseSepolia = defineChain({
  id: DEST_CHAIN_ID,
  name: "Base Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [env.VITE_DEST_RPC ?? "https://sepolia.base.org"] } },
  blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org" } },
  testnet: true,
});

export const L = createPublicClient({ chain: lasna, transport: http(undefined, { retryCount: 3 }) });
export const D = createPublicClient({ chain: baseSepolia, transport: http(undefined, { retryCount: 3 }) });

/** A rehearsal's contracts exist only on the local forks it ran on, so there is nothing to read unless the build points at them. */
export const UNREACHABLE = isRehearsal && !env.VITE_LASNA_RPC;
export const HUB = (UNREACHABLE ? undefined : deployed?.hub?.address) as Address | undefined;
export const RUNNER = (UNREACHABLE ? undefined : dest?.runner?.address) as Address | undefined;
const HUB_BLOCK = BigInt(deployed?.hub?.block ?? 0);

export const OUTCOMES = ["", "performed", "not needed", "check failed", "perform failed"];
export const CAUSES = ["", "event", "timer", "follow-up", "manual", "retry"];

// ------------------------------------------------------------------ jobs
export type Job = {
  id: bigint;
  owner: Address;
  target: Address;
  chainId: bigint;
  status: "active" | "off" | "cancelled";
  kind: string;
  balance: bigint;
  inflight: bigint;
  dispatched: number;
  performed: number;
  notNeeded: number;
  failed: number;
  abandoned: number;
  lastRoundTripBlocks: number;
  meanRoundTripBlocks: number | null;
};

export type HubState = {
  head: bigint;
  jobCount: bigint;
  dispatchCount: bigint;
  open: bigint;
  cronSubscribed: boolean;
  ticks: bigint;
  minJobBalance: bigint;
  retryAfterBlocks: number;
  maxAttempts: number;
  hubBalance: bigint;
  owedToJobs: bigint;
  hubDebt: bigint;
  runnerDebt: bigint;
  runnerReserve: bigint;
  jobs: Job[];
};

const bridgeAbi = [
  { type: "function", name: "debt", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "reserves", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const SYSTEM: Address = "0x8888888888888888888888888888888888888888";
const CALLBACK_PROXY: Address = "0x476F44b11F5C942c58f4c8E3d0300E5710743585";

export async function readHub(): Promise<HubState> {
  if (!HUB || !RUNNER) throw new Error("not deployed");
  const hub = { address: HUB, abi: hubAbi } as const;
  const [head, jobCount, dispatchCount, open, cronSubscribed, ticks, minJobBalance, retryAfterBlocks, maxAttempts, hubBalance, owedToJobs, hubDebt, runnerDebt, runnerReserve] =
    await Promise.all([
      L.getBlockNumber(),
      L.readContract({ ...hub, functionName: "jobCount" }),
      L.readContract({ ...hub, functionName: "dispatchCount" }),
      L.readContract({ ...hub, functionName: "openDispatchCount" }),
      L.readContract({ ...hub, functionName: "cronSubscribed" }),
      L.readContract({ ...hub, functionName: "ticks" }),
      L.readContract({ ...hub, functionName: "minJobBalance" }),
      L.readContract({ ...hub, functionName: "retryAfterBlocks" }),
      L.readContract({ ...hub, functionName: "maxAttempts" }),
      L.getBalance({ address: HUB }),
      L.readContract({ ...hub, functionName: "totalJobBalances" }),
      L.readContract({ address: SYSTEM, abi: bridgeAbi, functionName: "debt", args: [HUB] }),
      D.readContract({ address: CALLBACK_PROXY, abi: bridgeAbi, functionName: "debt", args: [RUNNER] }),
      D.readContract({ address: CALLBACK_PROXY, abi: bridgeAbi, functionName: "reserves", args: [RUNNER] }),
    ]);

  const jobs: Job[] = [];
  for (let id = jobCount; id >= 1n && jobs.length < 24; id--) {
    const [j, s, triggers] = await Promise.all([
      L.readContract({ ...hub, functionName: "getJob", args: [id] }),
      L.readContract({ ...hub, functionName: "getStats", args: [id] }),
      L.readContract({ ...hub, functionName: "getTriggers", args: [id] }),
    ]);
    const answered = s.performed + s.notNeeded + s.failed;
    // Say so when the event that wakes the job is on a different chain from the upkeep.
    const elsewhere = triggers.find((t) => t.chainId !== j.chainId);
    const where = elsewhere ? ` on ${chainName(Number(elsewhere.chainId))}` : "";
    jobs.push({
      id,
      owner: j.owner,
      target: j.target,
      chainId: j.chainId,
      status: j.cancelled ? "cancelled" : j.active ? "active" : "off",
      kind: j.perLog ? `once per log${where}` : j.heartbeat ? `every ${j.heartbeat} tick${j.heartbeat === 1 ? "" : "s"}` : `when an event happens${where}`,
      balance: j.balance,
      inflight: j.inflight,
      dispatched: s.dispatched,
      performed: s.performed,
      notNeeded: s.notNeeded,
      failed: s.failed,
      abandoned: s.abandoned,
      lastRoundTripBlocks: s.lastRoundTripBlocks,
      meanRoundTripBlocks: answered ? Number(s.totalRoundTripBlocks) / answered : null,
    });
  }
  return { head, jobCount, dispatchCount, open, cronSubscribed, ticks, minJobBalance, retryAfterBlocks: Number(retryAfterBlocks), maxAttempts, hubBalance, owedToJobs, hubDebt, runnerDebt, runnerReserve, jobs };
}

// ------------------------------------------------------------------ feed
export type FeedRow = {
  dispatchId: bigint;
  jobId: bigint;
  cause: string;
  attempts: number;
  originChainId: number;
  originTx: Hex | null;
  reactionTx: Hex;
  reactionBlock: bigint;
  settledTx?: Hex;
  settledBlock?: bigint;
  outcome?: string;
  roundTripBlocks?: number;
  destinationChainId?: number;
  destinationTx?: Hex | null;
  gasUsed?: bigint;
  abandoned?: boolean;
};

const hash = (v: bigint): Hex | null => (v === 0n ? null : (`0x${v.toString(16).padStart(64, "0")}` as Hex));
/** Lasna's public RPC serves at most this many blocks of logs per request. */
const PAGE = 9_000n;

export class Feed {
  rows = new Map<bigint, FeedRow>();
  private scannedTo = 0n;
  private scannedFrom = 0n;

  private absorb(logs: Log[]) {
    for (const ev of parseEventLogs({ abi: hubAbi, logs })) {
      if (ev.eventName === "Dispatched") {
        const a = ev.args;
        const row = this.rows.get(a.dispatchId);
        if (!row || a.attempt === 1) {
          this.rows.set(a.dispatchId, {
            ...(row ?? {}),
            dispatchId: a.dispatchId,
            jobId: a.jobId,
            cause: CAUSES[a.cause] ?? String(a.cause),
            attempts: Math.max(row?.attempts ?? 0, a.attempt),
            originChainId: Number(a.originChainId),
            originTx: hash(a.originTxHash),
            reactionTx: ev.transactionHash,
            reactionBlock: ev.blockNumber,
          });
        } else {
          row.attempts = Math.max(row.attempts, a.attempt);
        }
      } else if (ev.eventName === "Settled" || ev.eventName === "DispatchAbandoned") {
        const a = ev.args;
        // A settlement can be read before its dispatch when the two fall in different pages.
        const row = this.rows.get(a.dispatchId) ?? ({ dispatchId: a.dispatchId, jobId: a.jobId, cause: "", attempts: 1, originChainId: 0, originTx: null, reactionTx: ev.transactionHash, reactionBlock: ev.blockNumber } as FeedRow);
        row.settledTx = ev.transactionHash;
        row.settledBlock = ev.blockNumber;
        if (ev.eventName === "Settled") {
          row.outcome = OUTCOMES[ev.args.outcome] ?? String(ev.args.outcome);
          row.roundTripBlocks = ev.args.roundTripBlocks;
          row.destinationChainId = Number(ev.args.destinationChainId);
          row.destinationTx = hash(ev.args.destinationTxHash);
          row.gasUsed = ev.args.destinationGasUsed;
        } else {
          row.abandoned = true;
          row.outcome = "abandoned";
          row.attempts = ev.args.attempts;
        }
        this.rows.set(a.dispatchId, row);
      }
    }
  }

  /** First call reads back from the head until `want` dispatches are known; later calls read only what is new. */
  async refresh(head: bigint, want = 40) {
    if (!HUB) return;
    if (this.scannedTo === 0n) {
      let to = head;
      for (let page = 0; page < 14 && to >= HUB_BLOCK && this.rows.size < want; page++) {
        const from = to - PAGE > HUB_BLOCK ? to - PAGE : HUB_BLOCK;
        this.absorb(await L.getLogs({ address: HUB, fromBlock: from, toBlock: to }));
        this.scannedFrom = from;
        if (from === HUB_BLOCK) break;
        to = from - 1n;
      }
      this.scannedTo = head;
    } else if (head > this.scannedTo) {
      this.absorb(await L.getLogs({ address: HUB, fromBlock: this.scannedTo + 1n, toBlock: head }));
      this.scannedTo = head;
    }
  }

  list(): FeedRow[] {
    return [...this.rows.values()].sort((a, b) => (a.dispatchId < b.dispatchId ? 1 : -1));
  }

  /** Whether the feed reaches all the way back to the hub's first block. */
  get complete() {
    return this.scannedFrom === HUB_BLOCK;
  }
}

// ---------------------------------------------------------------- wallet
type Eip1193 = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown>; on?: (event: string, fn: (...a: unknown[]) => void) => void };
export const injected = () => (window as unknown as { ethereum?: Eip1193 }).ethereum;

export async function connect(): Promise<Address> {
  const provider = injected();
  if (!provider) throw new Error("No wallet found in this browser. Install one (MetaMask, Rabby) and reload.");
  const [address] = (await provider.request({ method: "eth_requestAccounts" })) as Address[];
  if (!address) throw new Error("The wallet did not share an account.");
  return address;
}

/** Asks the wallet to be on Reactive Lasna, adding the network if the wallet does not know it. */
export async function useLasna() {
  const provider = injected()!;
  const chainId = `0x${lasna.id.toString(16)}`;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch {
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: lasna.name, nativeCurrency: lasna.nativeCurrency, rpcUrls: lasna.rpcUrls.default.http, blockExplorerUrls: [lasna.blockExplorers.default.url] }],
    });
  }
}

export function wallet(address: Address) {
  return createWalletClient({ account: address, chain: lasna, transport: custom(injected()!) });
}

export { hubAbi, runnerAbi };
