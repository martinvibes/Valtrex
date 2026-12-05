// A stand-in for Reactive's node, for rehearsing on local anvil forks only.
//
// On the real network a node carries logs from the origin chain to the reactive contract and carries
// callbacks back. A fork has no such node, so this script does the carrying, through the same entry
// points and from the same addresses the node uses:
//   log on any chain  -> SystemContract.trigger(hub, record) on Lasna, sent by the injector
//   CallbackRequest   -> CallbackProxy.deliverCallback(...)  on the destination, sent by the operator
// The system contract, the callback proxy, both fee charges and all of Valtrex are the real code.
//
//   LASNA_RPC=http://127.0.0.1:28545 BASE_SEPOLIA_RPC=http://127.0.0.1:28546 DEPLOYMENT=localfork npm run relay
//
// To rehearse a job whose event is on a third chain, fork that chain too, point its RPC variable
// at the fork and list it: RELAY_ORIGINS=1301 UNICHAIN_SEPOLIA_RPC=http://127.0.0.1:28547
//
// It refuses to run against anything that is not anvil.

import {
  createTestClient,
  createWalletClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  parseEther,
  parseEventLogs,
  parseGwei,
  type Address,
  type Chain,
  type Hex,
  type Log,
} from "viem";
import { callbackConfigParams, callbackProxyAbi, systemAbi } from "./abis.js";
import { chainById, CRON_TOPICS, destination, lasna, loadState, reader, REACTIVE_IGNORE, sleep, SYSTEM } from "./env.js";

/** Sender of every reactive transaction on Lasna. */
const INJECTOR: Address = "0x038E06667e42782E571EaB20432b9237F9bD6B82";
/** Sender of callback deliveries, per destination chain (read off the explorer). */
const CALLBACK_SENDER: Record<number, Address> = { 84532: "0xF9F61C1D3325e2d4aBb55dd9e0Db84F7A0D914B0" };
const CRON_EMITTER: Address = "0x0000000000000000000000000000000000fffFfF";
/** What real reactive transactions carry. */
const REACTIVE_TX_GAS = 900_000n;
const LASNA_GAS_PRICE = parseGwei("100");

const state = loadState();
if (!state.hub) throw new Error("No hub in the deployment file. Run the deploy script against the forks first.");
const hub = state.hub.address;
const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const sender = CALLBACK_SENDER[destId];
if (!sender) throw new Error(`No known callback sender for chain ${destId}`);
const cronEvery = BigInt(state.cron ?? "10");
/** Set to 0 to see how the tooling copes if the node leaves LogRecord.txHash empty. */
const fillTxHash = process.env.RELAY_TX_HASH !== "0";

const test = (chain: Chain) => createTestClient({ chain, mode: "anvil", transport: http() });
const unlocked = (chain: Chain) => createWalletClient({ chain, transport: http() });
const L = { read: reader(lasna), test: test(lasna), write: unlocked(lasna) };
const D = { read: reader(dest.chain), test: test(dest.chain), write: unlocked(dest.chain) };
/** Chains whose logs are carried to the hub: the destination, plus any others being rehearsed. */
const origins = [destId, ...(process.env.RELAY_ORIGINS ?? "").split(",").filter(Boolean).map(Number).filter((id) => id !== destId && id !== lasna.id)].map((id) => ({
  id,
  chain: chainById(id),
  read: reader(chainById(id)),
  seen: 0n,
}));

type Sub = { chainId: bigint; emitter: Address; topics: [bigint, bigint, bigint, bigint] };
const subs = new Map<string, Sub>();
const subKey = (s: Sub) => `${s.chainId}:${s.emitter.toLowerCase()}:${s.topics.join(":")}`;

function matches(chainId: bigint, emitter: Address, topics: readonly Hex[]) {
  for (const s of subs.values()) {
    if (s.chainId !== chainId || s.emitter.toLowerCase() !== emitter.toLowerCase()) continue;
    if (s.topics.every((want, i) => want === REACTIVE_IGNORE || (topics[i] !== undefined && BigInt(topics[i]!) === want))) return true;
  }
  return false;
}

async function requireAnvil(chain: Chain) {
  const version = await reader(chain).request({ method: "web3_clientVersion" } as never);
  if (!String(version).toLowerCase().includes("anvil")) {
    throw new Error(`${chain.name} RPC is "${version}", not anvil. The relay only runs against local forks.`);
  }
}

