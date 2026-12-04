import type { ReactNode } from "react";
import { addressUrl, chainName, LASNA_ID, LASNA_NAME, txUrl } from "./links";
import { bundle, deployed, dest, DEST_CHAIN_ID, isRehearsal } from "./data";

export const REPO = "https://github.com/martinvibes/Valtrex";
export const EVIDENCE = `${REPO}/blob/main/evidence/${bundle.name}/LOOPS.md`;
export const CHAINLINK_GUIDE = "https://docs.chain.link/cre/reference/cla-migration-ts";
const base = import.meta.env.BASE_URL;
export const HOME = base;
export const CONSOLE = `${base}console/`;

const short = (s: string, head = 8, tail = 6) => `${s.slice(0, head)}…${s.slice(-tail)}`;

/** A transaction link. In running text pass `inline`, so that a missing hash leaves no stray dash. */
export function Tx({ chainId, hash, children, inline }: { chainId: number; hash?: string | null; children?: ReactNode; inline?: boolean }) {
  if (!hash) return inline ? null : <span className="fine">–</span>;
  return (
    <a className="hash" href={txUrl(chainId, hash)} target="_blank" rel="noreferrer" title={`${hash} on ${chainName(chainId)}`}>
      {children ?? short(hash)}
    </a>
  );
}

export function Addr({ chainId, address, full }: { chainId: number; address?: string | null; full?: boolean }) {
  if (!address) return <span className="fine">–</span>;
  return (
    <a className="hash" href={addressUrl(chainId, address)} target="_blank" rel="noreferrer" title={`${address} on ${chainName(chainId)}`}>
      {full ? address : short(address)}
    </a>
  );
}

function Mark() {
  return (
    <svg viewBox="0 0 30 22" aria-hidden="true">
      <path d="M1 3h28M1 19h28" stroke="var(--ink)" strokeWidth="1.6" />
      <path d="M3 3l7 16 6-16 6 16" fill="none" stroke="var(--red)" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function Top({ here }: { here: "home" | "console" }) {
  return (
    <header className="wrap top">
      <a className="wordmark" href={HOME}>
        <Mark />
        Valtrex
      </a>
      <nav aria-label="Main">
        {here === "home" ? (
          <>
            <a className="optional" href="#loop">How a loop travels</a>
            <a className="optional" href="#measured">Measurements</a>
            <a className="optional" href="#limits">Limits</a>
          </>
        ) : (
          <a className="optional" href={HOME}>What Valtrex is</a>
        )}
        <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        {here === "home" && (
          <a className="button small" href={CONSOLE}>
            Open the console
          </a>
        )}
      </nav>
    </header>
  );
}

export function RehearsalNotice() {
  if (!isRehearsal) return null;
  return (
    <p className="notice">
      {deployed
        ? "What you see here was recorded in a rehearsal on local forks of Base Sepolia and Reactive Lasna, against Reactive's deployed system contract and callback proxy. Explorer links will not resolve until the public testnet run replaces it."
        : "Valtrex is not deployed yet, so there is nothing live to show."}
    </p>
  );
}

export function Footer() {
  return (
    <footer>
      <div className="wrap cols">
        <dl>
          <dt>Hub, on {LASNA_NAME}</dt>
          <dd><Addr chainId={LASNA_ID} address={deployed?.hub?.address} full /></dd>
          <dt>Runner, on {chainName(DEST_CHAIN_ID)}</dt>
          <dd><Addr chainId={DEST_CHAIN_ID} address={dest?.runner?.address} full /></dd>
        </dl>
        <dl>
          <dt>Chainlink ERC20BalanceMonitor, unmodified</dt>
          <dd><Addr chainId={DEST_CHAIN_ID} address={dest?.monitor?.address} full /></dd>
          <dt>Source, tests and every recorded loop</dt>
          <dd><a href={REPO} target="_blank" rel="noreferrer">github.com/martinvibes/Valtrex</a></dd>
        </dl>
        <p className="fine">
          Built for the Reactive Omni Buildathon. Testnet software, not audited. Chainlink is a trademark of its owner; Valtrex is not affiliated with Chainlink and runs contracts published
          under the MIT licence in <code>@chainlink/contracts</code>.
        </p>
      </div>
    </footer>
  );
}
