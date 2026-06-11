// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Test } from "forge-std/Test.sol";

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";
import {
    DealConfig,
    DelegatedAuthority,
    DisputeTimeoutFallback,
    MAX_PROTOCOL_FEE_BPS,
    MIN_DISPUTE_TIMEOUT_SECONDS,
    MIN_MILESTONE_AMOUNT,
    MilestoneConfig,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import {
    ZeroAddress,
    InvalidDisputeTimeout,
    InvalidPartyConfiguration,
    InvalidMilestoneAmount,
    MilestoneAmountBelowMinimum,
    InvalidReviewWindow,
    InvalidFeeBps,
    InvalidMetadataHash
} from "src/MilestackErrors.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";

/// @dev SR-04: `MilestoneEscrow` has a public constructor, so anyone can deploy
/// one directly and bypass `EscrowFactory._validateCoreInputs`. These tests
/// prove the constructor re-validates the factory's core deal invariants.
contract MilestoneEscrowConstructorValidationTest is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    MockERC20 internal token;

    function setUp() public {
        token = new MockERC20();
    }

    function testDirectDeployRevertsForZeroBuyer() public {
        DealConfig memory config = _config();
        config.buyer = address(0);

        vm.expectRevert(abi.encodeWithSelector(ZeroAddress.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroSeller() public {
        DealConfig memory config = _config();
        config.seller = address(0);

        vm.expectRevert(abi.encodeWithSelector(ZeroAddress.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroArbiter() public {
        DealConfig memory config = _config();
        config.arbiter = address(0);

        vm.expectRevert(abi.encodeWithSelector(ZeroAddress.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroToken() public {
        DealConfig memory config = _config();
        config.token = address(0);

        vm.expectRevert(abi.encodeWithSelector(ZeroAddress.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroFeeRecipient() public {
        DealConfig memory config = _config();
        config.feeRecipient = address(0);

        vm.expectRevert(abi.encodeWithSelector(ZeroAddress.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsWhenBuyerEqualsSeller() public {
        DealConfig memory config = _config();
        config.seller = BUYER;

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsWhenBuyerEqualsArbiter() public {
        DealConfig memory config = _config();
        config.arbiter = BUYER;

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsWhenSellerEqualsArbiter() public {
        DealConfig memory config = _config();
        config.arbiter = SELLER;

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForFeeBpsAboveMaximum() public {
        DealConfig memory config = _config();
        config.protocolFeeBps = MAX_PROTOCOL_FEE_BPS + 1;

        vm.expectRevert(abi.encodeWithSelector(InvalidFeeBps.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForEmptyMetadataHash() public {
        DealConfig memory config = _config();
        config.metadataHash = bytes32(0);

        vm.expectRevert(abi.encodeWithSelector(InvalidMetadataHash.selector));
        new MilestoneEscrow(
            config,
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroMilestoneAmount() public {
        MilestoneConfig[] memory milestoneConfigs = _milestones();
        milestoneConfigs[1].amount = 0;

        vm.expectRevert(abi.encodeWithSelector(InvalidMilestoneAmount.selector));
        new MilestoneEscrow(
            _config(),
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForSubMinimumMilestoneAmount() public {
        MilestoneConfig[] memory milestoneConfigs = _milestones();
        milestoneConfigs[1].amount = MIN_MILESTONE_AMOUNT - 1;

        vm.expectRevert(abi.encodeWithSelector(MilestoneAmountBelowMinimum.selector));
        new MilestoneEscrow(
            _config(),
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeployRevertsForZeroReviewWindow() public {
        MilestoneConfig[] memory milestoneConfigs = _milestones();
        milestoneConfigs[0].reviewWindowSeconds = 0;

        vm.expectRevert(abi.encodeWithSelector(InvalidReviewWindow.selector));
        new MilestoneEscrow(
            _config(),
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeploySucceedsForValidConfig() public {
        MilestoneEscrow escrow = new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );

        assertEq(escrow.buyer(), BUYER);
        assertEq(escrow.seller(), SELLER);
        assertEq(escrow.arbiter(), ARBITER);
        assertEq(escrow.token(), address(token));
        assertEq(escrow.feeRecipient(), FEE_RECIPIENT);
        assertEq(escrow.milestoneCount(), 2);
    }

    function testDirectDeploySucceedsAtExactMinimumMilestoneAmount() public {
        MilestoneConfig[] memory milestoneConfigs = new MilestoneConfig[](1);
        milestoneConfigs[0] =
            MilestoneConfig({ amount: MIN_MILESTONE_AMOUNT, reviewWindowSeconds: 5 days });

        MilestoneEscrow escrow = new MilestoneEscrow(
            _config(),
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );

        assertEq(escrow.getMilestone(0).amount, MIN_MILESTONE_AMOUNT);
    }

    // ----- SR-03: dispute-timeout floor (re-validated at the constructor) -----

    function testDirectDeployRevertsForDisputeTimeoutBelowFloor() public {
        vm.expectRevert(abi.encodeWithSelector(InvalidDisputeTimeout.selector));
        new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            MIN_DISPUTE_TIMEOUT_SECONDS - 1,
            DisputeTimeoutFallback.RefundBuyer
        );

        vm.expectRevert(abi.encodeWithSelector(InvalidDisputeTimeout.selector));
        new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            0,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testDirectDeploySucceedsAtExactDisputeTimeoutFloor() public {
        MilestoneEscrow escrow = new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            MIN_DISPUTE_TIMEOUT_SECONDS,
            DisputeTimeoutFallback.Split
        );

        assertEq(escrow.disputeTimeoutSeconds(), MIN_DISPUTE_TIMEOUT_SECONDS);
        assertEq(uint8(escrow.disputeTimeoutFallback()), uint8(DisputeTimeoutFallback.Split));
    }

    function _config() internal view returns (DealConfig memory) {
        return DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: address(token),
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("constructor-validation-deal")
        });
    }

    function _milestones() internal pure returns (MilestoneConfig[] memory milestoneConfigs) {
        milestoneConfigs = new MilestoneConfig[](2);
        milestoneConfigs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        milestoneConfigs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 5 days });
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](0);
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](0);
        config = WidenedAuthorityConfig({
            modelVersion: 0, participants: participants, delegations: delegations
        });
    }
}
