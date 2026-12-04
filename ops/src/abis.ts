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
