import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Abi,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---------------------------------------------------------------- .env
// Tiny loader so the scripts need no extra dependency. Values already in the environment win.
const envFile = resolve(ROOT, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing ${name}. Set it in .env (see .env.example).`);
  return v;
}

// ------------------------------------------------------------ constants
export const SYSTEM: Address = "0x8888888888888888888888888888888888888888";
export const REACTIVE_IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313adn;
export const CRON_TOPICS: Record<string, bigint> = {
  "1": 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514n,
  "10": 0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687n,
  "100": 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70n,
  "1000": 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4n,
  "10000": 0xd214e1d84db704ed42d37f538ea9bf71e44ba28bc1cc088b2f5deca654677a56n,
};

export const lasna = defineChain({
  id: 5318007,
  name: "Reactive Lasna",
  nativeCurrency: { name: "Lasna REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [process.env.LASNA_RPC ?? "https://lasna-rpc.rnk.dev/"] } },
  blockExplorers: { default: { name: "Reactscan", url: "https://lasna.reactscan.net" } },
  // Lasna's base fee is a constant 100 gwei, yet its node suggests a 12 gwei tip on top. The tip buys
  // nothing (other wallets' transactions are mined with a tip of 1 wei), so these scripts tip 1 wei.
  // The fee cap stays above the base fee; what is paid is the base fee plus the tip, whatever the cap.
  fees: { baseFeeMultiplier: 1.2, maxPriorityFeePerGas: 1n },
  testnet: true,
});

export type Destination = {
  chain: Chain;
  /** Reactive's Omni callback proxy on this chain. */
  callbackProxy: Address;
  /** Contract that turns this chain's testnet ETH into lREACT on Lasna (100 lREACT per ETH), if any. */
  faucet?: Address;
  weth: Address;
};

export const baseSepolia = defineChain({
  id: 84532,
  name: "Base Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.BASE_SEPOLIA_RPC ?? "https://sepolia.base.org"] } },
  blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org" } },
  testnet: true,
});

export const unichainSepolia = defineChain({
  id: 1301,
  name: "Unichain Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.UNICHAIN_SEPOLIA_RPC ?? "https://sepolia.unichain.org"] } },
  blockExplorers: { default: { name: "Uniscan", url: "https://sepolia.uniscan.xyz" } },
  testnet: true,
});

export const sepolia = defineChain({
  id: 11155111,
  name: "Ethereum Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com"] } },
  blockExplorers: { default: { name: "Etherscan", url: "https://sepolia.etherscan.io" } },
  testnet: true,
});

/** Every chain Reactive's testnet reads events from. A job's trigger can be on any of them. */
export const ORIGINS: Record<number, { chain: Chain; weth?: Address }> = {
  84532: { chain: baseSepolia, weth: "0x4200000000000000000000000000000000000006" },
  1301: { chain: unichainSepolia, weth: "0x4200000000000000000000000000000000000006" },
  11155111: { chain: sepolia, weth: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14" },
  5318007: { chain: lasna },
};

export function chainById(chainId: number): Chain {
  const found = ORIGINS[chainId];
  if (!found) throw new Error(`Chain ${chainId} is not one Reactive's testnet reads. Known: ${Object.keys(ORIGINS).join(", ")}`);
  return found.chain;
}

export const DESTINATIONS: Record<number, Destination> = {
  84532: {
    chain: baseSepolia,
    callbackProxy: "0x476F44b11F5C942c58f4c8E3d0300E5710743585",
    faucet: "0x2afaFD298b23b62760711756088F75B7409f5967",
    weth: "0x4200000000000000000000000000000000000006",
  },
  1301: {
    chain: unichainSepolia,
    callbackProxy: "0x775c9B990ADe401060B78D0e98684eEf8d2466C1",
    weth: "0x4200000000000000000000000000000000000006",
  },
};

export function destination(chainId: number): Destination {
  const found = DESTINATIONS[chainId];
  if (!found) throw new Error(`No destination configured for chain ${chainId}. Known: ${Object.keys(DESTINATIONS).join(", ")}`);
  return found;
}

// -------------------------------------------------------------- clients
export function account() {
  return privateKeyToAccount(env("DEPLOYER_PRIVATE_KEY") as Hex);
}

export function reader(chain: Chain) {
  return createPublicClient({ chain, transport: http(undefined, { retryCount: 5, retryDelay: 400 }) });
}

