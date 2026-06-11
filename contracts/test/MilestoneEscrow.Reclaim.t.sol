// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Test } from "forge-std/Test.sol";

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";
import {
    DealConfig,
    DealStatus,
    DelegatedAuthority,
    DisputeTimeoutFallback,
    Milestone,
    MilestoneConfig,
    MilestoneStatus,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import {
    Unauthorized,
    InvalidMilestoneState,
    InvalidMilestoneSequence,
    ActiveDisputeExists,
    InvalidSubmissionTimeout,
    SubmissionWindowNotExpired
} from "src/MilestackErrors.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";

// SR-01: buyer can reclaim a funded milestone the seller never submitted.
contract MilestoneEscrowReclaimTest is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);
    uint32 internal constant SUBMISSION_TIMEOUT = 30 days;
    bytes32 internal constant EVIDENCE_HASH = keccak256("evidence");

    MockERC20 internal token;
    MilestoneEscrow internal escrow;

    function setUp() public {
        token = new MockERC20();
        escrow = new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            SUBMISSION_TIMEOUT,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
        token.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);
    }

    function _config() internal view returns (DealConfig memory) {
        return DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: address(token),
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("deal")
        });
    }

    function _milestones() internal pure returns (MilestoneConfig[] memory configs) {
        configs = new MilestoneConfig[](2);
        configs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        configs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 5 days });
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        config = WidenedAuthorityConfig({
            modelVersion: 0,
            participants: new TopologyParticipant[](0),
            delegations: new DelegatedAuthority[](0)
        });
    }

    function testConstructorRejectsZeroTimeout() public {
        vm.expectRevert(abi.encodeWithSelector(InvalidSubmissionTimeout.selector));
        new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            0,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testBuyerReclaimsUnsubmittedMilestoneAfterTimeout() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);

        uint256 buyerBefore = token.balanceOf(BUYER);

        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);
        vm.prank(BUYER);
        escrow.reclaimUnsubmittedMilestone(0);

        Milestone memory m0 = escrow.getMilestone(0);
        assertEq(uint8(m0.status), uint8(MilestoneStatus.Refunded));
        assertEq(m0.buyerAward, 1_000e6);
        assertEq(escrow.totalRefundedToBuyer(), 1_000e6);

        // SR-02 pull payments: the refund is credited, not pushed.
        assertEq(escrow.pendingWithdrawals(BUYER), 1_000e6);

        vm.prank(BUYER);
        escrow.withdraw();

        assertEq(escrow.pendingWithdrawals(BUYER), 0);
        assertEq(token.balanceOf(BUYER), buyerBefore + 1_000e6, "buyer refunded in full, no fee");
        // Deal advanced to the next milestone.
        assertEq(escrow.currentMilestoneIndex(), 1);
    }

    function testReclaimRevertsBeforeTimeout() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);

        vm.warp(block.timestamp + SUBMISSION_TIMEOUT); // exactly at deadline, not past
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(SubmissionWindowNotExpired.selector));
        escrow.reclaimUnsubmittedMilestone(0);
    }

    function testReclaimRevertsAfterSubmission() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);
        vm.prank(SELLER);
        escrow.submitMilestone(0, EVIDENCE_HASH);

        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(InvalidMilestoneState.selector));
        escrow.reclaimUnsubmittedMilestone(0);
    }

    function testReclaimRevertsForNonBuyer() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);
        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        escrow.reclaimUnsubmittedMilestone(0);

        vm.prank(ARBITER);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        escrow.reclaimUnsubmittedMilestone(0);
    }

    function testReclaimRevertsForUnfundedMilestone() public {
        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(InvalidMilestoneState.selector));
        escrow.reclaimUnsubmittedMilestone(0);
    }

    function testReclaimRevertsOnWrongSequence() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);
        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(InvalidMilestoneSequence.selector));
        escrow.reclaimUnsubmittedMilestone(1);
    }

    // fundAll fairness: milestone 1's submission clock restarts when it becomes the
    // current milestone (after 0 is reclaimed), so it cannot be pre-expired.
    function testFundAllReclaimClockRestartsForNextMilestone() public {
        vm.prank(BUYER);
        escrow.fundAllMilestones();

        // Reclaim milestone 0 after its window.
        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);
        vm.prank(BUYER);
        escrow.reclaimUnsubmittedMilestone(0);
        assertEq(escrow.currentMilestoneIndex(), 1);

        // Milestone 1's clock restarted at the reclaim, so it is NOT immediately
        // reclaimable; the seller still has the full window to submit.
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(SubmissionWindowNotExpired.selector));
        escrow.reclaimUnsubmittedMilestone(1);

        // Seller can still submit milestone 1.
        vm.prank(SELLER);
        escrow.submitMilestone(1, EVIDENCE_HASH);
        Milestone memory m1 = escrow.getMilestone(1);
        assertEq(uint8(m1.status), uint8(MilestoneStatus.Submitted));
    }
}
