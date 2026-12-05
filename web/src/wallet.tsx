// The connect-wallet pop-up. Wallets announce themselves to the page (EIP-6963); MetaMask is listed first
// and any others beneath it. The wallet the visitor picks is the one every transaction on the page uses.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Address } from "viem";
import { errorText, pickProvider, type Eip1193 } from "./chain";
import { toast } from "./toast";

type Info = { uuid: string; name: string; icon?: string; rdns: string };
type Option = { info: Info; provider: Eip1193 };
type State = { found: Option[]; address: Address | null; wallet: Info | null; open: boolean; asking: string | null; error: string | null };

const REMEMBER = "valtrex.wallet";
const METAMASK = /^io\.metamask(\.|$)/;
const GET_METAMASK = "https://metamask.io/download/";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

let state: State = { found: [], address: null, wallet: null, open: false, asking: null, error: null };
let current: Option | null = null;
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const read = () => state;

const remembered = () => {
  try {
    return localStorage.getItem(REMEMBER);
  } catch {
    return null;
  }
};
const remember = (rdns: string | null) => {
  try {
    if (rdns) localStorage.setItem(REMEMBER, rdns);
    else localStorage.removeItem(REMEMBER);
  } catch {
    /* private browsing: the connection simply is not remembered */
  }
};

/** A wallet that does not announce itself and only sets window.ethereum. */
function oldStyle(): Option | null {
  const eth = (window as unknown as { ethereum?: Eip1193 & Record<string, unknown> }).ethereum;
  if (!eth?.request) return null;
  const name = eth.isRabby ? "Rabby Wallet" : eth.isBraveWallet ? "Brave Wallet" : eth.isCoinbaseWallet ? "Coinbase Wallet" : eth.isMetaMask ? "MetaMask" : "Browser wallet";
  return { info: { uuid: "window.ethereum", name, rdns: name === "MetaMask" ? "io.metamask" : "window.ethereum" }, provider: eth };
}

/** The wallets to offer: MetaMask first, the rest in the order they announced themselves. */
function options(found: Option[]): Option[] {
  const old = oldStyle();
  const list = found.length ? found : old ? [old] : [];
  return [...list].sort((a, b) => Number(METAMASK.test(b.info.rdns)) - Number(METAMASK.test(a.info.rdns)));
}

const heard = new WeakSet<Eip1193>();
function adopt(option: Option, address: Address) {
  current = option;
  pickProvider(option.provider);
  if (!heard.has(option.provider)) {
    heard.add(option.provider);
    // The visitor switched account, or locked or disconnected the wallet, from inside the wallet.
    option.provider.on?.("accountsChanged", (accounts) => {
      if (current !== option) return;
      const next = ((accounts as Address[] | undefined)?.[0] ?? null) as Address | null;
      if (!next) {
        forget();
        toast.ok("Wallet disconnected", `${option.info.name} is no longer connected to this page.`);
      } else if (next.toLowerCase() !== state.address?.toLowerCase()) {
        set({ address: next });
        toast.ok("Account changed", `Now using ${short(next)}.`);
      }
    });
  }
  remember(option.info.rdns);
  set({ address, wallet: option.info });
}

function forget() {
  current = null;
  pickProvider(undefined);
  remember(null);
  set({ address: null, wallet: null });
}

async function choose(option: Option) {
  if (state.asking) return;
  set({ asking: option.info.rdns, error: null });
  try {
    const [address] = (await option.provider.request({ method: "eth_requestAccounts" })) as Address[];
    if (!address) throw new Error(`${option.info.name} did not share an account. Unlock it and try again.`);
    adopt(option, address);
    set({ open: false, asking: null });
    toast.ok("Wallet connected", `${short(address)} with ${option.info.name}.`);
  } catch (e) {
    const refused = (e as { code?: number })?.code === 4001 || /reject|denied/i.test(String((e as Error)?.message ?? ""));
    set({ asking: null, error: refused ? `You closed ${option.info.name}'s request without approving it. Pick a wallet to try again.` : errorText(e) });
  }
}

function disconnect() {
  const was = current;
  forget();
  set({ open: false });
  // Where the wallet supports it, have it forget this site too; otherwise a reload would reconnect by itself.
  if (was) void Promise.resolve().then(() => was.provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] })).catch(() => undefined);
  toast.ok("Wallet disconnected");
}

