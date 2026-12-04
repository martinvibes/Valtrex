import { parseAbi } from "viem";

// Small hand-written ABIs for contracts Valtrex does not own.
export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function deposit() payable",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const faucetAbi = parseAbi(["function request(address receiver) payable"]);

/** Shared by Reactive's system contract (Lasna) and callback proxies (destination chains). */
export const payableBridgeAbi = parseAbi([
  "function debt(address) view returns (uint256)",
  "function reserves(address) view returns (uint256)",
  "function depositTo(address) payable",
]);

export const TRANSFER_TOPIC = 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3efn;

/** The parts of Reactive's system contract (Lasna, 0x…8888) that the tooling reads or, on a fork, calls. */
export const systemAbi = parseAbi([
  "event Subscribe(address indexed subscriber, uint256 indexed chainId, address indexed contractAddress, uint256 topic0, uint256 topic1, uint256 topic2, uint256 topic3)",
  "event Unsubscribe(address indexed subscriber, uint256 indexed chainId, address indexed contractAddress, uint256 topic0, uint256 topic1, uint256 topic2, uint256 topic3)",
  "event CallbackRequest(uint256 indexed chainId, address indexed sender, address indexed recipient, uint8 version, bytes config)",
  "struct LogRecord { uint256 chainId; address contractAddress; uint256 topic0; uint256 topic1; uint256 topic2; uint256 topic3; bytes data; uint256 blockNumber; uint256 opCode; uint256 blockHash; uint256 txHash; uint256 logIndex; }",
  "event ReactiveContractReverted(address indexed reactive, LogRecord log, bytes err)",
  "function trigger(address reactive, LogRecord log)",
]);

export const callbackProxyAbi = parseAbi(["function deliverCallback(uint8 version, bytes config)"]);

export const callbackConfigParams = [
  {
    type: "tuple",
    components: [
      { name: "chainId", type: "uint256" },
      { name: "recipient", type: "address" },
      { name: "gasLimit", type: "uint64" },
      { name: "payload", type: "bytes" },
    ],
  },
] as const;
