// Chain names and explorer links. Kept free of the chain library so the landing page stays small.
import { DEST_CHAIN_ID } from "./data";

export const LASNA_ID = 5318007;
export const LASNA_NAME = "Reactive Lasna";
const SEPOLIA_ID = 11155111;
const UNICHAIN_SEPOLIA_ID = 1301;
const EXPLORERS: Record<number, string> = {
  [LASNA_ID]: "https://lasna.reactscan.net",
  [DEST_CHAIN_ID]: "https://sepolia.basescan.org",
  [SEPOLIA_ID]: "https://sepolia.etherscan.io",
  [UNICHAIN_SEPOLIA_ID]: "https://sepolia.uniscan.xyz",
};
const NAMES: Record<number, string> = {
  [LASNA_ID]: "Reactive",
  [DEST_CHAIN_ID]: "Base Sepolia",
  [SEPOLIA_ID]: "Ethereum Sepolia",
  [UNICHAIN_SEPOLIA_ID]: "Unichain Sepolia",
};

/** Chains Reactive's testnet reads events from, in the order the registration form offers them. */
export const ORIGIN_CHAINS = [DEST_CHAIN_ID, SEPOLIA_ID, UNICHAIN_SEPOLIA_ID, LASNA_ID];

export const chainName = (id: number) => NAMES[id] ?? `chain ${id}`;
const explorer = (id: number) => EXPLORERS[id] ?? EXPLORERS[DEST_CHAIN_ID]!;
export const txUrl = (chainId: number, hash: string) => `${explorer(chainId)}/tx/${hash}`;
export const addressUrl = (chainId: number, address: string) => `${explorer(chainId)}/address/${address}`;