type Record_ = {
  chainId: bigint;
  contractAddress: Address;
  topic0: bigint;
  topic1: bigint;
  topic2: bigint;
  topic3: bigint;
  data: Hex;
  blockNumber: bigint;
  opCode: bigint;
  blockHash: bigint;
  txHash: bigint;
  logIndex: bigint;
};

function recordOf(chainId: number, log: Log): Record_ {
  const t = (i: number) => (log.topics[i] ? BigInt(log.topics[i]!) : 0n);
  return {
    chainId: BigInt(chainId),
    contractAddress: log.address,
    topic0: t(0),
    topic1: t(1),
    topic2: t(2),
    topic3: t(3),
    data: log.data,
    blockNumber: log.blockNumber ?? 0n,
    opCode: BigInt(log.topics.length),
    blockHash: fillTxHash && log.blockHash ? BigInt(log.blockHash) : 0n,
    txHash: fillTxHash && log.transactionHash ? BigInt(log.transactionHash) : 0n,
    logIndex: BigInt(log.logIndex ?? 0),
  };
}

let reactions = 0;
let deliveries = 0;

async function trigger(record: Record_, what: string) {
  const hash = await L.write.sendTransaction({
    account: INJECTOR,
    to: SYSTEM,
    data: encodeFunctionData({ abi: systemAbi, functionName: "trigger", args: [hub, record] }),
    gas: REACTIVE_TX_GAS,
    // Lasna's base fee is a constant 100 gwei. A quiet anvil fork lets its own base fee decay towards
    // zero, so the whole price is offered as tip: the transaction then pays 100 gwei either way and
    // Reactive's fee arithmetic sees the same price it sees on the real network.
    maxFeePerGas: LASNA_GAS_PRICE,
    maxPriorityFeePerGas: LASNA_GAS_PRICE,
  });
  const receipt = await L.read.waitForTransactionReceipt({ hash, pollingInterval: 200 });
  const reverted = parseEventLogs({ abi: systemAbi, logs: receipt.logs, eventName: "ReactiveContractReverted" });
  reactions++;
  console.log(
    `  reaction ${reactions}: ${what} -> ${receipt.status}${reverted.length ? " (react() REVERTED)" : ""}, ${receipt.gasUsed} gas, ${hash.slice(0, 10)}…`,
  );
}

async function deliver(log: Log) {
  const [, config] = decodeAbiParameters([{ type: "uint8" }, { type: "bytes" }], log.data);
  const [request] = decodeAbiParameters(callbackConfigParams, config);
  if (Number(request.chainId) !== destId) {
    console.log(`  (callback for chain ${request.chainId} ignored: the relay only serves ${destId})`);
    return;
  }
  // What the node does: write the requesting contract into the payload's first argument.
  const payload = (request.payload.slice(0, 10) + hub.slice(2).toLowerCase().padStart(64, "0") + request.payload.slice(74)) as Hex;
  const hash = await D.write.sendTransaction({
    account: sender!,
    to: dest.callbackProxy,
    data: encodeFunctionData({
      abi: callbackProxyAbi,
      functionName: "deliverCallback",
      args: [0, encodeAbiParameters(callbackConfigParams, [{ ...request, payload }])],
    }),
    gas: request.gasLimit,
  });
  const receipt = await D.read.waitForTransactionReceipt({ hash, pollingInterval: 200 });
  deliveries++;
  console.log(`  callback ${deliveries}: -> ${request.recipient.slice(0, 10)}… ${receipt.status}, ${receipt.gasUsed} gas, ${hash.slice(0, 10)}…`);
}

