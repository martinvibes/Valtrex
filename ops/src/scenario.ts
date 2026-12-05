// Exercises the behaviours a plain loop does not show, on the deployed contracts, and records the
// transactions as evidence in evidence/<deployment>/scenarios.json.
//
//   npm run scenario -- burst       three events at once are answered by two callbacks, not three
//   npm run scenario -- heartbeat   a job with no events at all, run on a timer; then cancelled and refunded
//   npm run scenario -- log         a Chainlink log-trigger upkeep: one run per matching log
//   npm run scenario -- poke        a check requested by hand from Reactive
//   npm run scenario -- crosschain  an event on one chain wakes an upkeep on another

import { formatEther, parseEther, parseEventLogs, toEventSelector, type Address, type Hex } from "viem";
import { erc20Abi } from "./abis.js";
import { account, artifact, chainById, deploy, destination, lasna, loadState, mined, ORIGINS, reader, REACTIVE_IGNORE, saveState, signer, sleep } from "./env.js";
import { balanceMonitorAbi, hubAbi, logUpkeepCounterAbi, upkeepCounterAbi } from "./generated/abi.js";
import { clients, followDispatch, readEvidence, writeEvidence, type DispatchTrace, type ScenarioRecord } from "./loop.js";

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const c = clients(state, destId);
const d = state.destinations[String(destId)]!;
const me = account().address;
const L = signer(lasna);
const D = signer(dest.chain);
const hub = { address: c.hub, abi: hubAbi } as const;

const dispatchCount = () => c.L.readContract({ ...hub, functionName: "dispatchCount" });

function save(record: ScenarioRecord) {
  const all = readEvidence<ScenarioRecord[]>("scenarios.json", []).filter((s) => s.name !== record.name);
  all.push(record);
  writeEvidence("scenarios.json", all);
  console.log(`\n${record.name}: ${record.summary}`);
}

const traceTxs = (label: string, t: DispatchTrace) => [
  ...t.attempts.map((a) => ({ label: `${label}: reaction (${a.cause}${a.attempt > 1 ? `, attempt ${a.attempt}` : ""})`, chainId: lasna.id, txHash: a.txHash })),
  ...(t.callback ? [{ label: `${label}: callback, ${t.callback.outcome}`, chainId: destId, txHash: t.callback.txHash }] : []),
  ...(t.settled ? [{ label: `${label}: settled`, chainId: lasna.id, txHash: t.settled.txHash }] : []),
];

async function register(name: string, params: { target: Address; heartbeat: number; perLog: boolean; triggers: { chainId?: number; emitter: Address; topic0: bigint; topic1?: bigint }[] }, fund: bigint) {
  const existing = state.jobs[name];
  if (existing) {
    const job = await c.L.readContract({ ...hub, functionName: "getJob", args: [BigInt(existing.jobId)] });
    if (!job.cancelled) return { jobId: BigInt(existing.jobId), txHash: existing.txHash, fresh: false };
  }
  const hash = await L.writeContract({
    ...hub,
    functionName: "registerJob",
    args: [
      {
        chainId: BigInt(destId),
        target: params.target,
        checkData: "0x",
        gasLimit: 0n,
        heartbeat: params.heartbeat,
        perLog: params.perLog,
        triggers: params.triggers.map((t) => ({ chainId: BigInt(t.chainId ?? destId), emitter: t.emitter, topic0: t.topic0, topic1: t.topic1 ?? REACTIVE_IGNORE, topic2: REACTIVE_IGNORE, topic3: REACTIVE_IGNORE })),
      },
    ],
    value: fund,
  });
  const receipt = await mined(lasna, hash, `registerJob "${name}" funded with ${formatEther(fund)} lREACT`);
  const [ev] = parseEventLogs({ abi: hubAbi, logs: receipt.logs, eventName: "JobRegistered" });
  if (!ev) throw new Error("JobRegistered not found");
  const forwarder = await c.D.readContract({ address: c.runner, abi: [{ type: "function", name: "forwarderOf", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] }] as const, functionName: "forwarderOf", args: [ev.args.jobId] });
  state.jobs[name] = { jobId: ev.args.jobId.toString(), txHash: hash, block: receipt.blockNumber.toString(), forwarder, target: params.target };
  saveState(state);
  return { jobId: ev.args.jobId, txHash: hash, fresh: true };
}

