import { createPublicClient, createWalletClient, custom, defineChain, http, parseEventLogs, type Address, type Chain, type Hex, type Log } from "viem";
import { bundle, deployed, dest, DEST_CHAIN_ID, isRehearsal } from "./data";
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
  /** The event signature hash of the job's first trigger, if it has one. */
  topic0: bigint | null;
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
      topic0: triggers[0]?.topic0 ?? null,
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

/** How far back the feed will walk in all: about two weeks of Reactive blocks. */
const MAX_PAGES = 120;

export class Feed {
  rows = new Map<bigint, FeedRow>();
  private scannedTo = 0n;
  private scannedFrom = 0n;
  private pages = 0;

  constructor() {
    // The loops recorded as evidence are listed whatever their age: the hub forgets a dispatch once it
    // is settled, and walking the chain back to them takes longer every day.
    for (const l of bundle.loops?.loops ?? []) {
      const t = l.trace;
      const first = t?.attempts[0];
      if (!HUB || !t || !first) continue;
      const id = BigInt(t.dispatchId);
      this.rows.set(id, {
        dispatchId: id,
        jobId: BigInt(t.jobId),
        cause: first.cause,
        attempts: t.attempts.length,
        originChainId: l.origin.chainId,
        originTx: l.origin.txHash,
        reactionTx: first.txHash,
        reactionBlock: BigInt(first.block),
        settledTx: t.settled?.txHash ?? t.abandoned?.txHash,
        settledBlock: t.settled ? BigInt(t.settled.block) : undefined,
        outcome: t.settled?.outcome ?? (t.abandoned ? "abandoned" : undefined),
        roundTripBlocks: t.settled?.roundTripBlocks,
        destinationChainId: DEST_CHAIN_ID,
        destinationTx: t.callback?.txHash ?? t.settled?.destinationTxHashReported ?? null,
        gasUsed: t.callback ? BigInt(t.callback.gasUsed) : undefined,
        abandoned: !!t.abandoned,
      });
    }
  }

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

  /**
   * Reads what is new since the last call, then walks a few pages further back. It stops walking once
   * `want` dispatches are listed, or every dispatch the hub has made (`made`), or the hub's first block.
   */
  async refresh(head: bigint, made: bigint, want = 40) {
    if (!HUB) return;
    if (this.scannedTo === 0n) {
      this.scannedTo = head;
      this.scannedFrom = head + 1n;
    } else if (head > this.scannedTo) {
      this.absorb(await L.getLogs({ address: HUB, fromBlock: this.scannedTo + 1n, toBlock: head }));
      this.scannedTo = head;
    }
    const enough = () => BigInt(this.rows.size) >= (made < BigInt(want) ? made : BigInt(want));
    for (let page = 0; page < 6 && this.pages < MAX_PAGES && this.scannedFrom > HUB_BLOCK && !enough(); page++, this.pages++) {
      const to = this.scannedFrom - 1n;
      const from = to - PAGE > HUB_BLOCK ? to - PAGE : HUB_BLOCK;
      this.absorb(await L.getLogs({ address: HUB, fromBlock: from, toBlock: to }));
      this.scannedFrom = from;
    }
  }

  list(): FeedRow[] {
    return [...this.rows.values()].sort((a, b) => (a.dispatchId < b.dispatchId ? 1 : -1));
  }
}

// ---------------------------------------------------------------- wallet
export type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, fn: (...a: unknown[]) => void) => void;
  removeListener?: (event: string, fn: (...a: unknown[]) => void) => void;
};
/** The wallet the visitor picked in the connect pop-up. Until they pick one, the browser's default. */
let chosen: Eip1193 | undefined;
export const pickProvider = (provider?: Eip1193) => {
  chosen = provider;
};
export const injected = () => chosen ?? (window as unknown as { ethereum?: Eip1193 }).ethereum;

/** Asks the wallet to be on this chain, adding the network if the wallet does not know it. */
export async function switchTo(chain: Chain) {
  const provider = injected()!;
  const chainId = `0x${chain.id.toString(16)}`;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e) {
    // 4001: the person said no. Anything else is taken to mean the wallet does not know the network.
    if ((e as { code?: number }).code === 4001) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [chain.blockExplorers!.default.url] }],
    });
    // Most wallets switch to a network as they add it. For those that only add it, ask once more.
    const now = (await provider.request({ method: "eth_chainId" }).catch(() => null)) as string | null;
    if (now && Number(now) !== chain.id) await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  }
}
export const useLasna = () => switchTo(lasna);

export function walletOn(chain: Chain, address: Address) {
  return createWalletClient({ account: address, chain, transport: custom(injected()!) });
}
export const wallet = (address: Address) => walletOn(lasna, address);

/**
 * What a Lasna transaction should offer. The base fee there is a constant 100 gwei and a tip buys nothing,
 * yet the node suggests 12 gwei on top; naming the fees keeps a wallet from paying or reserving the extra.
 */
export async function lasnaFees() {
  const block = await L.getBlock();
  const base = block.baseFeePerGas ?? 100_000_000_000n;
  return { maxPriorityFeePerGas: 1n, maxFeePerGas: (base * 12n) / 10n + 1n };
}

