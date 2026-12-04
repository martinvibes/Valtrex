// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

// Hostile or badly behaved upkeeps. No real published contract behaves this way on purpose, so these
// are hand-written; everything well-behaved in the test suite is a real Chainlink contract instead.

/// @notice `checkUpkeep` always reverts.
contract RevertingCheck {
    function checkUpkeep(bytes calldata) external pure returns (bool, bytes memory) {
        revert("check blew up");
    }

    function performUpkeep(bytes calldata) external pure {
        revert("must never be reached");
    }
}

/// @notice `checkUpkeep` says yes, `performUpkeep` reverts.
contract RevertingPerform {
    function checkUpkeep(bytes calldata) external pure returns (bool, bytes memory) {
        return (true, "");
    }

    function performUpkeep(bytes calldata) external pure {
        revert("perform blew up");
    }
}

/// @notice A check that writes to storage, which Chainlink allowed because checks ran in simulation.
contract WritingCheck {
    uint256 public checksSeen;
    uint256 public performs;

    function checkUpkeep(bytes calldata) external returns (bool, bytes memory) {
        checksSeen += 1;
        return (true, abi.encode(checksSeen));
    }

    function performUpkeep(bytes calldata performData) external {
        // The check saw checksSeen == 1 inside its simulation; that value must reach us intact.
        require(abi.decode(performData, (uint256)) == 1, "performData not from the simulated check");
        performs += 1;
    }
}

/// @notice A check that returns 200 KB of data to exhaust the caller's gas when it is copied.
contract ReturnBomb {
    uint256 public performs;

    function checkUpkeep(bytes calldata) external pure returns (bool, bytes memory) {
        assembly {
            return(0, 200000)
        }
    }

    function performUpkeep(bytes calldata) external {
        performs += 1;
    }
}

/// @notice Records who called `performUpkeep`.
contract SenderRecorder {
    address public lastSender;

    function checkUpkeep(bytes calldata) external pure returns (bool, bytes memory) {
        return (true, "");
    }

    function performUpkeep(bytes calldata) external {
        lastSender = msg.sender;
    }
}

import { Log } from "../../src/interfaces/AutomationTypes.sol";

/// @notice Log-trigger upkeep that stores the log it was shown, so a test can inspect it.
contract LogRecorder {
    Log public seen;
    bytes public seenCheckData;
    uint256 public performs;

    function checkLog(Log calldata log, bytes memory checkData) external pure returns (bool, bytes memory) {
        return (true, abi.encode(log, checkData));
    }

    function performUpkeep(bytes calldata performData) external {
        (seen, seenCheckData) = abi.decode(performData, (Log, bytes));
        performs += 1;
    }

    function seenTopics() external view returns (bytes32[] memory) {
        return seen.topics;
    }
}

/// @notice `checkUpkeep` burns almost all the gas it is given, then says yes with `pad` bytes of data.
contract HogCheck {
    uint256 public performs;
    uint256 private immutable PAD;
    uint256 private immutable LEAVE;

    constructor(uint256 pad, uint256 leave) {
        PAD = pad;
        LEAVE = leave;
    }

    function checkUpkeep(bytes calldata) external view returns (bool, bytes memory) {
        bytes memory data = new bytes(PAD);
        uint256 leave = LEAVE;
        while (gasleft() > leave) { }
        return (true, data);
    }

    function performUpkeep(bytes calldata) external {
        performs += 1;
    }
}

/// @notice `checkUpkeep` says yes with `pad` bytes of data, `performUpkeep` burns all the gas it is given.
contract HogPerform {
    uint256 private immutable PAD;

    constructor(uint256 pad) {
        PAD = pad;
    }

    function checkUpkeep(bytes calldata) external view returns (bool, bytes memory) {
        return (true, new bytes(PAD));
    }

    function performUpkeep(bytes calldata) external pure {
        while (true) { }
    }
}
