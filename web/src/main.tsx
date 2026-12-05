import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { chainName, LASNA_ID, txUrl } from "./links";
import { bundle, dest, DEST_CHAIN_ID } from "./data";
import { again, coins, Dither, gauge, key, lighthouse } from "./Dither";
import { Ledger } from "./Ledger";
import { Arrow, CHAINLINK_GUIDE, CONSOLE, EVIDENCE, Footer, REPO, Top, Tx } from "./shared";
import "./styles.css";

const summary = bundle.summary;
const latency = summary?.latency;
const baseline = summary?.baseline;
const cost = summary?.cost;
const destName = chainName(DEST_CHAIN_ID);
const plain = (x: number) => (x < 1e-6 ? x.toFixed(12).replace(/0+$/, "") : String(x));
const brief = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "0x…");

// The most recent loop that ran end to end: the worked example the page walks through.
const example = [...(bundle.loops?.loops ?? [])].reverse().find((l) => l.result === "performed" && l.trace?.callback && l.trace.settled);
const scenario = (name: string) => bundle.scenarios?.find((s) => s.name === name);
const callbackOf = (name: string) => scenario(name)?.txs.find((t) => t.label.includes("callback"));
const cross = scenario("Event on another chain");
const crossOrigin = cross?.txs.find((t) => t.label === "origin event");
const crossCallback = cross?.txs.find((t) => t.label.includes("callback"));
const burstCallbacks = scenario("Burst of events")?.txs.filter((t) => t.label.includes("callback")) ?? [];

// ------------------------------------------------------------------- hero
const median = latency?.eventToPerformedSec.median;
const SCRIPT: [kind: "in" | "out" | "note", text: string][] = [
  ["in", `hub.registerJob({ target: ${brief(dest?.monitor?.address)},`],
  ["in", "    triggers: [Transfer(address,address,uint256)] })"],
  ["out", "JobRegistered(jobId: 1)"],
  ["note", median !== undefined ? `// a watched transfer, then ${median} s later:` : "// a watched transfer, then:"],
  ["out", "UpkeepExecuted(jobId: 1, performed)"],
];
const SCRIPT_LENGTH = SCRIPT.reduce((n, [, text]) => n + text.length, 0);

/** The registration call and what comes back, typed out once. */
function Typed() {
  const [shown, setShown] = useState(() => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? SCRIPT_LENGTH : 0));
  useEffect(() => {
    if (shown >= SCRIPT_LENGTH) return;
    const timer = setTimeout(() => setShown((n) => n + 2), shown === 0 ? 700 : 22);
    return () => clearTimeout(timer);
  }, [shown]);
  let left = shown;
  return (
    <pre className="typed" aria-hidden="true">
      {SCRIPT.map(([kind, text], i) => {
        const take = Math.max(0, Math.min(text.length, left));
        left -= text.length;
        if (take === 0 && i > 0) return null;
        const lead = kind === "note" ? "  " : i === 1 ? "  " : kind === "in" ? "> " : "< ";
        return (
          <span key={i}>
            <span className={kind === "in" ? "in" : kind === "note" ? "note" : ""}>{lead}</span>
            <span className={kind === "note" ? "note" : ""}>{text.slice(0, take)}</span>
            {take < text.length || i === SCRIPT.length - 1 ? <span className="cursor" /> : "\n"}
          </span>
        );
      })}
    </pre>
  );
}

