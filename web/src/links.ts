// Chain names and explorer links. Kept free of the chain library so the landing page stays small.
import { DEST_CHAIN_ID } from "./data";

export const LASNA_ID = 5318007;
export const LASNA_NAME = "Reactive Lasna";
const EXPLORERS: Record<number, string> = { [LASNA_ID]: "https://lasna.reactscan.net", [DEST_CHAIN_ID]: "https://sepolia.basescan.org" };

export const chainName = (id: number) => (id === LASNA_ID ? "Reactive" : id === DEST_CHAIN_ID ? "Base Sepolia" : `chain ${id}`);
const explorer = (id: number) => EXPLORERS[id] ?? EXPLORERS[DEST_CHAIN_ID]!;
export const txUrl = (chainId: number, hash: string) => `${explorer(chainId)}/tx/${hash}`;
export const addressUrl = (chainId: number, address: string) => `${explorer(chainId)}/address/${address}`;
