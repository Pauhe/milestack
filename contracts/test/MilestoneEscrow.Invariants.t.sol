// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { StdInvariant } from "forge-std/StdInvariant.sol";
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
import { MockERC20 } from "test/mocks/MockERC20.sol";

contract MilestoneEscrowHandler is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    MockERC20 public token;
    MilestoneEscrow public escrow;
    uint256 public maxObservedIndex;

    constructor() {
        token = new MockERC20();

        DealConfig memory config = DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: address(token),
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("invariant-deal")
        });

        MilestoneConfig[] memory milestoneConfigs = new MilestoneConfig[](2);
        milestoneConfigs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        milestoneConfigs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 3 days });

        escrow = new MilestoneEscrow(
            config,
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );

        token.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);

        _syncMaxIndex();
    }

    // NOTE: every handler action derives the milestone id BEFORE vm.prank. The
    // derivation makes an external staticcall (escrow.milestoneCount()), and a
    // prank set earlier would be consumed by that staticcall instead of the
    // intended state-changing call — silently turning the handler into a no-op
    // (every action reverts Unauthorized inside the try/catch and the
    // invariants run against a dead system).
    function fundArbitrary(uint256 rawMilestoneId) external {
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);

        vm.prank(BUYER);
        try escrow.fundMilestone(milestoneId) { } catch { }

        _syncMaxIndex();
    }

    function submitArbitrary(uint256 rawMilestoneId, bytes32 evidenceHash) external {
        bytes32 nonZeroEvidence = evidenceHash == bytes32(0) ? bytes32(uint256(1)) : evidenceHash;
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);

        vm.prank(SELLER);
        try escrow.submitMilestone(milestoneId, nonZeroEvidence) { } catch { }

        _syncMaxIndex();
    }

    function approveArbitrary(uint256 rawMilestoneId) external {
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);

        vm.prank(BUYER);
        try escrow.approveMilestone(milestoneId) { } catch { }

        _syncMaxIndex();
    }

    function warpAfterCurrentDeadline() external {
        uint256 index = escrow.currentMilestoneIndex();

        if (index >= escrow.milestoneCount()) {
            vm.warp(block.timestamp + 1 days);
            return;
        }

        Milestone memory milestone = escrow.getMilestone(index);
        if (milestone.reviewDeadline > 0) {
            vm.warp(milestone.reviewDeadline + 1);
        } else {
            vm.warp(block.timestamp + 1 days);
        }
    }

    function claimArbitrary(uint256 rawMilestoneId) external {
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);

        vm.prank(SELLER);
        try escrow.claimAfterReviewWindow(milestoneId) { } catch { }

        _syncMaxIndex();
    }

    function openDisputeArbitrary(uint256 rawMilestoneId, bytes32 disputeHash) external {
        bytes32 nonZeroDispute = disputeHash == bytes32(0) ? bytes32(uint256(2)) : disputeHash;
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);

        vm.prank(BUYER);
        try escrow.openDispute(milestoneId, nonZeroDispute) { } catch { }

        _syncMaxIndex();
    }

    // SR-01: exercise the buyer reclaim path. Warps past the submission window
    // first so the action is reachable, keeping time monotonic.
    function reclaimArbitrary(uint256 rawMilestoneId) external {
        uint256 milestoneId = _deriveMilestoneId(rawMilestoneId);
        vm.warp(block.timestamp + escrow.submissionTimeoutSeconds() + 1);

        vm.prank(BUYER);
        try escrow.reclaimUnsubmittedMilestone(milestoneId) { } catch { }

        _syncMaxIndex();
    }

    function resolveDispute(uint16 sellerShareBps) external {
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        if (disputeIndex == type(uint256).max) return;

        Milestone memory milestone = escrow.getMilestone(disputeIndex);
        uint256 sellerAmount = (milestone.amount * sellerShareBps) / 10_000;
        uint256 buyerAmount = milestone.amount - sellerAmount;

        vm.prank(ARBITER);
        try escrow.resolveDispute(disputeIndex, buyerAmount, sellerAmount) { } catch { }

        _syncMaxIndex();
    }

    function cancelRemaining() external {
        vm.prank(BUYER);
        try escrow.cancelUnfundedMilestones() { } catch { }

        _syncMaxIndex();
    }

    // SR-03: mutual-consent settlement. The milestone id and split are derived
    // BEFORE vm.prank — the derivation staticcalls the escrow and would consume
    // the prank otherwise (silently neutering the action).
    function proposeSettlement(bool fromBuyer, uint16 sellerShareBps) external {
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        if (disputeIndex == type(uint256).max) return;

        Milestone memory milestone = escrow.getMilestone(disputeIndex);
        uint256 sellerAmount = (milestone.amount * (sellerShareBps % 10_001)) / 10_000;
        uint256 buyerAmount = milestone.amount - sellerAmount;
        address proposer = fromBuyer ? BUYER : SELLER;

        vm.prank(proposer);
        try escrow.proposeDisputeSettlement(disputeIndex, buyerAmount, sellerAmount) { } catch { }

        _syncMaxIndex();
    }

    function acceptSettlement(bool asBuyer) external {
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        if (disputeIndex == type(uint256).max) return;

        address acceptor = asBuyer ? BUYER : SELLER;

        vm.prank(acceptor);
        try escrow.acceptDisputeSettlement(disputeIndex) { } catch { }

        _syncMaxIndex();
    }

    // SR-03: timeout fallback. Warps past the dispute timeout first so the
    // action is reachable, keeping time monotonic.
    function resolveByTimeout(bool asBuyer) external {
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        if (disputeIndex == type(uint256).max) return;

        vm.warp(block.timestamp + escrow.disputeTimeoutSeconds() + 1);
        address caller = asBuyer ? BUYER : SELLER;

        vm.prank(caller);
        try escrow.resolveDisputeByTimeout(disputeIndex) { } catch { }

        _syncMaxIndex();
    }

    // SR-02 pull payments: drain a random party's credit so the conservation
    // invariant also covers the pull path. NothingToWithdraw reverts are ignored.
    function withdrawArbitrary(uint256 rawParty) external {
        address[4] memory parties = [BUYER, SELLER, FEE_RECIPIENT, ARBITER];
        address party = parties[rawParty % parties.length];

        vm.prank(party);
        try escrow.withdraw() { } catch { }

        _syncMaxIndex();
    }

    function deriveMilestoneIdForTest(uint256 rawMilestoneId) external view returns (uint256) {
        return _deriveMilestoneId(rawMilestoneId);
    }

    function _deriveMilestoneId(uint256 rawMilestoneId) internal view returns (uint256) {
        uint256 milestoneCount = escrow.milestoneCount();
        return rawMilestoneId % (milestoneCount + 1);
    }

    function _syncMaxIndex() internal {
        uint256 currentIndex = escrow.currentMilestoneIndex();
        if (currentIndex > maxObservedIndex) {
            maxObservedIndex = currentIndex;
        }
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](0);
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](0);
        config = WidenedAuthorityConfig({
            modelVersion: 0, participants: participants, delegations: delegations
        });
    }
}

