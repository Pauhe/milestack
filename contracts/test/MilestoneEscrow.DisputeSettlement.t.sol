// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Test } from "forge-std/Test.sol";

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";
import {
    AUTHORITY_MODEL_WIDENED_V1,
    AuthorityAction,
    DealConfig,
    DealStatus,
    DelegatedAuthority,
    DisputeTimeoutFallback,
    Milestone,
    MilestoneConfig,
    MilestoneStatus,
    ParticipantRole,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import {
    Unauthorized,
    ActiveDisputeExists,
    NoActiveDispute,
    InvalidResolutionSplit,
    NoSettlementProposal,
    CannotAcceptOwnProposal,
    DisputeTimeoutNotReached
} from "src/MilestackErrors.sol";
import {
    DisputeSettlementProposed,
    DisputeConsentSettled,
    DisputeTimeoutResolved,
    DisputeResolved
} from "src/MilestackEvents.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";

/// @dev SR-03: scoped dispute freeze (parked disputes), mutual-consent
/// settlement, and the per-deal timeout fallback.
contract MilestoneEscrowDisputeSettlementTest is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);
    address internal constant BUYER_DELEGATE = address(0xB0D1);
    address internal constant SELLER_DELEGATE = address(0xA11D);
    address internal constant STRANGER = address(0x9999);

    uint32 internal constant SUBMISSION_TIMEOUT = 30 days;
    uint32 internal constant DISPUTE_TIMEOUT = 60 days;

    bytes32 internal constant EVIDENCE_HASH = keccak256("evidence");
    bytes32 internal constant DISPUTE_HASH = keccak256("dispute");

    MockERC20 internal token;
    MilestoneEscrow internal escrow;

    function setUp() public {
        token = new MockERC20();
        escrow = _deployEscrow(DisputeTimeoutFallback.RefundBuyer);

        token.mint(BUYER, 100_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);
    }

    // ----- fixtures -----

    function _config() internal view returns (DealConfig memory) {
        return DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: address(token),
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("settlement-deal")
        });
    }

    // Three milestones so a parked dispute leaves real work ahead of it.
    function _milestones() internal pure returns (MilestoneConfig[] memory configs) {
        configs = new MilestoneConfig[](3);
        configs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        configs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 5 days });
        configs[2] = MilestoneConfig({ amount: 3_000e6, reviewWindowSeconds: 5 days });
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        config = WidenedAuthorityConfig({
            modelVersion: 0,
            participants: new TopologyParticipant[](0),
            delegations: new DelegatedAuthority[](0)
        });
    }

    function _deployEscrow(DisputeTimeoutFallback fallback_)
        internal
        returns (MilestoneEscrow deployed)
    {
        deployed = new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            SUBMISSION_TIMEOUT,
            DISPUTE_TIMEOUT,
            fallback_
        );
    }

    function _deployFallbackEscrow(DisputeTimeoutFallback fallback_, uint256 amount)
        internal
        returns (MilestoneEscrow deployed)
    {
        MilestoneConfig[] memory configs = new MilestoneConfig[](1);
        configs[0] = MilestoneConfig({ amount: amount, reviewWindowSeconds: 5 days });

        deployed = new MilestoneEscrow(
            _config(), configs, _mvpWidenedConfig(), SUBMISSION_TIMEOUT, DISPUTE_TIMEOUT, fallback_
        );

        token.mint(BUYER, amount);
        vm.prank(BUYER);
        token.approve(address(deployed), type(uint256).max);
    }

    /// @dev Widened escrow whose delegates hold EVERY delegable permission their
    /// principal can grant — used to prove settlement is principals-only.
    function _deployWidenedEscrowWithFullDelegates() internal returns (MilestoneEscrow deployed) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](5);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[2] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[3] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);

        uint32 allBuyerPermissions = uint32(1 << uint8(AuthorityAction.Fund))
            | uint32(1 << uint8(AuthorityAction.Approve))
            | uint32(1 << uint8(AuthorityAction.Dispute))
            | uint32(1 << uint8(AuthorityAction.Cancel))
            | uint32(1 << uint8(AuthorityAction.Reclaim));
        uint32 allSellerPermissions =
            uint32(1 << uint8(AuthorityAction.Submit)) | uint32(1 << uint8(AuthorityAction.Claim));

        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](2);
        delegations[0] = DelegatedAuthority(
            BUYER, BUYER_DELEGATE, allBuyerPermissions, true, type(uint256).max
        );
        delegations[1] = DelegatedAuthority(
            SELLER, SELLER_DELEGATE, allSellerPermissions, true, type(uint256).max
        );

        WidenedAuthorityConfig memory config = WidenedAuthorityConfig({
            modelVersion: AUTHORITY_MODEL_WIDENED_V1,
            participants: participants,
            delegations: delegations
        });

        deployed = new MilestoneEscrow(
            _config(),
            _milestones(),
            config,
            SUBMISSION_TIMEOUT,
            DISPUTE_TIMEOUT,
            DisputeTimeoutFallback.RefundBuyer
        );

        vm.prank(BUYER);
        token.approve(address(deployed), type(uint256).max);
    }

    function _openDisputeOnMilestoneZero(MilestoneEscrow target) internal {
        vm.prank(BUYER);
        target.fundMilestone(0);

        vm.prank(SELLER);
        target.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        target.openDispute(0, DISPUTE_HASH);
    }

    function _settleMilestoneViaApprove(MilestoneEscrow target, uint256 milestoneId) internal {
        vm.prank(BUYER);
        target.fundMilestone(milestoneId);

        vm.prank(SELLER);
        target.submitMilestone(milestoneId, EVIDENCE_HASH);

        vm.prank(BUYER);
        target.approveMilestone(milestoneId);
    }

    // ----- SR-03 part 1: scoped freeze / parked disputes -----

    function testParkedDisputeAllowsFullLifecycleOnLaterMilestones() public {
        _openDisputeOnMilestoneZero(escrow);

        assertEq(escrow.activeDisputeMilestoneId(), 0);
        assertEq(escrow.currentMilestoneIndex(), 1, "dispute must park behind the advanced index");

        // Milestone 1: fund -> submit -> approve.
        _settleMilestoneViaApprove(escrow, 1);
        assertEq(uint256(escrow.getMilestone(1).status), uint256(MilestoneStatus.PaidOut));
        assertEq(escrow.currentMilestoneIndex(), 2);

        // Milestone 2: fund -> submit -> claim after review window.
        vm.prank(BUYER);
        escrow.fundMilestone(2);

        vm.prank(SELLER);
        escrow.submitMilestone(2, EVIDENCE_HASH);

        vm.warp(escrow.getMilestone(2).reviewDeadline + 1);
        vm.prank(SELLER);
        escrow.claimAfterReviewWindow(2);

        assertEq(uint256(escrow.getMilestone(2).status), uint256(MilestoneStatus.PaidOut));

        // Every other milestone is terminal, but the parked dispute blocks completion.
        assertEq(
            uint256(escrow.dealStatus()),
            uint256(DealStatus.Active),
            "deal must not complete while a parked dispute pends"
        );

        // Settling the parked dispute completes the deal without moving the index.
        vm.prank(ARBITER);
        escrow.resolveDispute(0, 400e6, 600e6);

        assertEq(escrow.activeDisputeMilestoneId(), type(uint256).max);
        assertEq(escrow.currentMilestoneIndex(), 2, "settlement must not advance the index again");
        assertEq(uint256(escrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
        assertEq(uint256(escrow.dealStatus()), uint256(DealStatus.Completed));
    }

    function testReclaimOnLaterMilestoneWorksDuringParkedDispute() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        escrow.fundMilestone(1);

        vm.warp(block.timestamp + SUBMISSION_TIMEOUT + 1);

        vm.prank(BUYER);
        escrow.reclaimUnsubmittedMilestone(1);

        assertEq(uint256(escrow.getMilestone(1).status), uint256(MilestoneStatus.Refunded));
        assertEq(escrow.pendingWithdrawals(BUYER), 2_000e6);
        assertEq(escrow.currentMilestoneIndex(), 2);
        assertEq(escrow.activeDisputeMilestoneId(), 0, "parked dispute must remain pending");
    }

    function testSecondOpenDisputeRevertsWhileDisputeParked() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        escrow.fundMilestone(1);

        vm.prank(SELLER);
        escrow.submitMilestone(1, EVIDENCE_HASH);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(ActiveDisputeExists.selector));
        escrow.openDispute(1, keccak256("second-dispute"));
    }

    function testCancelDuringParkedDisputeThenSettleStaysCancelledAndPaysOut() public {
        _openDisputeOnMilestoneZero(escrow);

        // Cancel only touches PendingFunding milestones at/after the index — the
        // parked dispute does not block it.
        vm.prank(BUYER);
        escrow.cancelUnfundedMilestones();

        assertEq(uint256(escrow.getMilestone(1).status), uint256(MilestoneStatus.Cancelled));
        assertEq(uint256(escrow.getMilestone(2).status), uint256(MilestoneStatus.Cancelled));
        assertEq(uint256(escrow.dealStatus()), uint256(DealStatus.Cancelled));
        assertEq(escrow.activeDisputeMilestoneId(), 0, "dispute survives the cancel");

        // Later settlement still pays out but must not flip Cancelled -> Completed.
        vm.prank(ARBITER);
        escrow.resolveDispute(0, 400e6, 600e6);

        assertEq(uint256(escrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
        assertEq(uint256(escrow.dealStatus()), uint256(DealStatus.Cancelled));
        assertEq(escrow.pendingWithdrawals(BUYER), 400e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 594e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 6e6);

        vm.prank(SELLER);
        escrow.withdraw();
        assertEq(token.balanceOf(SELLER), 594e6);
    }

    function testDisputeOnLastMilestoneStaysAtIndexAndCompletesOnSettlement() public {
        _settleMilestoneViaApprove(escrow, 0);
        _settleMilestoneViaApprove(escrow, 1);

        vm.prank(BUYER);
        escrow.fundMilestone(2);
        vm.prank(SELLER);
        escrow.submitMilestone(2, EVIDENCE_HASH);
        vm.prank(BUYER);
        escrow.openDispute(2, DISPUTE_HASH);

        // Last milestone: nothing to advance to, the dispute holds the index.
        assertEq(escrow.currentMilestoneIndex(), 2);
        assertEq(escrow.activeDisputeMilestoneId(), 2);

        vm.prank(ARBITER);
        escrow.resolveDispute(2, 3_000e6, 0);

        assertEq(uint256(escrow.getMilestone(2).status), uint256(MilestoneStatus.Refunded));
        assertEq(uint256(escrow.dealStatus()), uint256(DealStatus.Completed));
    }

    // ----- SR-03 part 2: mutual-consent settlement -----

    function testBuyerProposesAndSellerAcceptExecutesSettlementWithFee() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit DisputeSettlementProposed(0, BUYER, 400e6, 600e6);

        vm.prank(BUYER);
        escrow.proposeDisputeSettlement(0, 400e6, 600e6);

        (address proposer, uint256 proposedBuyerAmount, uint256 proposedSellerAmount) =
            escrow.disputeSettlementProposal();
        assertEq(proposer, BUYER);
        assertEq(proposedBuyerAmount, 400e6);
        assertEq(proposedSellerAmount, 600e6);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit DisputeConsentSettled(0);
        vm.expectEmit(true, false, false, true, address(escrow));
        emit DisputeResolved(0, 400e6, 600e6, 6e6);

        vm.prank(SELLER);
        escrow.acceptDisputeSettlement(0);

        Milestone memory milestone = escrow.getMilestone(0);
        assertEq(uint256(milestone.status), uint256(MilestoneStatus.PaidOut));
        assertEq(milestone.buyerAward, 400e6);
        assertEq(milestone.sellerAward, 600e6);
        assertEq(escrow.activeDisputeMilestoneId(), type(uint256).max);

        // Fee on the seller portion exactly as resolveDispute computes it.
        assertEq(escrow.pendingWithdrawals(BUYER), 400e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 594e6);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 6e6);
        assertEq(escrow.totalRefundedToBuyer(), 400e6);
        assertEq(escrow.totalReleasedToSeller(), 594e6);
        assertEq(escrow.totalFeesCollected(), 6e6);

        // Proposal slot cleared by the settlement.
        (proposer,,) = escrow.disputeSettlementProposal();
        assertEq(proposer, address(0));
    }

    function testSellerProposesAndBuyerAcceptExecutesFullRefund() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(SELLER);
        escrow.proposeDisputeSettlement(0, 1_000e6, 0);

        vm.prank(BUYER);
        escrow.acceptDisputeSettlement(0);

        assertEq(uint256(escrow.getMilestone(0).status), uint256(MilestoneStatus.Refunded));
        assertEq(escrow.pendingWithdrawals(BUYER), 1_000e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 0);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 0);
    }

    function testProposalOverwriteByEitherPartyReplacesPriorProposal() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        escrow.proposeDisputeSettlement(0, 1_000e6, 0);

        // The seller's counter-proposal replaces the buyer's regardless of proposer.
        vm.prank(SELLER);
        escrow.proposeDisputeSettlement(0, 0, 1_000e6);

        (address proposer, uint256 buyerAmount, uint256 sellerAmount) =
            escrow.disputeSettlementProposal();
        assertEq(proposer, SELLER);
        assertEq(buyerAmount, 0);
        assertEq(sellerAmount, 1_000e6);

        // The buyer may also overwrite again before anyone accepts.
        vm.prank(BUYER);
        escrow.proposeDisputeSettlement(0, 500e6, 500e6);

        (proposer, buyerAmount, sellerAmount) = escrow.disputeSettlementProposal();
        assertEq(proposer, BUYER);
        assertEq(buyerAmount, 500e6);
        assertEq(sellerAmount, 500e6);
    }

    function testProposerCannotAcceptOwnProposal() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        escrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(CannotAcceptOwnProposal.selector));
        escrow.acceptDisputeSettlement(0);
    }

    function testAcceptRevertsWithoutProposal() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NoSettlementProposal.selector));
        escrow.acceptDisputeSettlement(0);
    }

    function testProposeRevertsForInvalidSplit() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(InvalidResolutionSplit.selector));
        escrow.proposeDisputeSettlement(0, 400e6, 599e6);
    }

    function testProposeAndAcceptRevertWithoutActiveDispute() public {
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.acceptDisputeSettlement(0);

        // A different milestone than the active dispute is equally rejected.
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.proposeDisputeSettlement(1, 1_000e6, 1_000e6);

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.acceptDisputeSettlement(1);
    }

    function testNonPrincipalsCannotProposeOrAccept() public {
        _openDisputeOnMilestoneZero(escrow);

        address[2] memory outsiders = [ARBITER, STRANGER];
        for (uint256 i = 0; i < outsiders.length; i++) {
            vm.prank(outsiders[i]);
            vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
            escrow.proposeDisputeSettlement(0, 400e6, 600e6);

            vm.prank(outsiders[i]);
            vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
            escrow.acceptDisputeSettlement(0);
        }
    }

    function testDelegatesWithFullPermissionsCannotProposeAcceptOrTimeout() public {
        MilestoneEscrow widenedEscrow = _deployWidenedEscrowWithFullDelegates();
        _openDisputeOnMilestoneZero(widenedEscrow);

        // Consent settlement binds the principals' funds — no delegation suffices.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        widenedEscrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(SELLER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        widenedEscrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(BUYER);
        widenedEscrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(SELLER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        widenedEscrow.acceptDisputeSettlement(0);

        vm.warp(block.timestamp + DISPUTE_TIMEOUT + 1);
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        widenedEscrow.resolveDisputeByTimeout(0);

        // The principals themselves remain fully able to settle.
        vm.prank(SELLER);
        widenedEscrow.acceptDisputeSettlement(0);
        assertEq(uint256(widenedEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
    }

    function testProposalClearedAfterArbiterResolutionAndOnNewDispute() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        escrow.proposeDisputeSettlement(0, 400e6, 600e6);

        vm.prank(ARBITER);
        escrow.resolveDispute(0, 1_000e6, 0);

        (address proposer,,) = escrow.disputeSettlementProposal();
        assertEq(proposer, address(0), "arbiter resolution must clear the proposal");

        // Open a fresh dispute on the next milestone: the slot must stay clean so
        // a stale proposal can never be accepted against the new dispute.
        vm.prank(BUYER);
        escrow.fundMilestone(1);
        vm.prank(SELLER);
        escrow.submitMilestone(1, EVIDENCE_HASH);
        vm.prank(BUYER);
        escrow.openDispute(1, DISPUTE_HASH);

        (proposer,,) = escrow.disputeSettlementProposal();
        assertEq(proposer, address(0));

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NoSettlementProposal.selector));
        escrow.acceptDisputeSettlement(1);
    }

    // ----- SR-03 part 3: timeout fallback -----

    function testTimeoutRevertsBeforeAndAtDeadline() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(DisputeTimeoutNotReached.selector));
        escrow.resolveDisputeByTimeout(0);

        vm.warp(uint256(escrow.disputedAt()) + DISPUTE_TIMEOUT); // exactly at deadline
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(DisputeTimeoutNotReached.selector));
        escrow.resolveDisputeByTimeout(0);
    }

    function testTimeoutRefundBuyerFallback() public {
        _openDisputeOnMilestoneZero(escrow);

        vm.warp(uint256(escrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit DisputeTimeoutResolved(0, uint8(DisputeTimeoutFallback.RefundBuyer));
        vm.expectEmit(true, false, false, true, address(escrow));
        emit DisputeResolved(0, 1_000e6, 0, 0);

        vm.prank(BUYER);
        escrow.resolveDisputeByTimeout(0);

        assertEq(uint256(escrow.getMilestone(0).status), uint256(MilestoneStatus.Refunded));
        assertEq(escrow.pendingWithdrawals(BUYER), 1_000e6);
        assertEq(escrow.pendingWithdrawals(SELLER), 0);
        assertEq(escrow.pendingWithdrawals(FEE_RECIPIENT), 0);
        assertEq(escrow.activeDisputeMilestoneId(), type(uint256).max);
    }

    function testTimeoutReleaseSellerFallback() public {
        MilestoneEscrow sellerFallbackEscrow =
            _deployFallbackEscrow(DisputeTimeoutFallback.ReleaseSeller, 1_000e6);
        _openDisputeOnMilestoneZero(sellerFallbackEscrow);

        vm.warp(uint256(sellerFallbackEscrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.expectEmit(true, false, false, true, address(sellerFallbackEscrow));
        emit DisputeTimeoutResolved(0, uint8(DisputeTimeoutFallback.ReleaseSeller));
        vm.expectEmit(true, false, false, true, address(sellerFallbackEscrow));
        emit DisputeResolved(0, 0, 1_000e6, 10e6);

        // The seller may equally trigger the timeout.
        vm.prank(SELLER);
        sellerFallbackEscrow.resolveDisputeByTimeout(0);

        assertEq(
            uint256(sellerFallbackEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut)
        );
        assertEq(sellerFallbackEscrow.pendingWithdrawals(BUYER), 0);
        assertEq(sellerFallbackEscrow.pendingWithdrawals(SELLER), 990e6);
        assertEq(sellerFallbackEscrow.pendingWithdrawals(FEE_RECIPIENT), 10e6);
        assertEq(
            uint256(sellerFallbackEscrow.dealStatus()),
            uint256(DealStatus.Completed),
            "single-milestone deal completes on timeout settlement"
        );
    }

    function testTimeoutSplitFallbackRoundsOddUnitToBuyer() public {
        uint256 oddAmount = 1_000e6 + 1;
        MilestoneEscrow splitEscrow = _deployFallbackEscrow(DisputeTimeoutFallback.Split, oddAmount);
        _openDisputeOnMilestoneZero(splitEscrow);

        uint256 sellerAmount = oddAmount / 2;
        uint256 buyerAmount = oddAmount - sellerAmount;
        uint256 feeAmount = (sellerAmount * 100) / 10_000;

        vm.warp(uint256(splitEscrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.expectEmit(true, false, false, true, address(splitEscrow));
        emit DisputeTimeoutResolved(0, uint8(DisputeTimeoutFallback.Split));
        vm.expectEmit(true, false, false, true, address(splitEscrow));
        emit DisputeResolved(0, buyerAmount, sellerAmount, feeAmount);

        vm.prank(BUYER);
        splitEscrow.resolveDisputeByTimeout(0);

        assertEq(splitEscrow.pendingWithdrawals(BUYER), buyerAmount);
        assertEq(splitEscrow.pendingWithdrawals(SELLER), sellerAmount - feeAmount);
        assertEq(splitEscrow.pendingWithdrawals(FEE_RECIPIENT), feeAmount);

        Milestone memory milestone = splitEscrow.getMilestone(0);
        assertEq(milestone.buyerAward, buyerAmount);
        assertEq(milestone.sellerAward, sellerAmount);
    }

    function testTimeoutOnlyCallableByPrincipals() public {
        _openDisputeOnMilestoneZero(escrow);
        vm.warp(uint256(escrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.prank(ARBITER);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        escrow.resolveDisputeByTimeout(0);

        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        escrow.resolveDisputeByTimeout(0);
    }

    function testTimeoutRevertsWithoutActiveDispute() public {
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.resolveDisputeByTimeout(0);

        _openDisputeOnMilestoneZero(escrow);
        vm.warp(uint256(escrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.resolveDisputeByTimeout(1);
    }

    function testArbiterCanStillResolveBeforeAndAfterTimeout() public {
        // After the timeout the arbiter ruling still wins if it lands first.
        _openDisputeOnMilestoneZero(escrow);
        vm.warp(uint256(escrow.disputedAt()) + DISPUTE_TIMEOUT + 1);

        vm.prank(ARBITER);
        escrow.resolveDispute(0, 300e6, 700e6);

        assertEq(uint256(escrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
        assertEq(escrow.pendingWithdrawals(BUYER), 300e6);

        // And the timeout path is gone once the dispute is settled.
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoActiveDispute.selector));
        escrow.resolveDisputeByTimeout(0);

        // Before the timeout: fresh dispute on milestone 1, arbiter resolves
        // immediately (no waiting for the window).
        vm.prank(BUYER);
        escrow.fundMilestone(1);
        vm.prank(SELLER);
        escrow.submitMilestone(1, EVIDENCE_HASH);
        vm.prank(BUYER);
        escrow.openDispute(1, DISPUTE_HASH);

        vm.prank(ARBITER);
        escrow.resolveDispute(1, 2_000e6, 0);
        assertEq(uint256(escrow.getMilestone(1).status), uint256(MilestoneStatus.Refunded));
    }
}
