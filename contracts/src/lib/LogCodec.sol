// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Log } from "../interfaces/AutomationTypes.sol";

/// @notice Tight byte packing for a log the hub keeps so that a lost log-trigger callback can be retried.
/// @dev Storage costs about 22,000 gas per 32 bytes and ABI encoding pads every field to 32, so the
///      same log ABI-encoded would take nearly twice the space. Layout:
///
///        txHash (32) | blockHash (32) | blockNumber (8) | index (4) | source (20) | topic count (1)
///        | topics (32 each) | data
///
///      `timestamp` is not kept. Reactive does not tell the hub the origin block's timestamp, so the
///      runner fills it in on the destination chain.
library LogCodec {
    uint256 private constant HEADER_BYTES = 97;

    function pack(Log memory log) internal pure returns (bytes memory) {
        // forge-lint: disable-next-line(unsafe-typecast) -- block numbers and log indexes fit easily.
        return abi.encodePacked(
            log.txHash,
            log.blockHash,
            uint64(log.blockNumber),
            uint32(log.index),
            log.source,
            uint8(log.topics.length),
            log.topics,
            log.data
        );
    }

    /// @dev Only ever called on bytes produced by `pack`.
    function unpack(bytes memory packed) internal pure returns (Log memory log) {
        bytes32 txHash;
        bytes32 blockHash;
        uint256 word;
        uint256 topicCount;
        assembly ("memory-safe") {
            txHash := mload(add(packed, 0x20))
            blockHash := mload(add(packed, 0x40))
            word := mload(add(packed, 0x60))
            topicCount := byte(0, mload(add(packed, 0x80)))
        }
        log.txHash = txHash;
        log.blockHash = blockHash;
        log.blockNumber = word >> 192;
        log.index = (word >> 160) & 0xffffffff;
        log.source = address(uint160(word));

        bytes32[] memory topics = new bytes32[](topicCount);
        uint256 dataLength = packed.length - HEADER_BYTES - 32 * topicCount;
        bytes memory data = new bytes(dataLength);
        assembly ("memory-safe") {
            let from := add(add(packed, 0x20), HEADER_BYTES)
            mcopy(add(topics, 0x20), from, mul(topicCount, 0x20))
            mcopy(add(data, 0x20), add(from, mul(topicCount, 0x20)), dataLength)
        }
        log.topics = topics;
        log.data = data;
    }
}