/** Cancels a job and collects everything it is owed, waiting out any dispatch still in flight. */
async function cancelAndRefund(jobId: bigint) {
  const txs: Hex[] = [];
  for (let i = 0; i < 20; i++) {
    const job = await c.L.readContract({ ...hub, functionName: "getJob", args: [jobId] });
    if (job.cancelled && job.balance === 0n) break;
    if (job.cancelled && job.inflight !== 0n) {
      await sleep(5_000);
      continue;
    }
    const hash = await L.writeContract({ ...hub, functionName: "cancelJob", args: [jobId] });
    await mined(lasna, hash, `cancelJob ${jobId}`);
    txs.push(hash);
  }
  return txs;
}

// ------------------------------------------------------------------ burst
async function burst() {
  const job = state.jobs.monitor!;
  const jobId = BigInt(job.jobId);
  const [, min] = await c.D.readContract({ address: job.target, abi: balanceMonitorAbi, functionName: "getAccountInfo", args: [me] });
  const balance = await c.D.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [me] });
  if (balance < min) throw new Error("wallet is below the minimum already; run a normal loop first");
  const low = min - min / 10n;

  const [before, lasnaFrom, nonce] = await Promise.all([dispatchCount(), c.L.getBlockNumber(), c.D.getTransactionCount({ address: me, blockTag: "pending" })]);
  const sentAt = Date.now();
  // Three transfers back to back, without waiting: the first makes the wallet need a top-up, the
  // other two are further events on the same job arriving while that check is still in flight.
  const amounts = [balance - low, 1n, 1n];
  const hashes: Hex[] = [];
  for (let i = 0; i < amounts.length; i++) {
    hashes.push(await D.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "transfer", args: [job.target, amounts[i]!], nonce: nonce + i, gas: 100_000n }));
  }
  const receipts = await Promise.all(hashes.map((h) => c.D.waitForTransactionReceipt({ hash: h, pollingInterval: 300 })));
  console.log(`  3 transfers mined in block(s) ${[...new Set(receipts.map((r) => r.blockNumber.toString()))].join(", ")}`);

  const destFrom = receipts[0]!.blockNumber;
  const first = await followDispatch(c, { jobId, afterDispatchId: before, lasnaFrom, destFrom, sentAt, onPhase: (p) => console.log(`  first:  ${p}`) });
  if (!first?.settled) throw new Error("the first dispatch did not settle");
  const second = await followDispatch(c, { jobId, afterDispatchId: BigInt(first.dispatchId), lasnaFrom, destFrom, sentAt, timeoutMs: 120_000, onPhase: (p) => console.log(`  second: ${p}`) });
  await sleep(8_000);
  const made = (await dispatchCount()) - before;

  save({
    name: "Burst of events",
    ran: new Date().toISOString(),
    jobId: job.jobId,
    summary:
      `Three watched events were sent back to back. The hub answered them with ${made} callback${made === 1n ? "" : "s"}, not three: one for the first event, ` +
      `and ${second ? `one follow-up check (${second.settled?.outcome ?? "unsettled"}) covering everything that arrived while the first was in flight` : "no follow-up"}. ` +
      `A job is a level to keep, not a queue of events, so the cost of a burst is bounded.`,
    txs: [...hashes.map((h, i) => ({ label: `event ${i + 1}`, chainId: destId, txHash: h })), ...traceTxs("first check", first), ...(second ? traceTxs("follow-up check", second) : [])],
    traces: second ? [first, second] : [first],
  });
}

