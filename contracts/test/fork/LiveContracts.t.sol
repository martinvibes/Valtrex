// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { SystemContract } from "@system/omni/SystemContract.sol";

import { ValtrexHub } from "../../src/ValtrexHub.sol";
import { ValtrexRunner } from "../../src/ValtrexRunner.sol";
import { IValtrexRunner } from "../../src/interfaces/IValtrexRunner.sol";
import { Vendored, IERC20BalanceMonitor } from "../helpers/Vendored.sol";

interface IWETH {
    function deposit() external payable;
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice One complete loop against the contracts Reactive has actually deployed: the system contract
///         on Lasna and the callback proxy on Base Sepolia, each on a local fork, with canonical WETH
///         and an unmodified Chainlink ERC20BalanceMonitor.
/// @dev The only thing simulated is Reactive's node, which normally carries logs between the two
///      chains; this test carries them by hand, calling the same entry points from the same
///      addresses the node uses. Everything else, including both fee charges, is the live code.
///
///      Needs LASNA_RPC and BASE_SEPOLIA_RPC in the environment; skipped without them.
///        set -a; . ../.env; set +a; forge test --match-path 'test/fork/*' -vv
contract LiveContractsForkTest is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    /// Sender of every reactive transaction on Lasna.
    address constant INJECTOR = 0x038E06667e42782E571EaB20432b9237F9bD6B82;
    address constant BASE_CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;
    /// Sender of `deliverCallback` transactions on Base Sepolia, as seen on the explorer.
    address constant BASE_CALLBACK_SENDER = 0xF9F61C1D3325e2d4aBb55dd9e0Db84F7A0D914B0;
    address constant WETH = 0x4200000000000000000000000000000000000006;

    uint256 constant BASE = 84532;
    uint256 constant IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    uint256 constant CRON10 = 0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687;
    bytes32 constant CALLBACK_REQUEST = keccak256("CallbackRequest(uint256,address,address,uint8,bytes)");
    bytes32 constant TRANSFER = keccak256("Transfer(address,address,uint256)");
    /// Reactive transactions on Lasna are sent with this gas limit and price (observed on-chain).
    uint256 constant REACTIVE_TX_GAS = 900_000;
    uint256 constant LASNA_GAS_PRICE = 100 gwei;

    uint256 lasna;
    uint256 base;
    bool noRpc;

    address alice = makeAddr("alice");
    address carol = makeAddr("carol");

    function setUp() public {
        string memory lasnaRpc = vm.envOr("LASNA_RPC", string(""));
        string memory baseRpc = vm.envOr("BASE_SEPOLIA_RPC", string(""));
        if (bytes(lasnaRpc).length == 0 || bytes(baseRpc).length == 0) {
            noRpc = true;
            return;
        }
        lasna = vm.createFork(lasnaRpc);
        base = vm.createFork(baseRpc);
    }

    receive() external payable { }