/** If the visitor connected on an earlier visit and the wallet still allows it, pick up where they left off, without a prompt. */
let restoring = false;
async function restore() {
  const wanted = remembered();
  if (!wanted || state.address || restoring) return;
  const option = options(state.found).find((o) => o.info.rdns === wanted);
  if (!option) return;
  restoring = true;
  try {
    const [address] = (await option.provider.request({ method: "eth_accounts" })) as Address[];
    if (address && !state.address && remembered() === wanted) adopt(option, address);
  } catch {
    /* the wallet would not say: stay disconnected */
  } finally {
    restoring = false;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("eip6963:announceProvider", (event) => {
    const detail = (event as CustomEvent<Option | undefined>).detail;
    if (!detail?.info?.rdns || !detail.info.name || typeof detail.provider?.request !== "function") return;
    if (state.found.some((o) => o.info.rdns === detail.info.rdns)) return;
    set({ found: [...state.found, { info: { ...detail.info }, provider: detail.provider }] });
    void restore();
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  void restore();
}

export const openWallet = () => set({ open: true, error: null });

export function useWallet() {
  const s = useSyncExternalStore(subscribe, read);
  return { address: s.address, wallet: s.wallet, open: openWallet };
}

// ---------------------------------------------------------------- pop-up
/** A pop-up over the page. Escape, the close button and a click outside all close it. */
export function Modal({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} className="modal" aria-labelledby={id} onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}>
      <div className="modal-box">
        <header className="modal-head">
          <h2 id={id}>{title}</h2>
          <button type="button" className="modal-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {open && children}
      </div>
    </dialog>
  );
}

function Icon({ info }: { info: Pick<Info, "name" | "icon"> }) {
  // A wallet supplies its own icon. Only an inline image is shown, so that nothing is fetched on its say-so.
  return info.icon?.startsWith("data:image/") ? <img className="wallet-icon" src={info.icon} alt="" /> : <i className="wallet-icon" data-letter={info.name.slice(0, 1)} aria-hidden="true" />;
}

export function WalletModal() {
  const s = useSyncExternalStore(subscribe, read);
  const [switching, setSwitching] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!s.open) {
      setSwitching(false);
      setCopied(false);
    }
  }, [s.open]);

  const list = options(s.found);
  const hasMetaMask = list.some((o) => METAMASK.test(o.info.rdns));
  const account = s.address && s.wallet && !switching;
  const close = () => set({ open: false, asking: null, error: null });
  const copy = () =>
    void navigator.clipboard
      ?.writeText(s.address!)
      .then(() => setCopied(true))
      .catch(() => undefined);

  return (
    <Modal open={s.open} onClose={close} title={account ? "Your wallet" : "Connect a wallet"}>
      {account ? (
        <>
          <div className="wallet-option current">
            <Icon info={s.wallet!} />
            <span className="wallet-name">{s.wallet!.name}</span>
            <span className="chip active">Connected</span>
          </div>
          <p className="wallet-address">{s.address}</p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={copy}>
              {copied ? "Copied" : "Copy address"}
            </button>
            <button type="button" className="btn" onClick={() => setSwitching(true)}>
              Use another wallet
            </button>
            <button type="button" className="btn danger" onClick={disconnect}>
              Disconnect
            </button>
          </div>
          <p className="fine">To use another account of the same wallet, switch it inside the wallet. This page follows.</p>
        </>
      ) : (
        <>
          <p className="modal-lede">{list.length ? "Pick the wallet to use on this page. It will ask you to approve the connection." : "No wallet was found in this browser."}</p>
          <ul className="wallet-list">
            {list.map((o) => (
              <li key={o.info.rdns}>
                <button type="button" className={`wallet-option${s.asking === o.info.rdns ? " asking" : ""}`} disabled={!!s.asking} onClick={() => void choose(o)}>
                  <Icon info={o.info} />
                  <span className="wallet-name">{o.info.name}</span>
                  <span className="wallet-state">{s.asking === o.info.rdns ? "Check your wallet…" : s.wallet?.rdns === o.info.rdns ? "Connected" : "Installed"}</span>
                </button>
              </li>
            ))}
            {!hasMetaMask && (
              <li>
                <a className="wallet-option absent" href={GET_METAMASK} target="_blank" rel="noreferrer">
                  <Icon info={{ name: "MetaMask" }} />
                  <span className="wallet-name">MetaMask</span>
                  <span className="wallet-state">Not installed. Get it</span>
                </a>
              </li>
            )}
          </ul>
          {list.length === 0 && <p className="message">Install MetaMask, then reload this page. On a phone, open this page in the browser inside your wallet app.</p>}
          {s.error && (
            <p className="message error" role="alert">
              {s.error}
            </p>
          )}
          <p className="fine">Testnets only. Connecting shares your address and nothing else. Every transaction still needs your approval in the wallet.</p>
        </>
      )}
    </Modal>
  );
}

/** The wallet button in the page's top bar: an invitation to connect, or the connected address. */
export function WalletButton() {
  const s = useSyncExternalStore(subscribe, read);
  return (
    <button type="button" className={`pill sm wallet-button${s.address ? " dark" : " solid"}`} onClick={openWallet} title={s.address ? `${s.address} with ${s.wallet?.name ?? "your wallet"}` : undefined}>
      {s.address ? (
        <>
          <i className="lamp-dot" aria-hidden="true" />
          {short(s.address)}
        </>
      ) : (
        "Connect wallet"
      )}
    </button>
  );
}
