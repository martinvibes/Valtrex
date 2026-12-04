// Every recorded loop as one line on a shared time axis: the event, the hub's reaction, the upkeep
// performed, the hub's settlement. Below them, the same events answered by a bot that polls.
import { bundle, DEST_CHAIN_ID } from "./data";
import { EVIDENCE, Tx } from "./shared";

const SHOWN = 8;
const SHOWN_BASELINE = 5;

type Row = { n: number; reaction: number; performed: number; settled: number; tx: string };

// Reactive's clock and the destination chain's differ by a second or so, so a step on Reactive is
// drawn no earlier than the step before it. The headline number never crosses chains.
const rows: Row[] = (bundle.loops?.loops ?? [])
  .filter((l) => l.result === "performed" && l.trace?.callback && l.trace.settled && l.trace.attempts[0])
  .slice(-SHOWN)
  .map((l) => {
    const t0 = l.origin.timestamp;
    const reaction = Math.max(0, l.trace!.attempts[0]!.timestamp - t0);
    const performed = Math.max(reaction, l.trace!.callback!.timestamp - t0);
    return { n: l.n, reaction, performed, settled: Math.max(performed, l.trace!.settled!.timestamp - t0), tx: l.trace!.callback!.txHash };
  });

const slow = (bundle.baseline?.loops ?? [])
  .filter((l) => l.performed)
  .slice(-SHOWN_BASELINE)
  .map((l) => ({ n: l.n, performed: l.performed!.timestamp - l.origin.timestamp, tx: l.performed!.txHash }));

export function Ledger() {
  const furthest = Math.max(4, ...rows.map((r) => r.settled), ...slow.map((r) => r.performed));
  const step = furthest > 24 ? 10 : furthest > 10 ? 5 : 2;
  const span = Math.ceil(furthest / step) * step;
  const at = (s: number) => `${(s / span) * 100}%`;
  const ticks = Array.from({ length: span / step + 1 }, (_, i) => i * step);
  const period = bundle.baseline?.periodSec;

  return (
    <div className="card ledger">
      <div className="ledger-head">
        <p className="eyebrow">
          Each line is one loop <b>&gt;</b>
        </p>
        <p className="ledger-key">
          <span>
            <i className="hollow" />
            event
          </span>
          <span>
            <i />
            hub reacts
          </span>
          <span>
            <i className="lamp" />
            upkeep performed
          </span>
        </p>
      </div>

      <div className="ledger-rows">
        {rows.map((r, i) => (
          <div className="lrow" key={r.n}>
            <span className="n">{String(r.n).padStart(2, "0")}</span>
            <div className="track">
              <span className="span" style={{ left: 0, width: at(r.performed), animationDelay: `${i * 45}ms` }} />
              <i className="hollow" style={{ left: 0 }} />
              <i style={{ left: at(r.reaction) }} />
              <i className="lamp" style={{ left: at(r.performed) }} />
            </div>
            <span className="secs">{r.performed} s</span>
            <span className="where">
              <Tx chainId={DEST_CHAIN_ID} hash={r.tx} />
            </span>
          </div>
        ))}
      </div>

      {slow.length > 0 && (
        <>
          <p className="ledger-group">The same upkeep, kept by a bot polling every {period} s</p>
          <div className="ledger-rows" style={{ marginTop: 10 }}>
            {slow.map((r, i) => (
              <div className="lrow" key={r.n}>
                <span className="n">{String(r.n).padStart(2, "0")}</span>
                <div className="track">
                  <span className="span slow" style={{ left: 0, width: at(r.performed), animationDelay: `${(rows.length + i) * 45}ms` }} />
                  <i className="hollow" style={{ left: 0 }} />
                  <i className="end" style={{ left: at(r.performed) }} />
                </div>
                <span className="secs">{r.performed} s</span>
                <span className="where">
                  <Tx chainId={DEST_CHAIN_ID} hash={r.tx} />
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="axis" aria-hidden="true">
        <span />
        <div className="ticks">
          {ticks.map((s) => (
            <span key={s} style={{ left: at(s) }}>
              {s === 0 ? "event" : `${s} s`}
            </span>
          ))}
        </div>
        <span />
        <span className="where" />
      </div>

      <p className="fine">
        {rows.length < (bundle.summary?.loops.performed ?? 0) ? `The ${rows.length} most recent of ${bundle.summary!.loops.performed} loops. ` : ""}
        <a className="link" href={EVIDENCE} target="_blank" rel="noreferrer">
          Every loop, with all four transaction hashes
        </a>{" "}
        is in the repository, with the script that recorded them.
      </p>
    </div>
  );
}
