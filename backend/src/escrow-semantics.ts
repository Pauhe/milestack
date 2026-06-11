import type { EscrowRow, MilestoneRow } from "./repository.js";

const MILESTONE_STATUS_SUBMITTED = 2;

type NullableNumber = number | null;

function parseNonNegativeInteger(value: string | number | null | undefined): NullableNumber {
  if (value === null || value === undefined) return null;

  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(numeric) || numeric < 0) return null;

  return numeric;
}

function activeDisputeId(escrow: Pick<EscrowRow, "active_dispute_milestone_id">): NullableNumber {
  return parseNonNegativeInteger(escrow.active_dispute_milestone_id);
}

// SR-03: openDispute parks the disputed milestone and advances the deal past
// it, so an open dispute no longer freezes the whole deal. The deal is only
// blocked when the dispute sits on the current milestone — which happens when
// the disputed milestone is the last one and there is nothing to advance to.
export function deriveEscrowOverviewSemantics(
  escrow: Pick<EscrowRow, "current_milestone_index" | "active_dispute_milestone_id">
) {
  const currentMilestoneIndex = parseNonNegativeInteger(escrow.current_milestone_index) ?? 0;
  const disputeMilestoneId = activeDisputeId(escrow);
  const disputeBlocksCurrent = disputeMilestoneId !== null && disputeMilestoneId === currentMilestoneIndex;

  return {
    isBlockedByDispute: disputeBlocksCurrent,
    activeDisputeMilestoneId: disputeMilestoneId,
    nextActionableMilestoneId: disputeBlocksCurrent ? null : currentMilestoneIndex,
  };
}

export function deriveMilestoneSemantics(
  milestone: Pick<MilestoneRow, "milestone_id" | "status" | "review_deadline">,
  escrow: Pick<EscrowRow, "current_milestone_index" | "active_dispute_milestone_id">,
  nowUnixSeconds: number
) {
  const milestoneId = parseNonNegativeInteger(milestone.milestone_id) ?? -1;
  const currentMilestoneIndex = parseNonNegativeInteger(escrow.current_milestone_index) ?? -2;
  const disputeMilestoneId = activeDisputeId(escrow);

  const status = parseNonNegativeInteger(milestone.status);
  const statusKnown = status !== null;
  const isSubmitted = status === MILESTONE_STATUS_SUBMITTED;
  const isCurrent = milestoneId === currentMilestoneIndex;

  const reviewDeadline = parseNonNegativeInteger(milestone.review_deadline);
  const reviewDeadlineValid = reviewDeadline !== null && reviewDeadline > 0;
  const reviewWindowElapsed = reviewDeadlineValid && nowUnixSeconds > reviewDeadline;
  const reviewWindowOpen = reviewDeadlineValid && nowUnixSeconds <= reviewDeadline;

  // SR-03 parked disputes: a dispute only blocks the disputed milestone itself
  // (it exits exclusively through a settlement path). Other milestones keep
  // progressing — except opening a second dispute, which the contract rejects
  // deal-wide while one is active.
  const hasActiveDispute = disputeMilestoneId !== null;
  const disputeBlocksThisMilestone = hasActiveDispute && disputeMilestoneId === milestoneId;
  const disputeBlocksCurrentMilestone = hasActiveDispute && disputeMilestoneId === currentMilestoneIndex;
  const isBlocked = !isCurrent || disputeBlocksThisMilestone;

  const buyerCanApprove = isSubmitted && isCurrent && !disputeBlocksThisMilestone && reviewWindowOpen;
  const buyerCanDispute = isSubmitted && isCurrent && !hasActiveDispute && reviewWindowOpen;
  const sellerCanClaim = isSubmitted && isCurrent && !disputeBlocksThisMilestone && reviewWindowElapsed;

  const buyerApprovalBlockedReason = deriveActionBlockedReason({
    statusKnown,
    isSubmitted,
    isCurrent,
    blockedByDispute: disputeBlocksThisMilestone,
    disputeMilestoneId,
    reviewDeadlineValid,
    reviewWindowElapsed,
    requiresElapsedWindow: false,
  });

  const buyerDisputeBlockedReason = deriveActionBlockedReason({
    statusKnown,
    isSubmitted,
    isCurrent,
    blockedByDispute: hasActiveDispute,
    disputeMilestoneId,
    reviewDeadlineValid,
    reviewWindowElapsed,
    requiresElapsedWindow: false,
  });

  const sellerClaimBlockedReason = deriveActionBlockedReason({
    statusKnown,
    isSubmitted,
    isCurrent,
    blockedByDispute: disputeBlocksThisMilestone,
    disputeMilestoneId,
    reviewDeadlineValid,
    reviewWindowElapsed,
    requiresElapsedWindow: true,
  });

  return {
    isCurrent,
    isBlocked,
    statusKnown,
    reviewDeadlineValid,
    reviewWindowElapsed,
    reviewWindowOpen,
    disputeBlocksCurrentMilestone,
    buyerCanApprove,
    buyerCanDispute,
    sellerCanClaim,
    buyerApprovalBlockedReason: buyerCanApprove ? null : buyerApprovalBlockedReason,
    buyerDisputeBlockedReason: buyerCanDispute ? null : buyerDisputeBlockedReason,
    sellerClaimBlockedReason: sellerCanClaim ? null : sellerClaimBlockedReason,
  };
}

function deriveActionBlockedReason(input: {
  statusKnown: boolean;
  isSubmitted: boolean;
  isCurrent: boolean;
  blockedByDispute: boolean;
  disputeMilestoneId: NullableNumber;
  reviewDeadlineValid: boolean;
  reviewWindowElapsed: boolean;
  requiresElapsedWindow: boolean;
}) {
  if (!input.statusKnown) return "Milestone status is unknown";
  if (!input.isSubmitted) return "Milestone is not submitted";
  if (!input.isCurrent) return "Milestone is not current";
  if (input.blockedByDispute) {
    return input.disputeMilestoneId === null
      ? "Deal has an active dispute"
      : `Deal has an active dispute on milestone ${input.disputeMilestoneId}`;
  }
  if (!input.reviewDeadlineValid) return "Review deadline is unavailable";
  if (input.requiresElapsedWindow) {
    if (!input.reviewWindowElapsed) return "Review window is still active";
  } else if (input.reviewWindowElapsed) {
    return "Review window has ended";
  }
  return "Action is currently unavailable";
}