// -------------------------------------------------------------- heartbeat
async function heartbeat() {
  if (!d.counter) throw new Error("UpkeepCounter is not deployed; run `npm run deploy`");
  const beats = Number(process.env.BEATS ?? 3);
  const every = Number(process.env.HEARTBEAT ?? 2);
  const counter = { address: d.counter.address, abi: upkeepCounterAbi } as const;
  const startCount = await c.D.readContract({ ...counter, functionName: "counter" });
  const [before, lasnaFrom, destFrom] = await Promise.all([dispatchCount(), c.L.getBlockNumber(), c.D.getBlockNumber()]);

  const { jobId, txHash } = await register("heartbeat", { target: d.counter.address, heartbeat: every, perLog: false, triggers: [] }, parseEther(process.env.HEARTBEAT_FUND ?? "0.12"));
  const sentAt = Date.now();
  const traces: DispatchTrace[] = [];
  let after = before;
  let refundTxs: Hex[] = [];
  try {
    for (let i = 1; i <= beats; i++) {
      const t = await followDispatch(c, { jobId, afterDispatchId: after, lasnaFrom, destFrom, sentAt, onPhase: (p) => console.log(`  beat ${i}: ${p}`) });
      if (!t?.settled) throw new Error(`beat ${i} did not settle`);
      traces.push(t);
      after = BigInt(t.dispatchId);
    }
  } finally {
    // Whatever happened, the job is not left running on a timer that is paid for on every tick.
    refundTxs = await cancelAndRefund(jobId);
  }
  const endCount = await c.D.readContract({ ...counter, functionName: "counter" });
  const gaps = traces.slice(1).map((t, i) => Number(BigInt(t.attempts[0]!.block) - BigInt(traces[i]!.attempts[0]!.block)));

  save({
    name: "Timer job",
    ran: new Date().toISOString(),
    jobId: jobId.toString(),
    summary:
      `A job with no events to wait for: Chainlink's \`UpkeepCounter\`, unmodified, checked every ${every} ticks of Reactive's Cron${state.cron} timer. ` +
      `It ran ${traces.length} times (the counter went from ${startCount} to ${endCount})${gaps.length ? `, ${gaps.join(" and ")} Reactive blocks apart` : ""}, ` +
      `then the owner cancelled it and was refunded what was left. The hub only subscribes to the timer while a job like this exists.`,
    txs: [{ label: "register", chainId: lasna.id, txHash }, ...traces.flatMap((t, i) => traceTxs(`beat ${i + 1}`, t)), ...refundTxs.map((h) => ({ label: "cancel and refund", chainId: lasna.id, txHash: h }))],
    traces,
  });
}

// -------------------------------------------------------------------- log
async function logTrigger() {
  if (!d.logCounter) throw new Error("LogUpkeepCounter is not deployed; run `npm run deploy`");
  const lc = { address: d.logCounter.address, abi: logUpkeepCounterAbi } as const;
  const SIG_TRIGGER_0 = 0x3d53a39550e04688065827f3bb86584cb007ab9ebca7ebd528e7301c9c31eb5dn; // Trigger()
  const SIG_TRIGGER_1 = 0x57b1de35764b0939dde00771c7069cdf8d6a65d6a175623f19aa18784fd4c6dan; // Trigger(uint256)

  const txs: ScenarioRecord["txs"] = [];
  // Chainlink's test upkeep re-emits its trigger every time it is performed, which would loop for
  // ever. It has a switch for that; turn it off so one log means one run.
  if (await c.D.readContract({ ...lc, functionName: "autoExecution" })) {
    const hash = await D.writeContract({ ...lc, functionName: "setAuto", args: [false] });
    await mined(dest.chain, hash, "LogUpkeepCounter.setAuto(false)");
  }
  const startCount = await c.D.readContract({ ...lc, functionName: "counter" });
  const { jobId, txHash } = await register(
    "log",
    { target: d.logCounter.address, heartbeat: 0, perLog: true, triggers: [{ emitter: d.logCounter.address, topic0: SIG_TRIGGER_0 }, { emitter: d.logCounter.address, topic0: SIG_TRIGGER_1 }] },
    parseEther(process.env.LOG_FUND ?? "0.25"),
  );
  txs.push({ label: "register", chainId: lasna.id, txHash });
  await sleep(6_000); // let Reactive pick up the new subscriptions

  const [before, lasnaFrom] = await Promise.all([dispatchCount(), c.L.getBlockNumber()]);
  const sentAt = Date.now();
  const hash = await D.writeContract({ ...lc, functionName: "start" });
  const receipt = await mined(dest.chain, hash, "LogUpkeepCounter.start(): one transaction, four logs, two of them watched");
  txs.push({ label: "origin transaction with four logs", chainId: destId, txHash: hash });

  const traces: DispatchTrace[] = [];
  let after = before;
  let made = 0n;
  let refundTxs: Hex[] = [];
  try {
    for (let i = 1; i <= 2; i++) {
      const t = await followDispatch(c, { jobId, afterDispatchId: after, lasnaFrom, destFrom: receipt.blockNumber, sentAt, onPhase: (p) => console.log(`  log ${i}: ${p}`) });
      if (!t?.settled) throw new Error(`run ${i} did not settle`);
      traces.push(t);
      after = BigInt(t.dispatchId);
      txs.push(...traceTxs(`log ${i}`, t));
    }
    await sleep(8_000);
    made = (await dispatchCount()) - before;
  } finally {
    refundTxs = await cancelAndRefund(jobId);
  }
  const endCount = await c.D.readContract({ ...lc, functionName: "counter" });

  save({
    name: "Log-trigger job",
    ran: new Date().toISOString(),
    jobId: jobId.toString(),
    summary:
      `Chainlink's \`LogUpkeepCounter\`, unmodified, registered as a log-trigger upkeep: \`checkLog\` receives the log itself, rebuilt by the hub in Chainlink's own \`Log\` format. ` +
      `One transaction emitted four logs, two of which the job watches; the hub made exactly ${made} dispatches, one per watched log, and the counter went from ${startCount} to ${endCount}. ` +
      `The job was then cancelled and refunded.`,
    txs: [...txs, ...refundTxs.map((h) => ({ label: "cancel and refund", chainId: lasna.id, txHash: h }))],
    traces,
  });
}

