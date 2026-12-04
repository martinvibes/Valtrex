import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { formatEther, isAddress, isHex, parseEther, parseEventLogs, toEventSelector, type Address, type Hex } from "viem";
import { chainName, connect, D, Feed, HUB, hubAbi, injected, L, lasna, readHub, RUNNER, runnerAbi, useLasna, wallet, type FeedRow, type HubState, type Job } from "./chain";
import { deployed, DEST_CHAIN_ID } from "./data";
import { LASNA_ID, LASNA_NAME, ORIGIN_CHAINS } from "./links";
import { Addr, Footer, RehearsalNotice, Top, Tx } from "./shared";
import "./styles.css";

const IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313adn;
const react = (wei: bigint, digits = 4) => Number(formatEther(wei)).toFixed(digits).replace(/\.?0+$/, "") || "0";
const errorText = (e: unknown) => {
  const m = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e);
  return m.length > 260 ? `${m.slice(0, 260)}…` : m;
};

// ------------------------------------------------------------ live state
function useHub() {
  const [state, setState] = useState<HubState | null>(null);
  const [rows, setRows] = useState<FeedRow[]>([]);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const feed = useRef(new Feed());

  const refresh = useCallback(async () => {
    try {
      const s = await readHub();
      await feed.current.refresh(s.head);
      setState(s);
      setRows(feed.current.list());
      setComplete(feed.current.complete);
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

  return { state, rows, complete, error, refresh };
}

function useWallet() {
  const [address, setAddress] = useState<Address | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const provider = injected();
    provider?.on?.("accountsChanged", (accounts) => setAddress(((accounts as Address[])[0] ?? null) as Address | null));
  }, []);
  const open = async () => {
    try {
      setError(null);
      setAddress(await connect());
    } catch (e) {
      setError(errorText(e));
    }
  };
  return { address, error, open };
}

/** Sends a transaction to the hub from the connected wallet and waits for it to be mined. */
async function send(address: Address, call: { functionName: string; args: readonly unknown[]; value?: bigint }) {
  await useLasna();
  const hash = await wallet(address).writeContract({ address: HUB!, abi: hubAbi, chain: lasna, account: address, ...call } as never);
  const receipt = await L.waitForTransactionReceipt({ hash, pollingInterval: 800 });
  if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
  return receipt;
}

// ----------------------------------------------------------------- status
function Status({ state, error }: { state: HubState | null; error: string | null }) {
  if (!state) {
    return (
      <div className="status">
        <span className="verdict">
          <i className={`lamp ${error ? "bad" : "wait"}`} />
          {error ? "Cannot reach the chain" : "Reading the hub"}
        </span>
        {error && <span className="fine">{error}</span>}
      </div>
    );
  }
  const problems = [
    state.hubDebt > 0n && `the hub owes Reactive ${react(state.hubDebt)} lREACT`,
    state.runnerDebt > 0n && `the runner owes the callback proxy ${react(state.runnerDebt, 6)} ETH`,
    state.hubBalance < state.owedToJobs && "the hub holds less than it owes its jobs",
  ].filter(Boolean) as string[];
  const active = state.jobs.filter((j) => j.status === "active").length;
  return (
    <div className="status">
      <span className="verdict">
        <i className={`lamp ${problems.length ? "bad" : ""}`} />
        {problems.length ? "Needs attention" : "Healthy, no debt anywhere"}
      </span>
      <dl>
        <div>
          <dt>Jobs</dt>
          <dd>
            {active} active of {state.jobCount.toString()}
          </dd>
        </div>
        <div>
          <dt>Dispatches</dt>
          <dd>
            {state.dispatchCount.toString()}, {state.open.toString()} waiting for an answer
          </dd>
        </div>
        <div>
          <dt>Timer</dt>
          <dd>{state.cronSubscribed ? "listening" : "off, nothing pending"}</dd>
        </div>
        <div>
          <dt>Owed to jobs</dt>
          <dd>{react(state.owedToJobs)} lREACT</dd>
        </div>
        <div>
          <dt>Reactive block</dt>
          <dd>{state.head.toLocaleString("en-US")}</dd>
        </div>
      </dl>
      {problems.length > 0 && <p className="message error">{problems.join("; ")}.</p>}
    </div>
  );
}

// ------------------------------------------------------------------- jobs
function JobRow({ job, me, min, onDone }: { job: Job; me: Address | null; min: bigint; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const mine = me && me.toLowerCase() === job.owner.toLowerCase();
  const act = async (label: string, fn: "pauseJob" | "resumeJob" | "cancelJob" | "poke" | "fundJob", value = 0n) => {
    if (!me || !HUB) return;
    setBusy(label);
    setNote(null);
    try {
      await send(me, { functionName: fn, args: [job.id], value });
      setNote({ text: `${label}: done` });
      onDone();
    } catch (e) {
      setNote({ text: errorText(e), bad: true });
    } finally {
      setBusy(null);
    }
  };
  const answered = job.performed + job.notNeeded + job.failed;
  return (
    <tr>
      <td className="num">{job.id.toString()}</td>
      <td>
        <span className={`pill ${job.status}`}>{job.status === "off" ? "out of funds or paused" : job.status}</span>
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
              <button className="button small quiet" disabled={!!busy} onClick={() => act("Add funds", "fundJob", min * 5n)}>
                Add {react(min * 5n)} lREACT
              </button>
            )}
            {job.status === "active" && !job.kind.startsWith("once") && (
              <button className="button small quiet" disabled={!!busy} onClick={() => act("Check now", "poke")}>
                Check now
              </button>
            )}
            {job.status === "active" && (
              <button className="button small quiet" disabled={!!busy} onClick={() => act("Pause", "pauseJob")}>
                Pause
              </button>
            )}
            {job.status === "off" && (
              <button className="button small quiet" disabled={!!busy} onClick={() => act("Resume", "resumeJob")}>
                Resume
              </button>
            )}
            {(job.status !== "cancelled" || job.balance > 0n) && (
              <button className="button small quiet" disabled={!!busy} onClick={() => act("Cancel and refund", "cancelJob")}>
                {job.status === "cancelled" ? "Collect the rest" : "Cancel and refund"}
              </button>
            )}
            {job.status === "cancelled" && job.balance === 0n && !note && <span className="fine">Yours. Cancelled and refunded.</span>}
            {busy && <span className="fine">{busy}: confirm in your wallet…</span>}
            {note && <span className={`fine${note.bad ? " message error" : ""}`}>{note.text}</span>}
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
    <section className="console-section">
      <h2>Jobs</h2>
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
function Loops({ rows, complete, state }: { rows: FeedRow[]; complete: boolean; state: HubState | null }) {
  const longest = Math.max(1, ...rows.map((r) => r.roundTripBlocks ?? 0));
  return (
    <section className="console-section">
      <h2>Recent loops</h2>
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
                      <span className={`pill ${r.outcome === "performed" ? "performed" : r.outcome === "not needed" ? "idle" : r.outcome ? "failed" : "open"}`}>{r.outcome ?? "in flight"}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="fine" style={{ marginTop: 12 }}>
            Read straight from the hub's events on Reactive{complete ? ", back to its first block" : ", most recent first"}. Updates every five seconds.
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

function Register({ state, me, openWallet, walletError, onDone }: { state: HubState | null; me: Address | null; openWallet: () => void; walletError: string | null; onDone: () => void }) {
  const [kind, setKind] = useState<Kind>("event");
  const [target, setTarget] = useState("");
  const [origin, setOrigin] = useState(DEST_CHAIN_ID);
  const [emitter, setEmitter] = useState("");
  const [signature, setSignature] = useState("Transfer(address,address,uint256)");
  const [topic1, setTopic1] = useState("");
  const [topic2, setTopic2] = useState("");
  const [every, setEvery] = useState("6");
  const [checkData, setCheckData] = useState("");
  const [fund, setFund] = useState("1");
  const [probe, setProbe] = useState<{ text: string; bad?: boolean } | null>(null);
  const [nextForwarder, setNextForwarder] = useState<Address | null>(null);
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

  // The forwarder for the next job id: the address the upkeep will see as its caller.
  useEffect(() => {
    if (!state || !RUNNER) return;
    let live = true;
    D.readContract({ address: RUNNER, abi: runnerAbi, functionName: "forwarderOf", args: [state.jobCount + 1n] })
      .then((a) => live && setNextForwarder(a))
      .catch(() => live && setNextForwarder(null));
    return () => {
      live = false;
    };
  }, [state?.jobCount]);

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
    try {
      const receipt = await send(me, {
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
      });
      const [ev] = parseEventLogs({ abi: hubAbi, logs: receipt.logs, eventName: "JobRegistered" });
      if (!ev) throw new Error("The transaction succeeded but no JobRegistered event was found.");
      const forwarder = await D.readContract({ address: RUNNER, abi: runnerAbi, functionName: "forwarderOf", args: [ev.args.jobId] });
      setResult({ jobId: ev.args.jobId, forwarder, tx: receipt.transactionHash });
      onDone();
    } catch (err) {
      setResult({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="console-section" id="register">
      <h2>Register an upkeep</h2>
      <form className="register" onSubmit={submit}>
        <div>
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
                <small>When the event is emitted, check, and perform if needed. A burst of events is one check and one follow-up.</small>
              </label>
              <label className="choice">
                <input type="radio" name="kind" checked={kind === "timer"} onChange={() => setKind("timer")} />
                <b>A timer</b>
                <small>Check on a schedule, with no event at all. Costs a little on every tick while the job exists.</small>
              </label>
              <label className="choice">
                <input type="radio" name="kind" checked={kind === "log"} onChange={() => setKind("log")} />
                <b>Each log, as a log-trigger upkeep</b>
                <small>Exactly one run per matching log, which is passed to checkLog in Chainlink's Log format.</small>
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
              <small>Spent as the job runs. Whatever is left is refunded when you cancel.</small>
            </label>
          </div>
        </div>

        <aside className="slip">
          <h3>Before you register</h3>
          <dl>
            <dt>Your upkeep will be called by</dt>
            <dd>{nextForwarder ? <Addr chainId={DEST_CHAIN_ID} address={nextForwarder} full /> : "–"}</dd>
            <dt>What that means</dt>
            <dd>
              If your contract only lets one address call performUpkeep, set it to this forwarder. It belongs to the next job to be registered; if someone registers before you, the
              address shown after registration is the one that counts.
            </dd>
            <dt>Where the job is paid for</dt>
            <dd>On {lasna.name}, in lREACT. Your wallet will be asked to switch network.</dd>
          </dl>
          {!me ? (
            <button type="button" className="button" onClick={openWallet}>
              Connect a wallet
            </button>
          ) : (
            <button type="submit" className="button" disabled={busy || problems.length > 0 || !HUB}>
              {busy ? "Confirm in your wallet…" : `Register and fund with ${fund || "0"} lREACT`}
            </button>
          )}
          {walletError && <p className="message error">{walletError}</p>}
          {me && problems.length > 0 && <p className="message">{problems[0]}</p>}
          {result && "error" in result && <p className="message error">{result.error}</p>}
          {result && "jobId" in result && (
            <p className="message ok">
              Registered as job {result.jobId.toString()} in <Tx chainId={lasna.id} hash={result.tx} />. Its forwarder is <Addr chainId={DEST_CHAIN_ID} address={result.forwarder} full />.
            </p>
          )}
        </aside>
      </form>
    </section>
  );
}

// ------------------------------------------------------------------- page
function Console() {
  const { state, rows, complete, error, refresh } = useHub();
  const { address, error: walletError, open } = useWallet();
  return (
    <div className="page">
      <Top here="console" />
      <main className="wrap">
        <h1 style={{ fontSize: "clamp(40px, 6vw, 76px)" }}>Console</h1>
        <RehearsalNotice />
        {!HUB ? (
          <p className="empty">There is no deployment to read. Deploy Valtrex with the scripts in the repository's ops folder, then rebuild this site.</p>
        ) : (
          <>
            <Status state={state} error={error} />
            <Jobs state={state} me={address} onDone={refresh} />
            <Loops rows={rows} complete={complete} state={state} />
            <Register state={state} me={address} openWallet={open} walletError={walletError} onDone={refresh} />
          </>
        )}
      </main>
      <Footer />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Console />
  </StrictMode>,
);