async function main() {
  await Promise.all([requireAnvil(lasna), ...origins.map((o) => requireAnvil(o.chain))]);
  await L.test.impersonateAccount({ address: INJECTOR });
  await L.test.setBalance({ address: INJECTOR, value: parseEther("1000") });
  await D.test.impersonateAccount({ address: sender! });
  await D.test.setBalance({ address: sender!, value: parseEther("10") });
  // Real chains keep producing blocks whether or not anything happens; the hub's timers rely on it.
  await L.test.setIntervalMining({ interval: 1 });
  for (const o of origins) {
    await test(o.chain).setIntervalMining({ interval: 2 });
    o.seen = await o.read.getBlockNumber();
  }

  let lasnaSeen = BigInt(state.hub!.block) - 1n;
  const startedAt = await L.read.getBlockNumber();
  console.log(`Relay for hub ${hub}: Lasna fork from block ${lasnaSeen + 1n}; ${origins.map((o) => `${o.chain.name} fork from block ${o.seen + 1n}`).join("; ")}`);

  for (;;) {
    // Lasna's base fee never moves. A quiet anvil fork would let it decay to nothing, and then
    // nothing sent here would cost what it costs on the real chain.
    await L.test.setNextBlockBaseFeePerGas({ baseFeePerGas: LASNA_GAS_PRICE });

    // ---- Lasna: subscription changes, callback requests, and the timer
    const lasnaHead = await L.read.getBlockNumber();
    if (lasnaHead > lasnaSeen) {
      const logs = await L.read.getLogs({ address: SYSTEM, fromBlock: lasnaSeen + 1n, toBlock: lasnaHead });
      const callbacks: Log[] = [];
      for (const ev of parseEventLogs({ abi: systemAbi, logs })) {
        if (ev.eventName === "Subscribe" || ev.eventName === "Unsubscribe") {
          if (ev.args.subscriber.toLowerCase() !== hub.toLowerCase()) continue;
          const s: Sub = { chainId: ev.args.chainId, emitter: ev.args.contractAddress, topics: [ev.args.topic0, ev.args.topic1, ev.args.topic2, ev.args.topic3] };
          if (ev.eventName === "Subscribe") subs.set(subKey(s), s);
          else subs.delete(subKey(s));
        } else if (ev.eventName === "CallbackRequest" && ev.args.sender.toLowerCase() === hub.toLowerCase()) {
          // Requests made before the relay started were for an earlier session; do not replay them.
          if (ev.blockNumber >= startedAt) callbacks.push(ev);
        }
      }
      for (const cb of callbacks) await deliver(cb);

      const cronTopic = CRON_TOPICS[cronEvery.toString()]!;
      for (let n = (lasnaSeen < startedAt ? startedAt : lasnaSeen) + 1n; n <= lasnaHead; n++) {
        if (n % cronEvery !== 0n) continue;
        const topic = `0x${cronTopic.toString(16).padStart(64, "0")}` as Hex;
        if (!matches(BigInt(lasna.id), CRON_EMITTER, [topic])) continue;
        await trigger(
          { chainId: BigInt(lasna.id), contractAddress: CRON_EMITTER, topic0: cronTopic, topic1: n, topic2: 0n, topic3: 0n, data: "0x", blockNumber: n, opCode: 2n, blockHash: 0n, txHash: 0n, logIndex: 0n },
          `timer tick at block ${n}`,
        );
      }

      // Reactive is an origin chain too: ordinary logs there that the hub subscribed to. The system
      // contract's own logs and the timer are handled above.
      const ownFrom = (lasnaSeen < startedAt ? startedAt : lasnaSeen) + 1n;
      if (ownFrom <= lasnaHead && [...subs.values()].some((s) => s.chainId === BigInt(lasna.id) && s.emitter.toLowerCase() !== CRON_EMITTER.toLowerCase())) {
        for (const log of await L.read.getLogs({ fromBlock: ownFrom, toBlock: lasnaHead })) {
          const from = log.address.toLowerCase();
          if (from === SYSTEM.toLowerCase() || from === CRON_EMITTER.toLowerCase()) continue;
          if (!matches(BigInt(lasna.id), log.address, log.topics)) continue;
          await trigger(recordOf(lasna.id, log), `${lasna.name} log ${log.topics[0]?.slice(0, 10)}… from ${log.address.slice(0, 10)}…`);
        }
      }
      lasnaSeen = lasnaHead;
    }

    // ---- every other origin chain: each log the hub is subscribed to
    for (const o of origins) {
      const head = await o.read.getBlockNumber();
      if (head <= o.seen) continue;
      const logs = await o.read.getLogs({ fromBlock: o.seen + 1n, toBlock: head });
      for (const log of logs) {
        if (!matches(BigInt(o.id), log.address, log.topics)) continue;
        await trigger(recordOf(o.id, log), `${o.chain.name} log ${log.topics[0]?.slice(0, 10)}… from ${log.address.slice(0, 10)}…`);
      }
      o.seen = head;
    }

    await sleep(300);
  }
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