// ------------------------------------------------------------------- poke
async function poke() {
  const job = state.jobs.monitor!;
  const jobId = BigInt(job.jobId);
  const [before, lasnaFrom, destFrom] = await Promise.all([dispatchCount(), c.L.getBlockNumber(), c.D.getBlockNumber()]);
  const sentAt = Date.now();
  const hash = await L.writeContract({ ...hub, functionName: "poke", args: [jobId] });
  await mined(lasna, hash, `poke(${jobId})`);
  const t = await followDispatch(c, { jobId, afterDispatchId: before, lasnaFrom, destFrom, sentAt, onPhase: (p) => console.log(`  ${p}`) });
  if (!t) throw new Error("no dispatch followed the poke");
  save({
    name: "Manual check",
    ran: new Date().toISOString(),
    jobId: job.jobId,
    summary:
      `The job's owner asked for a check by calling \`poke\` on the hub, with no event involved. The callback is requested from an ordinary transaction rather than from inside a reaction. ` +
      `Outcome: ${t.settled?.outcome ?? (t.abandoned ? "abandoned" : "unsettled")}${t.attempts.length > 1 ? ` after ${t.attempts.length} attempts` : ""}.`,
    txs: [{ label: "poke", chainId: lasna.id, txHash: hash }, ...traceTxs("check", t)],
    traces: [t],
  });
}

// ------------------------------------------------------------- crosschain
/** The first chain other than the upkeep's on which this wallet can pay for one small transaction. */
async function pickOrigin(): Promise<number> {
  if (process.env.ORIGIN_CHAIN) return Number(process.env.ORIGIN_CHAIN);
  for (const id of [1301, 11155111]) {
    if (id === destId || !ORIGINS[id]?.weth) continue;
    try {
      if ((await reader(ORIGINS[id]!.chain).getBalance({ address: me })) >= parseEther("0.0001")) return id;
    } catch {
      /* an unreachable RPC is the same as no funds: try the next chain */
    }
  }
  return lasna.id;
}