function Ticker() {
  const items: [string, string][] = [
    ["Check", "stays on-chain"],
    ["Upkeeps", "Chainlink's own, unmodified"],
    ["Network", `Reactive Lasna + ${destName}`],
    ...(median !== undefined ? ([["Event to performed", `${median} s median`]] as [string, string][]) : []),
    ["Lost callback", "sent again, five tries"],
    ["Idle cost", "nothing"],
    ["Flow", "event · react · check · perform · settle"],
  ];
  return (
    <div className="ticker">
      <div className="ticker-run">
        {[0, 1].map((copy) =>
          items.map(([label, value]) => (
            <span key={`${copy}${label}`} aria-hidden={copy === 1}>
              {label} <b>{value}</b>
            </span>
          )),
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ cross-chain
function Route() {
  const origins: [name: string, y: number][] = [
    ["Ethereum Sepolia", 138],
    ["Unichain Sepolia", 208],
    ["Reactive Lasna", 278],
  ];
  return (
    <div className="route">
      <svg viewBox="0 0 500 400" role="img" aria-label="The hub on Reactive hears events on Ethereum Sepolia, Unichain Sepolia, Reactive Lasna and Base Sepolia, and calls the upkeep on Base Sepolia.">
        <path className="wire" d="M44 72V278M44 138H112M44 208H112M44 278H112" />
        <path className="wire hot" d="M44 278V348H112" />
        <rect className="node" x="26" y="20" width="36" height="36" />
        <rect className="core" x="35" y="29" width="18" height="18" />
        <text x="80" y="35">ValtrexHub</text>
        <text className="sub" x="80" y="52">
          On Reactive, hears every chain below
        </text>
        {origins.map(([name, y]) => (
          <g key={name}>
            <rect className="node" x="116" y={y - 13} width="26" height="26" />
            <rect className="cell" x="124" y={y - 5} width="10" height="10" />
            <text x="158" y={y - 1}>{name}</text>
            <text className="sub" x="158" y={y + 15}>
              An event here can wake the job
            </text>
          </g>
        ))}
        <rect className="node" x="116" y="335" width="26" height="26" style={{ stroke: "var(--lamp)" }} />
        <rect className="core" x="124" y="343" width="10" height="10" />
        <text x="158" y="347">{destName}</text>
        <text className="sub" x="158" y="363">
          An event here, and your upkeep runs here
        </text>
      </svg>
    </div>
  );
}

// ------------------------------------------------------------------- loop
function Stepper() {
  const [at, setAt] = useState(0);
  const t0 = example?.origin.timestamp;
  const after = (stamp?: number, floor = 0) => (t0 === undefined || stamp === undefined ? null : Math.max(floor, stamp - t0));
  const reacted = after(example?.trace?.attempts[0]?.timestamp);
  const performed = after(example?.trace?.callback?.timestamp, reacted ?? 0);
  const settled = after(example?.trace?.settled?.timestamp, performed ?? 0);
  const when = (s: number | null) => (s === null ? "–" : s === 0 ? "the same second" : `${s} s after the event`);
  const steps = [
    {
      name: "Event",
      say: "Something your upkeep cares about happens. Here, a WETH transfer leaves a watched wallet below the minimum that Chainlink's balance monitor guards.",
      chain: DEST_CHAIN_ID,
      hash: example?.origin.txHash,
      third: ["When", "the event"],
    },
    {
      name: "Reaction",
      say: "Nothing was polling for it. Reactive hands the log to the hub, which finds the jobs watching that event and asks for one callback.",
      chain: LASNA_ID,
      hash: example?.trace?.attempts[0]?.txHash,
      third: ["When", when(reacted)],
    },
    {
      name: "Check",
      say: "The runner calls your checkUpkeep inside a call that is always rolled back, so a check can never change state. It reads the answer out of the revert.",
      chain: DEST_CHAIN_ID,
      hash: example?.trace?.callback?.txHash,
      third: ["Answer", "upkeep needed"],
    },
    {
      name: "Perform",
      say: "The answer was yes, so in the same transaction it calls performUpkeep through a forwarder that belongs to this job alone.",
      chain: DEST_CHAIN_ID,
      hash: example?.trace?.callback?.txHash,
      third: ["When", when(performed)],
    },
    {
      name: "Settled",
      say: "The acknowledgement returns to the hub. It records the outcome, bills the job for the gas used and stops its timer. With no acknowledgement, it would have sent the callback again.",
      chain: LASNA_ID,
      hash: example?.trace?.settled?.txHash,
      third: ["When", when(settled)],
    },
  ];
  const step = steps[at]!;
  return (
    <>
      <div className="steps" role="tablist" aria-label="The five steps of one loop">
        {steps.map((s, i) => (
          <button
            key={s.name}
            className="step"
            role="tab"
            id={`step-${i}`}
            aria-selected={i === at}
            aria-controls="step-panel"
            tabIndex={i === at ? 0 : -1}
            onClick={() => setAt(i)}
            onMouseEnter={() => setAt(i)}
            onKeyDown={(e) => {
              const next = e.key === "ArrowRight" ? (i + 1) % steps.length : e.key === "ArrowLeft" ? (i + steps.length - 1) % steps.length : -1;
              if (next < 0) return;
              setAt(next);
              document.getElementById(`step-${next}`)?.focus();
            }}
          >
            <i />
            {s.name}
          </button>
        ))}
      </div>
      <div className="card step-detail" role="tabpanel" id="step-panel" aria-labelledby={`step-${at}`}>
        <div>
          <p className="head">
            <span className="n">{String(at + 1).padStart(2, "0")}</span>
            {step.name}
          </p>
          <p className="say">
            <b>&gt;</b>
            {step.say}
          </p>
        </div>
        <dl className="kv">
          <dt>Chain</dt>
          <dd>{chainName(step.chain)}</dd>
        </dl>
        <dl className="kv">
          <dt>Transaction</dt>
          <dd>{step.hash ? <Tx chainId={step.chain} hash={step.hash} /> : "not recorded yet"}</dd>
        </dl>
        <dl className="kv">
          <dt>{step.third[0]}</dt>
          <dd>{step.third[1]}</dd>
        </dl>
      </div>
    </>
  );
}

// ------------------------------------------------------------------- page
function Landing() {
  return (
    <div className="page">
      <Top here="home" />

      <main>
        <section className="hero">
          <div className="hero-field" aria-hidden="true" />
          <div className="wrap hero-grid">
            <div className="hero-art">
              <Dither scene={lighthouse} vw={150} vh={150} pitch={4} fps={14} stars stillAt={0.4} label="A lighthouse drawn in dots, its lamp lit and its beam turning." />
              <Typed />
            </div>
            <div className="hero-copy">
              <p className="eyebrow">
                Chainlink Automation upkeeps, run by Reactive <b>&gt;</b>
              </p>
              <h1>
                Same upkeep.
                <br />
                No keeper bot.
                <br />
                Reactive runs it.
              </h1>
              <p className="lede">
                Chainlink retired Automation in 2026, and its{" "}
                <a className="link" href={CHAINLINK_GUIDE} target="_blank" rel="noreferrer">
                  migration guide
                </a>{" "}
                moves your check off-chain. Valtrex runs the <code>checkUpkeep</code> contract you already deployed, unmodified, with the check still on-chain.
              </p>
              <div className="actions">
                <a className="pill solid" href={`${CONSOLE}#try`}>
                  Try it yourself
                </a>
                <a className="pill dark" href="#measured">
                  See what was measured
                </a>
              </div>
              <p className="aside">
                New here?{" "}
                <a className="link" href="#loop">
                  How one loop runs
                </a>
                , in five steps.
              </p>
            </div>
          </div>
          <Ticker />
        </section>

        <section className="wrap block" id="gets">
          <h2>What every job gets.</h2>
          <div className="cards two">
            <article className="card art">
              <div className="words">
                <h3>A check before the perform</h3>
                <p className="mono">
                  A bare Reactive callback is a single call. The runner calls your checkUpkeep first, inside a call that always reverts, and performs only if the answer is yes.
                </p>
                <p className="tag">
                  <b>&gt;</b>checkUpkeep · performUpkeep
                </p>
              </div>
              <Dither scene={gauge} vw={80} vh={72} pitch={3} label="A gauge with its needle past the mark." />
            </article>
            <article className="card art">
              <div className="words">
                <h3>A caller it can trust</h3>
                <p className="mono">
                  Every callback on a chain arrives from one shared proxy. Each job gets a forwarder of its own, so an upkeep that trusted Chainlink's forwarder trusts this one
                  instead.
                </p>
                <p className="tag">
                  <b>&gt;</b>One job · one forwarder
                </p>
              </div>
              <Dither scene={key} vw={80} vh={72} pitch={3} label="A key." />
            </article>
            <article className="card art">
              <div className="words">
                <h3>An answer, or another try</h3>
                <p className="mono">
                  Reactive does not retry a callback. The runner acknowledges each one and the hub re-sends what goes unanswered, five tries at most. A repeat can only run once.
                </p>
                <p className="tag">
                  <b>&gt;</b>Acknowledge · retry · at most once
                </p>
              </div>
              <Dither scene={again} vw={80} vh={72} pitch={3} label="An arrow circling back on itself." />
            </article>
            <article className="card art">
              <div className="words">
                <h3>A balance of its own</h3>
                <p className="mono">
                  A job prepays in REACT. The hub meters the gas each reaction used on its behalf, bills that job, and switches it off at a floor. One job cannot spend another's.
                </p>
                <p className="tag">
                  <b>&gt;</b>Prepaid · metered
                </p>
              </div>
              <Dither scene={coins} vw={80} vh={72} pitch={3} label="A short stack of coins." />
            </article>
          </div>
          <ul className="also">
            <li>
              <h3>A burst is one check, then one more</h3>
              <p className="mono">A job is a level to keep, not a queue. Events that arrive while a check is in flight collapse into a single follow-up.</p>
              {burstCallbacks.length > 0 && (
                <p className="proof">
                  Three events, {burstCallbacks.length} callbacks:{" "}
                  {burstCallbacks.map((t, i) => (
                    <span key={t.txHash}>
                      {i > 0 && ", "}
                      <Tx chainId={t.chainId} hash={t.txHash} />
                    </span>
                  ))}
                </p>
              )}
            </li>
            <li>
              <h3>Idle means idle</h3>
              <p className="mono">
                The hub listens to Reactive's timer only while a callback is unanswered or a job runs on a schedule. With nothing pending, nothing runs and nothing is charged.
              </p>
            </li>
            <li>
              <h3>Nothing is rewritten</h3>
              <p className="mono">
                The upkeeps run here are Chainlink's own, byte for byte from @chainlink/contracts 1.4.0. A script in the repository checks them against the published package.
              </p>
            </li>
          </ul>
        </section>

        <section className="wrap block" id="chains">
          <div className="card split">
            <div className="split-art">
              <Route />
            </div>
            <div className="split-copy">
              <h2>Wake it from any chain.</h2>
              <p className="mono">
                A job's trigger names its own chain. The event can be on Ethereum Sepolia, Unichain Sepolia or Reactive itself while the upkeep it wakes is on {destName}.
              </p>
              <p className="point">
                <b>&gt;</b>Chainlink's log triggers could only watch the chain the upkeep was on.
              </p>
              {crossOrigin && crossCallback && (
                <p className="point">
                  <b>&gt;</b>Recorded:{" "}
                  <a className="link" href={txUrl(crossOrigin.chainId, crossOrigin.txHash)} target="_blank" rel="noreferrer">
                    an event on {chainName(crossOrigin.chainId)}
                  </a>{" "}
                  woke{" "}
                  <a className="link" href={txUrl(crossCallback.chainId, crossCallback.txHash)} target="_blank" rel="noreferrer">
                    an upkeep on {chainName(crossCallback.chainId)}
                  </a>
                  .
                </p>
              )}
              <a className="btn" href={`${CONSOLE}#register`}>
                Register a cross-chain job
              </a>
            </div>
          </div>
        </section>

        <section className="wrap block" id="kinds">
          <p className="eyebrow">
            Four ways to run <b>&gt;</b>
          </p>
          <div className="cards four">
            <Kind
              title="On an event"
              lines={["An event you name is emitted.", "checkUpkeep decides whether to act.", "Run with Chainlink's ERC20BalanceMonitor."]}
              run={example?.trace?.callback ? { chainId: DEST_CHAIN_ID, txHash: example.trace.callback.txHash } : undefined}
            />
            <Kind title="On a timer" lines={["Every so many ticks of Reactive's cron.", "No event is involved.", "Run with Chainlink's UpkeepCounter."]} run={callbackOf("Timer job")} />
            <Kind
              title="Once per log"
              lines={["Exactly one run for each matching log.", "checkLog receives it in Chainlink's Log struct.", "Run with Chainlink's LogUpkeepCounter."]}
              run={callbackOf("Log-trigger job")}
            />
            <Kind title="On demand" lines={["The owner asks for a check now.", "One call to poke on the hub.", "The same check, perform and bill."]} run={callbackOf("Manual check")} />
          </div>
        </section>

        <section className="wrap block loop" id="loop">
          <h2 className="mono-title">How one loop runs</h2>
          <Stepper />
          <p className="after">
            <a className="btn" href={`${REPO}#how-one-loop-travels`} target="_blank" rel="noreferrer">
              Read the two contracts
            </a>
          </p>
        </section>

        <section className="wrap block" id="measured">
          <h2>Measured, loop by loop.</h2>
          {latency && summary ? (
            <>
              <div className="measured">
                <div className="card figures">
                  <p className="eyebrow">
                    From event to upkeep performed <b>&gt;</b>
                  </p>
                  <p className="big">
                    {latency.eventToPerformedSec.median}
                    <small>s median</small>
                  </p>
                  <p className="mono">
                    Timed from the block holding the event to the block in which the upkeep was performed. Both are on {destName}, so one clock measures it.
                    {summary.loops.retries === 0 ? " No loop needed a retry." : ` ${summary.loops.retries} attempt${summary.loops.retries === 1 ? " was" : "s were"} retried.`}
                  </p>
                  <dl>
                    <div>
                      <dt>Loops performed</dt>
                      <dd>
                        {summary.loops.performed} of {summary.loops.attempted}
                      </dd>
                    </div>
                    <div>
                      <dt>95th percentile</dt>
                      <dd>{latency.eventToPerformedSec.p95} s</dd>
                    </div>
                    <div>
                      <dt>Slowest</dt>
                      <dd>{latency.eventToPerformedSec.max} s</dd>
                    </div>
                    <div>
                      <dt>Hub round trip, median</dt>
                      <dd>{latency.hubRoundTripBlocks.median} Reactive blocks</dd>
                    </div>
                    {baseline && (
                      <div>
                        <dt>Bot polling every {baseline.periodSec} s, median</dt>
                        <dd>{baseline.eventToPerformedSec.median} s</dd>
                      </div>
                    )}
                  </dl>
                </div>
                <Ledger />
              </div>
              <div className="notes">
                {cost && (
                  <p className="fine">
                    One loop cost the job {plain(cost.jobChargedReact)} lREACT, of which the hub paid Reactive {plain(cost.hubSpentReact)} for its two reactions. The callback cost the
                    runner {plain(cost.callbackFeeEth)} ETH. Between events a job costs nothing.
                  </p>
                )}
                {baseline && (
                  <p className="fine">
                    The polling bot is not a model. A script called checkUpkeep on an identical monitor every {baseline.periodSec} s and sent performUpkeep when it returned true, while
                    the Valtrex job was paused.
                  </p>
                )}
                <p className="fine">
                  This is not a claim to beat Chainlink's own network, which checked every block. It is a comparison with the self-hosted bot most teams fall back on.
                </p>
              </div>
            </>
          ) : (
            <p className="empty">No loops have been recorded for this deployment yet.</p>
          )}
        </section>

        <section className="wrap block" id="limits">
          <h2>What it does not do.</h2>
          <ul className="limits">
            <li>
              <h3>Checks cost gas and see only chain state</h3>
              <p className="mono">
                Chainlink simulated checkUpkeep off-chain for free. Here it runs inside the callback each time the job is woken, so a check that needs off-chain data, such as a
                Data Streams lookup, is not supported.
              </p>
            </li>
            <li>
              <h3>It trusts what Reactive trusts</h3>
              <p className="mono">
                Reactive observes the event and posts the callback without waiting for the origin chain to finalise. A reorganised event can still cause a check, which runs again on
                the destination chain before anything is performed.
              </p>
            </li>
            <li>
              <h3>One event source holds a handful of jobs</h3>
              <p className="mono">
                Jobs watching the same contract and event are woken in one reaction, which has a gas ceiling. A source takes five ordinary jobs, or one log-trigger job and one other, and a place is taken whether or not the job's filter ever matches.
              </p>
            </li>
            <li>
              <h3>Large logs are tried once</h3>
              <p className="mono">A log-trigger job keeps a log for retries only when its data is 128 bytes or less. Bigger logs are delivered, but not re-sent if the callback is lost, and a log with more than 2 KB of data is not forwarded at all.</p>
            </li>
            <li>
              <h3>A timer job is never free</h3>
              <p className="mono">While a job runs on a schedule the hub stays subscribed to Reactive's timer, and every tick is a small charge to that job.</p>
            </li>
            <li>
              <h3>Testnet software, not audited</h3>
              <p className="mono">The hub has an owner, who can change retry and billing limits within fixed bounds, set what jobs pay for destination gas, and withdraw collected fees. The owner cannot withdraw a job's balance or replace a chain's runner once it is set.</p>
            </li>
          </ul>
        </section>

        <section className="wrap block" id="start">
          <h2>Read the proof. Run your own.</h2>
          <div className="cards two">
            <a className="paper" href={EVIDENCE} target="_blank" rel="noreferrer">
              <h3>Evidence</h3>
              <p className="mono">Every recorded loop with its four transactions: the event, the hub's reaction, the callback and the settlement. Follow any of them on the explorers.</p>
              <div className="go">
                <div>
                  <strong>Open the record</strong>
                  <small>Event · reaction · callback · settled</small>
                </div>
                <span className="arrow">
                  <Arrow />
                </span>
              </div>
            </a>
            <a className="paper" href={CONSOLE}>
              <h3>Console</h3>
              <p className="mono">The hub's state, read from the chain in your browser: jobs, balances and recent loops. Connect a wallet to run a sample upkeep in three minutes, or register and fund your own.</p>
              <div className="go">
                <div>
                  <strong>Open the console</strong>
                  <small>Watch · try · register</small>
                </div>
                <span className="arrow">
                  <Arrow />
                </span>
              </div>
            </a>
          </div>
        </section>
      </main>

      <Footer />
    </div>
  );
}

function Kind({ title, lines, run }: { title: string; lines: string[]; run?: { chainId: number; txHash: string } }) {
  return (
    <article className="card kind">
      <h3>{title}</h3>
      <ul className="bullets">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="foot">
        {run ? (
          <a className="btn" href={txUrl(run.chainId, run.txHash)} target="_blank" rel="noreferrer">
            See it run
          </a>
        ) : (
          <a className="btn" href={`${CONSOLE}#register`}>
            Register one
          </a>
        )}
      </div>
    </article>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Landing />
  </StrictMode>,
);
