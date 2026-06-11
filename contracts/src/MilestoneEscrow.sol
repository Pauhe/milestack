// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {
    AUTHORITY_MODEL_MVP,
    AUTHORITY_MODEL_WIDENED_V1,
    AuthorityAction,
    DealConfig,
    DealStatus,
    DelegatedAuthority,
    DisputeSettlementProposal,
    DisputeTimeoutFallback,
    MAX_PROTOCOL_FEE_BPS,
    MIN_DISPUTE_TIMEOUT_SECONDS,
    MIN_MILESTONE_AMOUNT,
    Milestone,
    MilestoneConfig,
    MilestoneStatus,
    ParticipantRole,
    TopologyParticipant,
    WidenedAuthorityConfig
} from "./MilestackTypes.sol";
import {
    ZeroAddress,
    Unauthorized,
    UnauthorizedDelegateOrTopology,
    InvalidMilestoneState,
    InvalidMilestoneIndex,
    InvalidMilestoneSequence,
    ActiveDisputeExists,
    InvalidEvidenceHash,
    InvalidDisputeHash,
    NoActiveDispute,
    InvalidResolutionSplit,
    DeadlineNotReached,
    DeadlinePassed,
    NothingToCancel,
    InvalidSubmissionTimeout,
    SubmissionWindowNotExpired,
    NothingToWithdraw,
    InvalidDisputeTimeout,
    DisputeTimeoutNotReached,
    NoSettlementProposal,
    CannotAcceptOwnProposal,
    InvalidAuthorityModelVersion,
    InvalidTopologyParticipant,
    InvalidParticipantRole,
    DuplicateTopologyParticipant,
    InvalidDelegatedAuthority,
    NoSuchDelegation,
    DuplicateDelegation,
    SelfDelegation,
    PrivilegeEscalation,
    InvalidPartyConfiguration,
    InvalidMilestoneAmount,
    MilestoneAmountBelowMinimum,
    InvalidReviewWindow,
    InvalidFeeBps,
    InvalidMetadataHash
} from "./MilestackErrors.sol";
import "./MilestackEvents.sol";

