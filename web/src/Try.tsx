// The console's walkthrough: a visitor funds their own wallet from Reactive's faucet, registers a job on
// Chainlink's UpkeepCounter, sends the event that wakes it and watches the loop come back, then takes the
// unspent balance out again. Every step is a transaction from the visitor's wallet on the public testnets.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatEther, parseEther, parseEventLogs, toEventSelector, type Address, type Hex } from "viem";
import { baseSepolia, chainName, D, errorText, FAUCET, HUB, hubAbi, L, lasna, RUNNER, runnerAbi, SAMPLE, sendHub, switchTo, walletOn, WETH, type FeedRow, type HubState } from "./chain";
import { DEST_CHAIN_ID } from "./data";
import { Addr, Tx } from "./shared";
import { toast } from "./toast";

const FAUCET_ETH = parseEther("0.003");
const JOB_FUND = parseEther("0.15");
/** The job's funding plus the gas of registering it and cancelling it. */
const NEEDED = JOB_FUND + parseEther("0.06");
const IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313adn;
const topic = (signature: string) => BigInt(toEventSelector(signature));

const wethAbi = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
] as const;

/**
 * The hub takes five jobs for one event of one contract, and every visitor's job listens to WETH. So the
 * walkthrough has four WETH events to choose from and registers on the first that still has room. Each
 * one names the caller in its first indexed value, and each can be emitted with an amount of zero.
 */
const SOURCES = [
  { event: "Transfer", topic0: topic("Transfer(address,address,uint256)"), fn: "transfer", noun: "transfer of zero", text: "A transfer of zero WETH to yourself" },
  { event: "Approval", topic0: topic("Approval(address,address,uint256)"), fn: "approve", noun: "approval of zero", text: "An approval of zero WETH to yourself" },
  { event: "Deposit", topic0: topic("Deposit(address,uint256)"), fn: "deposit", noun: "deposit of zero", text: "A deposit of zero ETH into WETH" },
  { event: "Withdrawal", topic0: topic("Withdrawal(address,uint256)"), fn: "withdraw", noun: "withdrawal of zero", text: "A withdrawal of zero WETH" },
] as const;
type Source = (typeof SOURCES)[number];