/** What the hub's own refusals mean, in a sentence a visitor can act on. */
const HUB_SAYS: Record<string, string> = {
  SourceFull: "This event already has five jobs listening to it, which is the most the hub takes. Pick a different event.",
  InsufficientFunding: "That is less lREACT than the hub asks a job to hold. Add more funding.",
  JobNotActive: "This job is not running, so there is nothing to do. Resume it first.",
  JobAlreadyActive: "This job is already running.",
  JobIsCancelled: "This job was cancelled and cannot be used again. Register a new one.",
  NotJobOwner: "Only the wallet that registered this job can do that. Switch to that account in your wallet.",
  UnknownJob: "The hub has no job with that number.",
  NoRunnerForChain: "Valtrex has no runner on that chain yet, so it cannot run an upkeep there.",
  InvalidTarget: "That is not a usable upkeep address.",
  InvalidTrigger: "The event to listen for is not valid. Check the emitting contract and the event.",
  NothingToWakeJob: "A job needs an event or a timer to wake it.",
  TooManyTriggers: "That is more events than one job may listen to.",
  CheckDataTooLong: "The check data is longer than the hub accepts.",
  InvalidGasLimit: "The gas limit is outside what the hub accepts.",
  NotSupportedForLogJobs: "A log-trigger job runs once per log, so it cannot be checked by hand.",
};

/** Turns whatever a wallet, a node or the hub threw into one plain sentence. */
export const errorText = (e: unknown): string => {
  let code: number | undefined;
  let named = "";
  let all = "";
  let first = "";
  for (let x = e as { code?: unknown; cause?: unknown; data?: { errorName?: string }; shortMessage?: string; message?: string; details?: string } | undefined, i = 0; x && i < 8; x = x.cause as typeof x, i++) {
    if (typeof x.code === "number" && (code === undefined || x.code === 4001)) code = x.code;
    if (x.data?.errorName) named = x.data.errorName;
    first ||= x.shortMessage ?? x.message ?? "";
    all += ` ${x.shortMessage ?? ""} ${x.message ?? ""} ${x.details ?? ""}`;
  }
  if (!first && !all.trim()) first = String(e);
  named ||= Object.keys(HUB_SAYS).find((k) => new RegExp(`\\b${k}\\b`).test(all)) ?? "";

  if (code === 4001 || /user (rejected|denied)|rejected the request|request rejected/i.test(all)) return "You cancelled it in your wallet. Nothing was sent.";
  if (code === -32002 || /already pending|already processing/i.test(all)) return "Your wallet already has a request waiting. Open the wallet and answer it, then try again.";
  const told = HUB_SAYS[named];
  if (told) return told;
  if (/insufficient funds|exceeds the balance|exceeds balance|not enough funds/i.test(all)) return "This wallet does not hold enough to pay for that, gas included. Top it up and try again.";
  if (code === 4902 || /unrecognized chain|unknown chain/i.test(all)) return "Your wallet does not know this network and did not add it. Approve the request to add the network and try again.";
  if (/does not match the target chain|chain mismatch|current chain of the wallet/i.test(all)) return "Your wallet is on a different network. Approve the network switch and try again.";
  if (/failed to fetch|http request failed|network ?error|timed out|took too long|load failed/i.test(all)) return "Could not reach the network. Check your connection and try again.";
  if (/no wallet/i.test(first)) return first;
  if (/^The contract function|execution reverted/i.test(first)) {
    const reason = /reverted with the following reason:\s*([^\n]+)/i.exec(all)?.[1]?.trim();
    return reason ? `The contract refused it: ${reason}` : "The contract refused that. Nothing was changed.";
  }
  return first.length > 220 ? `${first.slice(0, 220)}…` : first || "Something went wrong. Try again.";
};

/** Sends a transaction to the hub from the connected wallet and waits for it to be mined. `onSent` hears the hash as soon as the wallet has sent it. */
export async function sendHub(address: Address, call: { functionName: string; args: readonly unknown[]; value?: bigint }, onSent?: (hash: Hex) => void) {
  await useLasna();
  const hash = await wallet(address).writeContract({ address: HUB!, abi: hubAbi, chain: lasna, account: address, ...(await lasnaFees()), ...call } as never);
  onSent?.(hash);
  const receipt = await L.waitForTransactionReceipt({ hash, pollingInterval: 800 });
  if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
  return receipt;
}

// ------------------------------------------------------- the sample upkeep
/** Reactive's faucet on Base Sepolia: ETH sent to it comes back as lREACT on Lasna, 100 for 1. */
export const FAUCET = (DEST_CHAIN_ID === 84532 ? "0x2afaFD298b23b62760711756088F75B7409f5967" : undefined) as Address | undefined;
export const WETH = dest?.weth as Address | undefined;
/** Chainlink's UpkeepCounter, deployed unmodified. It lets anyone perform it, so any visitor can run a job on it. */
export const SAMPLE = (UNREACHABLE ? undefined : dest?.counter?.address) as Address | undefined;

export { hubAbi, runnerAbi };
