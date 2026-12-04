// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { Log } from "../src/interfaces/AutomationTypes.sol";
import { LogCodec } from "../src/lib/LogCodec.sol";

contract LogCodecTest is Test {
    function testFuzz_packedLogUnpacksToTheSameLog(
        bytes32 txHash,
        bytes32 blockHash,
        uint64 blockNumber,
        uint32 index,
        address source,
        bytes32[4] memory topics,
        uint8 topicCount,
        bytes memory data
    ) public pure {
        topicCount = topicCount % 5;
        Log memory log;
        log.index = index;
        log.txHash = txHash;
        log.blockNumber = blockNumber;
        log.blockHash = blockHash;
        log.source = source;
        log.topics = new bytes32[](topicCount);
        for (uint256 i = 0; i < topicCount; ++i) {
            log.topics[i] = topics[i];
        }
        log.data = data;

        Log memory back = LogCodec.unpack(LogCodec.pack(log));

        assertEq(abi.encode(back), abi.encode(log));
    }

    function test_packedFormIsAboutHalfTheSizeOfAbiEncoding() public pure {
        // An ERC-20 Transfer: three topics and one word of data.
        Log memory log;
        log.topics = new bytes32[](3);
        log.data = new bytes(32);

        assertEq(LogCodec.pack(log).length, 225);
        assertEq(abi.encode(log).length, 480);
    }
}