/** What a Lasna transaction offers: a 1 wei tip, and a cap a fifth above the base fee of the latest block. */
export async function lasnaFees() {
  const block = await reader(lasna).getBlock();
  const base = block.baseFeePerGas ?? 100_000_000_000n;
  return { maxPriorityFeePerGas: 1n, maxFeePerGas: (base * 12n) / 10n + 1n };
}

export function signer(chain: Chain) {
  const client = createWalletClient({ account: account(), chain, transport: http(undefined, { retryCount: 5, retryDelay: 400 }) });
  if (chain.id !== lasna.id) return client;
  // When a request names no fees, viem lets the node fill them in (eth_fillTransaction), and Lasna's node
  // answers with a tip of 12 gwei on one call and zero on the next; zero is refused ("gas tip cap 0,
  // minimum needed 1"). So every Lasna transaction from these scripts names its fees.
  return client.extend((base) => ({
    writeContract: (async (args: Record<string, unknown>) => base.writeContract({ ...(await lasnaFees()), ...args } as never)) as typeof base.writeContract,
    deployContract: (async (args: Record<string, unknown>) => base.deployContract({ ...(await lasnaFees()), ...args } as never)) as typeof base.deployContract,
    sendTransaction: (async (args: Record<string, unknown>) => base.sendTransaction({ ...(await lasnaFees()), ...args } as never)) as typeof base.sendTransaction,
  })) as unknown as typeof client;
}

// ------------------------------------------------------------ artifacts
/** A contract compiled by `forge build`, read from contracts/out. */
export function artifact(file: string, name = file): { abi: Abi; bytecode: Hex } {
  const path = resolve(ROOT, "contracts", "out", `${file}.sol`, `${name}.json`);
  if (!existsSync(path)) throw new Error(`${path} not found. Run \`forge build\` in contracts/ first.`);
  const json = JSON.parse(readFileSync(path, "utf8"));
  return { abi: json.abi as Abi, bytecode: json.bytecode.object as Hex };
}

// ---------------------------------------------------------------- state
export type Deployed = { address: Address; txHash: Hex; block: string };
export type JobRecord = { jobId: string; txHash: Hex; block: string; forwarder: Address; target: Address };
export type State = {
  deployer?: Address;
  cron?: string;
  /** The request for lREACT sent to Reactive's faucet, in wei, and whether it has been seen on Lasna. */
  faucet?: { txHash: Hex; eth: string; lasnaBefore: string; arrived?: boolean };
  hub?: Deployed;
  destinations: Record<
    string,
    {
      runner?: Deployed;
      runnerRegistered?: Hex;
      limitsTx?: Hex;
      callbackGasPriceTx?: Hex;
      runnerFunded?: Hex;
      weth?: Address;
      monitor?: Deployed;
      counter?: Deployed;
      logCounter?: Deployed;
      watchListTx?: Hex;
      monitorFundedTx?: Hex;
      /** An identical monitor driven by a plain polling keeper, used only to measure a baseline. */
      controlMonitor?: Deployed;
    }
  >;
  jobs: Record<string, JobRecord>;
  /** Contracts deployed only to emit an event on some origin chain, by chain id (cross-chain scenario). */
  eventSources?: Record<string, Deployed>;
};

const stateFile = resolve(ROOT, "deployments", `${process.env.DEPLOYMENT ?? "testnet"}.json`);

export function loadState(): State {
  if (!existsSync(stateFile)) return { destinations: {}, jobs: {} };
  return JSON.parse(readFileSync(stateFile, "utf8")) as State;
}

export function saveState(state: State) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
}

// -------------------------------------------------------------- helpers
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function txUrl(chain: Chain, hash: Hex) {
  return `${chain.blockExplorers?.default.url}/tx/${hash}`;
}

export function addressUrl(chain: Chain, address: string) {
  return `${chain.blockExplorers?.default.url}/address/${address}`;
}

/** Waits for a transaction and fails loudly if it reverted. */
export async function mined(chain: Chain, hash: Hex, label: string) {
  const receipt = await reader(chain).waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 1_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${txUrl(chain, hash)}`);
  console.log(`  ✓ ${label}  ${txUrl(chain, hash)}`);
  return receipt;
}

export async function deploy(chain: Chain, label: string, art: { abi: Abi; bytecode: Hex }, args: unknown[], value = 0n) {
  const hash = await signer(chain).deployContract({ abi: art.abi, bytecode: art.bytecode, args, value });
  const receipt = await mined(chain, hash, `deploy ${label}`);
  if (!receipt.contractAddress) throw new Error(`${label}: no contract address in receipt`);
  return { address: receipt.contractAddress, txHash: hash, block: receipt.blockNumber.toString() } satisfies Deployed;
}

export function toHash(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
