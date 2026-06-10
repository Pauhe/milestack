// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { Test } from "forge-std/Test.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";
import {
    DealConfig,
    DealStatus,
    DelegatedAuthority,
    Milestone,
    MilestoneConfig,
    MilestoneStatus,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";
import { MockReentrantERC20 } from "test/mocks/MockReentrantERC20.sol";

// Regression coverage for the SR-05/SR-06 hardening: CEI ordering in
// _payoutMilestone plus the ReentrancyGuard on every value-moving function.
contract MilestoneEscrowReentrancyTest is Test {
    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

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

    function _deploy(address tokenAddr) internal returns (MilestoneEscrow escrow) {
        DealConfig memory config = DealConfig({
            buyer: BUYER,
            seller: SELLER,
            arbiter: ARBITER,
            token: tokenAddr,
            feeRecipient: FEE_RECIPIENT,
            protocolFeeBps: 100,
            metadataHash: keccak256("deal")
        });
        escrow = new MilestoneEscrow(config, _milestones(), _mvpWidenedConfig(), 30 days);
    }

    function testReentrantTokenCannotReenterDuringPayout() public {
        MockReentrantERC20 token = new MockReentrantERC20();
        MilestoneEscrow escrow = _deploy(address(token));

        token.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);

        // Fund and submit milestone 0 only; milestone 1 stays PendingFunding so a
        // re-entrant fundMilestone(1) would otherwise be a fully valid call.
        vm.prank(BUYER);
        escrow.fundMilestone(0);
        vm.prank(SELLER);
        escrow.submitMilestone(0, keccak256("evidence"));

        // Arm the hostile token to re-enter fundMilestone(1) on the payout transfer.
        token.setReentry(escrow, 1);
        token.arm(true);

        // The guard must abort the whole approval rather than allow the re-entry.
        vm.prank(BUYER);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        escrow.approveMilestone(0);

        // State is unchanged: no payout, milestone 0 still Submitted, deal still Active.
        Milestone memory m0 = escrow.getMilestone(0);
        assertEq(uint8(m0.status), uint8(MilestoneStatus.Submitted));
        assertEq(escrow.totalReleasedToSeller(), 0);
        assertEq(escrow.currentMilestoneIndex(), 0);
    }

    function testPayoutAccountingMatchesTransfersUnderCEIOrdering() public {
        // With a plain token the reordered effects-before-interactions payout must
        // leave accounting exactly consistent with the tokens actually moved.
        MockERC20 token = new MockERC20();
        MilestoneEscrow escrow = _deploy(address(token));

        token.mint(BUYER, 10_000e6);
        vm.prank(BUYER);
        token.approve(address(escrow), type(uint256).max);

        vm.prank(BUYER);
        escrow.fundMilestone(0);
        vm.prank(SELLER);
        escrow.submitMilestone(0, keccak256("evidence"));
        vm.prank(BUYER);
        escrow.approveMilestone(0);

        uint256 amount = 1_000e6;
        uint256 expectedFee = (amount * 100) / 10_000;
        uint256 expectedSeller = amount - expectedFee;

        assertEq(escrow.totalReleasedToSeller(), expectedSeller);
        assertEq(escrow.totalFeesCollected(), expectedFee);
        assertEq(token.balanceOf(SELLER), expectedSeller);
        assertEq(token.balanceOf(FEE_RECIPIENT), expectedFee);
        // Conservation: every funded unit is either with the seller or the fee sink.
        assertEq(token.balanceOf(SELLER) + token.balanceOf(FEE_RECIPIENT), amount);
    }
}
