// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Vm } from "forge-std/Vm.sol";

// Typed handles onto the vendored Chainlink contracts. The tests deploy the *compiled artifacts* of
// those contracts (built with the compiler versions Chainlink pins) and talk to them through these
// interfaces, so nothing here recompiles or alters them.

interface IERC20BalanceMonitor {
    function setWatchList(address[] calldata addresses, uint96[] calldata minBalances, uint96[] calldata topUpLevels)
        external;
    function setKeeperRegistryAddress(address keeperRegistryAddress) external;
    function getKeeperRegistryAddress() external view returns (address);
    function getUnderfundedAddresses() external view returns (address[] memory);
    function pause() external;
}

interface IUpkeepCounter {
    function counter() external view returns (uint256);
    function eligible() external view returns (bool);
    function setSpread(uint256 testRange, uint256 interval) external;
}

interface ILogUpkeepCounter {
    function counter() external view returns (uint256);
    function setAuto(bool auto_) external;
    function setSpread(uint256 testRange) external;
}

/// test/helpers/SimulationOnlyCheck.sol: ours, but built on Chainlink's AutomationCompatible base.
interface ISimulationOnlyCheck {
    function performed() external view returns (uint256);
}

library Vendored {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function erc20BalanceMonitor(address token, address keeper, uint256 minWaitSeconds)
        internal
        returns (IERC20BalanceMonitor)
    {
        return IERC20BalanceMonitor(
            vm.deployCode(
                "out/ERC20BalanceMonitor.sol/ERC20BalanceMonitor.json", abi.encode(token, keeper, minWaitSeconds)
            )
        );
    }

    function upkeepCounter(uint256 testRange, uint256 interval) internal returns (IUpkeepCounter) {
        return IUpkeepCounter(vm.deployCode("out/UpkeepCounter.sol/UpkeepCounter.json", abi.encode(testRange, interval)));
    }

    function logUpkeepCounter(uint256 testRange) internal returns (ILogUpkeepCounter) {
        return ILogUpkeepCounter(vm.deployCode("out/LogUpkeepCounter.sol/LogUpkeepCounter.json", abi.encode(testRange)));
    }

    function simulationOnlyCheck() internal returns (ISimulationOnlyCheck) {
        return ISimulationOnlyCheck(vm.deployCode("out/SimulationOnlyCheck.sol/SimulationOnlyCheck.json"));
    }
}
