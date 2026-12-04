import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { chainName, LASNA_ID, txUrl } from "./links";
import { bundle, DEST_CHAIN_ID } from "./data";
import { CHAINLINK_GUIDE, CONSOLE, EVIDENCE, Footer, RehearsalNotice, REPO, Top, Tx } from "./shared";
import "./styles.css";
import { TrainSheet } from "./TrainSheet";

const summary = bundle.summary;
const latency = summary?.latency;
const baseline = summary?.baseline;
const cost = summary?.cost;
const destName = chainName(DEST_CHAIN_ID);

// The most recent loop that ran end to end, used to show one loop's four transactions.
const example = [...(bundle.loops?.loops ?? [])].reverse().find((l) => l.result === "performed" && l.trace?.callback && l.trace.settled);
const scenario = (name: string) => bundle.scenarios?.find((s) => s.name === name);
const cross = scenario("Event on another chain");
const crossOrigin = cross?.txs.find((t) => t.label === "origin event");
const crossCallback = cross?.txs.find((t) => t.label.includes("callback"));
const plain = (x: number) => (x < 1e-6 ? x.toFixed(12).replace(/0+$/, "") : String(x));

function Landing() {
  return (
    <div className="page">
      <Top here="home" />

      <main>
        <section className="hero">
          <div className="wrap hero-grid">
            <h1>Keep the upkeep contract you already have.</h1>
            <div>
              <p className="lede">
                Chainlink deprecated Automation in 2026. Its{" "}
                <a href={CHAINLINK_GUIDE} target="_blank" rel="noreferrer">
                  migration guide
                </a>{" "}
                moves your check out of your contract and into an off-chain workflow written in TypeScript or Go. Valtrex is the other route: register the <code>checkUpkeep</code> and{" "}
                <code>performUpkeep</code> contract you already deployed, and Reactive Network runs it. Nothing to rewrite, no bot to host, and the check stays on-chain.
              </p>
              <div className="actions">
                <a className="button" href={`${CONSOLE}#register`}>
                  Register an upkeep
                </a>
                <a className="button quiet" href="#measured">
                  See what was measured
                </a>
              </div>
              <RehearsalNotice />
            </div>
          </div>
          <TrainSheet />
        </section>

        <section className="band" id="loop">
          <div className="wrap split">
            <div>
              <h2>One loop, four transactions.</h2>
              <p className="intro">
                Reactive calls a contract when a log appears. An upkeep needs more than that: a check before the perform, a caller it can trust, another try when a callback is lost, and
                a bill. Valtrex is those missing parts, in two contracts.
              </p>
              <p>
                The <strong>hub</strong> lives on Reactive and decides. The <strong>runner</strong> lives on your chain and does what a Chainlink node used to do. Your contract is not
                touched.
              </p>
            </div>
            <ol className="stops">
              <li>
                <span className="where">{destName}, your contract's chain</span>
                <h3>Something your upkeep cares about happens.</h3>
                <p>
                  Here, a WETH transfer leaves a watched wallet below the minimum that Chainlink's balance monitor guards. <Tx chainId={DEST_CHAIN_ID} hash={example?.origin.txHash} inline />
                </p>
              </li>
              <li>
                <span className="where">Reactive</span>
                <h3>The hub is handed the log and asks for a callback.</h3>
                <p>
                  Nothing was polling for it. Reactive delivers the log to the hub, which finds the jobs that watch it and requests one callback.{" "}
                  <Tx chainId={LASNA_ID} hash={example?.trace?.attempts[0]?.txHash} inline />
                </p>
              </li>
              <li>
                <span className="where">{destName}</span>
                <h3>The runner checks, then performs.</h3>
                <p>
                  It runs your <code>checkUpkeep</code> inside a call that is always rolled back and, because the answer is yes, calls <code>performUpkeep</code> through a forwarder
                  that belongs to your job alone. <Tx chainId={DEST_CHAIN_ID} hash={example?.trace?.callback?.txHash} inline />
                </p>
              </li>
              <li>
                <span className="where">Reactive</span>
                <h3>The acknowledgement comes back and the hub settles.</h3>
                <p>
                  It records the outcome, bills the job for the gas that was used, and stops listening to its timer. Had no acknowledgement come, it would have sent the callback
                  again. <Tx chainId={LASNA_ID} hash={example?.trace?.settled?.txHash} inline />
                </p>
              </li>
            </ol>
          </div>
        </section>

        <section className="band" id="measured">
          <div className="wrap">
            <h2>Measured on‑chain, loop by loop.</h2>
            {latency && summary ? (
              <>
                <p className="intro">
                  {summary.loops.performed} of {summary.loops.attempted} loops ran end to end
                  {summary.loops.retries === 0 ? " and none needed a retry" : `, with ${summary.loops.retries} retried attempt${summary.loops.retries === 1 ? "" : "s"}`}. The time below runs
                  from the block that contains the event to the block in which the upkeep was performed, both on {destName}, so one clock measures it.
                </p>
                <div className="table-scroll" style={{ marginTop: 28 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>From event to upkeep performed</th>
                        <th className="num">Loops</th>
                        <th className="num">Median</th>
                        <th className="num">95th percentile</th>
                        <th className="num">Slowest</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr className="valtrex">
                        <td>Valtrex on Reactive, woken by the event</td>
                        <td className="num">{latency.eventToPerformedSec.n}</td>
                        <td className="num big">{latency.eventToPerformedSec.median} s</td>
                        <td className="num">{latency.eventToPerformedSec.p95} s</td>
                        <td className="num">{latency.eventToPerformedSec.max} s</td>
                      </tr>
                      {baseline && (
                        <tr className="keeper">
                          <td>The same upkeep, kept by a bot polling every {baseline.periodSec} s</td>
                          <td className="num">{baseline.eventToPerformedSec.n}</td>
                          <td className="num big">{baseline.eventToPerformedSec.median} s</td>
                          <td className="num">{baseline.eventToPerformedSec.p95} s</td>
                          <td className="num">{baseline.eventToPerformedSec.max} s</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="split" style={{ marginTop: 30 }}>
                  <div>
                    {cost && (
                      <p className="fine">
                        One loop cost the job {plain(cost.jobChargedReact)} lREACT, of which the hub paid Reactive {plain(cost.hubSpentReact)} for its two reactions, and cost the runner{" "}
                        {plain(cost.callbackFeeEth)} ETH for the callback. Between events it costs nothing: the hub holds no timer unless a dispatch is waiting for its answer.
                      </p>
                    )}
                    <p className="fine">
                      <a href={EVIDENCE} target="_blank" rel="noreferrer">
                        Every loop, with all four transaction hashes
                      </a>
                      , is in the repository, along with the script that produced them.
                    </p>
                  </div>
                  <div>
                    {baseline && (
                      <p className="fine">
                        The polling keeper is not a model. It is a script that called <code>checkUpkeep</code> on an identical monitor every {baseline.periodSec} s and sent{" "}
                        <code>performUpkeep</code> when it returned true, while the Valtrex job was paused. Polling faster would narrow the gap and multiply the calls it makes while
                        nothing is happening.
                      </p>
                    )}
                    <p className="fine">
                      This is not a claim to beat Chainlink's own network, which checked every block. It is a comparison with the self-hosted bot that most teams fall back on.
                    </p>
                  </div>
                </div>
              </>
            ) : (
              <p className="intro">No loops have been recorded for this deployment yet.</p>
            )}
          </div>
        </section>

        <section className="band">
          <div className="wrap">
            <h2>What a bare callback leaves out.</h2>
            <div className="facts">
              <div>
                <h3>A lost callback is sent again</h3>
                <p>Reactive does not retry a callback and charges for it either way. The hub waits for the runner's acknowledgement and re-sends from a timer, five attempts at most.</p>
              </div>
              <div>
                <h3>A repeated callback runs once</h3>
                <p>If the same callback is delivered twice, the runner performs the upkeep the first time and only repeats its acknowledgement the second.</p>
              </div>
              <div>
                <h3>A burst is one check, then one more</h3>
                <p>A job is a level to keep, not a queue. Events that arrive while a check is in flight collapse into a single follow-up.</p>
                {scenario("Burst of events") && (
                  <p className="proof">
                    Three events, two callbacks:{" "}
                    {scenario("Burst of events")!
                      .txs.filter((t) => t.label.includes("callback"))
                      .map((t, i) => (
                        <span key={t.txHash}>
                          {i > 0 && ", "}
                          <Tx chainId={t.chainId} hash={t.txHash} />
                        </span>
                      ))}
                  </p>
                )}
              </div>
              <div>
                <h3>Each job pays its own way</h3>
                <p>A job prepays in REACT. The hub meters the gas each reaction used on its behalf, bills that job, and switches it off at a floor, so one job cannot spend another's money.</p>
              </div>
              <div>
                <h3>Your upkeep still knows its caller</h3>
                <p>Every job gets its own forwarder at an address known before it exists. An upkeep that only trusted Chainlink's forwarder can trust this one instead, with one setter call.</p>
              </div>
              <div>
                <h3>Idle means idle</h3>
                <p>The hub subscribes to Reactive's timer only while a dispatch is unanswered or a job asks to run on a schedule. With nothing pending, nothing runs and nothing is charged.</p>
              </div>
            </div>
          </div>
        </section>

        <section className="band">
          <div className="wrap">
            <h2>Three kinds of job, run with Chainlink's own contracts.</h2>
            <p className="intro">
              The contracts below are copied byte for byte from <code>@chainlink/contracts</code> 1.4.0, and a script in the repository proves it against the published package.
            </p>
            <div className="table-scroll" style={{ marginTop: 26 }}>
              <table>
                <thead>
                  <tr>
                    <th>Kind of job</th>
                    <th>Runs when</th>
                    <th>Chainlink contract, unmodified</th>
                    <th>On-chain run</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Custom logic</td>
                    <td className="wrapcell">An event you name is emitted; then only if <code>checkUpkeep</code> says so</td>
                    <td><code>ERC20BalanceMonitor</code></td>
                    <td><Tx chainId={DEST_CHAIN_ID} hash={example?.trace?.callback?.txHash} /></td>
                  </tr>
                  <tr>
                    <td>Timer</td>
                    <td className="wrapcell">Every so many ticks of Reactive's cron, with no event at all</td>
                    <td><code>UpkeepCounter</code></td>
                    <td><Tx chainId={DEST_CHAIN_ID} hash={scenario("Timer job")?.txs.find((t) => t.label.includes("callback"))?.txHash} /></td>
                  </tr>
                  <tr>
                    <td>Log trigger</td>
                    <td className="wrapcell">Once for each matching log, which is handed to <code>checkLog</code> in Chainlink's own format</td>
                    <td><code>LogUpkeepCounter</code></td>
                    <td><Tx chainId={DEST_CHAIN_ID} hash={scenario("Log-trigger job")?.txs.find((t) => t.label.includes("callback"))?.txHash} /></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="intro" style={{ marginTop: 26 }}>
              The event does not have to be on the upkeep's chain. A job's trigger names its own chain
              {crossOrigin && crossCallback ? (
                <>
                  :{" "}
                  <a href={txUrl(crossOrigin.chainId, crossOrigin.txHash)} target="_blank" rel="noreferrer">
                    this event on {chainName(crossOrigin.chainId)}
                  </a>{" "}
                  woke{" "}
                  <a href={txUrl(crossCallback.chainId, crossCallback.txHash)} target="_blank" rel="noreferrer">
                    an upkeep on {chainName(crossCallback.chainId)}
                  </a>
                  .
                </>
              ) : (
                <>, so an event on Ethereum Sepolia, Unichain Sepolia or Reactive itself can wake an upkeep on {destName}.</>
              )}{" "}
              Chainlink's log triggers could only watch the chain the upkeep was on.
            </p>
          </div>
        </section>

        <section className="band" id="limits">
          <div className="wrap">
            <h2>What it does not do.</h2>
            <ul className="limits">
              <li>
                <strong>Checks run on-chain, so they cost gas and see only chain state.</strong> Chainlink simulated <code>checkUpkeep</code> off-chain for free. Here it runs inside the
                callback, every time the job is woken. Upkeeps that depend on off-chain data in the check, such as Data Streams lookups, are not supported.
              </li>
              <li>
                <strong>It trusts what Reactive trusts.</strong> Reactive's network observes the event and posts the callback, and it does not wait for the origin chain to finalise. A
                reorganised event can still cause a check, which is one reason the check runs again on the destination chain before anything is performed.
              </li>
              <li>
                <strong>One event source holds a handful of jobs.</strong> Every job watching the same contract and event is woken in a single reaction, which has a gas ceiling, so a
                source takes five ordinary jobs, or one log-trigger job and one other.
              </li>
              <li>
                <strong>Large logs are tried once.</strong> A log-trigger job keeps the log for retries only when its data is 128 bytes or less. Bigger logs are still delivered, but not
                re-sent if the callback is lost.
              </li>
              <li>
                <strong>It is on testnets and unaudited.</strong> The hub's owner can change retry and billing limits and withdraw the treasury, but cannot touch a job's balance or
                replace a chain's runner.
              </li>
            </ul>
          </div>
        </section>

        <section className="band">
          <div className="wrap closing">
            <div>
              <h2>Bring your upkeep.</h2>
              <p className="intro">
                Give the console your contract's address and what should wake it. It tells you the forwarder to authorise, takes the job's funding in REACT, and from then on the job
                looks after itself.
              </p>
            </div>
            <div className="actions" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              <a className="button" href={`${CONSOLE}#register`}>
                Register an upkeep
              </a>
              <a className="button quiet" href={REPO} target="_blank" rel="noreferrer">
                Read the contracts
              </a>
            </div>
          </div>
        </section>
      </main>

      <Footer />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Landing />
  </StrictMode>,
);
