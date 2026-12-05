// Deploys Valtrex and the demo upkeep, step by step. Safe to re-run: every step first checks what
// already exists (deployments/<name>.json plus the chain itself) and only does what is missing.
//
//   npm run deploy -- --plan                    show balances and what would be spent, send nothing
//   npm run deploy                              do it
//   npm run deploy -- --defer-runner-funding    leave the runner unfunded (used by the retry scenario)

import { formatEther, formatGwei, parseEther, parseEventLogs, parseGwei, type Address } from "viem";
import { erc20Abi, faucetAbi, payableBridgeAbi, TRANSFER_TOPIC } from "./abis.js";
import {
  account,
  artifact,
  CRON_TOPICS,
  deploy,
  destination,
  lasna,
  loadState,
  mined,
  reader,
  REACTIVE_IGNORE,
  saveState,
  signer,
  sleep,
} from "./env.js";

const planOnly = process.argv.includes("--plan");
const deferRunnerFunding = process.argv.includes("--defer-runner-funding");

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);

const cron = process.env.CRON ?? "10";
const cronTopic = CRON_TOPICS[cron];
if (cronTopic === undefined) throw new Error(`CRON must be one of ${Object.keys(CRON_TOPICS).join(", ")}`);

// Every amount can be set from the environment. The defaults are the smallest run that still shows
// everything: about 0.01 ETH on the destination chain in total, 0.009 of it turned into 0.9 lREACT.
const amount = {
  /** lREACT the deployer should hold on Lasna before deploying. The faucet gives 100 lREACT per ETH. */
  targetReact: parseEther(process.env.TARGET_REACT ?? "0.9"),
  hubSeed: parseEther(process.env.HUB_SEED ?? "0.01"),
  /** ETH prepaid to Reactive's callback proxy for the runner. One callback costs about a millionth of an ETH. */
  runnerFund: parseEther(process.env.RUNNER_FUND ?? "0.0003"),
  monitorJob: parseEther(process.env.MONITOR_JOB_FUND ?? "0.2"),
  /** The hub's floor for a job's balance, and what a job pays per unit of destination gas. */
  // At least what one loop is charged (about 0.047 lREACT, 0.058 for a job's first), so that a job which
  // is still switched on can always pay for the loop it is woken for.
  minJobBalance: parseEther(process.env.MIN_JOB_BALANCE ?? "0.06"),
  callbackGasPrice: parseGwei(process.env.CALLBACK_GAS_PRICE_GWEI ?? "1"),
  /** The demo wallet is kept at or above `min` WETH by topping it up to `level`. */
  min: parseEther(process.env.WATCH_MIN ?? "0.00001"),
  level: parseEther(process.env.WATCH_LEVEL ?? "0.00002"),
  /** Left on the destination chain for gas after everything else. */
  gasReserve: parseEther(process.env.DEST_GAS_RESERVE ?? "0.0003"),
};

/** Gas each Lasna step took when rehearsed on a fork. Only used to print the plan. */
const LASNA_GAS = { hub: 4_750_000n, setRunner: 60_000n, setLimits: 40_000n, setCallbackGasPrice: 50_000n, registerJob: 380_000n };
/** What one loop was charged to its job in rehearsal, in lREACT. */
const LOOP_CHARGE = parseEther("0.045");

const me = account().address;
const L = { read: reader(lasna), write: signer(lasna) };
const D = { read: reader(dest.chain), write: signer(dest.chain) };
const hubArt = artifact("ValtrexHub");
const runnerArt = artifact("ValtrexRunner");
const monitorArt = artifact("ERC20BalanceMonitor");

const state = loadState();
state.deployer ??= me;
state.cron ??= cron;
const d = (state.destinations[String(destId)] ??= {});
d.weth ??= dest.weth;