const faucetAbi = [{ type: "function", name: "request", stateMutability: "payable", inputs: [{ type: "address" }], outputs: [] }] as const;
const counterAbi = [{ type: "function", name: "counter", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

const amount = (wei: bigint, digits = 4) => Number(formatEther(wei)).toFixed(digits).replace(/\.?0+$/, "") || "0";
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

type Stage = "done" | "now" | "later";

/** One step of the walkthrough. `tags` say which network the wallet will be on and what the step costs. */
function Step({ n, title, stage, children, action, tags }: { n: number; title: string; stage: Stage; children: ReactNode; action?: ReactNode; tags?: string[] }) {
  return (
    <li className={`try-step ${stage}`}>
      <span className="try-n" aria-hidden="true">
        {stage === "done" ? "✓" : n}
      </span>
      <div className="try-body">
        <h3>
          {title}
          {tags?.map((t) => (
            <span key={t} className="try-tag">
              {t}
            </span>
          ))}
        </h3>
        <div className="try-text">{children}</div>
      </div>
      <div className="try-action">{action}</div>
    </li>
  );
}

/** Seconds between two Base Sepolia transactions, by the timestamps of the blocks that hold them. */
async function secondsBetween(first: Hex, second: Hex) {
  const [a, b] = await Promise.all([D.getTransactionReceipt({ hash: first }), D.getTransactionReceipt({ hash: second })]);
  const [ta, tb] = await Promise.all([D.getBlock({ blockNumber: a.blockNumber }), D.getBlock({ blockNumber: b.blockNumber })]);
  return { seconds: Number(tb.timestamp - ta.timestamp), blocks: Number(b.blockNumber - a.blockNumber) };
}

type Said = { text?: string; tx?: { chainId: number; hash: string } };
type Notice = ReturnType<typeof toast.pending>;

export function TryIt({ state, rows, me, openWallet, onDone }: { state: HubState | null; rows: FeedRow[]; me: Address | null; openWallet: () => void; onDone: () => void }) {
  const [eth, setEth] = useState<bigint | null>(null);
  const [lreact, setLreact] = useState<bigint | null>(null);
  const [counter, setCounter] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ step: number; text: string } | null>(null);
  const [faucetTx, setFaucetTx] = useState<Hex | null>(null);
  const [registered, setRegistered] = useState<{ jobId: bigint; tx: Hex; forwarder: Address } | null>(null);
  const [eventTx, setEventTx] = useState<Hex | null>(null);
  const [waited, setWaited] = useState(0);
  const [took, setTook] = useState<{ seconds: number; blocks: number } | null>(null);
  const [refund, setRefund] = useState<{ tx: Hex; jobId: bigint } | null>(null);

  // The visitor's balances on both chains and the sample upkeep's counter, re-read as the hub is.
  const head = state?.head;
  useEffect(() => {
    if (!me || !SAMPLE) return;
    let live = true;
    // Each read stands alone, so one chain being slow or unreachable does not hide the others.
    const read = <T,>(p: Promise<T>, set: (v: T) => void) => void p.then((v) => live && set(v)).catch(() => undefined);
    read(D.getBalance({ address: me }), setEth);
    read(L.getBalance({ address: me }), setLreact);
    read(D.readContract({ address: SAMPLE, abi: counterAbi, functionName: "counter" }), setCounter);
    return () => {
      live = false;
    };
  }, [me, head, busy]);

  const mine = me && SAMPLE ? (state?.jobs.find((j) => same(j.owner, me) && same(j.target, SAMPLE) && j.status !== "cancelled") ?? null) : null;
  const loop = eventTx ? (rows.find((r) => same(r.originTx, eventTx)) ?? null) : null;
  const performedTx = loop?.destinationTx ?? null;

  useEffect(() => {
    setTook(null);
    if (!eventTx || !performedTx) return;
    let live = true;
    void secondsBetween(eventTx, performedTx)
      .then((t) => live && setTook(t))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [eventTx, performedTx]);

  // While a loop is in flight, read the hub every second and a half instead of every five, and count the
  // seconds: a subscription made moments ago may not have reached Reactive's nodes when the event was sent.
  const inFlight = !!eventTx && !loop?.settledTx;
  useEffect(() => {
    setWaited(0);
    if (!inFlight) return;
    const started = Date.now();
    const timer = setInterval(() => {
      setWaited(Math.round((Date.now() - started) / 1000));
      onDone();
    }, 1500);
    return () => clearInterval(timer);
  }, [inFlight, eventTx, onDone]);

  // Say so in a pop-up the moment the loop for the visitor's own event has come all the way round.
  const announced = useRef<Hex | null>(null);
  const loopSettled = !!loop?.settledTx;
  const loopOutcome = loop?.outcome;
  useEffect(() => {
    if (!eventTx || !loopSettled || announced.current === eventTx) return;
    announced.current = eventTx;
    if (loopOutcome && loopOutcome !== "performed") toast.error(`The loop came back: ${loopOutcome}`, "The hub reacted and settled, but the upkeep was not performed. The row in Recent loops has the transactions.");
    else toast.ok("Upkeep performed", "Reactive saw your event, the runner checked and performed the upkeep, and the hub settled the bill.", performedTx ? { chainId: DEST_CHAIN_ID, hash: performedTx } : undefined);
  }, [eventTx, loopSettled, loopOutcome, performedTx]);

  if (!SAMPLE || !WETH || !FAUCET || !RUNNER) return null;
  const dest = chainName(DEST_CHAIN_ID);

  /** One step's transaction, announced in a pop-up from the wallet prompt to its result. */
  const run = async (step: number, label: string, say: { doing: string; on: string; done: string; failed: string }, work: (notice: Notice) => Promise<Said | void>) => {
    setBusy(label);
    setError(null);
    const notice = toast.pending(say.doing, `Approve it in your wallet. It may first ask to switch to ${say.on}.`);
    try {
      const said = await work(notice);
      notice.ok(say.done, said?.text, said?.tx);
      onDone();
    } catch (e) {
      const text = errorText(e);
      setError({ step, text });
      notice.fail(say.failed, text);
    } finally {
      setBusy(null);
    }
  };

  const getReact = () =>
    run(2, "faucet", { doing: "Getting lREACT from the faucet", on: dest, done: "lREACT requested", failed: "Could not get lREACT" }, async (notice) => {
      await switchTo(baseSepolia);
      const hash = await walletOn(baseSepolia, me!).writeContract({ address: FAUCET!, abi: faucetAbi, functionName: "request", args: [me!], value: FAUCET_ETH, chain: baseSepolia, account: me! });
      notice.sent({ chainId: DEST_CHAIN_ID, hash });
      const receipt = await D.waitForTransactionReceipt({ hash, pollingInterval: 800 });
      if (receipt.status !== "success") throw new Error("The faucet refused the request. Try again in a minute.");
      setFaucetTx(hash);
      return { text: `The faucet took ${amount(FAUCET_ETH)} ETH. The lREACT lands on ${lasna.name} within a minute or so, and step 3 unlocks when it does.`, tx: { chainId: DEST_CHAIN_ID, hash } };
    });

  const jobParams = (source: Source) => ({
    chainId: BigInt(DEST_CHAIN_ID),
    target: SAMPLE!,
    checkData: "0x" as Hex,
    gasLimit: 0n,
    heartbeat: 0,
    perLog: false,
    triggers: [{ chainId: BigInt(DEST_CHAIN_ID), emitter: WETH!, topic0: source.topic0, topic1: BigInt(me!), topic2: IGNORE, topic3: IGNORE }],
  });

  /** The first WETH event the hub still has room on, found by asking the hub to simulate the registration. */
  const freeSource = async (): Promise<Source> => {
    for (const source of SOURCES) {
      try {
        await L.simulateContract({ address: HUB!, abi: hubAbi, functionName: "registerJob", args: [jobParams(source)], value: JOB_FUND, account: me! });
        return source;
      } catch (e) {
        if (!String((e as Error).message).includes("SourceFull")) throw e;
      }
    }
    throw new Error("All four WETH events are full: the hub takes five jobs per event, and earlier visitors have not cancelled theirs. Register an upkeep on any other event with the form below.");
  };

  const register = () =>
    run(3, "register", { doing: "Registering the sample upkeep", on: lasna.name, done: "Sample upkeep registered", failed: "Could not register the sample upkeep" }, async (notice) => {
      setRefund(null);
      const source = await freeSource();
      const receipt = await sendHub(me!, { functionName: "registerJob", args: [jobParams(source)], value: JOB_FUND }, (hash) => notice.sent({ chainId: lasna.id, hash }));
      const [ev] = parseEventLogs({ abi: hubAbi, logs: receipt.logs, eventName: "JobRegistered" });
      if (!ev) throw new Error("The transaction succeeded but no JobRegistered event was found.");
      const forwarder = await D.readContract({ address: RUNNER!, abi: runnerAbi, functionName: "forwarderOf", args: [ev.args.jobId] });
      setRegistered({ jobId: ev.args.jobId, tx: receipt.transactionHash, forwarder });
      setEventTx(null);
      return { text: `It is job ${ev.args.jobId.toString()}, funded with ${amount(JOB_FUND)} lREACT. Next, send the event that wakes it.`, tx: { chainId: lasna.id, hash: receipt.transactionHash } };
    });

  const source: Source = SOURCES.find((x) => x.topic0 === mine?.topic0) ?? SOURCES[0];

  const sendEvent = () =>
    run(4, "event", { doing: "Sending the event", on: dest, done: "Event sent", failed: "Could not send the event" }, async (notice) => {
      await switchTo(baseSepolia);
      const call =
        source.fn === "transfer" || source.fn === "approve"
          ? { functionName: source.fn, args: [me!, 0n] }
          : source.fn === "deposit"
            ? { functionName: source.fn, args: [], value: 0n }
            : { functionName: source.fn, args: [0n] };
      const hash = await walletOn(baseSepolia, me!).writeContract({ address: WETH!, abi: wethAbi, chain: baseSepolia, account: me!, ...call } as never);
      notice.sent({ chainId: DEST_CHAIN_ID, hash });
      const receipt = await D.waitForTransactionReceipt({ hash, pollingInterval: 500 });
      if (receipt.status !== "success") throw new Error(`WETH refused the ${source.fn}. Nothing was emitted, so the job was not woken.`);
      setEventTx(hash);
      return { text: "Now watch the four boxes under step 4 fill in. It usually takes a few seconds.", tx: { chainId: DEST_CHAIN_ID, hash } };
    });

  const cancel = () =>
    run(5, "cancel", { doing: `Cancelling job ${mine!.id.toString()}`, on: lasna.name, done: `Job ${mine!.id.toString()} cancelled and refunded`, failed: `Could not cancel job ${mine!.id.toString()}` }, async (notice) => {
      const jobId = mine!.id;
      const receipt = await sendHub(me!, { functionName: "cancelJob", args: [jobId] }, (hash) => notice.sent({ chainId: lasna.id, hash }));
      setRefund({ tx: receipt.transactionHash, jobId });
      setRegistered(null);
      return { text: "Its unspent lREACT is back in your wallet.", tx: { chainId: lasna.id, hash: receipt.transactionHash } };
    });

  const funded = lreact !== null && lreact >= NEEDED;
  const shortOfEth = eth !== null && eth < FAUCET_ETH + parseEther("0.0002");
  const settled = !!loop?.settledTx;
  /** The event went out, and half a minute later the hub has still not reacted to it. */
  const unseen = !!eventTx && !loop && waited >= 30;
  const stage = (n: number): Stage => {
    const at = !me ? 1 : !mine ? (funded ? 3 : 2) : !eventTx || !settled ? 4 : 5;
    if (n === 2 && me && (funded || mine)) return "done";
    return n < at ? "done" : n === at ? "now" : "later";
  };
  const failed = (n: number) => error?.step === n && <span className="message error">{error.text}</span>;

  return (
    <section className="console-section" id="try">
      <h2>Try it yourself</h2>
      <div className="card try">
        <p className="try-lede">
          Run an upkeep from your own wallet in about three minutes, for free: it all happens on public testnets. The upkeep is Chainlink's <code>UpkeepCounter</code>, deployed unmodified at{" "}
          <Addr chainId={DEST_CHAIN_ID} address={SAMPLE} />. Each time it is performed its counter goes up by one{counter !== null ? <>, and it reads <b>{counter.toString()}</b> now</> : null}. You need a browser
          wallet and a little test ETH on {dest}. Each step below is one click, and your wallet asks you to approve it.
        </p>
        <ol className="try-steps">
          <Step
            n={1}
            title="Connect a wallet"
            stage={stage(1)}
            action={
              !me && (
                <button type="button" className="pill solid sm" onClick={openWallet}>
                  Connect a wallet
                </button>
              )
            }
          >
            {me ? (
              <>
                <Addr chainId={DEST_CHAIN_ID} address={me} /> holds {eth === null ? "…" : amount(eth, 5)} ETH on {dest} and {lreact === null ? "…" : amount(lreact)} lREACT on {lasna.name}.
              </>
            ) : (
              <>MetaMask, Rabby or any other browser wallet. The steps use two networks, {dest} and {lasna.name}; the page asks your wallet to switch, and to add them if it does not know them.</>
            )}
          </Step>

          <Step
            n={2}
            title="Get lREACT"
            tags={[`On ${dest}`, `Costs ${amount(FAUCET_ETH)} test ETH`]}
            stage={stage(2)}
            action={
              me &&
              !mine && (
                <button type="button" className={`pill sm ${funded ? "" : "solid"}`} onClick={getReact} disabled={!!busy || shortOfEth}>
                  {busy === "faucet" ? "Waiting for your wallet…" : `Get ${amount(FAUCET_ETH * 100n)} lREACT for ${amount(FAUCET_ETH)} ETH`}
                </button>
              )
            }
          >
            Jobs are paid for in lREACT, Reactive's testnet token. Reactive's faucet contract on {dest} pays 100 lREACT for each ETH sent to it; {amount(NEEDED)} covers this walkthrough.
            {me && shortOfEth && !funded && !mine && (
              <span className="message">
                This wallet needs about {amount(FAUCET_ETH + parseEther("0.0002"))} ETH on {dest} first.{" "}
                <a className="link" href="https://docs.base.org/base-chain/tools/network-faucets" target="_blank" rel="noreferrer">
                  Base lists the faucets
                </a>
                .
              </span>
            )}
            {faucetTx && (
              <span className={`message ${funded ? "ok" : ""}`}>
                Requested in <Tx chainId={DEST_CHAIN_ID} hash={faucetTx} />. {funded ? "The lREACT has arrived." : `The lREACT arrives on ${lasna.name} within a minute or so; this page will notice.`}
              </span>
            )}
            {failed(2)}
          </Step>

          <Step
            n={3}
            title="Register the sample upkeep"
            tags={[`On ${lasna.name}`, `Holds ${amount(JOB_FUND)} lREACT, refundable`]}
            stage={stage(3)}
            action={
              me &&
              !mine && (
                <button type="button" className={`pill sm ${funded ? "solid" : ""}`} onClick={register} disabled={!!busy || !funded}>
                  {busy === "register" ? "Waiting for your wallet…" : `Register it with ${amount(JOB_FUND)} lREACT`}
                </button>
              )
            }
          >
            One transaction on {lasna.name} creates your job and funds it: wake <code>UpkeepCounter</code> whenever WETH on {dest} emits an event from your wallet. Nothing is deployed and the upkeep is not touched.
            {mine && (
              <span className="message ok">
                Job {mine.id.toString()} is yours{registered && same(String(registered.jobId), String(mine.id)) ? <> (registered in <Tx chainId={lasna.id} hash={registered.tx} />, forwarder <Addr chainId={DEST_CHAIN_ID} address={registered.forwarder} />)</> : null}. It holds{" "}
                {amount(mine.balance)} lREACT and listens for WETH <code>{source.event}</code> events from your wallet.{mine.status === "off" ? " It is switched off because its balance is under the floor: add funds in the jobs table, or cancel it below." : ""}
              </span>
            )}
            {failed(3)}
          </Step>

          <Step
            n={4}
            title="Send the event"
            tags={[`On ${dest}`, "Costs gas only"]}
            stage={stage(4)}
            action={
              mine && (
                <button type="button" className={`pill sm ${eventTx && !settled ? "" : stage(4) === "now" ? "solid" : ""}`} onClick={sendEvent} disabled={!!busy || mine.status !== "active" || (!!eventTx && !settled && !unseen)}>
                  {busy === "event" ? "Waiting for your wallet…" : unseen ? "Send it again" : eventTx && !settled ? "Waiting for the loop…" : eventTx ? "Send another" : `Send a WETH ${source.noun}`}
                </button>
              )
            }
          >
            {source.text} on {dest} costs only gas and emits the <code>{source.event}</code> event your job listens for. Reactive hands it to the hub, the hub calls back, and the runner checks and performs.
            {eventTx && (
              <span className="try-track">
                <span className="hop done">
                  <i>Event</i>
                  <Tx chainId={DEST_CHAIN_ID} hash={eventTx} />
                </span>
                <span className={`hop ${loop ? "done" : "wait"}`}>
                  <i>Hub reacted</i>
                  {loop ? <Tx chainId={lasna.id} hash={loop.reactionTx} /> : <em>watching {lasna.name}…</em>}
                </span>
                <span className={`hop ${performedTx ? "done" : "wait"}`}>
                  <i>{loop?.outcome && loop.outcome !== "performed" ? `Upkeep: ${loop.outcome}` : "Upkeep performed"}</i>
                  {performedTx ? <Tx chainId={DEST_CHAIN_ID} hash={performedTx} /> : <em>{loop ? "callback on its way…" : "–"}</em>}
                </span>
                <span className={`hop ${settled ? "done" : "wait"}`}>
                  <i>Settled and billed</i>
                  {settled ? <Tx chainId={lasna.id} hash={loop!.settledTx} /> : <em>–</em>}
                </span>
              </span>
            )}
            {unseen && (
              <span className="message">
                Nothing after {waited} seconds. A job registered moments ago may not have reached Reactive's nodes when the event went out. Send it again; the first one cost only gas.
              </span>
            )}
            {eventTx && settled && (
              <span className="message ok">
                Done{took ? <>: performed {took.seconds <= 0 ? "within a second" : `${took.seconds} s`} after your event ({took.blocks} {dest} blocks later)</> : null}. The counter reads {counter?.toString() ?? "…"}. The loop is also in Recent loops
                above.
              </span>
            )}
            {failed(4)}
          </Step>

          <Step
            n={5}
            title="Take back what is left"
            tags={[`On ${lasna.name}`, "Costs gas only"]}
            stage={refund && !mine ? "done" : stage(5)}
            action={
              mine && (
                <button type="button" className={`pill sm ${stage(5) === "now" ? "solid" : ""}`} onClick={cancel} disabled={!!busy || mine.inflight > 0n}>
                  {busy === "cancel" ? "Waiting for your wallet…" : "Cancel and refund"}
                </button>
              )
            }
          >
            Cancelling the job sends its unspent balance back to your wallet. A loop costs about 0.05 lREACT, so most of the {amount(JOB_FUND)} comes back.
            {refund && !mine && (
              <span className="message ok">
                Job {refund.jobId.toString()} cancelled and refunded in <Tx chainId={lasna.id} hash={refund.tx} />. To keep an upkeep of your own running, register it below.
              </span>
            )}
            {failed(5)}
          </Step>
        </ol>
      </div>
    </section>
  );
}
