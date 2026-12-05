import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { formatEther, isAddress, isHex, parseEther, parseEventLogs, toEventSelector, type Address, type Hex } from "viem";
import { chainName, D, errorText, Feed, HUB, hubAbi, lasna, readHub, RUNNER, runnerAbi, SAMPLE, sendHub, UNREACHABLE, type FeedRow, type HubState, type Job } from "./chain";
import { deployed, DEST_CHAIN_ID } from "./data";
import { LASNA_ID, LASNA_NAME, ORIGIN_CHAINS } from "./links";
import { Addr, Footer, Top, Tx } from "./shared";
import { toast, Toasts } from "./toast";
import { TryIt } from "./Try";
import { Modal, useWallet, WalletButton, WalletModal } from "./wallet";
import "./styles.css";

const IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313adn;
const react = (wei: bigint, digits = 4) => Number(formatEther(wei)).toFixed(digits).replace(/\.?0+$/, "") || "0";

// ------------------------------------------------------------ live state
function useHub() {
  const [state, setState] = useState<HubState | null>(null);
  const [rows, setRows] = useState<FeedRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const feed = useRef(new Feed());

  const refresh = useCallback(async () => {
    try {
      const s = await readHub();
      await feed.current.refresh(s.head, s.dispatchCount);
      setState(s);
      setRows(feed.current.list());
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    if (!HUB) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      if (!document.hidden) await refresh();
      if (!stop) timer = setTimeout(loop, 5000);
    };
    void loop();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  return { state, rows, error, refresh };
}

// ----------------------------------------------------------------- status
function problemsOf(state: HubState) {
  return [
    state.hubDebt > 0n && `the hub owes Reactive ${react(state.hubDebt)} lREACT`,
    state.runnerDebt > 0n && `the runner owes the callback proxy ${react(state.runnerDebt, 6)} ETH`,
    state.hubBalance < state.owedToJobs && "the hub holds less than it owes its jobs",
  ].filter(Boolean) as string[];
}

function Verdict({ state, error }: { state: HubState | null; error: string | null }) {
  if (!state) {
    return (
      <span className="verdict">
        <i className={`lamp-dot ${error ? "bad" : "wait"}`} />
        {error ? "Cannot reach the chain" : "Reading the hub"}
      </span>
    );
  }
  const bad = problemsOf(state).length > 0;
  return (
    <span className="verdict">
      <i className={`lamp-dot ${bad ? "bad" : ""}`} />
      {bad ? "Needs attention" : "Healthy, no debt anywhere"}
    </span>
  );
}

function Status({ state, error }: { state: HubState | null; error: string | null }) {
  if (!state) return error ? <p className="empty status">{error}</p> : null;
  const problems = problemsOf(state);
  const active = state.jobs.filter((j) => j.status === "active").length;
  return (
    <div className="card status">
      <dl>
        <div>
          <dt>Upkeep jobs</dt>
          <dd>
            {active} active
            <small>of {state.jobCount.toString()} registered</small>
          </dd>
        </div>
        <div>
          <dt>Checks requested</dt>
          <dd>
            {state.dispatchCount.toString()}
            <small>{state.open === 0n ? "all answered" : `${state.open.toString()} waiting for an answer`}</small>
          </dd>
        </div>
        <div>
          <dt>Retry timer</dt>
          <dd>
            {state.cronSubscribed ? "Running" : "Off"}
            <small>{state.cronSubscribed ? "something is pending" : "nothing to retry"}</small>
          </dd>
        </div>
        <div>
          <dt>Held for jobs</dt>
          <dd>
            {react(state.owedToJobs)} lREACT
            <small>the hub holds {react(state.hubBalance)}</small>
          </dd>
        </div>
        <div>
          <dt>Latest Reactive block</dt>
          <dd>
            {state.head.toLocaleString("en-US")}
            <small>read every five seconds</small>
          </dd>
        </div>
      </dl>
      {problems.length > 0 && <p className="message error">{problems.join("; ")}.</p>}
    </div>
  );
}

// ------------------------------------------------------------------- jobs
type Action = "pauseJob" | "resumeJob" | "cancelJob" | "poke" | "fundJob";

function JobRow({ job, me, min, onDone }: { job: Job; me: Address | null; min: bigint; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const mine = me && me.toLowerCase() === job.owner.toLowerCase();
  const n = job.id.toString();
  /** One wallet transaction for this job, announced in a pop-up from the wallet prompt to its result. */
  const act = async (fn: Action, say: { doing: string; done: string; then?: string; failed: string }, value = 0n) => {
    if (!me || !HUB) return;
    setBusy(say.doing);
    const notice = toast.pending(say.doing, `Approve it in your wallet. It may first ask to switch to ${lasna.name}.`);
    try {
      const receipt = await sendHub(me, { functionName: fn, args: [job.id], value }, (hash) => notice.sent({ chainId: lasna.id, hash }));
      notice.ok(say.done, say.then, { chainId: lasna.id, hash: receipt.transactionHash });
      onDone();
    } catch (e) {
      notice.fail(say.failed, errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const cancelling = job.status === "cancelled" ? "Collecting what is left of" : "Cancelling";
  const answered = job.performed + job.notNeeded + job.failed;
  return (
    <tr>
      <td className="num">{job.id.toString()}</td>
      <td>
        <span className={`chip ${job.status}`}>{job.status === "off" ? "paused or out of funds" : job.status}</span>
      </td>
      <td>{job.kind}</td>
      <td>
        <Addr chainId={Number(job.chainId)} address={job.target} />
      </td>
      <td className="num">{react(job.balance)}</td>
      <td className="num">
        {job.performed} / {answered}
        {job.abandoned > 0 && `, ${job.abandoned} given up`}
      </td>
      <td className="num">{job.meanRoundTripBlocks !== null ? `${job.meanRoundTripBlocks.toFixed(1)} blocks` : "–"}</td>
      <td className="wrapcell">
        {mine ? (
          <div className="rowactions">
            {job.status !== "cancelled" && (
              <button
                className="btn xs"
                disabled={!!busy}
                onClick={() => act("fundJob", { doing: `Adding ${react(min * 5n)} lREACT to job ${n}`, done: `Added ${react(min * 5n)} lREACT to job ${n}`, failed: `Could not add funds to job ${n}` }, min * 5n)}
              >
                Add {react(min * 5n)} lREACT
              </button>
            )}
            {job.status === "active" && !job.kind.startsWith("once") && (
              <button
                className="btn xs"
                disabled={!!busy}
                onClick={() => act("poke", { doing: `Asking for a check of job ${n}`, done: `Check requested for job ${n}`, then: "It shows up in Recent loops within a few seconds.", failed: `Could not request a check of job ${n}` })}
              >
                Check now
              </button>
            )}
            {job.status === "active" && (
              <button
                className="btn xs"
                disabled={!!busy}
                onClick={() => act("pauseJob", { doing: `Pausing job ${n}`, done: `Job ${n} paused`, then: "It keeps its balance and ignores events until you resume it.", failed: `Could not pause job ${n}` })}
              >
                Pause
              </button>
            )}
            {job.status === "off" && (
              <button className="btn xs" disabled={!!busy} onClick={() => act("resumeJob", { doing: `Resuming job ${n}`, done: `Job ${n} resumed`, failed: `Could not resume job ${n}` })}>
                Resume
              </button>
            )}
            {(job.status !== "cancelled" || job.balance > 0n) && (
              <button className="btn xs" disabled={!!busy} onClick={() => setConfirming(true)}>
                {job.status === "cancelled" ? "Collect the rest" : "Cancel and refund"}
              </button>
            )}
            {job.status === "cancelled" && job.balance === 0n && <span className="fine">Yours. Cancelled and refunded.</span>}
            {busy && <span className="fine">Waiting for your wallet…</span>}
            <Modal open={confirming} onClose={() => setConfirming(false)} title={job.status === "cancelled" ? `Collect the rest of job ${n}?` : `Cancel job ${n}?`}>
              <p className="modal-lede">
                {job.status === "cancelled"
                  ? `The ${react(job.balance)} lREACT still held for this job goes back to your wallet.`
                  : `The job stops for good and its unspent balance, ${react(job.balance)} lREACT, goes back to your wallet. A cancelled job cannot be restarted; you would register a new one.`}
              </p>
              <div className="modal-actions">
                <button type="button" className="btn" onClick={() => setConfirming(false)}>
                  Keep it
                </button>
                <button
                  type="button"
                  className="btn danger"
                  onClick={() => {
                    setConfirming(false);
                    void act("cancelJob", { doing: `${cancelling} job ${n}`, done: job.status === "cancelled" ? `Collected the rest of job ${n}` : `Job ${n} cancelled and refunded`, then: "The lREACT is back in your wallet.", failed: `Could not cancel job ${n}` });
                  }}
                >
                  {job.status === "cancelled" ? "Collect the rest" : "Cancel and refund"}
                </button>
              </div>
            </Modal>
          </div>
        ) : (
          <Addr chainId={lasna.id} address={job.owner} />
        )}
      </td>
    </tr>
  );
}

function Jobs({ state, me, onDone }: { state: HubState | null; me: Address | null; onDone: () => void }) {
  return (
    <section className="console-section" id="jobs">
      <h2>Jobs</h2>
      <p className="section-note">
        One row for each upkeep contract Valtrex is keeping. {me ? "The jobs your wallet registered have their controls in the last column." : "Connect the wallet that registered a job to add funds, pause or cancel it."}
      </p>
      {!state ? (
        <p className="empty">Reading jobs from the hub.</p>
      ) : state.jobs.length === 0 ? (
        <p className="empty">No upkeep has been registered yet. The form below registers the first one.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th className="num">Job</th>
                <th>Status</th>
                <th>Runs</th>
                <th>Upkeep contract</th>
                <th className="num">Balance, lREACT</th>
                <th className="num">Performed / checks</th>
                <th className="num">Round trip</th>
                <th>{me ? "Owner, or your controls" : "Owner"}</th>
              </tr>
            </thead>
            <tbody>
              {state.jobs.map((j) => (
                <JobRow key={j.id.toString()} job={j} me={me} min={state.minJobBalance} onDone={onDone} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------- feed
function Loops({ rows, state }: { rows: FeedRow[]; state: HubState | null }) {
  const all = !!state && BigInt(rows.length) >= state.dispatchCount;
  const longest = Math.max(1, ...rows.map((r) => r.roundTripBlocks ?? 0));
  return (
    <section className="console-section" id="loops">
      <h2>Recent loops</h2>
      <p className="section-note">
        One row for each time a job was woken. Read it left to right: the event, the hub reacting on Reactive, the callback that checked and performed the upkeep, and the hub settling the bill. Every link opens that
        transaction on a block explorer.
      </p>
      {rows.length === 0 ? (
        <p className="empty">
          {state ? "No dispatch in the recent blocks that were read. A loop appears here the moment the hub reacts to an event." : "Reading the hub's events."}
        </p>
      ) : (
        <>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="num">Dispatch</th>
                  <th className="num">Job</th>
                  <th>Woken by</th>
                  <th>Origin event</th>
                  <th>Hub reacts</th>
                  <th>Callback</th>
                  <th>Hub settles</th>
                  <th>Round trip, Reactive blocks</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 40).map((r) => (
                  <tr key={r.dispatchId.toString()}>
                    <td className="num">{r.dispatchId.toString()}</td>
                    <td className="num">{r.jobId.toString()}</td>
                    <td>
                      {r.cause || "–"}
                      {r.attempts > 1 && `, ${r.attempts} attempts`}
                    </td>
                    <td>{r.originTx && (r.originChainId !== lasna.id || r.cause === "event") ? <Tx chainId={r.originChainId} hash={r.originTx} /> : <span className="fine">{r.cause === "timer" ? "cron tick" : "–"}</span>}</td>
                    <td>
                      <Tx chainId={lasna.id} hash={r.reactionTx} />
                    </td>
                    <td>
                      <Tx chainId={r.destinationChainId ?? DEST_CHAIN_ID} hash={r.destinationTx} />
                    </td>
                    <td>
                      <Tx chainId={lasna.id} hash={r.settledTx} />
                    </td>
                    <td>
                      {r.roundTripBlocks !== undefined ? (
                        <>
                          <i className="trip" style={{ width: `${Math.round((r.roundTripBlocks / longest) * 90)}px` }} />
                          {r.roundTripBlocks}
                        </>
                      ) : (
                        "–"
                      )}
                    </td>
                    <td>
                      <span className={`chip ${r.outcome === "performed" ? "performed" : r.outcome === "not needed" ? "idle" : r.outcome ? "failed" : "open"}`}>{r.outcome ?? "in flight"}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="fine under">
            {all ? "Every dispatch the hub has made, read from its events on Reactive." : "Read from the hub's events on Reactive, most recent first; the loops recorded as evidence are listed whatever their age."} Updates every
            five seconds.
          </p>
        </>
      )}
    </section>
  );
}

// --------------------------------------------------------------- register
type Kind = "event" | "timer" | "log";

function topicOf(text: string): bigint | null {
  const t = text.trim();
  if (t === "") return IGNORE;
  if (isAddress(t)) return BigInt(t);
  if (isHex(t) && t.length <= 66) return BigInt(t);
  if (/^\d+$/.test(t)) return BigInt(t);
  return null;
}

function Register({ state, me, openWallet, onDone }: { state: HubState | null; me: Address | null; openWallet: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<Kind>("event");
  const [target, setTarget] = useState("");
  const [origin, setOrigin] = useState(DEST_CHAIN_ID);
  const [emitter, setEmitter] = useState("");
  const [signature, setSignature] = useState("Transfer(address,address,uint256)");
  const [topic1, setTopic1] = useState("");
  const [topic2, setTopic2] = useState("");
  const [every, setEvery] = useState("6");
  const [checkData, setCheckData] = useState("");
  const [fund, setFund] = useState("0.5");
  const [probe, setProbe] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ jobId: bigint; forwarder: Address; tx: Hex } | { error: string } | null>(null);

  const topic0 = useMemo(() => {
    const s = signature.trim();
    if (isHex(s) && s.length === 66) return BigInt(s);
    try {
      return BigInt(toEventSelector(s.replace(/^event\s+/, "")));
    } catch {
      return null;
    }
  }, [signature]);

  // Ask the contract itself whether it answers the check this kind of job will make.
  useEffect(() => {
    setProbe(null);
    if (!isAddress(target)) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const code = await D.getCode({ address: target });
        if (!live) return;
        if (!code || code === "0x") return setProbe({ text: `There is no contract at this address on ${chainName(DEST_CHAIN_ID)}.`, bad: true });
        if (kind === "log") return setProbe({ text: "Contract found. Its checkLog will be called with each matching log." });
        const data = (checkData.trim() || "0x") as Hex;
        if (!isHex(data)) return;
        const [needed] = await D.readContract({
          address: target,
          abi: [{ type: "function", name: "checkUpkeep", stateMutability: "view", inputs: [{ type: "bytes" }], outputs: [{ type: "bool" }, { type: "bytes" }] }] as const,
          functionName: "checkUpkeep",
          args: [data],
        });
        if (live) setProbe({ text: `checkUpkeep answered: ${needed ? "work is needed right now" : "nothing to do right now"}.` });
      } catch {
        if (live) setProbe({ text: "This contract did not answer checkUpkeep. Check the address and the check data.", bad: true });
      }
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, kind, checkData]);

  const min = state?.minJobBalance ?? parseEther("0.1");
  const problems: string[] = [];
  if (!isAddress(target)) problems.push("Enter the upkeep contract's address.");
  if (kind !== "timer") {
    if (!isAddress(emitter)) problems.push("Enter the address of the contract that emits the event.");
    if (topic0 === null) problems.push("The event signature is not valid. Write it like Transfer(address,address,uint256).");
    if (topicOf(topic1) === null || topicOf(topic2) === null) problems.push("A filter must be an address, a number or a 32-byte hex value.");
  } else if (!(Number(every) >= 1)) problems.push("The timer needs at least one tick.");
  if (checkData.trim() && !isHex(checkData.trim())) problems.push("Check data must be hex, starting with 0x.");
  let fundWei = 0n;
  try {
    fundWei = parseEther(fund || "0");
  } catch {
    /* handled below */
  }
  if (fundWei < min) problems.push(`Funding must be at least ${react(min)} lREACT.`);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!me || !HUB || !RUNNER || problems.length) return;
    setBusy(true);
    setResult(null);
    const notice = toast.pending("Registering your upkeep", `Approve it in your wallet. It may first ask to switch to ${lasna.name}.`);
    try {
      const receipt = await sendHub(
        me,
        {
          functionName: "registerJob",
          args: [
            {
              chainId: BigInt(DEST_CHAIN_ID),
              target: target as Address,
              checkData: (checkData.trim() || "0x") as Hex,
              gasLimit: 0n,
              heartbeat: kind === "timer" ? Number(every) : 0,
              perLog: kind === "log",
              triggers: kind === "timer" ? [] : [{ chainId: BigInt(origin), emitter: emitter as Address, topic0: topic0!, topic1: topicOf(topic1)!, topic2: topicOf(topic2)!, topic3: IGNORE }],
            },
          ],
          value: fundWei,
        },
        (hash) => notice.sent({ chainId: lasna.id, hash }),
      );
      const [ev] = parseEventLogs({ abi: hubAbi, logs: receipt.logs, eventName: "JobRegistered" });
      if (!ev) throw new Error("The transaction succeeded but no JobRegistered event was found.");
      const forwarder = await D.readContract({ address: RUNNER, abi: runnerAbi, functionName: "forwarderOf", args: [ev.args.jobId] });
      setResult({ jobId: ev.args.jobId, forwarder, tx: receipt.transactionHash });
      notice.ok(`Job ${ev.args.jobId.toString()} registered`, `Funded with ${fund} lREACT. Its forwarder address is shown beside the form.`, { chainId: lasna.id, hash: receipt.transactionHash });
      onDone();
    } catch (err) {
      const text = errorText(err);
      setResult({ error: text });
      notice.fail("Could not register the upkeep", text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="console-section" id="register">
      <h2>Register your own upkeep</h2>
      <p className="section-note">
        For a <code>checkUpkeep</code> contract you have already deployed. To see a job run first, without deploying anything, use{" "}
        <a className="link" href="#try">
          Try it yourself
        </a>{" "}
        above.
      </p>
      <form className="register" onSubmit={submit}>
        <div className="card fields">
          <label className="field">
            <span>Upkeep contract on {chainName(DEST_CHAIN_ID)}</span>
            <input className="hex" type="text" value={target} onChange={(e) => setTarget(e.target.value.trim())} placeholder="0x…" spellCheck={false} autoComplete="off" />
            <small>The contract you already deployed, with checkUpkeep and performUpkeep (or checkLog). It is not modified.</small>
            {probe && <span className={`message ${probe.bad ? "error" : "ok"}`}>{probe.text}</span>}
          </label>

          <fieldset>
            <legend>What should wake it</legend>
            <div className="choices">
              <label className="choice">
                <input type="radio" name="kind" checked={kind === "event"} onChange={() => setKind("event")} />
                <b>An event</b>
                <small>Check when the event is emitted, and perform if needed. A burst is one check and one follow-up.</small>
              </label>
              <label className="choice">
                <input type="radio" name="kind" checked={kind === "timer"} onChange={() => setKind("timer")} />
                <b>A timer</b>
                <small>Check on a schedule, with no event at all. Costs a little on every tick while the job exists.</small>
              </label>
              <label className="choice">
                <input type="radio" name="kind" checked={kind === "log"} onChange={() => setKind("log")} />
                <b>Each log</b>
                <small>A log-trigger upkeep: one run per matching log, passed to checkLog in Chainlink's Log format.</small>
              </label>
            </div>
          </fieldset>

          {kind === "timer" ? (
            <label className="field">
              <span>Check every this many ticks</span>
              <input type="number" min={1} value={every} onChange={(e) => setEvery(e.target.value)} />
              <small>
                One tick is {deployed?.cron ?? "10"} Reactive blocks, about {Math.round(Number(deployed?.cron ?? 10) * 1.1)} seconds.
              </small>
            </label>
          ) : (
            <>
              <label className="field origin">
                <span>Chain the event is on</span>
                <select value={origin} onChange={(e) => setOrigin(Number(e.target.value))}>
                  {ORIGIN_CHAINS.map((id) => (
                    <option key={id} value={id}>
                      {id === LASNA_ID ? LASNA_NAME : chainName(id)}
                      {id === DEST_CHAIN_ID ? " (the upkeep's chain)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              {origin !== DEST_CHAIN_ID && (
                <p className="field-note">
                  The event is on {origin === LASNA_ID ? LASNA_NAME : chainName(origin)} and the upkeep is on {chainName(DEST_CHAIN_ID)}. Reactive carries it across; Chainlink's log triggers could only watch the upkeep's own chain.
                </p>
              )}
              <label className="field">
                <span>Contract that emits the event</span>
                <input className="hex" type="text" value={emitter} onChange={(e) => setEmitter(e.target.value.trim())} placeholder="0x…" spellCheck={false} autoComplete="off" />
              </label>
              <label className="field">
                <span>Event</span>
                <input className="hex" type="text" value={signature} onChange={(e) => setSignature(e.target.value)} spellCheck={false} autoComplete="off" />
                <small>Its signature, such as Transfer(address,address,uint256), or the 32-byte topic itself.</small>
              </label>
              <div className="pair">
                <label className="field">
                  <span>First indexed value must be</span>
                  <input className="hex" type="text" value={topic1} onChange={(e) => setTopic1(e.target.value)} placeholder="anything" spellCheck={false} autoComplete="off" />
                </label>
                <label className="field">
                  <span>Second indexed value must be</span>
                  <input className="hex" type="text" value={topic2} onChange={(e) => setTopic2(e.target.value)} placeholder="anything" spellCheck={false} autoComplete="off" />
                </label>
              </div>
            </>
          )}

          <div className="pair">
            <label className="field">
              <span>Check data</span>
              <input className="hex" type="text" value={checkData} onChange={(e) => setCheckData(e.target.value)} placeholder="0x (none)" spellCheck={false} autoComplete="off" />
              <small>Passed to every check, as on Chainlink.</small>
            </label>
            <label className="field">
              <span>Funding, in lREACT</span>
              <input type="number" min={0} step="0.1" value={fund} onChange={(e) => setFund(e.target.value)} />
              <small>Spent as the job runs. At least {react(min)}. What is left is refunded when you cancel.</small>
            </label>
          </div>
        </div>

        <aside className="card slip">
          <h3>How it goes</h3>
          <dl>
            <div>
              <dt>1. Register and fund</dt>
              <dd>On {lasna.name}, in lREACT. Your wallet will be asked to switch network.</dd>
            </div>
            <div>
              <dt>2. Authorise the forwarder</dt>
              <dd>
                Once the job exists, its forwarder appears here. If your contract restricts who may call performUpkeep, set it to that address. It belongs to your job alone.
              </dd>
            </div>
            <div>
              <dt>3. Leave it</dt>
              <dd>The job runs until you pause or cancel it, or its balance reaches the floor.</dd>
            </div>
          </dl>
          {!me ? (
            <button type="button" className="pill solid" onClick={openWallet}>
              Connect a wallet
            </button>
          ) : (
            <button type="submit" className="pill solid" disabled={busy || problems.length > 0 || !HUB}>
              {busy ? "Waiting for your wallet…" : `Register and fund with ${fund || "0"} lREACT`}
            </button>
          )}
          {me && problems.length > 0 && <p className="message">{problems[0]}</p>}
          {result && "error" in result && <p className="message error">{result.error}</p>}
          {result && "jobId" in result && (
            <p className="message ok">
              Registered as job {result.jobId.toString()} in <Tx chainId={lasna.id} hash={result.tx} />. Its forwarder is <Addr chainId={DEST_CHAIN_ID} address={result.forwarder} full />. If
              your upkeep restricts its caller, authorise this address now.
            </p>
          )}
        </aside>
      </form>
    </section>
  );
}

// ------------------------------------------------------------------- page
function Console() {
  const { state, rows, error, refresh } = useHub();
  const { address, open } = useWallet();
  // A link such as /console/#try arrives before the sections have their height, so go there once the hub has been read.
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || !state || !location.hash) return;
    jumped.current = true;
    requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView());
  }, [state]);
  return (
    <div className="page">
      <Top here="console" action={<WalletButton />} />
      <main className="wrap">
        <div className="console-head">
          <div>
            <p className="eyebrow">
              The hub on {LASNA_NAME}, read live <b>&gt;</b>
            </p>
            <h1>Console</h1>
            <p className="console-lede">
              Everything on this page is read straight from the two testnets, every five seconds. Nothing here costs real money: the only currencies are test ETH and lREACT, Reactive's test token.
            </p>
          </div>
          {HUB && (
            <div className="console-tools">
              <Verdict state={state} error={error} />
              {SAMPLE && (
                <a className="pill solid sm" href="#try">
                  Try it yourself
                </a>
              )}
            </div>
          )}
        </div>
        {!HUB ? (
          <p className="empty status">
            {UNREACHABLE
              ? "The console reads the public testnets, and the testnet deployment is not live yet. What the landing page shows was recorded on local forks."
              : "There is no deployment to read. Deploy Valtrex with the scripts in the repository's ops folder, then rebuild this site."}
          </p>
        ) : (
          <>
            <Status state={state} error={error} />
            <Jobs state={state} me={address} onDone={refresh} />
            <Loops rows={rows} state={state} />
            <TryIt state={state} rows={rows} me={address} openWallet={open} onDone={refresh} />
            <Register state={state} me={address} openWallet={open} onDone={refresh} />
          </>
        )}
      </main>
      <Footer />
      <WalletModal />
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Console />
  </StrictMode>,
);