async function main() {
  const [reactBal, ethBal] = await Promise.all([L.read.getBalance({ address: me }), D.read.getBalance({ address: me })]);
  console.log(`Deployer ${me}`);
  console.log(`  ${lasna.name}: ${formatEther(reactBal)} lREACT`);
  console.log(`  ${dest.chain.name}: ${formatEther(ethBal)} ETH`);

  // ------------------------------------------------------------ 1. lREACT
  // A faucet request that was sent but not yet seen on Lasna is waited for, never sent twice.
  const pending = state.faucet && !state.faucet.arrived ? state.faucet : undefined;
  const reactShort = state.hub || pending ? 0n : reactBal >= amount.targetReact ? 0n : amount.targetReact - reactBal;
  const faucetEth = reactShort / 100n;
  const destSteps: [string, bigint][] = [
    [`faucet: ${formatEther(faucetEth)} ETH becomes ${formatEther(reactShort)} lREACT on Lasna`, faucetEth],
    ["prepaid callback fees for the runner", d.runnerFunded || deferRunnerFunding ? 0n : amount.runnerFund],
    ["WETH for the demo wallet and the monitor", d.monitorFundedTx ? 0n : amount.level * 2n],
    ["gas for the deployments and the demo's transfers", amount.gasReserve],
  ];
  const destNeeds = destSteps.reduce((sum, [, v]) => sum + v, 0n);

  const [lasnaGasPrice, destGasPrice] = await Promise.all([L.read.getGasPrice(), D.read.getGasPrice()]);
  const gasCost = (gas: bigint) => gas * lasnaGasPrice;
  const lasnaSteps: [string, bigint][] = [
    [`deploy ValtrexHub (about ${LASNA_GAS.hub.toLocaleString()} gas)`, state.hub ? 0n : gasCost(LASNA_GAS.hub)],
    ["treasury seed sent with it", state.hub ? 0n : amount.hubSeed],
    ["setRunner, setLimits, setCallbackGasPrice", d.runnerRegistered ? 0n : gasCost(LASNA_GAS.setRunner + LASNA_GAS.setLimits + LASNA_GAS.setCallbackGasPrice)],
    ["registerJob for the monitor (gas)", state.jobs.monitor ? 0n : gasCost(LASNA_GAS.registerJob)],
    ["the monitor job's balance", state.jobs.monitor ? 0n : amount.monitorJob],
  ];
  const lasnaNeeds = lasnaSteps.reduce((sum, [, v]) => sum + v, 0n);
  const reactAfterFaucet = reactBal + reactShort + (pending ? BigInt(pending.eth) * 100n : 0n);

  const row = (label: string, value: bigint, unit: string) => console.log(`  ${label.padEnd(58)} ${formatEther(value).padStart(10)} ${unit}`);
  console.log(`\nPlan on ${dest.chain.name} (gas price ${formatGwei(destGasPrice)} gwei)`);
  for (const [label, value] of destSteps) if (value > 0n) row(label, value, "ETH");
  row("total", destNeeds, "ETH");
  console.log(`\nPlan on ${lasna.name} (gas price ${formatGwei(lasnaGasPrice)} gwei)`);
  for (const [label, value] of lasnaSteps) if (value > 0n) row(label, value, "lREACT");
  row("total", lasnaNeeds, "lREACT");
  if (reactAfterFaucet >= lasnaNeeds) {
    const spare = reactAfterFaucet - lasnaNeeds;
    const floorRoom = amount.monitorJob > amount.minJobBalance ? (amount.monitorJob - amount.minJobBalance) / LOOP_CHARGE : 0n;
    row("left in the wallet afterwards, for scenarios", spare, "lREACT");
    console.log(`  The monitor job's balance covers about ${floorRoom} loops (a loop is charged about ${formatEther(LOOP_CHARGE)} lREACT,`);
    console.log(`  and the job is switched off below ${formatEther(amount.minJobBalance)}). \`npm run scenario -- crosschain\` needs about 0.16 in the wallet.`);
  }

  if (ethBal < destNeeds) {
    console.log(`\n✗ Not enough ETH on ${dest.chain.name}: have ${formatEther(ethBal)}, need about ${formatEther(destNeeds)}.`);
    console.log(`  Send testnet ETH to ${me} and run this again, or lower TARGET_REACT.`);
    process.exit(planOnly ? 0 : 1);
  }
  if (reactAfterFaucet < lasnaNeeds) {
    console.log(`\n✗ ${formatEther(reactAfterFaucet)} lREACT will not cover the ${formatEther(lasnaNeeds)} planned on ${lasna.name}.`);
    console.log(`  Raise TARGET_REACT, or lower MONITOR_JOB_FUND / HUB_SEED.`);
    process.exit(planOnly ? 0 : 1);
  }
  if (planOnly) return;

  if (faucetEth > 0n) {
    if (!dest.faucet) throw new Error(`${dest.chain.name} has no lREACT faucet; fund ${me} on Lasna another way.`);
    console.log(`\n[1] Getting lREACT: ${formatEther(faucetEth)} ETH to Reactive's faucet`);
    const hash = await D.write.writeContract({ address: dest.faucet, abi: faucetAbi, functionName: "request", args: [me], value: faucetEth });
    state.faucet = { txHash: hash, eth: faucetEth.toString(), lasnaBefore: reactBal.toString() };
    saveState(state);
    await mined(dest.chain, hash, "faucet request");
  }
  if (state.faucet && !state.faucet.arrived) {
    // Nothing is deployed until the lREACT is really there: everything after this point spends it.
    const want = BigInt(state.faucet.lasnaBefore) + (BigInt(state.faucet.eth) * 100n * 9n) / 10n;
    console.log(`  waiting for the lREACT to arrive on ${lasna.name}…`);
    for (let i = 0; ; i++) {
      const now = await L.read.getBalance({ address: me });
      if (now >= want) {
        console.log(`  ✓ ${formatEther(now)} lREACT on Lasna`);
        state.faucet.arrived = true;
        saveState(state);
        break;
      }
      if (i > 180) throw new Error(`The lREACT has not arrived after 15 minutes (faucet request ${state.faucet.txHash}). Run this again later: it will wait, not pay twice.`);
      await sleep(5_000);
    }
  }

  // --------------------------------------------------------------- 2. hub
  if (!state.hub) {
    console.log(`\n[2] ValtrexHub on ${lasna.name} (timer: Cron${cron}, treasury seed ${formatEther(amount.hubSeed)} lREACT)`);
    state.hub = await deploy(lasna, "ValtrexHub", hubArt, [cronTopic], amount.hubSeed);
    saveState(state);
  }
  const hub = state.hub.address;

  // ------------------------------------------------------------ 3. runner
  if (!d.runner) {
    console.log(`\n[3] ValtrexRunner on ${dest.chain.name}`);
    d.runner = await deploy(dest.chain, "ValtrexRunner", runnerArt, [dest.callbackProxy, hub]);
    saveState(state);
  }
  const runner = d.runner.address;

  const registered = (await L.read.readContract({ address: hub, abi: hubArt.abi, functionName: "runnerOf", args: [BigInt(destId)] })) as Address;
  if (registered.toLowerCase() !== runner.toLowerCase()) {
    if (BigInt(registered) !== 0n) throw new Error(`Hub already has a different runner for ${destId}: ${registered}`);
    console.log(`\n[4] Telling the hub about the runner`);
    const hash = await L.write.writeContract({ address: hub, abi: hubArt.abi, functionName: "setRunner", args: [BigInt(destId), runner] });
    await mined(lasna, hash, "setRunner");
    d.runnerRegistered = hash;
    saveState(state);
  }

  // The hub's defaults suit a funded deployment. A frugal one wants a lower floor, and every
  // deployment wants jobs to pay for the destination gas their callbacks reserve.
  const [floorNow, priceNow] = (await Promise.all([
    L.read.readContract({ address: hub, abi: hubArt.abi, functionName: "minJobBalance" }),
    L.read.readContract({ address: hub, abi: hubArt.abi, functionName: "callbackGasPrice", args: [BigInt(destId)] }),
  ])) as [bigint, bigint];
  if (floorNow !== amount.minJobBalance) {
    const [retryAfterBlocks, maxAttempts, premium] = (await Promise.all(
      ["retryAfterBlocks", "maxAttempts", "premiumPerMille"].map((functionName) => L.read.readContract({ address: hub, abi: hubArt.abi, functionName })),
    )) as [number, number, number];
    const hash = await L.write.writeContract({ address: hub, abi: hubArt.abi, functionName: "setLimits", args: [retryAfterBlocks, maxAttempts, amount.minJobBalance, premium] });
    await mined(lasna, hash, `setLimits: a job needs at least ${formatEther(amount.minJobBalance)} lREACT`);
    d.limitsTx = hash;
    saveState(state);
  }
  if (priceNow !== amount.callbackGasPrice) {
    const hash = await L.write.writeContract({ address: hub, abi: hubArt.abi, functionName: "setCallbackGasPrice", args: [BigInt(destId), amount.callbackGasPrice] });
    await mined(lasna, hash, `setCallbackGasPrice: jobs pay ${formatGwei(amount.callbackGasPrice)} gwei of lREACT per unit of gas on ${dest.chain.name}`);
    d.callbackGasPriceTx = hash;
    saveState(state);
  }

  if (!d.runnerFunded && !deferRunnerFunding) {
    console.log(`\n[5] Prepaying ${formatEther(amount.runnerFund)} ETH of callback fees for the runner`);
    const hash = await D.write.writeContract({
      address: dest.callbackProxy,
      abi: payableBridgeAbi,
      functionName: "depositTo",
      args: [runner],
      value: amount.runnerFund,
    });
    await mined(dest.chain, hash, "depositTo(runner)");
    d.runnerFunded = hash;
    saveState(state);
  }

  // ------------------------------------------------- 4. the demo upkeep
  const forwarderOf = async (jobId: bigint) =>
    (await D.read.readContract({ address: runner, abi: runnerArt.abi, functionName: "forwarderOf", args: [jobId] })) as Address;

  if (!d.monitor) {
    console.log(`\n[6] Chainlink ERC20BalanceMonitor (unmodified) on ${dest.chain.name}, watching WETH`);
    // Its "keeper registry" (the one address allowed to perform it) starts as the deployer. The job's
    // forwarder is authorised further down, once the job exists: a job id is only yours after you have it.
    d.monitor = await deploy(dest.chain, "ERC20BalanceMonitor", monitorArt, [dest.weth, me, 0n]);
    saveState(state);
  }
  const monitor = d.monitor.address;

  const watchList = (await D.read.readContract({ address: monitor, abi: monitorArt.abi, functionName: "getWatchList" })) as Address[];
  if (watchList.length === 0) {
    const hash = await D.write.writeContract({
      address: monitor,
      abi: monitorArt.abi,
      functionName: "setWatchList",
      args: [[me], [amount.min], [amount.level]],
    });
    await mined(dest.chain, hash, `watch ${me}: keep at least ${formatEther(amount.min)} WETH, top up to ${formatEther(amount.level)}`);
    d.watchListTx = hash;
    saveState(state);
  }

  const wethOf = (who: Address) => D.read.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const [myWeth, monitorWeth] = await Promise.all([wethOf(me), wethOf(monitor)]);
  const wantMine = amount.level;
  const wantMonitor = amount.level;
  const toWrap = (myWeth < wantMine ? wantMine - myWeth : 0n) + (monitorWeth < wantMonitor ? wantMonitor - monitorWeth : 0n);
  if (toWrap > 0n) {
    console.log(`\n[7] Wrapping ${formatEther(toWrap)} ETH into WETH for the demo`);
    await mined(dest.chain, await D.write.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "deposit", value: toWrap }), "WETH deposit");
  }
  if (monitorWeth < wantMonitor) {
    const hash = await D.write.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "transfer", args: [monitor, wantMonitor - monitorWeth] });
    await mined(dest.chain, hash, "fund the monitor with WETH");
    d.monitorFundedTx = hash;
    saveState(state);
  }

  // ----------------------------------------------------------- 5. the job
  if (!state.jobs.monitor) {
    console.log(`\n[8] Registering the job: wake on WETH Transfer(from = ${me}) on ${dest.chain.name}`);
    const hash = await L.write.writeContract({
      address: hub,
      abi: hubArt.abi,
      functionName: "registerJob",
      args: [
        {
          chainId: BigInt(destId),
          target: monitor,
          checkData: "0x",
          gasLimit: 0n,
          heartbeat: 0,
          perLog: false,
          triggers: [
            { chainId: BigInt(destId), emitter: dest.weth, topic0: TRANSFER_TOPIC, topic1: BigInt(me), topic2: REACTIVE_IGNORE, topic3: REACTIVE_IGNORE },
          ],
        },
      ],
      value: amount.monitorJob,
    });
    const receipt = await mined(lasna, hash, `registerJob (funded with ${formatEther(amount.monitorJob)} lREACT)`);
    const [registeredEvent] = parseEventLogs({ abi: hubArt.abi, logs: receipt.logs, eventName: "JobRegistered" }) as unknown as { args: { jobId: bigint } }[];
    if (!registeredEvent) throw new Error("JobRegistered not found in receipt");
    const jobId = registeredEvent.args.jobId;
    state.jobs.monitor = { jobId: jobId.toString(), txHash: hash, block: receipt.blockNumber.toString(), forwarder: await forwarderOf(jobId), target: monitor };
    saveState(state);
  }

  // Chainlink's monitor only lets its "keeper registry" perform it. Now that the job is registered and
  // its id is known, that becomes this job's forwarder.
  const job = state.jobs.monitor;
  const keeper = (await D.read.readContract({ address: monitor, abi: monitorArt.abi, functionName: "getKeeperRegistryAddress" })) as Address;
  if (keeper.toLowerCase() !== job.forwarder.toLowerCase()) {
    const hash = await D.write.writeContract({ address: monitor, abi: monitorArt.abi, functionName: "setKeeperRegistryAddress", args: [job.forwarder] });
    await mined(dest.chain, hash, `monitor now trusts job ${job.jobId}'s forwarder ${job.forwarder}`);
  }

  // ------------------------------------- 6. upkeeps for the other job types
  if (!d.counter) {
    console.log(`\n[9] Chainlink UpkeepCounter and LogUpkeepCounter (unmodified) for the timer and log-trigger jobs`);
    d.counter = await deploy(dest.chain, "UpkeepCounter", artifact("UpkeepCounter"), [10n ** 12n, 0n]);
    saveState(state);
  }
  if (!d.logCounter) {
    d.logCounter = await deploy(dest.chain, "LogUpkeepCounter", artifact("LogUpkeepCounter"), [10n ** 12n]);
    saveState(state);
  }

  saveState(state);
  console.log(`\nDone. Hub ${hub} on ${lasna.name}; runner ${runner}, monitor ${monitor} on ${dest.chain.name}; job ${job.jobId}.`);
  console.log(`Next: npm run health, then npm run loops -- <count>`);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});

