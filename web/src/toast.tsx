// Pop-up notices in the corner of the console: what a click is waiting for, that it worked, or why it did not.
import { useSyncExternalStore } from "react";
import { Tx } from "./shared";

type Link = { chainId: number; hash: string };
export type Notice = { id: number; kind: "pending" | "ok" | "error"; title: string; text?: string; tx?: Link };

let notices: Notice[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function publish(next: Notice[]) {
  notices = next;
  for (const l of listeners) l();
}

function dismiss(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  publish(notices.filter((n) => n.id !== id));
}

function put(notice: Notice) {
  clearTimeout(timers.get(notice.id));
  publish(notices.some((n) => n.id === notice.id) ? notices.map((n) => (n.id === notice.id ? notice : n)) : [...notices, notice].slice(-3));
  // A success goes away by itself. An error stays long enough to be read, and something pending stays until it ends.
  if (notice.kind !== "pending") timers.set(notice.id, setTimeout(() => dismiss(notice.id), notice.kind === "ok" ? 7_000 : 16_000));
}

export const toast = {
  ok(title: string, text?: string, tx?: Link) {
    put({ id: nextId++, kind: "ok", title, text, tx });
  },
  error(title: string, text?: string) {
    put({ id: nextId++, kind: "error", title, text });
  },
  /** One notice that follows a transaction from the wallet prompt to its result. */
  pending(title: string, text = "Confirm it in your wallet.") {
    const id = nextId++;
    put({ id, kind: "pending", title, text });
    return {
      /** The wallet has sent it; now it is being mined. */
      sent: (tx: Link, text = "Sent. Waiting for it to be confirmed.") => put({ id, kind: "pending", title, text, tx }),
      ok: (doneTitle: string, text?: string, tx?: Link) => put({ id, kind: "ok", title: doneTitle, text, tx }),
      fail: (failTitle: string, text?: string) => put({ id, kind: "error", title: failTitle, text }),
    };
  },
};

export function Toasts() {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => notices,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((n) => (
        <div key={n.id} className={`toast ${n.kind}`}>
          <i className="toast-mark" aria-hidden="true">
            {n.kind === "ok" ? "✓" : n.kind === "error" ? "!" : ""}
          </i>
          <div className="toast-body">
            <strong>{n.title}</strong>
            {n.text && <span>{n.text}</span>}
            {n.tx && (
              <span>
                Transaction <Tx chainId={n.tx.chainId} hash={n.tx.hash} />
              </span>
            )}
          </div>
          <button type="button" className="toast-x" onClick={() => dismiss(n.id)} aria-label="Dismiss">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
