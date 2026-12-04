import { useMemo, useState } from "react";
import { chainName, LASNA_ID, txUrl } from "./links";
import { bundle, DEST_CHAIN_ID, type Hex } from "./data";

// A dispatcher's train graph of real loops. Time runs left to right from the moment of the event;
// each line is one event being handled, and where it crosses a lane is a transaction on that chain.

type Run = {
  kind: "valtrex" | "keeper";
  n: number;
  /** [seconds after the event, lane] */
  points: [number, number][];
  performedAt: number;
  links: { label: string; chainId: number; hash: Hex }[];
};

const LANE = { reactive: 0, chain: 1, keeper: 2 } as const;

function runs(): Run[] {
  const out: Run[] = [];
  for (const l of bundle.loops?.loops ?? []) {
    const t = l.trace;
    if (l.result !== "performed" || !t?.callback || !t.settled || !t.attempts[0]) continue;
    // Positions are block timestamps. The two chains keep separate clocks with one-block resolution,
    // so the Reactive points are held between the origin-chain points they must lie between.
    const performed = t.callback.timestamp - l.origin.timestamp;
    const reacted = Math.min(Math.max(t.attempts[0].timestamp - l.origin.timestamp, 0), performed);
    const settled = Math.max(t.settled.timestamp - l.origin.timestamp, performed);
    out.push({
      kind: "valtrex",
      n: l.n,
      points: [[0, LANE.chain], [reacted, LANE.reactive], [performed, LANE.chain], [settled, LANE.reactive]],
      performedAt: performed,
      links: [
        { label: "event", chainId: l.origin.chainId, hash: l.origin.txHash },
        { label: "hub reacts", chainId: LASNA_ID, hash: t.attempts[0].txHash },
        { label: "upkeep performed", chainId: l.origin.chainId, hash: t.callback.txHash },
        { label: "hub settles", chainId: LASNA_ID, hash: t.settled.txHash },
      ],
    });
  }
  for (const b of bundle.baseline?.loops ?? []) {
    if (!b.performed) continue;
    const performed = b.performed.timestamp - b.origin.timestamp;
    const noticed = Math.min(Math.max((b.noticedAfterMs ?? performed * 500) / 1000, 0), performed);
    out.push({
      kind: "keeper",
      n: b.n,
      points: [[0, LANE.chain], [noticed, LANE.keeper], [performed, LANE.chain]],
      performedAt: performed,
      links: [
        { label: "event", chainId: DEST_CHAIN_ID, hash: b.origin.txHash },
        { label: "keeper performs", chainId: DEST_CHAIN_ID, hash: b.performed.txHash },
      ],
    });
  }
  return out;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = (s.length - 1) / 2;
  return (s[Math.floor(m)]! + s[Math.ceil(m)]!) / 2;
};

