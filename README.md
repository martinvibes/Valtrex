<a href="https://valtrex-reactive.vercel.app/"><img src="docs/readme/banner.png" alt="Valtrex. Keep the upkeep you already have. Chainlink upkeeps, unmodified, run by Reactive Network." width="100%"></a>

<p align="center">
  <a href="https://valtrex-reactive.vercel.app/"><b>Site</b></a>
  &nbsp;&nbsp;|&nbsp;&nbsp; <a href="https://valtrex-reactive.vercel.app/console/">Live console</a>
  &nbsp;&nbsp;|&nbsp;&nbsp; <a href="https://valtrex-reactive.vercel.app/console/#try">Try it yourself</a>
  &nbsp;&nbsp;|&nbsp;&nbsp; <a href="https://www.youtube.com/watch?v=5wfwh-yket8">Demo video</a>
  &nbsp;&nbsp;|&nbsp;&nbsp; <a href="evidence/testnet/LOOPS.md">Evidence</a>
</p>

<p align="center">
  <a href="https://github.com/martinvibes/Valtrex/actions/workflows/ci.yml"><img src="https://github.com/martinvibes/Valtrex/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  &nbsp; <code>Reactive Lasna</code> &nbsp; <code>Base Sepolia</code> &nbsp; <code>Solidity</code> &nbsp; <code>MIT</code>
</p>