async function crosschain() {
  if (!d.counter) throw new Error("UpkeepCounter is not deployed; run `npm run deploy`");
  const origin = await pickOrigin();
  if (origin === destId) throw new Error("ORIGIN_CHAIN is the upkeep's own chain; pick another");
  const originChain = chainById(origin);
  const counter = { address: d.counter.address, abi: upkeepCounterAbi } as const;

  // What the job watches, and the one transaction that will set it off.
  //  - On another EVM testnet: a WETH transfer made by this wallet. A transfer of zero to itself is
  //    enough to emit the event, so the wallet needs gas there and nothing else.
  //  - On Reactive itself (no second chain's gas needed, and still not the upkeep's chain): a second
  //    copy of Chainlink's UpkeepCounter, deployed there as an event source. Performing it by hand
  //    emits PerformingUpkeep. The hub refuses its own events as triggers, so it cannot serve here.
  const weth = ORIGINS[origin]?.weth;
  const onReactive = origin === lasna.id;
  let watched: { chainId: number; emitter: Address; topic0: bigint; topic1: bigint };
  let what: string;
  let sendEvent: () => Promise<Hex>;
  if (onReactive) {
    state.eventSources ??= {};
    if (!state.eventSources[String(origin)]) {
      state.eventSources[String(origin)] = await deploy(lasna, "UpkeepCounter on Reactive, as an event source", artifact("UpkeepCounter"), [10n ** 12n, 0n]);
      saveState(state);
    }
    const source = state.eventSources[String(origin)]!.address;
    watched = { chainId: origin, emitter: source, topic0: BigInt(toEventSelector("PerformingUpkeep(address,uint256,uint256,uint256,uint256)")), topic1: BigInt(me) };
    what = "the `PerformingUpkeep` event of a second `UpkeepCounter`";
    sendEvent = () => L.writeContract({ address: source, abi: upkeepCounterAbi, functionName: "performUpkeep", args: ["0x"] });
  } else {
    if (!weth) throw new Error(`No WETH address known on ${originChain.name}`);
    watched = { chainId: origin, emitter: weth, topic0: BigInt(toEventSelector("Transfer(address,address,uint256)")), topic1: BigInt(me) };
    what = "a WETH transfer from the deployer";
    sendEvent = () => signer(originChain).writeContract({ address: weth, abi: erc20Abi, functionName: "transfer", args: [me, 0n] });
  }
  console.log(`Origin: ${originChain.name} (${what.replaceAll("`", "")}). Upkeep: UpkeepCounter on ${dest.chain.name}.`);

  const startCount = await c.D.readContract({ ...counter, functionName: "counter" });
  const { jobId, txHash } = await register("crosschain", { target: d.counter.address, heartbeat: 0, perLog: false, triggers: [watched] }, parseEther(process.env.CROSSCHAIN_FUND ?? "0.08"));
  await sleep(10_000); // let Reactive start watching the new subscription

  const [before, lasnaFrom, destFrom] = await Promise.all([dispatchCount(), c.L.getBlockNumber(), c.D.getBlockNumber()]);
  const sentAt = Date.now();
  const originTx = await sendEvent();
  await mined(originChain, originTx, `the watched event on ${originChain.name}`);

  let t: DispatchTrace | null = null;
  let refundTxs: Hex[] = [];
  try {
    t = await followDispatch(c, { jobId, afterDispatchId: before, lasnaFrom, destFrom, sentAt, timeoutMs: 180_000, onPhase: (p) => console.log(`  ${p}`) });
  } finally {
    // The job's balance comes back whether or not the event was delivered.
    refundTxs = await cancelAndRefund(jobId);
  }
  if (!t?.settled) throw new Error(`the dispatch did not settle (the job was cancelled and refunded; origin transaction ${originTx})`);
  const endCount = await c.D.readContract({ ...counter, functionName: "counter" });

  save({
    name: "Event on another chain",
    ran: new Date().toISOString(),
    jobId: jobId.toString(),
    summary:
      `The event and the upkeep are on different chains. Chainlink's \`UpkeepCounter\` on ${dest.chain.name} was registered to wake on ${what} on ${originChain.name}. ` +
      `One such event was sent; Reactive handed it to the hub, and the upkeep ran on ${dest.chain.name} (outcome: ${t.settled.outcome}; the counter went from ${startCount} to ${endCount}). ` +
      `Chainlink Automation's log triggers could only watch the chain the upkeep was on. The job was then cancelled and refunded.`,
    txs: [
      { label: "register", chainId: lasna.id, txHash },
      { label: "origin event", chainId: origin, txHash: originTx },
      ...traceTxs("check", t),
      ...refundTxs.map((h) => ({ label: "cancel and refund", chainId: lasna.id, txHash: h })),
    ],
    traces: [t],
  });
}

const scenarios: Record<string, () => Promise<void>> = { burst, heartbeat, log: logTrigger, poke, crosschain };
const run = scenarios[process.argv[2] ?? ""];
if (!run) {
  console.error(`usage: npm run scenario -- <${Object.keys(scenarios).join(" | ")}>`);
  process.exit(1);
}
run().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