export function TrainSheet() {
  const all = useMemo(runs, []);
  const [hot, setHot] = useState<Run | null>(null);
  const [pinned, setPinned] = useState<Run | null>(null);
  const shown = hot ?? pinned;

  const valtrex = all.filter((r) => r.kind === "valtrex");
  const keeper = all.filter((r) => r.kind === "keeper");
  if (valtrex.length === 0) return null;

  const W = 1200;
  const H = keeper.length ? 430 : 320;
  const left = 176;
  const right = 22;
  const laneY = keeper.length ? [84, 226, 368] : [84, 250, 0];
  const longest = Math.max(...all.flatMap((r) => r.points.map((p) => p[0])));
  const span = Math.max(12, Math.ceil((longest + 1) / 2) * 2);
  const x = (s: number) => left + (s / span) * (W - left - right);
  const path = (r: Run) => r.points.map(([s, lane], i) => `${i ? "L" : "M"}${x(s).toFixed(1)} ${laneY[lane]}`).join(" ");

  const medV = median(valtrex.map((r) => r.performedAt))!;
  const medK = median(keeper.map((r) => r.performedAt));
  // How many runs were performed at each instant, shown as a count beside the dot.
  const stacks = (rs: Run[]) => {
    const m = new Map<number, number>();
    for (const r of rs) m.set(r.performedAt, (m.get(r.performedAt) ?? 0) + 1);
    return [...m.entries()];
  };

  const lanes = [
    { name: "Reactive", sub: "the hub decides" },
    { name: chainName(DEST_CHAIN_ID), sub: "your upkeep lives here" },
    { name: "Polling keeper", sub: `a bot, every ${bundle.baseline?.periodSec ?? 15} s` },
  ].slice(0, keeper.length ? 3 : 2);

  return (
    <figure style={{ margin: 0 }}>
      <div className="sheet">
        <div className="sheet-scroll wrap">
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Train graph of ${valtrex.length} loops handled by Valtrex${keeper.length ? ` and ${keeper.length} handled by a polling keeper` : ""}. Time since the event runs left to right.`}>
            {/* time ruling */}
            {Array.from({ length: span + 1 }, (_, s) => (
              <g key={s}>
                <line x1={x(s)} x2={x(s)} y1={34} y2={H - 22} stroke={s % 5 === 0 ? "var(--rule-strong)" : "var(--rule)"} strokeWidth={s % 5 === 0 ? 1.4 : 1} />
                {(s % 2 === 0 || span <= 14) && (
                  <text className="tick" x={x(s)} y={24} textAnchor="middle">
                    {s === 0 ? "event" : `${s} s`}
                  </text>
                )}
              </g>
            ))}
            {/* lanes */}
            {lanes.map((lane, i) => (
              <g key={lane.name}>
                <line x1={0} x2={W} y1={laneY[i]} y2={laneY[i]} stroke="var(--ink)" strokeWidth={i === 1 ? 2 : 1.2} />
                <text className="lane-name" x={0} y={laneY[i]! - 12}>
                  {lane.name}
                </text>
                <text className="lane-sub" x={0} y={laneY[i]! + 20}>
                  {lane.sub}
                </text>
              </g>
            ))}

            {/* the runs */}
            {[...keeper, ...valtrex].map((r, i) => {
              const state = shown ? (shown === r ? " hot" : " dim") : "";
              return (
                <g key={`${r.kind}${r.n}`}>
                  <path className={`run ${r.kind} draw${state}`} d={path(r)} pathLength={1} style={{ animationDelay: `${0.25 + i * 0.035}s` }} />
                  <path
                    className="hit"
                    d={path(r)}
                    tabIndex={0}
                    role="button"
                    aria-label={`${r.kind === "valtrex" ? "Valtrex" : "Polling keeper"} loop ${r.n}: performed ${r.performedAt} seconds after the event`}
                    onMouseEnter={() => setHot(r)}
                    onMouseLeave={() => setHot(null)}
                    onFocus={() => setHot(r)}
                    onBlur={() => setHot(null)}
                    onClick={() => setPinned(pinned === r ? null : r)}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setPinned(pinned === r ? null : r)}
                  />
                </g>
              );
            })}

            {/* where upkeeps were performed, with counts */}
            {stacks(valtrex).map(([s, count]) => (
              <g key={`v${s}`}>
                <circle cx={x(s)} cy={laneY[1]! - 6} r={5.5} fill="var(--red)" stroke="var(--paper)" strokeWidth={1.5} />
                <text className="note halo" x={x(s) + 10} y={laneY[1]! - 14} style={{ fill: "var(--red-ink)" }}>
                  {count} performed
                </text>
              </g>
            ))}
            {stacks(keeper).map(([s, count]) => (
              <g key={`k${s}`}>
                <circle cx={x(s)} cy={laneY[1]! + 6} r={5.5} fill="var(--blue)" stroke="var(--paper)" strokeWidth={1.5} />
                <text className="note halo" x={x(s) + 10} y={laneY[1]! + 24} style={{ fill: "var(--blue)" }}>
                  {count}
                </text>
              </g>
            ))}
            <circle cx={x(0)} cy={laneY[1]} r={6.5} fill="var(--ink)" />
          </svg>
        </div>
      </div>

      <div className="wrap">
        <div className="readout" aria-live="polite">
          {shown ? (
            <>
              <div>
                <span className="k">{shown.kind === "valtrex" ? "Valtrex" : "Polling keeper"}, loop {shown.n}</span>
                performed {shown.performedAt} s after the event
              </div>
              {shown.links.map((l) => (
                <div key={l.label}>
                  <span className="k">
                    {l.label}, {chainName(l.chainId)}
                  </span>
                  <a className="hash" href={txUrl(l.chainId, l.hash)} target="_blank" rel="noreferrer">
                    {l.hash.slice(0, 14)}…{l.hash.slice(-6)}
                  </a>
                </div>
              ))}
            </>
          ) : (
            <>
              <div>
                <span className="k">
                  <i className="key" />
                  Valtrex, {valtrex.length} loops
                </span>
                upkeep performed {medV} s after the event (median)
              </div>
              {medK !== null && (
                <div>
                  <span className="k">
                    <i className="key blue" />
                    Keeper polling every {bundle.baseline!.periodSec} s, {keeper.length} loops
                  </span>
                  upkeep performed {medK} s after the event (median)
                </div>
              )}
              <div>
                <span className="k">Each line is real</span>
                Point at one, or tab to it, to see its transactions.
              </div>
            </>
          )}
        </div>
        <p className="caption">
          Drawn the way a dispatcher draws trains: time runs left to right, and every place a line touches a lane is a transaction on that chain. Positions are block timestamps, so their
          resolution is one block.
        </p>
      </div>
    </figure>
  );
}