**Keep the upkeep contract you already have.** Valtrex runs contracts written for Chainlink Automation
(`checkUpkeep` / `performUpkeep`, and log-trigger `checkLog`) on [Reactive Network](https://reactive.network),
unmodified. There is no bot to host and no off-chain workflow to write, and the check still runs on-chain.

Built for the Reactive Omni Buildathon, "Set It and Forget It" track.

<a href="evidence/testnet/LOOPS.md"><img src="docs/readme/stats.png" alt="4 of 4 recorded loops ran end to end on the public testnets. 1 second median from event to upkeep performed, against 9.5 seconds for a bot polling every 15 seconds. 108 tests. 61 of 61 injected faults caught." width="100%"></a>

## Watch the demo

<a href="https://www.youtube.com/watch?v=5wfwh-yket8"><img src="docs/readme/video.png" alt="Watch the Valtrex demo video on YouTube, 2 minutes 7 seconds" width="100%"></a>

[Two minutes on YouTube](https://www.youtube.com/watch?v=5wfwh-yket8): the problem, how one loop travels, the live console, a full walkthrough from a
wallet, and what was measured. The site and console shots are the live site. The click-through was recorded on local
forks of both testnets with a scripted wallet, and the video says so on screen.

## Contents

[Deployed and measured](#deployed-and-measured) | [Use it](#use-it) | [The problem](#the-problem) |
[What Valtrex adds](#what-reactive-provides-and-what-valtrex-adds) | [How one loop travels](#how-one-loop-travels) |
[What it runs](#what-it-runs) | [Measurement](#measurement) | [Tests](#tests) | [Run it yourself](#run-it-yourself) |
[Register your own upkeep](#register-your-own-upkeep) | [What it does not do](#what-it-does-not-do)

<!-- evidence:start -->
## Deployed and measured

| Contract | Chain | Address |
|---|---|---|
| `ValtrexHub`, the reactive contract | Reactive Lasna (5318007) | [`0x070c48882af3211ce13e782a51515a9dc7163dcd`](https://lasna.reactscan.net/address/0x070c48882af3211ce13e782a51515a9dc7163dcd) |
| `ValtrexRunner`, the callback contract | Base Sepolia (84532) | [`0x80dcb2d2e387bcc303e03b65b006012dd8962ab2`](https://sepolia.basescan.org/address/0x80dcb2d2e387bcc303e03b65b006012dd8962ab2) |
| Chainlink `ERC20BalanceMonitor`, unmodified (job 1) | Base Sepolia | [`0x0881fd30cc36c6b4e9c5812a0afe9446a6410853`](https://sepolia.basescan.org/address/0x0881fd30cc36c6b4e9c5812a0afe9446a6410853) |
| Chainlink `UpkeepCounter`, unmodified (the sample upkeep the console's walkthrough runs) | Base Sepolia | [`0x48d3b3186d61e6fdac6d68657f70d5bf35d2216f`](https://sepolia.basescan.org/address/0x48d3b3186d61e6fdac6d68657f70d5bf35d2216f) |
| Chainlink `LogUpkeepCounter`, unmodified (for log-trigger jobs) | Base Sepolia | [`0xa3124ba2c985d128c6eb6ccd19de1072e3137868`](https://sepolia.basescan.org/address/0xa3124ba2c985d128c6eb6ccd19de1072e3137868) |

**One full loop** (number 4 of 4; [every loop is listed here](evidence/testnet/LOOPS.md)):

| Step | Chain | Transaction |
|---|---|---|
| 1. Origin event: a WETH transfer leaves the watched wallet below its minimum | Base Sepolia | [`0xc8a40b5a…`](https://sepolia.basescan.org/tx/0xc8a40b5ad68bd1c24c9ab91ee8fb9d56d6333b2c96416dd29b11eb7fadd0dc8f) |
| 2. Reactive transaction: the hub reacts and requests the callback | Reactive Lasna | [`0x396f5176…`](https://lasna.reactscan.net/tx/0x396f51762ed18ad486c6a44f9035df822c951a2d5ab98c42fba12fe1df4d4b23) |
| 3. Callback: the runner checks the Chainlink monitor and performs the top-up | Base Sepolia | [`0xd4ac486e…`](https://sepolia.basescan.org/tx/0xd4ac486e3669832c2de0d076258d0d3f9506fab554d6a0dc3a56b88f3a0a5231) |
| 4. Reactive transaction: the acknowledgement arrives and the hub settles | Reactive Lasna | [`0x9bbf43da…`](https://lasna.reactscan.net/tx/0x9bbf43da84086fec1e10a5eb67b75881a6847dd50b239b03272a715a7c9fc3a8) |

**4 of 4 recorded loops ran end to end**, none needing a retry. From the block containing the event to the block in which the upkeep was performed, both on Base Sepolia:

| | loops | median | p95 | slowest |
|---|---|---|---|---|
| Valtrex on Reactive | 4 | **1 s** | 1 s | 1 s |
| The same upkeep, kept by a bot polling every 15 s | 4 | **9.5 s** | 16.4 s | 17 s |

A loop costs the job 0.04675 lREACT (the hub pays Reactive 0.03982 of that for its two reactions) and costs the runner 0.000001211 ETH for the callback. Method, percentiles, the baseline and the other scenarios are in [evidence/testnet/LOOPS.md](evidence/testnet/LOOPS.md).
<!-- evidence:end -->

## Use it

**The quick way, with nothing to deploy.** Open the [console](https://valtrex-reactive.vercel.app/console/#try)
with a browser wallet holding about 0.004 Base Sepolia ETH and follow "Try it yourself":

1. **Get lREACT.** One button sends 0.003 ETH to Reactive's faucet contract on Base Sepolia, which pays 0.3 lREACT
   on Lasna.
2. **Register the sample upkeep.** One transaction on Lasna creates a job on Chainlink's unmodified
   `UpkeepCounter` and funds it with 0.15 lREACT. The job wakes on a WETH event from your own wallet.
3. **Send the event.** A zero-value WETH call from your wallet. The page follows the loop live: your event, the
   hub's reaction on Reactive, the callback that performs the upkeep, the settlement, each with its transaction.
4. **Cancel.** The unspent balance comes back to your wallet. One loop costs about 0.05 lREACT.

<table>
  <tr>
    <td width="50%"><a href="https://valtrex-reactive.vercel.app/"><img src="docs/site.png" alt="The Valtrex site: same upkeep, no keeper bot, Reactive runs it"></a></td>
    <td width="50%"><a href="https://valtrex-reactive.vercel.app/console/"><img src="docs/console.png" alt="The console reading the deployed hub: jobs, balances and recent loops"></a></td>
  </tr>
  <tr>
    <td align="center">The site</td>
    <td align="center">The console, reading the deployed hub</td>
  </tr>
</table>

**With your own upkeep,** use the form under it ("Register your own upkeep"), or the calls in
[Register your own upkeep](#register-your-own-upkeep) below. The form asks the contract itself whether it answers
`checkUpkeep` before you sign anything.

## The problem

Chainlink deprecated Automation in 2026: v1.x on 30 June and v2.1 on 31 July, in the words of its own
[migration guide](https://docs.chain.link/cre/reference/cla-migration-ts). The route that guide offers is the
Chainlink Runtime Environment, where "the unit of execution is a workflow — a TypeScript or Go project compiled
to WebAssembly", and that workflow's "off-chain logic (replaces `checkUpkeep`)". Your on-chain `performUpkeep`
survives the move. Your on-chain check does not, and you acquire an off-chain codebase to maintain.

Plenty of upkeeps exist because their owners wanted the condition itself on-chain where anyone can read it: top up
a balance when it runs low, settle when a log says so, act on a schedule. Valtrex is for those contracts. You
register the address you already deployed, say what should wake it, and fund the job.

## What Reactive provides, and what Valtrex adds

Reactive gives a contract three things. It is called when a log it subscribed to appears on another chain, it can
ask for a transaction (a "callback") on that chain, and it can subscribe to a timer. That is the trigger half of a
keeper network, written in Solidity. An upkeep needs more than a trigger:

| An upkeep needs | With a bare reactive contract | With Valtrex |
|---|---|---|
| A check before the perform, which cannot change state | A callback is a single call | The runner runs the check inside a call that always reverts, reads the answer out of the revert, then performs |
| A caller it can trust | Every callback arrives from one shared proxy | One forwarder per job, at an address derived from the job's id |
| Delivery, even if a callback is lost | A callback is not retried, and is charged for either way | The runner acknowledges; the hub re-sends unanswered dispatches from a timer, five attempts at most, then gives up loudly |
| Execution at most once | A callback can be delivered twice | Every dispatch has an id; a repeat only re-emits the acknowledgement |
| Bounded cost when events arrive in bursts | One reaction per log | A job is a level to keep: events during a check collapse into one follow-up |
| Somebody to pay, fairly | The contract pays for everything | Each job prepays; the hub meters the gas spent on its behalf, charges for the destination gas it asks for, bills the job, and switches it off at a floor |
| No cost while idle | A timer subscription is charged on every tick | The hub subscribes to the timer only while a dispatch is unanswered or a timer job exists |

## How one loop travels

<img src="docs/readme/loop.png" alt="Four steps. You register the contract you already deployed, once, on Reactive. The hub reacts when the event fires and asks for a callback. The runner runs your check and performs through the job's own forwarder. The hub settles when the acknowledgement arrives and bills the job." width="100%">

The same loop, call by call:

```mermaid
sequenceDiagram
    autonumber
    participant U as Your upkeep<br/>(destination chain)
    participant R as ValtrexRunner<br/>(destination chain)
    participant H as ValtrexHub<br/>(Reactive)
    Note over U: an event the job watches is emitted
    U-->>H: Reactive delivers the log to react()
    H->>H: find the jobs watching it, open a dispatch,<br/>subscribe to the timer
    H-->>R: callback: execute(job, dispatch, target, checkData)
    R->>U: checkUpkeep, simulated in a call that always reverts
    R->>U: performUpkeep, through the job's own forwarder
    R-->>H: UpkeepExecuted(job, dispatch, outcome) delivered to react()
    H->>H: settle, bill the job, unsubscribe from the timer
```

Two contracts do this.

**`ValtrexHub`** ([source](contracts/src/ValtrexHub.sol)) is the reactive contract. It keeps the jobs, the
subscriptions they need, the open dispatches, and the money. Its `react()` handles three kinds of log: an event a
job watches, a runner's acknowledgement, and a timer tick. Every loop it runs is bounded by gas left, so a reaction
cannot run out part-way and lose state, and a reverting `react()` (which Reactive swallows and still charges for)
is treated as a bug the tests must rule out.

**`ValtrexRunner`** ([source](contracts/src/ValtrexRunner.sol)) lives on the chain where the upkeep is. After
authenticating the callback it never reverts: Reactive charges for a failed callback and does not retry it, so
every failure becomes an outcome in the acknowledgement instead. It deploys each job's
[`UpkeepForwarder`](contracts/src/UpkeepForwarder.sol) with CREATE2 on first use.

The deployment listed at the top is source-verified on Sourcify with an exact match:
[hub](https://repo.sourcify.dev/5318007/0x070c48882aF3211Ce13e782A51515A9Dc7163dCD),
[runner](https://repo.sourcify.dev/84532/0x80Dcb2D2E387bCc303e03b65B006012dD8962ab2), and so are the Chainlink
upkeeps and job 1's forwarder. `npm run verify` in `ops/` does it.

## What it runs

The upkeeps used throughout are Chainlink's own, copied byte for byte from `@chainlink/contracts` 1.4.0 into
[contracts/src/vendor](contracts/src/vendor). `node tools/vendor-chainlink.mjs --check` downloads the published
package and fails if any vendored file differs, and CI runs it on every push.

| Kind of job | Runs when | Chainlink contract used as-is |
|---|---|---|
| Custom logic | An event you name is emitted, and then only if `checkUpkeep` says so | `ERC20BalanceMonitor` |
| Timer | Every so many ticks of Reactive's cron, with no event at all | `UpkeepCounter` |
| Log trigger | Once for each matching log, passed to `checkLog` in Chainlink's own `Log` struct | `LogUpkeepCounter` |

`checkData` and a per-job gas limit work as they did on Chainlink.

The event does not have to be on the upkeep's chain. Each trigger names its own chain, so an event on Ethereum
Sepolia, Unichain Sepolia or Reactive itself can wake an upkeep on Base Sepolia. Chainlink's log triggers could
only watch the chain the upkeep was on.

## Measurement

Reactive Omni's claim is speed, so the question worth answering is how long an upkeep waits after its event.
[ops/src/loops.ts](ops/src/loops.ts) sends the origin transaction, follows the dispatch across both chains and
records every hash, block timestamp and cost. The headline number is measured from the block containing the event
to the block in which the upkeep was performed. Both blocks are on the destination chain, so one clock measures it
and nothing depends on comparing two chains' timestamps.

The comparison is with what most teams fall back on when a keeper service goes away: a bot that polls.
[ops/src/baseline.ts](ops/src/baseline.ts) deploys a second, identical `ERC20BalanceMonitor`, pauses the Valtrex
job so the two never compete for one event, and runs a real poller against the same events: call `checkUpkeep`
every 15 seconds, send `performUpkeep` when it returns true. Nothing in the baseline is modelled.

This is not a claim to beat Chainlink's own network, which checked every block.

[ops/src/scenario.ts](ops/src/scenario.ts) records the behaviours a plain loop does not show: a burst of three
events answered by two callbacks, a timer job, a log-trigger job, a check requested by hand, and a job woken by
an event on a different chain from its upkeep.

**What ran where.** The whole public deployment was paid for with 0.01 testnet ETH, which buys 0.9 lREACT, and
deploying the hub alone takes half of that. So the public testnets carry the deployment, the measured loops and the
polling baseline above. The scenarios were run on local forks of Lasna and Base Sepolia, through the system
contract and callback proxy Reactive has deployed there, and are pinned by the test suite; they are not in the
testnet evidence, and the site only shows what was recorded on the public chains.

## Tests

```sh
git clone --recurse-submodules https://github.com/martinvibes/Valtrex && cd Valtrex/contracts
forge test
```

- **108 tests** across the hub, the runner and the log codec, written test-first. The hub's tests run it against
  Reactive's own test harness with the real Chainlink contracts on the other side.
- **A fork test against the contracts Reactive has deployed** ([LiveContracts.t.sol](contracts/test/fork/LiveContracts.t.sol)).
  It forks Lasna and Base Sepolia, then drives one complete loop through the live system contract and the live
  callback proxy, calling the entry points Reactive's node calls from the addresses it calls them from. It asserts
  both fee charges were paid, nobody is left in debt, and the job was billed at least what the reactions cost.
  It needs `LASNA_RPC` and `BASE_SEPOLIA_RPC` and is skipped without them.
- **Mutation testing** ([tools/mutate.py](tools/mutate.py)). Sixty-one deliberate faults are injected into the
  hub and the runner one at a time: off-by-ones, missing guards, dropped state updates. Every one is caught by a
  test. Writing
  this found a real bug, in which retries could starve timer jobs of gas in a busy tick.
- **Worst-case gas, measured with cold storage**: five jobs woken by one log, the busiest possible timer tick,
  and a log-trigger job sharing a source all fit inside a reactive transaction with margin.

## Run it yourself

You need [Foundry](https://getfoundry.sh), Node 22, and a throwaway key holding a little Base Sepolia ETH. The
deployment above used 0.01 in all; `npm run deploy -- --plan` prints what yours would spend. lREACT is bought from
Reactive's faucet contract by the deploy script, and the amounts are set by environment variables
(`TARGET_REACT`, `MONITOR_JOB_FUND`, `HUB_SEED` and others listed at the top of [deploy.ts](ops/src/deploy.ts)).

```sh
cp .env.example .env            # set DEPLOYER_PRIVATE_KEY
(cd contracts && forge build)
cd ops && npm ci

npm run deploy -- --plan        # shows balances and what would be spent; sends nothing
npm run deploy                  # hub on Lasna, runner + Chainlink monitor on Base Sepolia, first job
npm run health                  # debts, reserves, job state
npm run loops -- 4              # measured loops -> evidence/testnet/ (stops before the job reaches its floor)
npm run faucet -- 0.005         # more lREACT for the deployer: ETH to Reactive's faucet, 100 lREACT per ETH
npm run fund -- 1 0.05          # add lREACT to a job
npm run limits                  # retry and billing limits; --floor sets the smallest balance a running job may hold
npm run treasury                # what the hub has earned; --withdraw sends it to the deployer
npm run scenario -- burst       # also: heartbeat, log, poke, crosschain
npm run baseline -- 15          # the polling keeper, for comparison
npm run report                  # rewrites evidence/testnet/LOOPS.md and the section at the top of this file
npm run verify                  # publishes the sources to Sourcify and Blockscout
```

Every script is resumable: each step checks the chain before acting, so a failed run can be started again.

To rehearse without spending anything, fork both chains with `anvil` and run `npm run relay`. It stands in for
Reactive's node on the forks, carrying logs and callbacks through the real system contract and callback proxy. It
refuses to run against anything that is not anvil.

The site is in [web/](web): `npm ci && npm run dev`.

## Register your own upkeep

Use the [console](https://valtrex-reactive.vercel.app/console/#register), or call the hub directly:

1. Call `hub.registerJob{value: funding}(params)` on Reactive with your contract's address, its chain, and either
   the events that should wake it (chain, emitter, topics; use `REACTIVE_IGNORE` for "any") or a heartbeat in timer
   ticks. Set `perLog` for a log-trigger upkeep. Funding must be at least `hub.minJobBalance()`.
2. Read the job id from `JobRegistered`.
3. If your upkeep restricts who may call `performUpkeep`, authorise `runner.forwarderOf(jobId)` on the destination
   chain. Do this after registering, never before: job ids are handed out in order, so an address authorised in
   advance could end up belonging to somebody else's job.

After that, `fundJob`, `pauseJob`, `resumeJob`, `poke` (check now) and `cancelJob` (refunds what is left) are the
whole interface.

## What it does not do

- **Checks run on-chain, so they cost gas and see only chain state.** Chainlink simulated `checkUpkeep` off-chain
  for free. Here it runs inside the callback every time the job is woken. Two kinds of upkeep are therefore not
  supported: those whose check depends on off-chain data, such as Data Streams lookups, and those whose
  `checkUpkeep` carries Chainlink's `cannotExecute` modifier, which reverts unless it is being simulated. The
  runner reports the latter as "check failed" and performs nothing; a test pins that down.
- **It trusts what Reactive trusts.** Reactive's network observes the origin event and posts the callback, and it
  does not wait for the origin chain to finalise. A reorganised event can still cause a check; the check runs again
  on the destination chain before anything is performed, which limits the damage to a wasted callback.
- **One event source holds a handful of jobs.** Everything watching the same chain, contract and event is woken in
  one reaction with a gas ceiling, so a source takes five ordinary jobs, or one log-trigger job and one other.
- **Large logs are tried once, and very large ones not at all.** A log-trigger job keeps the log for retries only
  if its data is 128 bytes or less. Larger logs are still delivered, but not re-sent if the callback is lost. A log
  with more than 2 KB of data is skipped, with an event saying so, because forwarding it could exhaust the
  reaction's gas.
- **A job stops while it still holds a little.** The hub switches a job off when its balance falls below a floor
  (0.06 lREACT on this deployment), set just above what one loop is charged, so that a job which is still switched
  on can always pay for the loop it is woken for. What is left is refunded on cancelling.
- **A timer job costs something on every tick,** because the hub must stay subscribed to the timer while it exists.
- **An event source can be filled up.** The five places on a source are counted per job, whether or not the
  job's filter ever matches, and a job that is never woken is never billed. Someone can therefore hold a source's
  places for the price of the minimum balance, which they get back on cancelling. Nothing is lost, but others
  cannot register on that event until a place is freed. The console's walkthrough spreads its visitors over four
  WETH events for this reason.
- **A timer tick does a fixed amount of work.** Each tick looks at up to six unanswered dispatches and six timer
  jobs, due or not. With more than that waiting, retries and heartbeats come round proportionally later.
- **The hub has an owner.** The owner can change retry and billing limits within fixed bounds, set the price jobs
  pay for destination gas (capped at 100 gwei of REACT per unit of gas), and withdraw the treasury, which is what
  jobs have already been charged. The owner cannot withdraw a job's balance, but those settings decide how fast a
  balance is spent. The owner cannot replace a chain's runner once set, because upkeeps trust forwarders derived
  from the runner's address.
- **Testnet software, not audited.**

## Repository layout

| | |
|---|---|
| [contracts/](contracts) | Foundry project: hub, runner, forwarder, log codec, tests, vendored Chainlink upkeeps |
| [ops/](ops) | TypeScript scripts: deploy, loops, scenarios, baseline, report, health, verify, faucet, fund, limits, treasury, fork relay |
| [web/](web) | The site and console (Vite, React, viem) |
| [deployments/](deployments) | Addresses and deployment transactions, written by the deploy script |
| [evidence/](evidence) | Recorded loops, scenarios, baseline and the generated report |
| [tools/](tools) | Chainlink vendoring check and the mutation-testing runner |

## Licence

MIT. The files under `contracts/src/vendor` are Chainlink's and OpenZeppelin's, under their own MIT licences.
Valtrex is not affiliated with Chainlink.

The demo video uses "Autofahren" by Mauro Urbina (Mixkit) and sound effects from Pixabay.

<br>

<p align="center">
  <a href="https://valtrex-reactive.vercel.app/"><img src="docs/logo.svg" alt="Valtrex" width="56"></a>
</p>