/// @dev SECURITY INVARIANT: `dealConfig.token` MUST be a plain non-callback
/// ERC-20 (Base USDC). The contract is CEI-ordered and additionally guarded by
/// ReentrancyGuard, but it assumes the token does not invoke a recipient hook on
/// transfer/transferFrom. The factory fixes the token to its immutable `usdc`,
/// so a hook-bearing token cannot be injected through the supported deploy path.
contract MilestoneEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    DealConfig public dealConfig;
    DealStatus public dealStatus;
    uint256 public currentMilestoneIndex;
    uint256 public activeDisputeMilestoneId;
    uint256 public totalFunded;
    uint256 public totalReleasedToSeller;
    uint256 public totalRefundedToBuyer;
    uint256 public totalFeesCollected;

    uint8 public authorityModelVersion;

    /// @dev SR-01: seconds after a milestone is funded that the seller has to submit
    /// before the buyer may reclaim the funds. Prevents a funded milestone with no
    /// submission from locking the buyer's USDC forever on seller inaction.
    uint32 public immutable submissionTimeoutSeconds;

    /// @dev SR-03: seconds after a dispute opens before either principal may force
    /// the fallback outcome via resolveDisputeByTimeout.
    uint32 public immutable disputeTimeoutSeconds;

    /// @dev SR-03 (owner decision, on record): the protocol must not pick a winner
    /// globally, so the timeout outcome is per-deal configuration. The per-deal
    /// fallback defaults to refund-to-buyer at the factory, and the long default
    /// timeout (60 days) makes stall-to-steal unattractive: an arbiter ruling or a
    /// mutual-consent settlement remains available for the entire window.
    DisputeTimeoutFallback public immutable disputeTimeoutFallback;

    mapping(address => ParticipantRole) public topologyRole;
    mapping(address => bool) public topologyActive;
    mapping(address => mapping(address => uint32)) public delegatedPermissions;

    /// @dev SR-02: pull-payment ledger. Every value exit (payout, refund, fee)
    /// credits the recipient here instead of pushing tokens, so a USDC
    /// blacklist/pause on one recipient can never block the others' funds.
    mapping(address => uint256) public pendingWithdrawals;

    Milestone[] internal milestones;

    // NOTE: new state is appended after `milestones` so the pre-existing slot
    // layout (relied on by storage-poking tests/tooling) stays stable.

    /// @dev SR-03: timestamp the active dispute was opened at. Scalar — only one
    /// dispute is active at a time, so this never lives in the Milestone struct
    /// (whose storage stride must stay 6 slots). Only meaningful while
    /// `activeDisputeMilestoneId != type(uint256).max`.
    uint64 public disputedAt;

    /// @dev SR-03: pending mutual-consent settlement for the active dispute.
    /// Cleared on any settlement and whenever a new dispute opens.
    DisputeSettlementProposal public disputeSettlementProposal;

    /// @dev SR-09: per-milestone delegation scope (see DelegatedAuthority).
    mapping(address => mapping(address => uint256)) public delegatedMilestoneScope;

    constructor(
        DealConfig memory config,
        MilestoneConfig[] memory milestoneConfigs,
        WidenedAuthorityConfig memory widenedConfig,
        uint32 submissionTimeoutSeconds_,
        uint32 disputeTimeoutSeconds_,
        DisputeTimeoutFallback disputeTimeoutFallback_
    ) {
        if (submissionTimeoutSeconds_ == 0) {
            revert InvalidSubmissionTimeout();
        }
        // SR-03: covers zero implicitly (MIN_DISPUTE_TIMEOUT_SECONDS > 0).
        if (disputeTimeoutSeconds_ < MIN_DISPUTE_TIMEOUT_SECONDS) {
            revert InvalidDisputeTimeout();
        }
        _validateDealConfig(config, milestoneConfigs);

        dealConfig = config;
        dealStatus = DealStatus.Draft;
        activeDisputeMilestoneId = type(uint256).max;
        authorityModelVersion = AUTHORITY_MODEL_MVP;
        submissionTimeoutSeconds = submissionTimeoutSeconds_;
        disputeTimeoutSeconds = disputeTimeoutSeconds_;
        disputeTimeoutFallback = disputeTimeoutFallback_;

        _initializeMilestones(milestoneConfigs);

        if (widenedConfig.modelVersion != AUTHORITY_MODEL_MVP) {
            _configureWidenedAuthority(widenedConfig);
        }
    }

    function buyer() external view returns (address) {
        return dealConfig.buyer;
    }

    function seller() external view returns (address) {
        return dealConfig.seller;
    }

    function arbiter() external view returns (address) {
        return dealConfig.arbiter;
    }

    function token() external view returns (address) {
        return dealConfig.token;
    }

    function metadataHash() external view returns (bytes32) {
        return dealConfig.metadataHash;
    }

    function feeRecipient() external view returns (address) {
        return dealConfig.feeRecipient;
    }

    function protocolFeeBps() external view returns (uint16) {
        return dealConfig.protocolFeeBps;
    }

    function milestoneCount() external view returns (uint256) {
        return milestones.length;
    }

    function getMilestone(uint256 milestoneId) external view returns (Milestone memory) {
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();
        return milestones[milestoneId];
    }

    function fundMilestone(uint256 milestoneId) external nonReentrant {
        _requireAction(msg.sender, AuthorityAction.Fund, milestoneId);
        address fundingSource = _payerForAction(msg.sender, AuthorityAction.Fund, milestoneId);
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.PendingFunding) revert InvalidMilestoneState();

        _safeTransferFrom(fundingSource, address(this), milestone.amount);

        milestone.status = MilestoneStatus.Funded;
        milestone.fundedAt = uint64(block.timestamp);
        totalFunded += milestone.amount;

        if (dealStatus == DealStatus.Draft) {
            dealStatus = DealStatus.Active;
        }

        emit MilestoneFunded(milestoneId, milestone.amount);
    }

    function fundAllMilestones() external nonReentrant {
        _requireAction(msg.sender, AuthorityAction.Fund, currentMilestoneIndex);
        address fundingSource =
            _payerForAction(msg.sender, AuthorityAction.Fund, currentMilestoneIndex);

        uint256 milestoneCount_ = milestones.length;
        if (currentMilestoneIndex >= milestoneCount_) revert InvalidMilestoneIndex();

        uint256 totalToFund;

        for (uint256 i = currentMilestoneIndex; i < milestoneCount_; i++) {
            if (milestones[i].status != MilestoneStatus.PendingFunding) {
                revert InvalidMilestoneState();
            }
            totalToFund += milestones[i].amount;
        }

        _safeTransferFrom(fundingSource, address(this), totalToFund);

        uint64 fundedAtNow = uint64(block.timestamp);
        for (uint256 i = currentMilestoneIndex; i < milestoneCount_; i++) {
            milestones[i].status = MilestoneStatus.Funded;
            milestones[i].fundedAt = fundedAtNow;
            emit MilestoneFunded(i, milestones[i].amount);
        }

        totalFunded += totalToFund;

        if (dealStatus == DealStatus.Draft) {
            dealStatus = DealStatus.Active;
        }
    }

    function submitMilestone(uint256 milestoneId, bytes32 evidenceHash) external {
        _requireAction(msg.sender, AuthorityAction.Submit, milestoneId);
        if (evidenceHash == bytes32(0)) revert InvalidEvidenceHash();
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Funded) revert InvalidMilestoneState();

        uint64 submittedAt = uint64(block.timestamp);
        uint64 reviewDeadline = submittedAt + milestone.reviewWindowSeconds;

        milestone.evidenceHash = evidenceHash;
        milestone.submittedAt = submittedAt;
        milestone.reviewDeadline = reviewDeadline;
        milestone.status = MilestoneStatus.Submitted;

        emit MilestoneSubmitted(milestoneId, evidenceHash, submittedAt, reviewDeadline);
    }

    function approveMilestone(uint256 milestoneId) external nonReentrant {
        _requireAction(msg.sender, AuthorityAction.Approve, milestoneId);
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Submitted) revert InvalidMilestoneState();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();
        if (block.timestamp > milestone.reviewDeadline) revert DeadlinePassed();

        milestone.status = MilestoneStatus.Approved;
        _payoutMilestone(milestoneId, milestone);

        emit MilestoneApproved(milestoneId);
    }

    function claimAfterReviewWindow(uint256 milestoneId) external nonReentrant {
        _requireAction(msg.sender, AuthorityAction.Claim, milestoneId);
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Submitted) revert InvalidMilestoneState();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();
        if (block.timestamp <= milestone.reviewDeadline) revert DeadlineNotReached();

        _payoutMilestone(milestoneId, milestone);
    }

    function openDispute(uint256 milestoneId, bytes32 disputeHash) external {
        _requireAction(msg.sender, AuthorityAction.Dispute, milestoneId);
        if (activeDisputeMilestoneId != type(uint256).max) revert ActiveDisputeExists();
        if (disputeHash == bytes32(0)) revert InvalidDisputeHash();
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Submitted) revert InvalidMilestoneState();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();
        if (block.timestamp > milestone.reviewDeadline) revert DeadlinePassed();

        milestone.disputeHash = disputeHash;
        milestone.status = MilestoneStatus.Disputed;
        activeDisputeMilestoneId = milestoneId;
        disputedAt = uint64(block.timestamp);
        delete disputeSettlementProposal;

        // SR-03: park the dispute. The disputed milestone waits for settlement
        // behind the index while the rest of the deal keeps progressing.
        if (milestoneId + 1 < milestones.length) {
            _advanceCurrentMilestone();
        }

        emit MilestoneDisputed(milestoneId, disputeHash);
    }

    function resolveDispute(uint256 milestoneId, uint256 buyerAmount, uint256 sellerAmount)
        external
        nonReentrant
    {
        _requireAction(msg.sender, AuthorityAction.Resolve, milestoneId);
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();
        if (
            activeDisputeMilestoneId == type(uint256).max || activeDisputeMilestoneId != milestoneId
        ) {
            revert NoActiveDispute();
        }

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Disputed) revert InvalidMilestoneState();
        if (buyerAmount + sellerAmount != milestone.amount) revert InvalidResolutionSplit();

        _settleDispute(milestoneId, buyerAmount, sellerAmount);
    }

    /// @notice SR-03: a principal proposes a mutual-consent split of the active
    /// dispute. Principals only — delegates cannot commit their principal to a
    /// settlement. Either party may overwrite the pending proposal at any time.
    function proposeDisputeSettlement(
        uint256 milestoneId,
        uint256 buyerAmount,
        uint256 sellerAmount
    ) external {
        if (msg.sender != dealConfig.buyer && msg.sender != dealConfig.seller) {
            revert Unauthorized();
        }
        if (
            activeDisputeMilestoneId == type(uint256).max || activeDisputeMilestoneId != milestoneId
        ) {
            revert NoActiveDispute();
        }
        if (buyerAmount + sellerAmount != milestones[milestoneId].amount) {
            revert InvalidResolutionSplit();
        }

        disputeSettlementProposal = DisputeSettlementProposal({
            proposer: msg.sender, buyerAmount: buyerAmount, sellerAmount: sellerAmount
        });

        emit DisputeSettlementProposed(milestoneId, msg.sender, buyerAmount, sellerAmount);
    }

    /// @notice SR-03: the principal counterparty accepts the pending settlement
    /// proposal, executing it through the shared settlement path (protocol fee on
    /// the seller portion, exactly as an arbiter ruling).
    function acceptDisputeSettlement(uint256 milestoneId) external nonReentrant {
        if (msg.sender != dealConfig.buyer && msg.sender != dealConfig.seller) {
            revert Unauthorized();
        }
        if (
            activeDisputeMilestoneId == type(uint256).max || activeDisputeMilestoneId != milestoneId
        ) {
            revert NoActiveDispute();
        }

        DisputeSettlementProposal memory proposal = disputeSettlementProposal;
        if (proposal.proposer == address(0)) revert NoSettlementProposal();
        if (proposal.proposer == msg.sender) revert CannotAcceptOwnProposal();

        emit DisputeConsentSettled(milestoneId);
        _settleDispute(milestoneId, proposal.buyerAmount, proposal.sellerAmount);
    }

    /// @notice SR-03: after the per-deal dispute timeout, either principal may
    /// force the configured fallback outcome. This is the escape hatch against an
    /// arbiter that never rules; the long default timeout keeps arbiter rulings
    /// and consent settlements strictly preferable.
    function resolveDisputeByTimeout(uint256 milestoneId) external nonReentrant {
        if (msg.sender != dealConfig.buyer && msg.sender != dealConfig.seller) {
            revert Unauthorized();
        }
        if (
            activeDisputeMilestoneId == type(uint256).max || activeDisputeMilestoneId != milestoneId
        ) {
            revert NoActiveDispute();
        }
        if (block.timestamp <= uint256(disputedAt) + disputeTimeoutSeconds) {
            revert DisputeTimeoutNotReached();
        }

        uint256 amount = milestones[milestoneId].amount;
        uint256 buyerAmount;
        uint256 sellerAmount;

        if (disputeTimeoutFallback == DisputeTimeoutFallback.RefundBuyer) {
            buyerAmount = amount;
        } else if (disputeTimeoutFallback == DisputeTimeoutFallback.ReleaseSeller) {
            sellerAmount = amount;
        } else {
            sellerAmount = amount / 2;
            buyerAmount = amount - sellerAmount;
        }

        emit DisputeTimeoutResolved(milestoneId, uint8(disputeTimeoutFallback));
        _settleDispute(milestoneId, buyerAmount, sellerAmount);
    }

    function cancelUnfundedMilestones() external {
        _requireAction(msg.sender, AuthorityAction.Cancel, currentMilestoneIndex);

        uint256 cancelledCount;
        uint256 milestoneCount_ = milestones.length;

        for (uint256 i = currentMilestoneIndex; i < milestoneCount_; i++) {
            MilestoneStatus status = milestones[i].status;

            if (
                status == MilestoneStatus.Funded || status == MilestoneStatus.Submitted
                    || status == MilestoneStatus.Disputed
            ) {
                revert InvalidMilestoneState();
            }

            if (status == MilestoneStatus.PendingFunding) {
                milestones[i].status = MilestoneStatus.Cancelled;
                cancelledCount++;
                emit MilestoneCancelled(i);
            }
        }

        if (cancelledCount == 0) revert NothingToCancel();

        dealStatus = DealStatus.Cancelled;
        emit DealCancelled();
    }

    /// @notice SR-01: buyer reclaims a funded milestone the seller never submitted.
    /// @dev Closes the fund-lock where a Funded milestone with no submission had no
    /// exit. The buyer is refunded in full (no protocol fee — no work was delivered)
    /// once the submission window has elapsed with the milestone still in Funded.
    function reclaimUnsubmittedMilestone(uint256 milestoneId) external nonReentrant {
        _requireAction(msg.sender, AuthorityAction.Reclaim, milestoneId);
        if (milestoneId >= milestones.length) revert InvalidMilestoneIndex();
        if (milestoneId != currentMilestoneIndex) revert InvalidMilestoneSequence();

        Milestone storage milestone = milestones[milestoneId];
        if (milestone.status != MilestoneStatus.Funded) revert InvalidMilestoneState();
        if (block.timestamp <= uint256(milestone.fundedAt) + submissionTimeoutSeconds) {
            revert SubmissionWindowNotExpired();
        }

        uint256 refundAmount = milestone.amount;
        milestone.buyerAward = refundAmount;
        totalRefundedToBuyer += refundAmount;
        _finalizeMilestone(milestone, MilestoneStatus.Refunded);

        _creditPayout(dealConfig.buyer, refundAmount);

        emit MilestoneReclaimed(milestoneId, refundAmount);
    }

    /// @notice SR-02: pull payment. Transfers the caller's accrued balance
    /// (payouts, refunds, fees) out of the escrow.
    /// @dev Each recipient withdraws independently, so a USDC blacklist or pause
    /// affecting one recipient only blocks that recipient's own funds — it can
    /// never freeze the counterparty's award or the protocol fee. A failed
    /// transfer (e.g. paused USDC) reverts and leaves the credit intact for a
    /// later retry. Funds are sent strictly to `msg.sender` — no `withdrawTo` —
    /// so a blacklisted recipient cannot redirect around the blacklist via the
    /// escrow.
    function withdraw() external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        pendingWithdrawals[msg.sender] = 0;
        _safeTransfer(msg.sender, amount);

        emit Withdrawn(msg.sender, amount);
    }

    /// @notice SR-09: a delegator revokes a delegation it previously granted.
    /// @dev Without this, delegations configured at construction were irrevocable
    /// for the lifetime of the escrow. Zeroing the permission mask makes the
    /// delegate fail `_isAuthorizedForRole` for every previously delegated action;
    /// the milestone scope is cleared alongside so no stale grant survives.
    function revokeDelegation(address delegate) external {
        if (delegatedPermissions[msg.sender][delegate] == 0) revert NoSuchDelegation();

        delegatedPermissions[msg.sender][delegate] = 0;
        delete delegatedMilestoneScope[msg.sender][delegate];
        emit DelegationRevoked(msg.sender, delegate);
    }

    /// @dev SR-04 defense-in-depth: the constructor is public, so a hand-rolled
    /// deploy can bypass `EscrowFactory._validateCoreInputs`. Mirror the factory's
    /// core deal invariants here so no escrow — factory-made or not — can violate
    /// them. (`creationPaused` is intentionally factory-only policy.)
    function _validateDealConfig(
        DealConfig memory config,
        MilestoneConfig[] memory milestoneConfigs
    ) internal pure {
        if (
            config.buyer == address(0) || config.seller == address(0)
                || config.arbiter == address(0) || config.token == address(0)
                || config.feeRecipient == address(0)
        ) {
            revert ZeroAddress();
        }
        if (
            config.buyer == config.seller || config.buyer == config.arbiter
                || config.seller == config.arbiter
        ) {
            revert InvalidPartyConfiguration();
        }
        // Same bound the factory constructor enforces (MAX_PROTOCOL_FEE_BPS).
        if (config.protocolFeeBps > MAX_PROTOCOL_FEE_BPS) revert InvalidFeeBps();
        if (config.metadataHash == bytes32(0)) revert InvalidMetadataHash();

        for (uint256 i = 0; i < milestoneConfigs.length; i++) {
            if (milestoneConfigs[i].amount == 0) revert InvalidMilestoneAmount();
            // SR-08: dust milestones evade the protocol fee via truncation.
            if (milestoneConfigs[i].amount < MIN_MILESTONE_AMOUNT) {
                revert MilestoneAmountBelowMinimum();
            }
            if (milestoneConfigs[i].reviewWindowSeconds == 0) revert InvalidReviewWindow();
        }
    }

    /// @dev SR-02: credit a recipient's pull-payment balance instead of pushing
    /// tokens. No-op for zero amounts (e.g. zero fee, one-sided dispute splits).
    function _creditPayout(address recipient, uint256 amount) internal {
        if (amount == 0) return;
        pendingWithdrawals[recipient] += amount;
        emit PayoutCredited(recipient, amount);
    }

    function _configureWidenedAuthority(WidenedAuthorityConfig memory widenedConfig) internal {
        if (widenedConfig.modelVersion != AUTHORITY_MODEL_WIDENED_V1) {
            revert InvalidAuthorityModelVersion();
        }

        TopologyParticipant[] memory participants = widenedConfig.participants;
        DelegatedAuthority[] memory delegations = widenedConfig.delegations;

        bool hasBuyer;
        bool hasSeller;
        bool hasArbiter;

        for (uint256 i = 0; i < participants.length; i++) {
            TopologyParticipant memory participant = participants[i];
            if (participant.account == address(0)) revert InvalidTopologyParticipant();
            if (participant.role == ParticipantRole.None) revert InvalidParticipantRole();

            for (uint256 j = 0; j < i; j++) {
                if (participants[j].account == participant.account) {
                    revert DuplicateTopologyParticipant();
                }
            }

            topologyRole[participant.account] = participant.role;
            topologyActive[participant.account] = participant.active;

            if (participant.account == dealConfig.buyer) {
                if (participant.role != ParticipantRole.Buyer || !participant.active) {
                    revert InvalidPartyConfiguration();
                }
                hasBuyer = true;
            }
            if (participant.account == dealConfig.seller) {
                if (participant.role != ParticipantRole.Seller || !participant.active) {
                    revert InvalidPartyConfiguration();
                }
                hasSeller = true;
            }
            if (participant.account == dealConfig.arbiter) {
                if (participant.role != ParticipantRole.Arbiter || !participant.active) {
                    revert InvalidPartyConfiguration();
                }
                hasArbiter = true;
            }
        }

        if (!hasBuyer || !hasSeller || !hasArbiter) revert InvalidPartyConfiguration();

        for (uint256 i = 0; i < delegations.length; i++) {
            DelegatedAuthority memory delegation = delegations[i];

            if (delegation.delegator == address(0) || delegation.delegate == address(0)) {
                revert InvalidDelegatedAuthority();
            }
            if (delegation.delegator == delegation.delegate) revert SelfDelegation();
            if (delegation.permissions == 0 || !delegation.active) {
                revert InvalidDelegatedAuthority();
            }
            // SR-09: a zero milestone scope could never authorize anything.
            if (delegation.milestoneScopeMask == 0) revert InvalidDelegatedAuthority();

            for (uint256 j = 0; j < i; j++) {
                if (
                    delegations[j].delegator == delegation.delegator
                        && delegations[j].delegate == delegation.delegate
                ) {
                    revert DuplicateDelegation();
                }
            }

            ParticipantRole delegatorRole = topologyRole[delegation.delegator];
            if (delegatorRole == ParticipantRole.None) revert InvalidDelegatedAuthority();
            if (!topologyActive[delegation.delegator] || !topologyActive[delegation.delegate]) {
                revert InvalidDelegatedAuthority();
            }

            uint32 allowed = _allowedPermissionsForRole(delegatorRole);
            if ((delegation.permissions & ~allowed) != 0) revert PrivilegeEscalation();

            delegatedPermissions[delegation.delegator][delegation.delegate] = delegation.permissions;
            delegatedMilestoneScope[delegation.delegator][delegation.delegate] =
            delegation.milestoneScopeMask;
        }

        authorityModelVersion = AUTHORITY_MODEL_WIDENED_V1;
        emit WidenedAuthorityConfigured(
            widenedConfig.modelVersion, participants.length, delegations.length
        );
    }

    function _initializeMilestones(MilestoneConfig[] memory milestoneConfigs) internal {
        for (uint256 i = 0; i < milestoneConfigs.length; i++) {
            milestones.push(
                Milestone({
                    amount: milestoneConfigs[i].amount,
                    status: MilestoneStatus.PendingFunding,
                    reviewWindowSeconds: milestoneConfigs[i].reviewWindowSeconds,
                    fundedAt: 0,
                    submittedAt: 0,
                    reviewDeadline: 0,
                    evidenceHash: bytes32(0),
                    disputeHash: bytes32(0),
                    buyerAward: 0,
                    sellerAward: 0
                })
            );
        }
    }

    function _requireAction(address actor, AuthorityAction action, uint256 milestoneId)
        internal
        view
    {
        if (_isAuthorized(actor, action, milestoneId)) {
            return;
        }

        if (authorityModelVersion == AUTHORITY_MODEL_MVP) revert Unauthorized();
        revert UnauthorizedDelegateOrTopology();
    }

    function _payerForAction(address actor, AuthorityAction action, uint256 milestoneId)
        internal
        view
        returns (address)
    {
        if (action == AuthorityAction.Fund) {
            if (actor == dealConfig.buyer) {
                return actor;
            }

            if (_isAuthorizedForRole(
                    actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
                )) {
                return dealConfig.buyer;
            }
        }

        return actor;
    }

    function _isAuthorized(address actor, AuthorityAction action, uint256 milestoneId)
        internal
        view
        returns (bool)
    {
        if (action == AuthorityAction.Fund) {
            return _isAuthorizedForRole(
                actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
            );
        }

        if (action == AuthorityAction.Submit) {
            return _isAuthorizedForRole(
                actor, dealConfig.seller, ParticipantRole.Seller, action, milestoneId
            );
        }

        if (action == AuthorityAction.Approve) {
            return _isAuthorizedForRole(
                actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
            );
        }

        if (action == AuthorityAction.Claim) {
            return _isAuthorizedForRole(
                actor, dealConfig.seller, ParticipantRole.Seller, action, milestoneId
            );
        }

        if (action == AuthorityAction.Dispute) {
            return _isAuthorizedForRole(
                actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
            );
        }

        if (action == AuthorityAction.Resolve) {
            return _isAuthorizedForRole(
                actor, dealConfig.arbiter, ParticipantRole.Arbiter, action, milestoneId
            );
        }

        if (action == AuthorityAction.Reclaim) {
            // SR-01: reclaiming an unsubmitted funded milestone is a buyer action.
            return _isAuthorizedForRole(
                actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
            );
        }

        if (action == AuthorityAction.Cancel) {
            // SR-07: cancellation of remaining unfunded milestones is buyer-only.
            // Allowing the seller to cancel let either party unilaterally terminate
            // the deal's future milestones without counterparty consent. Cancel only
            // ever touches PendingFunding milestones (buyer's own un-committed funds),
            // so it is properly a buyer prerogative.
            return _isAuthorizedForRole(
                actor, dealConfig.buyer, ParticipantRole.Buyer, action, milestoneId
            );
        }

        return false;
    }

    function _isAuthorizedForRole(
        address actor,
        address principal,
        ParticipantRole requiredRole,
        AuthorityAction action,
        uint256 milestoneId
    ) internal view returns (bool) {
        if (actor == principal) {
            return true;
        }

        if (authorityModelVersion != AUTHORITY_MODEL_WIDENED_V1) {
            return false;
        }

        if (!topologyActive[principal] || !topologyActive[actor]) {
            return false;
        }

        if (topologyRole[principal] != requiredRole) {
            return false;
        }

        uint32 permissionMask = delegatedPermissions[principal][actor];
        if (permissionMask == 0) {
            return false;
        }

        if ((permissionMask & uint32(1 << uint8(action))) == 0) {
            return false;
        }

        // SR-09: per-milestone scope. Principals never reach this code (early
        // return above); a delegate must additionally hold the scope bit for the
        // milestone it acts on. `type(uint256).max` is the deal-wide grant and the
        // only mask that covers milestone ids > 255.
        uint256 scopeMask = delegatedMilestoneScope[principal][actor];
        if (scopeMask == type(uint256).max) {
            return true;
        }
        if (milestoneId > 255) {
            return false;
        }
        return (scopeMask >> milestoneId) & 1 == 1;
    }

    function _allowedPermissionsForRole(ParticipantRole role) internal pure returns (uint32) {
        if (role == ParticipantRole.Buyer) {
            return uint32(1 << uint8(AuthorityAction.Fund))
                | uint32(1 << uint8(AuthorityAction.Approve))
                | uint32(1 << uint8(AuthorityAction.Dispute))
                | uint32(1 << uint8(AuthorityAction.Cancel))
                | uint32(1 << uint8(AuthorityAction.Reclaim));
        }

        if (role == ParticipantRole.Seller) {
            // SR-07: Cancel removed from the seller's delegable permissions; cancel
            // is buyer-only (see _isAuthorized).
            return
                uint32(1 << uint8(AuthorityAction.Submit))
                    | uint32(1 << uint8(AuthorityAction.Claim));
        }

        if (role == ParticipantRole.Arbiter) {
            return uint32(1 << uint8(AuthorityAction.Resolve));
        }

        return 0;
    }

    function _payoutMilestone(uint256 milestoneId, Milestone storage milestone) internal {
        uint256 feeAmount = (milestone.amount * dealConfig.protocolFeeBps) / 10_000;
        uint256 sellerAmount = milestone.amount - feeAmount;

        milestone.sellerAward = sellerAmount;
        _finalizeMilestone(milestone, MilestoneStatus.PaidOut);

        totalReleasedToSeller += sellerAmount;
        totalFeesCollected += feeAmount;

        _creditPayout(dealConfig.seller, sellerAmount);
        _creditPayout(dealConfig.feeRecipient, feeAmount);

        emit MilestoneClaimed(milestoneId, sellerAmount, feeAmount);
    }

    /// @dev SR-03: shared settlement path for every dispute exit (arbiter ruling,
    /// mutual consent, timeout fallback). Awards directly and never advances the
    /// index — the index already advanced when the dispute was parked at
    /// openDispute (or never left the disputed milestone when it is the last one).
    /// All callers MUST have verified the milestoneId is the active dispute and
    /// that the split sums to the milestone amount.
    function _settleDispute(uint256 milestoneId, uint256 buyerAmount, uint256 sellerAmount)
        internal
    {
        Milestone storage milestone = milestones[milestoneId];

        uint256 feeAmount = (sellerAmount * dealConfig.protocolFeeBps) / 10_000;
        uint256 sellerNetAmount = sellerAmount - feeAmount;

        milestone.buyerAward = buyerAmount;
        milestone.sellerAward = sellerAmount;
        milestone.status = sellerAmount == 0 ? MilestoneStatus.Refunded : MilestoneStatus.PaidOut;
        activeDisputeMilestoneId = type(uint256).max;
        delete disputeSettlementProposal;
        totalRefundedToBuyer += buyerAmount;
        totalReleasedToSeller += sellerNetAmount;
        totalFeesCollected += feeAmount;

        _maybeCompleteDeal();

        _creditPayout(dealConfig.buyer, buyerAmount);
        _creditPayout(dealConfig.seller, sellerNetAmount);
        _creditPayout(dealConfig.feeRecipient, feeAmount);

        emit DisputeResolved(milestoneId, buyerAmount, sellerAmount, feeAmount);
    }

    function _finalizeMilestone(Milestone storage milestone, MilestoneStatus terminalStatus)
        internal
    {
        milestone.status = terminalStatus;

        if (currentMilestoneIndex + 1 < milestones.length) {
            _advanceCurrentMilestone();
        }
        _maybeCompleteDeal();
    }

    /// @dev Shared by _finalizeMilestone and openDispute (SR-03 dispute parking).
    function _advanceCurrentMilestone() internal {
        currentMilestoneIndex++;
        // SR-01 fairness: if the next milestone was pre-funded (fundAllMilestones),
        // restart its submission clock now that it becomes the actionable one, so a
        // long prior milestone cannot pre-expire a seller's submission window.
        Milestone storage next = milestones[currentMilestoneIndex];
        if (next.status == MilestoneStatus.Funded) {
            next.fundedAt = uint64(block.timestamp);
        }
    }

    /// @dev SR-03: a parked dispute means "last milestone reached terminal" no
    /// longer implies the deal is done. The deal completes only when every
    /// milestone is terminal and no dispute is pending. A Cancelled deal stays
    /// Cancelled — a later dispute settlement on it still pays out, but must not
    /// flip Cancelled to Completed.
    function _maybeCompleteDeal() internal {
        if (dealStatus == DealStatus.Cancelled) return;
        if (activeDisputeMilestoneId != type(uint256).max) return;

        uint256 milestoneCount_ = milestones.length;
        for (uint256 i = 0; i < milestoneCount_; i++) {
            MilestoneStatus status = milestones[i].status;
            if (
                status != MilestoneStatus.PaidOut && status != MilestoneStatus.Refunded
                    && status != MilestoneStatus.Cancelled
            ) {
                return;
            }
        }

        dealStatus = DealStatus.Completed;
        emit DealCompleted();
    }

    function _safeTransfer(address to, uint256 amount) internal {
        IERC20(dealConfig.token).safeTransfer(to, amount);
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        IERC20(dealConfig.token).safeTransferFrom(from, to, amount);
    }
}
