// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Script } from "forge-std/Script.sol";

import { EscrowFactory } from "src/EscrowFactory.sol";

contract DeployEscrowFactory is Script {
    // SR-01: default submission timeout (seconds). 30 days unless overridden by env.
    uint32 internal constant DEFAULT_SUBMISSION_TIMEOUT_SECONDS = 30 days;

    function run() external returns (EscrowFactory deployedFactory) {
        uint256 deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address usdc = vm.envAddress("USDC_ADDRESS");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint256 rawProtocolFeeBps = vm.envUint("PROTOCOL_FEE_BPS");
        uint256 rawSubmissionTimeout =
            vm.envOr("SUBMISSION_TIMEOUT_SECONDS", uint256(DEFAULT_SUBMISSION_TIMEOUT_SECONDS));

        deployedFactory = deployFromConfig(
            deployerPrivateKey, usdc, feeRecipient, rawProtocolFeeBps, rawSubmissionTimeout
        );
    }

    function deployFromConfig(
        uint256 deployerPrivateKey,
        address usdc,
        address feeRecipient,
        uint256 rawProtocolFeeBps,
        uint256 rawSubmissionTimeout
    ) public returns (EscrowFactory deployedFactory) {
        require(rawProtocolFeeBps <= type(uint16).max, "PROTOCOL_FEE_BPS_OVERFLOW");
        require(
            rawSubmissionTimeout > 0 && rawSubmissionTimeout <= type(uint32).max,
            "SUBMISSION_TIMEOUT_RANGE"
        );
        uint16 protocolFeeBps = uint16(rawProtocolFeeBps);
        uint32 submissionTimeout = uint32(rawSubmissionTimeout);

        vm.startBroadcast(deployerPrivateKey);
        deployedFactory = new EscrowFactory(usdc, feeRecipient, protocolFeeBps, submissionTimeout);
        vm.stopBroadcast();
    }
}
