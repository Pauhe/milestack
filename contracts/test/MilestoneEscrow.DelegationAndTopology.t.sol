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
    MilestoneConfig,
    MilestoneStatus,
    ParticipantRole,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "src/MilestackTypes.sol";
import {
    Unauthorized,
    UnauthorizedDelegateOrTopology,
    InvalidTopologyParticipant,
    InvalidParticipantRole,
    InvalidPartyConfiguration,
    SelfDelegation,
    InvalidDelegatedAuthority,
    NoSuchDelegation,
    PrivilegeEscalation
} from "src/MilestackErrors.sol";
import { DelegationRevoked } from "src/MilestackEvents.sol";
import { MockERC20 } from "test/mocks/MockERC20.sol";

contract MilestoneEscrowDelegationAndTopologyTest is Test {
    uint256 internal constant DELEGATED_PERMISSIONS_SLOT = 16;

    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant ARBITER = address(0xCAFE);
    address internal constant FEE_RECIPIENT = address(0xFEE);

    address internal constant BUYER_DELEGATE = address(0xB0D1);
    address internal constant SELLER_DELEGATE = address(0xA11D);
    address internal constant ARBITER_DELEGATE = address(0xCAFD);
    address internal constant INACTIVE_TOPOLOGY_MEMBER = address(0xD15A);
    address internal constant STRANGER = address(0x9999);

    bytes32 internal constant EVIDENCE_HASH = keccak256("milestone-evidence");
    bytes32 internal constant DISPUTE_HASH = keccak256("milestone-dispute");

    MockERC20 internal token;
    MilestoneEscrow internal mvpEscrow;
    MilestoneEscrow internal widenedEscrow;

    function setUp() public {
        token = new MockERC20();

        token.mint(BUYER, 30_000e6);

        mvpEscrow = new MilestoneEscrow(
            _config(),
            _milestones(),
            _mvpWidenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );
        widenedEscrow = new MilestoneEscrow(
            _config(),
            _milestones(),
            _widenedConfig(),
            30 days,
            60 days,
            DisputeTimeoutFallback.RefundBuyer
        );

        vm.prank(BUYER);
        token.approve(address(mvpEscrow), type(uint256).max);

        vm.prank(BUYER);
        token.approve(address(widenedEscrow), type(uint256).max);
    }

    function testMvpPathStillUsesDirectRolesOnly() public {
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector));
        mvpEscrow.fundMilestone(0);

        vm.prank(BUYER);
        mvpEscrow.fundMilestone(0);

        vm.prank(SELLER);
        mvpEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        mvpEscrow.approveMilestone(0);

        assertEq(uint256(mvpEscrow.authorityModelVersion()), 0);
        assertEq(uint256(mvpEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
    }

    function testWidenedBuyerDelegateCanFundAndCanonicalPathStillWorks() public {
        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(0);

        vm.prank(SELLER);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        widenedEscrow.approveMilestone(0);

        assertEq(widenedEscrow.authorityModelVersion(), AUTHORITY_MODEL_WIDENED_V1);
        assertEq(uint256(widenedEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
    }

    function testUnauthorizedDelegateCannotApproveWithoutPermission() public {
        vm.prank(BUYER);
        widenedEscrow.fundMilestone(0);

        vm.prank(SELLER);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(SELLER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.approveMilestone(0);
    }

    function testInactiveTopologyMemberCannotPerformAssignedAction() public {
        vm.prank(INACTIVE_TOPOLOGY_MEMBER);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.fundMilestone(0);
    }

    function testWidenedDelegatesCanExerciseConfiguredActionsAcrossLifecycle() public {
        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(0);

        vm.prank(SELLER_DELEGATE);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER_DELEGATE);
        widenedEscrow.openDispute(0, DISPUTE_HASH);

        vm.prank(ARBITER_DELEGATE);
        widenedEscrow.resolveDispute(0, 400e6, 600e6);

        assertEq(uint256(widenedEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));
        assertEq(widenedEscrow.totalRefundedToBuyer(), 400e6);
        assertEq(widenedEscrow.totalReleasedToSeller(), 594e6);
        assertEq(uint256(widenedEscrow.dealStatus()), uint256(DealStatus.Active));
    }

    function testStrangerCannotFundSubmitApproveDisputeOrResolveInWidenedMode() public {
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.fundMilestone(0);

        vm.prank(BUYER);
        widenedEscrow.fundMilestone(0);

        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(SELLER);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.approveMilestone(0);

        vm.prank(BUYER);
        widenedEscrow.openDispute(0, DISPUTE_HASH);

        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.resolveDispute(0, 500e6, 500e6);
    }

    function testConfigureWidenedAuthorityRevertsForZeroAddressParticipant() public {
        TopologyParticipant[] memory participants = _baseParticipants();
        participants[0].account = address(0);

        WidenedAuthorityConfig memory config = _widenedConfigWithParticipants(participants);

        vm.expectRevert(abi.encodeWithSelector(InvalidTopologyParticipant.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsForNoneParticipantRole() public {
        TopologyParticipant[] memory participants = _baseParticipants();
        participants[0].role = ParticipantRole.None;

        WidenedAuthorityConfig memory config = _widenedConfigWithParticipants(participants);

        vm.expectRevert(abi.encodeWithSelector(InvalidParticipantRole.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsWhenCanonicalBuyerMissing() public {
        TopologyParticipant[] memory participants = _baseParticipantsWithoutBuyer();

        WidenedAuthorityConfig memory config = _widenedConfigWithParticipants(participants);

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsWhenCanonicalSellerMissing() public {
        TopologyParticipant[] memory participants = _baseParticipantsWithoutSeller();

        WidenedAuthorityConfig memory config = _widenedConfigWithParticipants(participants);

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsWhenCanonicalArbiterMissing() public {
        TopologyParticipant[] memory participants = _baseParticipantsWithoutArbiter();

        WidenedAuthorityConfig memory config = _widenedConfigWithParticipants(participants);

        vm.expectRevert(abi.encodeWithSelector(InvalidPartyConfiguration.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsForSelfDelegation() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[0].delegate = config.delegations[0].delegator;

        vm.expectRevert(abi.encodeWithSelector(SelfDelegation.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsForInactiveDelegation() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[0].active = false;

        vm.expectRevert(abi.encodeWithSelector(InvalidDelegatedAuthority.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsForZeroPermissionDelegation() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[0].permissions = 0;

        vm.expectRevert(abi.encodeWithSelector(InvalidDelegatedAuthority.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsWhenDelegatorMissingFromTopology() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[0].delegator = STRANGER;

        vm.expectRevert(abi.encodeWithSelector(InvalidDelegatedAuthority.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testConfigureWidenedAuthorityRevertsForPrivilegeEscalationPermissions() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[1].permissions = uint32(1 << uint8(AuthorityAction.Resolve));

        vm.expectRevert(abi.encodeWithSelector(PrivilegeEscalation.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testWidenedFundRevertsWhenBuyerDelegationPermissionRemoved() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        MilestoneEscrow escrowWithoutBuyerFundDelegation = new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );

        bytes32 buyerKey = keccak256(abi.encode(BUYER, DELEGATED_PERMISSIONS_SLOT));
        bytes32 buyerDelegateKey = keccak256(abi.encode(BUYER_DELEGATE, uint256(buyerKey)));
        vm.store(address(escrowWithoutBuyerFundDelegation), buyerDelegateKey, bytes32(0));

        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        escrowWithoutBuyerFundDelegation.fundMilestone(0);
    }

    function testWidenedFundRevertsWhenDelegateNotInTopologyButDelegationExists() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        MilestoneEscrow escrowWithInactiveDelegate = new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );

        bytes32 topologyKey = keccak256(abi.encode(BUYER_DELEGATE, uint256(15)));
        vm.store(address(escrowWithInactiveDelegate), topologyKey, bytes32(0));

        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        escrowWithInactiveDelegate.fundMilestone(0);
    }

    // ----- SR-09: delegation revocation -----

    function testRevokeDelegationRemovesAllPreviouslyDelegatedAuthority() public {
        // Delegate provably has authority before revocation.
        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(0);

        vm.prank(SELLER);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        assertEq(widenedEscrow.delegatedPermissions(BUYER, BUYER_DELEGATE), 0);

        // Every previously delegated action now fails authorization.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.approveMilestone(0);

        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.openDispute(0, DISPUTE_HASH);

        // The principal's own authority is untouched.
        vm.prank(BUYER);
        widenedEscrow.approveMilestone(0);
        assertEq(uint256(widenedEscrow.getMilestone(0).status), uint256(MilestoneStatus.PaidOut));

        // The revoked delegate also cannot fund the next milestone.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        widenedEscrow.fundMilestone(1);
    }

    function testRevokeDelegationEmitsDelegationRevokedEvent() public {
        vm.expectEmit(true, true, false, false, address(widenedEscrow));
        emit DelegationRevoked(SELLER, SELLER_DELEGATE);

        vm.prank(SELLER);
        widenedEscrow.revokeDelegation(SELLER_DELEGATE);
    }

    function testRevokeDelegationRevertsForNonexistentDelegation() public {
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        widenedEscrow.revokeDelegation(STRANGER);
    }

    function testRevokeDelegationRevertsWhenAlreadyRevoked() public {
        vm.prank(BUYER);
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);
    }

    function testOnlyDelegatorCanRevokeItsDelegation() public {
        // Neither a stranger nor another principal holds BUYER's delegation key,
        // so their revocation attempts revert and the grant survives.
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        vm.prank(SELLER);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(0);
        assertEq(uint256(widenedEscrow.getMilestone(0).status), uint256(MilestoneStatus.Funded));
    }

    function testRevokeDelegationRevertsInMvpModeWhereNoDelegationsExist() public {
        vm.prank(BUYER);
        vm.expectRevert(abi.encodeWithSelector(NoSuchDelegation.selector));
        mvpEscrow.revokeDelegation(BUYER_DELEGATE);
    }

    // ----- SR-09: per-milestone delegation scoping -----

    function testScopedDelegateCannotActOutsideItsMilestoneScope() public {
        // BUYER -> BUYER_DELEGATE scoped to milestone 1 only.
        MilestoneEscrow scopedEscrow = _deployEscrowWithScopedBuyerDelegate(uint256(1) << 1);

        vm.prank(BUYER);
        token.approve(address(scopedEscrow), type(uint256).max);

        // Milestone 0 is out of scope.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        scopedEscrow.fundMilestone(0);

        // The principal moves the deal to milestone 1.
        vm.prank(BUYER);
        scopedEscrow.fundMilestone(0);
        vm.prank(SELLER);
        scopedEscrow.submitMilestone(0, EVIDENCE_HASH);
        vm.prank(BUYER);
        scopedEscrow.approveMilestone(0);
        assertEq(scopedEscrow.currentMilestoneIndex(), 1);

        // Milestone 1 is in scope: the delegate can fund and approve it.
        vm.prank(BUYER_DELEGATE);
        scopedEscrow.fundMilestone(1);

        vm.prank(SELLER);
        scopedEscrow.submitMilestone(1, EVIDENCE_HASH);

        vm.prank(BUYER_DELEGATE);
        scopedEscrow.approveMilestone(1);

        assertEq(uint256(scopedEscrow.getMilestone(1).status), uint256(MilestoneStatus.PaidOut));
    }

    function testDelegateScopedToMilestoneZeroCannotActOnMilestoneOne() public {
        MilestoneEscrow scopedEscrow = _deployEscrowWithScopedBuyerDelegate(uint256(1) << 0);

        vm.prank(BUYER);
        token.approve(address(scopedEscrow), type(uint256).max);

        // Milestone 0 is in scope.
        vm.prank(BUYER_DELEGATE);
        scopedEscrow.fundMilestone(0);

        vm.prank(SELLER);
        scopedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER);
        scopedEscrow.approveMilestone(0);
        assertEq(scopedEscrow.currentMilestoneIndex(), 1);

        // Milestone 1 is out of scope for every delegated action.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        scopedEscrow.fundMilestone(1);

        // fundAllMilestones authorizes against currentMilestoneIndex (1) — also out
        // of scope.
        vm.prank(BUYER_DELEGATE);
        vm.expectRevert(abi.encodeWithSelector(UnauthorizedDelegateOrTopology.selector));
        scopedEscrow.fundAllMilestones();

        // The principal is never scope-restricted.
        vm.prank(BUYER);
        scopedEscrow.fundMilestone(1);
        assertEq(uint256(scopedEscrow.getMilestone(1).status), uint256(MilestoneStatus.Funded));
    }

    function testDealWideScopeMaxAuthorizesEveryMilestone() public {
        // The default widened fixture grants type(uint256).max scope.
        assertEq(widenedEscrow.delegatedMilestoneScope(BUYER, BUYER_DELEGATE), type(uint256).max);

        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(0);

        vm.prank(SELLER);
        widenedEscrow.submitMilestone(0, EVIDENCE_HASH);

        vm.prank(BUYER_DELEGATE);
        widenedEscrow.approveMilestone(0);

        vm.prank(BUYER_DELEGATE);
        widenedEscrow.fundMilestone(1);

        assertEq(uint256(widenedEscrow.getMilestone(1).status), uint256(MilestoneStatus.Funded));
    }

    function testConfigureWidenedAuthorityRevertsForZeroMilestoneScopeMask() public {
        WidenedAuthorityConfig memory config = _widenedConfig();
        config.delegations[0].milestoneScopeMask = 0;

        vm.expectRevert(abi.encodeWithSelector(InvalidDelegatedAuthority.selector));
        new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
    }

    function testRevokeDelegationClearsMilestoneScope() public {
        assertEq(widenedEscrow.delegatedMilestoneScope(BUYER, BUYER_DELEGATE), type(uint256).max);

        vm.prank(BUYER);
        widenedEscrow.revokeDelegation(BUYER_DELEGATE);

        assertEq(widenedEscrow.delegatedPermissions(BUYER, BUYER_DELEGATE), 0);
        assertEq(widenedEscrow.delegatedMilestoneScope(BUYER, BUYER_DELEGATE), 0);
    }

    function _deployEscrowWithScopedBuyerDelegate(uint256 scopeMask)
        internal
        returns (MilestoneEscrow deployed)
    {
        TopologyParticipant[] memory participants = new TopologyParticipant[](4);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[2] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[3] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);

        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](1);
        delegations[0] = DelegatedAuthority(
            BUYER,
            BUYER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Fund)) | uint32(1 << uint8(AuthorityAction.Approve)),
            true,
            scopeMask
        );

        WidenedAuthorityConfig memory config = WidenedAuthorityConfig({
            modelVersion: AUTHORITY_MODEL_WIDENED_V1,
            participants: participants,
            delegations: delegations
        });

        deployed = new MilestoneEscrow(
            _config(), _milestones(), config, 30 days, 60 days, DisputeTimeoutFallback.RefundBuyer
        );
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

    function _milestones() internal pure returns (MilestoneConfig[] memory milestoneConfigs) {
        milestoneConfigs = new MilestoneConfig[](2);
        milestoneConfigs[0] = MilestoneConfig({ amount: 1_000e6, reviewWindowSeconds: 5 days });
        milestoneConfigs[1] = MilestoneConfig({ amount: 2_000e6, reviewWindowSeconds: 5 days });
    }

    function _baseParticipants() internal pure returns (TopologyParticipant[] memory participants) {
        participants = new TopologyParticipant[](6);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[2] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[3] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);
        participants[5] = TopologyParticipant(ARBITER_DELEGATE, ParticipantRole.Observer, true);
    }

    function _baseParticipantsWithoutBuyer()
        internal
        pure
        returns (TopologyParticipant[] memory participants)
    {
        participants = new TopologyParticipant[](5);
        participants[0] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[1] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[2] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[3] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(ARBITER_DELEGATE, ParticipantRole.Observer, true);
    }

    function _baseParticipantsWithoutSeller()
        internal
        pure
        returns (TopologyParticipant[] memory participants)
    {
        participants = new TopologyParticipant[](5);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[2] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[3] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(ARBITER_DELEGATE, ParticipantRole.Observer, true);
    }

    function _baseParticipantsWithoutArbiter()
        internal
        pure
        returns (TopologyParticipant[] memory participants)
    {
        participants = new TopologyParticipant[](5);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[2] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[3] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(ARBITER_DELEGATE, ParticipantRole.Observer, true);
    }

    function _widenedConfigWithParticipants(TopologyParticipant[] memory participants)
        internal
        pure
        returns (WidenedAuthorityConfig memory config)
    {
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](3);
        delegations[0] = DelegatedAuthority(
            BUYER,
            BUYER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Fund)) | uint32(1 << uint8(AuthorityAction.Approve))
                | uint32(1 << uint8(AuthorityAction.Dispute)),
            true,
            type(uint256).max
        );
        delegations[1] = DelegatedAuthority(
            SELLER,
            SELLER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Submit)) | uint32(1 << uint8(AuthorityAction.Claim)),
            true,
            type(uint256).max
        );
        delegations[2] = DelegatedAuthority(
            ARBITER,
            ARBITER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Resolve)),
            true,
            type(uint256).max
        );

        config = WidenedAuthorityConfig({
            modelVersion: AUTHORITY_MODEL_WIDENED_V1,
            participants: participants,
            delegations: delegations
        });
    }

    function _widenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](7);
        participants[0] = TopologyParticipant(BUYER, ParticipantRole.Buyer, true);
        participants[1] = TopologyParticipant(SELLER, ParticipantRole.Seller, true);
        participants[2] = TopologyParticipant(ARBITER, ParticipantRole.Arbiter, true);
        participants[3] = TopologyParticipant(BUYER_DELEGATE, ParticipantRole.Observer, true);
        participants[4] = TopologyParticipant(SELLER_DELEGATE, ParticipantRole.Observer, true);
        participants[5] = TopologyParticipant(ARBITER_DELEGATE, ParticipantRole.Observer, true);
        participants[6] =
            TopologyParticipant(INACTIVE_TOPOLOGY_MEMBER, ParticipantRole.Observer, false);

        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](3);
        delegations[0] = DelegatedAuthority(
            BUYER,
            BUYER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Fund)) | uint32(1 << uint8(AuthorityAction.Approve))
                | uint32(1 << uint8(AuthorityAction.Dispute)),
            true,
            type(uint256).max
        );
        delegations[1] = DelegatedAuthority(
            SELLER,
            SELLER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Submit)) | uint32(1 << uint8(AuthorityAction.Claim)),
            true,
            type(uint256).max
        );
        delegations[2] = DelegatedAuthority(
            ARBITER,
            ARBITER_DELEGATE,
            uint32(1 << uint8(AuthorityAction.Resolve)),
            true,
            type(uint256).max
        );

        config = WidenedAuthorityConfig({
            modelVersion: AUTHORITY_MODEL_WIDENED_V1,
            participants: participants,
            delegations: delegations
        });
    }

    function _mvpWidenedConfig() internal pure returns (WidenedAuthorityConfig memory config) {
        TopologyParticipant[] memory participants = new TopologyParticipant[](0);
        DelegatedAuthority[] memory delegations = new DelegatedAuthority[](0);
        config = WidenedAuthorityConfig({
            modelVersion: 0, participants: participants, delegations: delegations
        });
    }
}
