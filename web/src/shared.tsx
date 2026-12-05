import type { ReactNode } from "react";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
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

/** A lamp and its two beams. */
export function Mark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 12 1 6.2v11.6ZM12 12l11-5.8v11.6Z" fill="var(--bone)" opacity="0.92" />
      <circle cx="12" cy="12" r="5.6" fill="var(--ink)" />
      <circle cx="12" cy="12" r="3.7" fill="var(--lamp)" />
    </svg>
  );
}

export function Arrow() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M3 8h10M9 4l4 4-4 4" />
    </svg>
  );
}

export function Top({ here, action }: { here: "home" | "console"; action?: ReactNode }) {
  return (
    <>
      <header className="wrap nav">
        <a className="brand" href={HOME}>
          <Mark />
          Valtrex
        </a>
        <nav aria-label="Main">
          {here === "home" ? (
            <>
              <a href="#gets">What a job gets</a>
              <a href="#loop">How a loop runs</a>
              <a href="#measured">Measured</a>
              <a href="#limits">Limits</a>
            </>
          ) : (
            <>
              <a href={HOME}>What Valtrex is</a>
              <a href={`${HOME}#measured`}>Measured</a>
              <a href="#try">Try it</a>
              <a href="#register">Register an upkeep</a>
            </>
          )}
          <a href={REPO} target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
        {action ??
          (here === "home" ? (
            <a className="pill solid sm" href={CONSOLE}>
              Open console
            </a>
          ) : (
            <a className="pill solid sm" href="#register">
              Register an upkeep
            </a>
          ))}
      </header>
      <RehearsalNotice />
    </>
  );
}

export function RehearsalNotice() {
  if (!isRehearsal) return null;
  return (
    <div className="notice">
      <div className="wrap">
        <b>{deployed ? "Rehearsal data" : "Not deployed"}</b>
        {deployed
          ? "Recorded on local forks of Base Sepolia and Reactive Lasna, through Reactive's deployed system contract and callback proxy. Explorer links resolve once the public testnet run replaces it."
          : "There is no deployment to show yet."}
      </div>
    </div>
  );
}

export function Footer() {
  return (
    <footer className="foot-wrap">
      <div className="wrap">
        <div className="foot-top">
          <a className="brand" href={HOME}>
            <Mark />
            Valtrex
          </a>
          <nav aria-label="Footer">
            <a href={CONSOLE}>Console</a>
            <a href={`${CONSOLE}#register`}>Register an upkeep</a>
            <a href={`${HOME}#loop`}>How a loop runs</a>
            <a href={EVIDENCE} target="_blank" rel="noreferrer">
              Every recorded loop
            </a>
            <a href={`${REPO}/tree/main/contracts/src`} target="_blank" rel="noreferrer">
              Contracts
            </a>
            <a href={REPO} target="_blank" rel="noreferrer">
              Source code
            </a>
          </nav>
        </div>
        <dl className="foot-addr">
          <div>
            <dt>Hub, on {LASNA_NAME}</dt>
            <dd>
              <Addr chainId={LASNA_ID} address={deployed?.hub?.address} full />
            </dd>
          </div>
          <div>
            <dt>Runner, on {chainName(DEST_CHAIN_ID)}</dt>
            <dd>
              <Addr chainId={DEST_CHAIN_ID} address={dest?.runner?.address} full />
            </dd>
          </div>
          <div>
            <dt>Chainlink ERC20BalanceMonitor, unmodified</dt>
            <dd>
              <Addr chainId={DEST_CHAIN_ID} address={dest?.monitor?.address} full />
            </dd>
          </div>
        </dl>
        <p className="fine">
          Built for the Reactive Omni Buildathon. Testnet software, not audited. Chainlink is a trademark of its owner; Valtrex is not affiliated with Chainlink and runs contracts published
          under the MIT licence in @chainlink/contracts.
        </p>
      </div>
    </footer>
  );
}