contract MilestoneEscrowHandlerZeroMilestones is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    MilestoneEscrow public escrow;

    constructor() {
        MockERC20 token = new MockERC20();

        DealConfig memory config = DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: address(token),
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("invariant-zero-milestones")
        });

        MilestoneConfig[] memory milestoneConfigs = new MilestoneConfig[](0);

        escrow = new MilestoneEscrow(
            config,
            milestoneConfigs,
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
    }

    function deriveMilestoneIdForTest(uint256) external pure returns (uint256) {
        return 0;
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](0);
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](0);
        config = WidenedAuthorityConfig({
            modelVersion: 0, participants: participants, delegations: delegations
        });
    }
}

contract MilestoneEscrowInvariantTest is StdInvariant, Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    MilestoneEscrowHandler internal handler;

    /// @dev SR-02: tokens credited but not yet withdrawn stay in the escrow.
    /// Only buyer/seller/feeRecipient can ever be credited; arbiter included as
    /// a canary (must always be zero for this topology).
    function _pendingSum() internal view returns (uint256) {
        MilestoneEscrow escrow = handler.escrow();
        return escrow.pendingWithdrawals(BUYER) + escrow.pendingWithdrawals(SELLER)
            + escrow.pendingWithdrawals(FEE_RECIPIENT) + escrow.pendingWithdrawals(ARBITER);
    }

    function setUp() public {
        handler = new MilestoneEscrowHandler();
        targetContract(address(handler));
    }

    function testWarpAfterCurrentDeadlineBeforeSubmissionAdvancesTimeByOneDay() public {
        uint256 beforeTs = block.timestamp;

        handler.warpAfterCurrentDeadline();

        assertEq(block.timestamp, beforeTs + 1 days, "pending submission should warp by one day");
    }

    function testWarpAfterCurrentDeadlineAfterSubmissionUsesReviewDeadline() public {
        MilestoneEscrow escrow = handler.escrow();
        MockERC20 token = handler.token();

        vm.startPrank(BUYER);
        token.approve(address(escrow), type(uint256).max);
        escrow.fundMilestone(0);
        vm.stopPrank();

        vm.prank(SELLER);
        escrow.submitMilestone(0, keccak256("evidence"));

        Milestone memory milestone = escrow.getMilestone(0);
        assertGt(milestone.reviewDeadline, 0, "submission must set review deadline");

        handler.warpAfterCurrentDeadline();

        assertEq(
            block.timestamp,
            milestone.reviewDeadline + 1,
            "submitted milestone should warp to deadline + 1"
        );
    }

    function testWarpAfterCurrentDeadlineAfterCompletionStillAdvancesTimeByOneDay() public {
        MilestoneEscrow escrow = handler.escrow();
        MockERC20 token = handler.token();

        vm.startPrank(BUYER);
        token.approve(address(escrow), type(uint256).max);
        escrow.fundMilestone(0);
        vm.stopPrank();

        vm.prank(SELLER);
        escrow.submitMilestone(0, keccak256("m0"));

        vm.prank(BUYER);
        escrow.approveMilestone(0);

        vm.prank(BUYER);
        escrow.fundMilestone(1);

        vm.prank(SELLER);
        escrow.submitMilestone(1, keccak256("m1"));

        vm.prank(BUYER);
        escrow.approveMilestone(1);

        assertEq(
            uint256(escrow.dealStatus()),
            uint256(DealStatus.Completed),
            "fixture should complete deal"
        );

        // Test-only seeding to exercise handler fallback path where index >= milestoneCount.
        vm.store(address(escrow), bytes32(uint256(7)), bytes32(escrow.milestoneCount()));

        uint256 beforeTs = block.timestamp;
        handler.warpAfterCurrentDeadline();

        assertEq(block.timestamp, beforeTs + 1 days, "fallback branch should warp by one day");
    }

    function testResolveDisputeNoopWhenNoActiveDispute() public {
        MilestoneEscrow escrow = handler.escrow();
        uint256 initialPointer = escrow.activeDisputeMilestoneId();
        uint256 initialBuyerRefunds = escrow.totalRefundedToBuyer();
        uint256 initialSellerReleased = escrow.totalReleasedToSeller();
        uint256 initialFees = escrow.totalFeesCollected();

        handler.resolveDispute(4_200);

        assertEq(
            escrow.activeDisputeMilestoneId(),
            initialPointer,
            "dispute pointer should remain unchanged"
        );
        assertEq(
            escrow.totalRefundedToBuyer(),
            initialBuyerRefunds,
            "buyer refunds should remain unchanged"
        );
        assertEq(
            escrow.totalReleasedToSeller(),
            initialSellerReleased,
            "seller released should remain unchanged"
        );
        assertEq(escrow.totalFeesCollected(), initialFees, "fees should remain unchanged");
    }

    function testResolveDisputeActiveDisputeClearsPointerAndSettles() public {
        MilestoneEscrow escrow = handler.escrow();
        MockERC20 token = handler.token();

        vm.startPrank(BUYER);
        token.approve(address(escrow), type(uint256).max);
        escrow.fundMilestone(0);
        vm.stopPrank();

        vm.prank(SELLER);
        escrow.submitMilestone(0, keccak256("disputable"));

        vm.prank(BUYER);
        escrow.openDispute(0, keccak256("dispute"));

        assertEq(
            escrow.activeDisputeMilestoneId(), 0, "fixture should open dispute at current milestone"
        );
        assertEq(
            uint256(escrow.getMilestone(0).status),
            uint256(MilestoneStatus.Disputed),
            "milestone should be disputed before resolution"
        );

        uint16 sellerShareBps = 7_000;
        Milestone memory disputedMilestone = escrow.getMilestone(0);
        uint256 sellerAmount = (disputedMilestone.amount * sellerShareBps) / 10_000;
        uint256 buyerAmount = disputedMilestone.amount - sellerAmount;
        uint256 expectedFee = (sellerAmount * escrow.protocolFeeBps()) / 10_000;
        uint256 expectedSellerNet = sellerAmount - expectedFee;

        handler.resolveDispute(sellerShareBps);

        assertEq(
            escrow.activeDisputeMilestoneId(),
            type(uint256).max,
            "resolve should clear active dispute pointer"
        );

        Milestone memory resolvedMilestone = escrow.getMilestone(0);
        assertEq(
            uint256(resolvedMilestone.status),
            uint256(MilestoneStatus.PaidOut),
            "non-zero seller award resolves to paid out"
        );
        assertEq(resolvedMilestone.buyerAward, buyerAmount, "buyer award should match split");
        assertEq(resolvedMilestone.sellerAward, sellerAmount, "seller award should match split");

        assertEq(escrow.totalRefundedToBuyer(), buyerAmount, "buyer refunds should increase");
        assertEq(
            escrow.totalReleasedToSeller(),
            expectedSellerNet,
            "seller released should account for fee"
        );
        assertEq(escrow.totalFeesCollected(), expectedFee, "fees should increase by fee amount");
    }

    function testDeriveMilestoneIdForTestReturnsZeroForZeroMilestoneHarness() public {
        MilestoneEscrowHandlerZeroMilestones zeroMilestoneHandler =
            new MilestoneEscrowHandlerZeroMilestones();

        uint256 derived = zeroMilestoneHandler.deriveMilestoneIdForTest(123_456);

        assertEq(derived, 0, "zero-milestone handler must fail-closed to index 0");
    }

    function invariantEscrowBalanceConservesFundsAcrossAllOutcomes() public view {
        MilestoneEscrow escrow = handler.escrow();
        MockERC20 token = handler.token();

        // SR-02 pull semantics: settlement moves value from "funded" into the
        // released/refunded/fees totals AND parks it as a pending credit until
        // the recipient withdraws. So the escrow holds exactly the unsettled
        // funded amount plus all unwithdrawn credits:
        //   balance == (totalFunded - released - refunded - fees) + pendingSum
        uint256 escrowBalance = token.balanceOf(address(escrow));
        uint256 settled = escrow.totalReleasedToSeller() + escrow.totalRefundedToBuyer()
            + escrow.totalFeesCollected();

        assertGe(escrow.totalFunded(), settled, "settled value can never exceed funded value");
        assertEq(
            escrowBalance,
            escrow.totalFunded() - settled + _pendingSum(),
            "escrow balance must equal unsettled funds plus unwithdrawn credits"
        );
        assertGe(
            escrowBalance, _pendingSum(), "every pending credit must be backed by escrowed tokens"
        );
    }

    function invariantAtMostOneActiveDisputeAndPointerMatchesIt() public view {
        MilestoneEscrow escrow = handler.escrow();
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        uint256 disputeCount;

        for (uint256 i = 0; i < escrow.milestoneCount(); i++) {
            Milestone memory milestone = escrow.getMilestone(i);
            if (milestone.status == MilestoneStatus.Disputed) {
                disputeCount++;
                assertEq(
                    i, disputeIndex, "active dispute pointer must match disputed milestone index"
                );
            }
        }

        assertLe(disputeCount, 1, "multiple disputed milestones cannot coexist");

        if (disputeCount == 0) {
            assertEq(
                disputeIndex,
                type(uint256).max,
                "active dispute pointer must clear when no milestone is disputed"
            );
            return;
        }

        assertEq(disputeCount, 1, "active dispute pointer implies exactly one disputed milestone");
        // SR-03: a dispute is parked behind the index unless it is on the last
        // milestone (nothing to advance to), so it can never sit ahead of it.
        assertLe(
            disputeIndex,
            escrow.currentMilestoneIndex(),
            "disputed milestone can never sit ahead of the current index"
        );
    }

    function invariantPriorMilestonesNeverRegressFromTerminalStatuses() public view {
        MilestoneEscrow escrow = handler.escrow();
        uint256 currentIndex = escrow.currentMilestoneIndex();
        uint256 milestoneCount = escrow.milestoneCount();

        assertLe(
            currentIndex, milestoneCount - 1, "current index must stay within milestone bounds"
        );
        assertEq(currentIndex, handler.maxObservedIndex(), "current index must never move backward");

        uint256 disputeIndex = escrow.activeDisputeMilestoneId();
        for (uint256 i = 0; i < currentIndex; i++) {
            MilestoneStatus status = escrow.getMilestone(i).status;
            // SR-03: exactly the parked active dispute may sit behind the index
            // in Disputed state; everything else must be terminal.
            if (status == MilestoneStatus.Disputed) {
                assertEq(i, disputeIndex, "only the parked active dispute may be behind the index");
                continue;
            }
            assertTrue(
                status == MilestoneStatus.PaidOut || status == MilestoneStatus.Refunded,
                "milestones before current index must remain terminal paid/refunded"
            );
        }
    }

    function invariantCompletedDealHasCleanTerminalState() public view {
        MilestoneEscrow escrow = handler.escrow();
        if (escrow.dealStatus() != DealStatus.Completed) return;

        uint256 milestoneCount = escrow.milestoneCount();
        uint256 lastMilestoneIndex = milestoneCount - 1;

        assertEq(
            escrow.currentMilestoneIndex(),
            lastMilestoneIndex,
            "completed deal must point at final milestone index"
        );
        assertEq(
            escrow.activeDisputeMilestoneId(),
            type(uint256).max,
            "completed deal cannot retain an active dispute"
        );

        for (uint256 i = 0; i < milestoneCount; i++) {
            MilestoneStatus status = escrow.getMilestone(i).status;
            assertTrue(
                status == MilestoneStatus.PaidOut || status == MilestoneStatus.Refunded,
                "completed deal milestones must be terminal paid/refunded"
            );
        }

        // SR-02 pull semantics: a completed deal may still hold exactly the
        // credits its recipients have not withdrawn yet — nothing more.
        assertEq(
            handler.token().balanceOf(address(escrow)),
            _pendingSum(),
            "completed deal may only retain unwithdrawn pull-payment credits"
        );
    }

    function invariantCancelledDealHasOnlyTerminalOrUnsettleableMilestones() public view {
        MilestoneEscrow escrow = handler.escrow();
        if (escrow.dealStatus() != DealStatus.Cancelled) return;

        uint256 milestoneCount = escrow.milestoneCount();
        uint256 disputeIndex = escrow.activeDisputeMilestoneId();

        for (uint256 i = 0; i < milestoneCount; i++) {
            MilestoneStatus status = escrow.getMilestone(i).status;
            // SR-03: cancelling unfunded milestones is allowed while a dispute is
            // parked, so a cancelled deal may still carry exactly that pending
            // dispute; its later settlement pays out without un-cancelling the deal.
            if (status == MilestoneStatus.Disputed) {
                assertEq(
                    i,
                    disputeIndex,
                    "a disputed milestone on a cancelled deal must be the active dispute"
                );
                continue;
            }
            assertTrue(
                status == MilestoneStatus.PaidOut || status == MilestoneStatus.Refunded
                    || status == MilestoneStatus.Cancelled,
                "cancelled deals may only contain settled or cancelled milestones"
            );
        }
    }
}