    function test_oneFullLoopAgainstTheDeployedSystemContractAndCallbackProxy() public {
        if (noRpc) {
            vm.skip(true);
            return;
        }

        // ------------------------------------------------------------ deploy
        vm.selectFork(lasna);
        vm.deal(address(this), 100 ether);
        ValtrexHub hub = new ValtrexHub{ value: 1 ether }(CRON10);

        vm.selectFork(base);
        vm.deal(address(this), 100 ether);
        ValtrexRunner runner = new ValtrexRunner{ value: 0.01 ether }(IPayable(payable(BASE_CALLBACK_PROXY)), address(hub));
        // Chainlink's monitor keeps alice at or above 0.005 WETH by topping her up to 0.01.
        IERC20BalanceMonitor monitor = Vendored.erc20BalanceMonitor(WETH, runner.forwarderOf(1), 0);
        IWETH(WETH).deposit{ value: 1 ether }();
        IWETH(WETH).transfer(address(monitor), 0.5 ether);
        IWETH(WETH).transfer(alice, 0.01 ether);
        {
            address[] memory addrs = new address[](1);
            uint96[] memory mins = new uint96[](1);
            uint96[] memory levels = new uint96[](1);
            (addrs[0], mins[0], levels[0]) = (alice, 0.005 ether, 0.01 ether);
            monitor.setWatchList(addrs, mins, levels);
        }

        vm.selectFork(lasna);
        hub.setRunner(BASE, address(runner));
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(monitor);
        p.triggers = new ValtrexHub.Trigger[](1);
        p.triggers[0] = ValtrexHub.Trigger(BASE, WETH, uint256(TRANSFER), uint256(uint160(alice)), IGNORE, IGNORE);
        uint256 jobId = hub.registerJob{ value: 2 ether }(p);
        assertEq(jobId, 1);

        // ------------------------------------------- origin event (Base Sepolia)
        vm.selectFork(base);
        vm.recordLogs();
        vm.prank(alice);
        IWETH(WETH).transfer(carol, 0.009 ether);
        Vm.Log[] memory originLogs = vm.getRecordedLogs();
        assertEq(originLogs.length, 1);
        assertEq(IWETH(WETH).balanceOf(alice), 0.001 ether);
        IReactive.LogRecord memory origin = _record(originLogs[0], 0x1111);

        // ------------------------------------------------- reaction 1 (Lasna)
        vm.selectFork(lasna);
        (uint256 fee1, Vm.Log[] memory reaction1) = _trigger(hub, origin);
        uint256 charged1 = 2 ether - hub.getJob(jobId).balance;
        emit log_named_decimal_uint("reaction 1: fee taken by the system contract (REACT)", fee1, 18);
        emit log_named_decimal_uint("reaction 1: charged to the job             (REACT)", charged1, 18);
        assertGt(fee1, 0);
        assertEq(IPayable(payable(SYSTEM)).debt(address(hub)), 0, "the hub must have paid Reactive's fee");
        assertGe(charged1, fee1, "the job must cover what the reaction really cost");
        assertLe(charged1, fee1 * 3 / 2);
        assertEq(hub.openDispatchCount(), 1);

        ISystemContract.CallbackConfiguration_V_1_0 memory request = _callbackRequest(reaction1, address(hub));
        assertEq(request.chainId, BASE);
        assertEq(request.recipient, address(runner));

        // -------------------------------------------- callback (Base Sepolia)
        vm.selectFork(base);
        vm.txGasPrice(block.basefee + 0.001 gwei);
        uint256 runnerBefore = address(runner).balance;
        bytes memory payload = request.payload;
        address hubAddress = address(hub);
        assembly ("memory-safe") {
            mstore(add(payload, 36), hubAddress) // what Reactive does: put the requester in argument 0
        }
        request.payload = payload;
        vm.recordLogs();
        vm.prank(BASE_CALLBACK_SENDER, BASE_CALLBACK_SENDER);
        (bool delivered,) = BASE_CALLBACK_PROXY.call{ gas: request.gasLimit }(
            abi.encodeWithSignature("deliverCallback(uint8,bytes)", uint8(0), abi.encode(request))
        );
        Vm.Log[] memory callbackLogs = vm.getRecordedLogs();
        assertTrue(delivered, "the live callback proxy rejected the delivery");
        assertEq(IWETH(WETH).balanceOf(alice), 0.01 ether, "Chainlink's monitor did not top alice up");
        assertEq(IPayable(payable(BASE_CALLBACK_PROXY)).debt(address(runner)), 0, "the runner must have paid the proxy");
        emit log_named_decimal_uint(
            "callback: fee taken by the callback proxy (ETH)", runnerBefore - address(runner).balance, 18
        );
        assertLt(address(runner).balance, runnerBefore);

        IReactive.LogRecord memory ack;
        for (uint256 i = 0; i < callbackLogs.length; ++i) {
            if (callbackLogs[i].emitter == address(runner) && callbackLogs[i].topics[0] == IValtrexRunner.UpkeepExecuted.selector) {
                ack = _record(callbackLogs[i], 0x2222);
            }
        }
        assertEq(ack.contractAddress, address(runner), "the runner did not acknowledge");

        // ------------------------------------------------- reaction 2 (Lasna)
        vm.selectFork(lasna);
        vm.roll(block.number + 3);
        (uint256 fee2,) = _trigger(hub, ack);
        uint256 charged2 = 2 ether - hub.getJob(jobId).balance - charged1;
        emit log_named_decimal_uint("reaction 2: fee taken by the system contract (REACT)", fee2, 18);
        emit log_named_decimal_uint("reaction 2: charged to the job             (REACT)", charged2, 18);
        assertGe(charged2, fee2);
        assertLe(charged2, fee2 * 3 / 2);

        ValtrexHub.JobStats memory stats = hub.getStats(jobId);
        assertEq(stats.performed, 1);
        assertEq(stats.lastRoundTripBlocks, 3);
        assertEq(hub.openDispatchCount(), 0);
        assertFalse(hub.cronSubscribed());
        assertGe(address(hub).balance, hub.totalJobBalances());
    }

    /// @dev Hands a log to the hub the way Reactive's node does: a transaction from the injector to
    ///      the system contract's `trigger`, with the gas limit and price real reactive transactions use.
    function _trigger(ValtrexHub hub, IReactive.LogRecord memory log)
        internal
        returns (uint256 fee, Vm.Log[] memory logs)
    {
        vm.txGasPrice(LASNA_GAS_PRICE);
        vm.cool(address(hub));
        vm.cool(SYSTEM);
        uint256 hubBefore = address(hub).balance;
        vm.recordLogs();
        vm.prank(INJECTOR, INJECTOR);
        // 30,000 stands in for the transaction's intrinsic gas and calldata.
        SystemContract(payable(SYSTEM)).trigger{ gas: REACTIVE_TX_GAS - 30_000 }(IReactive(payable(address(hub))), log);
        logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            assertTrue(
                logs[i].topics[0] != keccak256(
                    "ReactiveContractReverted(address,(uint256,address,uint256,uint256,uint256,uint256,bytes,uint256,uint256,uint256,uint256,uint256),bytes)"
                ),
                "react() reverted"
            );
        }
        fee = hubBefore - address(hub).balance;
    }

    function _callbackRequest(Vm.Log[] memory logs, address requester)
        internal
        pure
        returns (ISystemContract.CallbackConfiguration_V_1_0 memory config)
    {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == SYSTEM && logs[i].topics[0] == CALLBACK_REQUEST) {
                assertEq(address(uint160(uint256(logs[i].topics[2]))), requester);
                (, bytes memory encoded) = abi.decode(logs[i].data, (uint8, bytes));
                return abi.decode(encoded, (ISystemContract.CallbackConfiguration_V_1_0));
            }
        }
        revert("no callback was requested");
    }

    function _record(Vm.Log memory log, uint256 txHash) internal view returns (IReactive.LogRecord memory r) {
        r.chainId = block.chainid;
        r.contractAddress = log.emitter;
        uint256 n = log.topics.length;
        if (n > 0) r.topic0 = uint256(log.topics[0]);
        if (n > 1) r.topic1 = uint256(log.topics[1]);
        if (n > 2) r.topic2 = uint256(log.topics[2]);
        if (n > 3) r.topic3 = uint256(log.topics[3]);
        r.data = log.data;
        r.blockNumber = block.number;
        r.opCode = n;
        r.txHash = txHash;
    }
}
