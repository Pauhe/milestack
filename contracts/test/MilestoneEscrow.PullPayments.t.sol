// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Test } from "forge-std/Test.sol";

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";
import {
    DealConfig,
    DelegatedAuthority,
    DisputeTimeoutFallback,
    Milestone,
    MilestoneConfig,
    MilestoneStatus,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import { NothingToWithdraw } from "src/MilestackErrors.sol";
import { PayoutCredited, Withdrawn } from "src/MilestackEvents.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";
import { MockBlacklistERC20 } from "test/mocks/MockBlacklistERC20.sol";

// SR-02: pull-payment model. Every value exit credits pendingWithdrawals and the
// tokens only leave the escrow through withdraw(), so a USDC blacklist/pause on
// one recipient can never freeze the other recipients' funds.
contract MilestoneEscrowPullPaymentsTest is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    bytes32 internal constant EVIDENCE_HASH = keccak256("pull-evidence");
    bytes32 internal constant DISPUTE_HASH = keccak256("pull-dispute");

    MockERC20 internal token;
    MilestoneEscrow internal escrow;

    function setUp() public {
        token = new MockERC20();

        escrow = _deployEscrow(address(token));

        token.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);
    }

    function _deployEscrow(address tokenAddr) internal returns (MilestoneEscrow deployedEscrow) {
        DealConfig memory config = DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: tokenAddr,
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("pull-payment-deal")
        });

        MilestoneConfig[] memory milestoneConfigs = new MilestoneConfig[](2);
        milestoneConfigs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        milestoneConfigs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 3 days });

        deployedEscrow = new MilestoneEscrow(
            config,
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function _deployBlacklistEscrow()
        internal
        returns (MockBlacklistERC20 blacklistToken, MilestoneEscrow blacklistEscrow)
    {
        blacklistToken = new MockBlacklistERC20();
        blacklistEscrow = _deployEscrow(address(blacklistToken));

        blacklistToken.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        blacklistToken.approve(address(blacklistEscrow), type(uint256).max);
    }

    function _fundSubmitApprove(MilestoneEscrow target, uint256 milestoneId) internal {
        vm.prank(BUYER);
        target.fundMilestone(milestoneId);

        vm.prank(SELLER);
        target.submitMilestone(milestoneId, EVIDENCE_HASH);

        vm.prank(BUYER);
        target.approveMilestone(milestoneId);
    }

    function testApproveCreditsSellerAndFeeRecipientWhoWithdrawIndependently() public {
        _fundSubmitApprove(escrow, 0);

        // Approval credits, it does not transfer.
        assertEq(escrow.pendingWithdrawals(SELLER), 990e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 10e6);
        assertEq(token.balanceOf(SELLER), 0);
        assertEq(token.balanceOf(FEE_RECIPIENT), 0);
        assertEq(token.balanceOf(address(escrow)), 1_000e6);

        // Seller withdraws without touching the fee recipient's credit.
        vm.prank(SELLER);
        escrow.withdraw();

        assertEq(token.balanceOf(SELLER), 990e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 0);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 10e6);

        // Fee recipient withdraws independently.
        vm.prank(FEE_RECIPIENT);
        escrow.withdraw();

        assertEq(token.balanceOf(FEE_RECIPIENT), 10e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 0);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testDoubleWithdrawRevertsNothingToWithdraw() public {
        _fundSubmitApprove(escrow, 0);

        vm.prank(SELLER);
        escrow.withdraw();

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NothingToWithdraw.selector));
        escrow.withdraw();
    }

    function testWithdrawWithoutCreditRevertsNothingToWithdraw() public {
        vm.prank(ARBITER);
        vm.expectRevert(abi.encodeWithSelector(NothingToWithdraw.selector));
        escrow.withdraw();
    }

    // THE SR-02 SCENARIO: a blacklisted (frozen) seller can never block the buyer's
    // refund or the protocol fee, and the seller's own credit survives the freeze.
    function testBlacklistedSellerDoesNotBlockBuyerOrFeeOnDisputeSplit() public {
        (MockBlacklistERC20 blacklistToken, MilestoneEscrow blacklistEscrow) =
            _deployBlacklistEscrow();

        vm.prank(BUYER);
        blacklistEscrow.fundMilestone(0);

        vm.prank(SELLER);
        blacklistEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        blacklistEscrow.openDispute(0, DISPUTE_HASH);

        // Freeze the seller before settlement.
        blacklistToken.setBlacklisted(SELLER, true);

        // Split: buyer 400, seller gross 600 (594 net), fee 6 — all non-zero.
        // Resolution succeeds despite the frozen seller because nothing transfers.
        vm.prank(ARBITER);
        blacklistEscrow.resolveDispute(0, 400e6, 600e6);

        assertEq(blacklistEscrow.pendingWithdrawals(BUYER), 400e6);
        assertEq(blacklistEscrow.pendingWithdrawals(SELLER), 594e6);
        assertEq(blacklistEscrow.pendingWithdrawals(FEE_RECIPIENT), 6e6);

        // Buyer and fee recipient withdraw despite the frozen seller.
        vm.prank(BUYER);
        blacklistEscrow.withdraw();
        assertEq(blacklistToken.balanceOf(BUYER), 9_400e6);

        vm.prank(FEE_RECIPIENT);
        blacklistEscrow.withdraw();
        assertEq(blacklistToken.balanceOf(FEE_RECIPIENT), 6e6);

        // The seller's withdraw fails while frozen, but the credit is untouched.
        vm.prank(SELLER);
        vm.expectRevert(bytes("blacklisted"));
        blacklistEscrow.withdraw();
        assertEq(blacklistEscrow.pendingWithdrawals(SELLER), 594e6);

        // Once unfrozen, the seller recovers the full credit.
        blacklistToken.setBlacklisted(SELLER, false);
        vm.prank(SELLER);
        blacklistEscrow.withdraw();

        assertEq(blacklistToken.balanceOf(SELLER), 594e6);
        assertEq(blacklistEscrow.pendingWithdrawals(SELLER), 0);
        assertEq(blacklistToken.balanceOf(address(blacklistEscrow)), 0);
    }

    function testBlacklistedFeeRecipientDoesNotBlockSellerOnApprove() public {
        (MockBlacklistERC20 blacklistToken, MilestoneEscrow blacklistEscrow) =
            _deployBlacklistEscrow();

        blacklistToken.setBlacklisted(FEE_RECIPIENT, true);

        _fundSubmitApprove(blacklistEscrow, 0);

        assertEq(blacklistEscrow.pendingWithdrawals(SELLER), 990e6);
        assertEq(blacklistEscrow.pendingWithdrawals(FEE_RECIPIENT), 10e6);

        // Seller still gets paid even though the fee sink is frozen.
        vm.prank(SELLER);
        blacklistEscrow.withdraw();
        assertEq(blacklistToken.balanceOf(SELLER), 990e6);

        // The frozen fee recipient only blocks its own funds.
        vm.prank(FEE_RECIPIENT);
        vm.expectRevert(bytes("blacklisted"));
        blacklistEscrow.withdraw();
        assertEq(blacklistEscrow.pendingWithdrawals(FEE_RECIPIENT), 10e6);
    }

    function testCreditsAccumulateAcrossMilestonesAndDrainInOneWithdraw() public {
        _fundSubmitApprove(escrow, 0);
        _fundSubmitApprove(escrow, 1);

        // 990 + 1_980 for the seller, 10 + 20 for the fee recipient.
        assertEq(escrow.pendingWithdrawals(SELLER), 2_970e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 30e6);

        vm.prank(SELLER);
        escrow.withdraw();

        assertEq(token.balanceOf(SELLER), 2_970e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 0);

        vm.prank(FEE_RECIPIENT);
        escrow.withdraw();

        assertEq(token.balanceOf(FEE_RECIPIENT), 30e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 0);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testPayoutCreditedEventsEmittedOnApprove() public {
        vm.prank(BUYER);
        escrow.fundMilestone(0);

        vm.prank(SELLER);
        escrow.submitMilestone(0, EVIDENCE_HASH);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit PayoutCredited(SELLER, 990e6);
        vm.expectEmit(true, false, false, true, address(escrow));
        emit PayoutCredited(FEE_RECIPIENT, 10e6);

        vm.prank(BUYER);
        escrow.approveMilestone(0);
    }

    function testWithdrawnEventEmittedOnWithdraw() public {
        _fundSubmitApprove(escrow, 0);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Withdrawn(SELLER, 990e6);

        vm.prank(SELLER);
        escrow.withdraw();

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Withdrawn(FEE_RECIPIENT, 10e6);

        vm.prank(FEE_RECIPIENT);
        escrow.withdraw();
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](0);
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](0);
        config = WidenedAuthorityConfig({
            modelVersion: 0, participants: participants, delegations: delegations
        });
    }
}
