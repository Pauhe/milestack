// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

event EscrowCreated(
    address indexed escrow,
    address indexed buyer,
    address indexed seller,
    address arbiter,
    address token,
    uint256 milestoneCount,
    bytes32 metadataHash
);

event EscrowCreatedWidened(
    address indexed escrow,
    uint8 indexed authorityModelVersion,
    uint256 participantCount,
    uint256 delegationCount
);

event WidenedAuthorityConfigured(
    uint8 indexed authorityModelVersion, uint256 participantCount, uint256 delegationCount
);

event DelegationRevoked(address indexed delegator, address indexed delegate);

event UnauthorizedAuthorityAttempt(
    address indexed actor, uint8 indexed action, uint256 indexed milestoneId
);

event MilestoneFunded(uint256 indexed milestoneId, uint256 amount);
event MilestoneSubmitted(
    uint256 indexed milestoneId, bytes32 evidenceHash, uint64 submittedAt, uint64 reviewDeadline
);
event MilestoneApproved(uint256 indexed milestoneId);
event MilestoneClaimable(uint256 indexed milestoneId);
event MilestoneClaimed(uint256 indexed milestoneId, uint256 sellerAmount, uint256 feeAmount);
event MilestoneDisputed(uint256 indexed milestoneId, bytes32 disputeHash);
event DisputeResolved(
    uint256 indexed milestoneId, uint256 buyerAmount, uint256 sellerAmount, uint256 feeAmount
);
event DisputeSettlementProposed(
    uint256 indexed milestoneId, address indexed proposer, uint256 buyerAmount, uint256 sellerAmount
);
event DisputeConsentSettled(uint256 indexed milestoneId);
event DisputeTimeoutResolved(uint256 indexed milestoneId, uint8 fallbackApplied);
event MilestoneCancelled(uint256 indexed milestoneId);
event MilestoneReclaimed(uint256 indexed milestoneId, uint256 amount);
event DealCompleted();
event DealCancelled();
event PayoutCredited(address indexed recipient, uint256 amount);
event Withdrawn(address indexed recipient, uint256 amount);
