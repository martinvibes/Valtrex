# Valtrex

**Keep the upkeep contract you already have.** Valtrex runs contracts written for Chainlink Automation
(`checkUpkeep` / `performUpkeep`, and log-trigger `checkLog`) on [Reactive Network](https://reactive.network),
unmodified. There is no bot to host and no off-chain workflow to write, and the check still runs on-chain.

- Site: <https://martinvibes.github.io/Valtrex/>
- Live console, with a form to register your own upkeep: <https://martinvibes.github.io/Valtrex/console/>
- Built for the Reactive Omni Buildathon, "Set It and Forget It" track.

<!-- evidence:start -->
## Deployed and measured

Not deployed to the public testnets yet. This section is written by `npm run report` once loops have been recorded.
<!-- evidence:end -->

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
| A caller it can trust | Every callback arrives from one shared proxy | One forwarder per job, at an address known before the job is registered |
| Delivery, even if a callback is lost | A callback is not retried, and is charged for either way | The runner acknowledges; the hub re-sends unanswered dispatches from a timer, five attempts at most, then gives up loudly |
| Execution at most once | A callback can be delivered twice | Every dispatch has an id; a repeat only re-emits the acknowledgement |
| Bounded cost when events arrive in bursts | One reaction per log | A job is a level to keep: events during a check collapse into one follow-up |
| Somebody to pay, fairly | The contract pays for everything | Each job prepays; the hub meters the gas spent on its behalf, bills it, and switches it off at a floor |
| No cost while idle | A timer subscription is charged on every tick | The hub subscribes to the timer only while a dispatch is unanswered or a timer job exists |

## How one loop travels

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

## Tests

```sh
git clone --recurse-submodules https://github.com/martinvibes/Valtrex && cd Valtrex/contracts
forge test
```

- **90 tests** across the hub, the runner and the log codec, written test-first. The hub's tests run it against
  Reactive's own test harness with the real Chainlink contracts on the other side.
- **A fork test against the contracts Reactive has deployed** ([LiveContracts.t.sol](contracts/test/fork/LiveContracts.t.sol)).
  It forks Lasna and Base Sepolia, then drives one complete loop through the live system contract and the live
  callback proxy, calling the entry points Reactive's node calls from the addresses it calls them from. It asserts
  both fee charges were paid, nobody is left in debt, and the job was billed at least what the reactions cost.
  It needs `LASNA_RPC` and `BASE_SEPOLIA_RPC` and is skipped without them.
- **Mutation testing** ([tools/mutate.py](tools/mutate.py)). Thirty-four deliberate faults are injected into the
  hub one at a time: off-by-ones, missing guards, dropped state updates. Every one is caught by a test. Writing
  this found a real bug, in which retries could starve timer jobs of gas in a busy tick.
- **Worst-case gas, measured with cold storage**: five jobs woken by one log, the busiest possible timer tick,
  and a log-trigger job sharing a source all fit inside a reactive transaction with margin.

## Run it yourself

You need [Foundry](https://getfoundry.sh), Node 22, and a throwaway key holding a little Base Sepolia ETH (about
0.06). lREACT is bought from Reactive's faucet contract by the deploy script.

```sh
cp .env.example .env            # set DEPLOYER_PRIVATE_KEY
(cd contracts && forge build)
cd ops && npm ci

npm run deploy -- --plan        # shows balances and what would be spent; sends nothing
npm run deploy                  # hub on Lasna, runner + Chainlink monitor on Base Sepolia, first job
npm run health                  # debts, reserves, job state
npm run loops -- 30             # 30 measured loops -> evidence/testnet/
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

Use the [console](https://martinvibes.github.io/Valtrex/console/#register), or call the hub directly:

1. Read `runner.forwarderOf(hub.jobCount() + 1)` on the destination chain. If your upkeep restricts who may call
   `performUpkeep`, authorise that address.
2. Call `hub.registerJob{value: funding}(params)` on Reactive with your contract's address, its chain, and either
   the events that should wake it (chain, emitter, topics; use `REACTIVE_IGNORE` for "any") or a heartbeat in timer
   ticks. Set `perLog` for a log-trigger upkeep.
3. Read the job id from `JobRegistered`. The forwarder that counts is `runner.forwarderOf(jobId)`.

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
- **Large logs are tried once.** A log-trigger job keeps the log for retries only if its data is 128 bytes or
  less. Larger logs are still delivered, but not re-sent if the callback is lost.
- **A timer job costs something on every tick,** because the hub must stay subscribed to the timer while it exists.
- **The hub has an owner.** The owner can change retry and billing limits and withdraw the treasury. The owner
  cannot touch a job's balance, and cannot replace a chain's runner once set, because upkeeps trust forwarders
  derived from the runner's address.
- **Testnet software, not audited.**

## Repository layout

| | |
|---|---|
| [contracts/](contracts) | Foundry project: hub, runner, forwarder, log codec, tests, vendored Chainlink upkeeps |
| [ops/](ops) | TypeScript scripts: deploy, loops, scenarios, baseline, report, health, fork relay |
| [web/](web) | The site and console (Vite, React, viem) |
| [deployments/](deployments) | Addresses and deployment transactions, written by the deploy script |
| [evidence/](evidence) | Recorded loops, scenarios, baseline and the generated report |
| [tools/](tools) | Chainlink vendoring check and the mutation-testing runner |

## Licence

MIT. The files under `contracts/src/vendor` are Chainlink's and OpenZeppelin's, under their own MIT licences.
Valtrex is not affiliated with Chainlink.
