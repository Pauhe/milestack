"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { formatUnits, parseUnits, zeroAddress, type Address } from "viem";
import {
  useAccount,
  useReadContract,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";

import { configuredChain } from "@/lib/chains";
import { milestoneEscrowAbi } from "@/lib/contracts/milestone-escrow-abi";
import { formatTimestamp, formatUsdc } from "@/lib/format";
import { SwitchChainButton } from "@/components/switch-chain-button";
import {
  WorkflowCallout,
  WorkflowSectionHeader,
  WorkflowStatusRow,
  WorkflowSurfacePanel,
} from "@/components/workflow-surface";

type DisputeSettlementPanelProps = {
  escrowAddress: string;
  milestoneId: bigint;
  buyer: string;
  seller: string;
};

type MilestoneRead = {
  amount: bigint;
  status: number;
};

const MILESTONE_STATUS_DISPUTED = 5;

// SR-03: human-readable copy for the per-deal DisputeTimeoutFallback enum
// (0 = refund buyer, 1 = release seller, 2 = 50/50 split).
const TIMEOUT_FALLBACK_LABELS = [
  "Refund buyer (the full milestone amount returns to the buyer)",
  "Release seller (the full milestone amount goes to the seller)",
  "50/50 split between buyer and seller",
] as const;

// SR-03 principal settlement surface: while a dispute is active, buyer and
// seller can settle by mutual consent (propose + counterparty accept) or — once
// the per-deal dispute timeout has elapsed — force the configured fallback
// outcome. This panel is additive for principals; arbiter and visitor wallets
// keep the existing arbiter resolution form unchanged.
export function DisputeSettlementPanel({
  escrowAddress,
  milestoneId,
  buyer,
  seller,
}: DisputeSettlementPanelProps) {
  const router = useRouter();
  const { address, chainId, isConnected } = useAccount();
  const { data: hash, error, isPending, writeContract } = useWriteContract();
  const [buyerAmountInput, setBuyerAmountInput] = useState("");
  const [sellerAmountInput, setSellerAmountInput] = useState("");
  // Clock state lives in an effect (render must stay pure); it also keeps the
  // timeout countdown fresh while the route stays open.
  const [nowUnixSeconds, setNowUnixSeconds] = useState<bigint | null>(null);

  useEffect(() => {
    const update = () => setNowUnixSeconds(BigInt(Math.floor(Date.now() / 1000)));

    update();
    const interval = setInterval(update, 30_000);
    return () => clearInterval(interval);
  }, []);

  const { data: milestoneData, refetch: refetchMilestone } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "getMilestone",
    args: [milestoneId],
  });

  const { data: proposalData, refetch: refetchProposal } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "disputeSettlementProposal",
  });

  const { data: disputedAtData, refetch: refetchDisputedAt } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "disputedAt",
  });

  const { data: timeoutSecondsData } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "disputeTimeoutSeconds",
  });

  const { data: timeoutFallbackData } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "disputeTimeoutFallback",
  });

  const { isLoading: isConfirming, isSuccess: isConfirmed } = useWaitForTransactionReceipt({
    hash,
    query: {
      enabled: Boolean(hash),
    },
  });

  useEffect(() => {
    if (!isConfirmed) return;

    refetchMilestone();
    refetchProposal();
    refetchDisputedAt();
    router.refresh();
  }, [isConfirmed, refetchMilestone, refetchProposal, refetchDisputedAt, router]);

  const milestone = milestoneData as MilestoneRead | undefined;
  const isDisputeActive = milestone !== undefined && milestone.status === MILESTONE_STATUS_DISPUTED;

  const normalizedAddress = address?.toLowerCase();
  const role =
    normalizedAddress === buyer.toLowerCase()
      ? "buyer"
      : normalizedAddress === seller.toLowerCase()
        ? "seller"
        : "other";

  // Additive surface: principals only. Arbiter / visitor wallets keep the
  // existing arbiter form and read-only dispute state unchanged.
  if (isConnected && role === "other") return null;
  if (milestone !== undefined && !isDisputeActive) return null;

  const isWrongChain = isConnected && chainId !== configuredChain.id;
  const isBusy = isPending || isConfirming;

  const milestoneAmount = milestone?.amount ?? null;
  const milestoneAmountText = milestoneAmount !== null ? formatUnits(milestoneAmount, 6) : "…";

  const parsedBuyerAmount = parseUsdcInput(buyerAmountInput);
  const parsedSellerAmount = parseUsdcInput(sellerAmountInput);
  const totalAmount = (parsedBuyerAmount ?? 0n) + (parsedSellerAmount ?? 0n);
  const isExactSplit =
    parsedBuyerAmount !== null &&
    parsedSellerAmount !== null &&
    milestoneAmount !== null &&
    totalAmount === milestoneAmount;
  const hasSplitMismatch =
    parsedBuyerAmount !== null &&
    parsedSellerAmount !== null &&
    milestoneAmount !== null &&
    totalAmount !== milestoneAmount;

  const proposal = proposalData as readonly [string, bigint, bigint] | undefined;
  const proposer = proposal?.[0];
  const hasProposal = Boolean(proposer && proposer.toLowerCase() !== zeroAddress);
  const isOwnProposal = hasProposal && normalizedAddress === proposer?.toLowerCase();

  const disputedAt = typeof disputedAtData === "bigint" ? disputedAtData : null;
  const timeoutSeconds =
    typeof timeoutSecondsData === "number" || typeof timeoutSecondsData === "bigint"
      ? BigInt(timeoutSecondsData)
      : null;
  const timeoutDeadline =
    disputedAt !== null && timeoutSeconds !== null ? disputedAt + timeoutSeconds : null;
  // Contract reverts while block.timestamp <= disputedAt + disputeTimeoutSeconds,
  // so resolution opens strictly after the deadline.
  const isTimeoutReached =
    timeoutDeadline !== null && nowUnixSeconds !== null && nowUnixSeconds > timeoutDeadline;
  const remainingSeconds =
    timeoutDeadline !== null && nowUnixSeconds !== null && !isTimeoutReached
      ? Number(timeoutDeadline - nowUnixSeconds)
      : null;

  const timeoutFallback =
    typeof timeoutFallbackData === "number" ? timeoutFallbackData : null;
  const timeoutFallbackLabel =
    timeoutFallback !== null
      ? (TIMEOUT_FALLBACK_LABELS[timeoutFallback] ?? `Unknown fallback (${timeoutFallback})`)
      : "Unavailable from the contract right now";

  function runPropose() {
    if (parsedBuyerAmount === null || parsedSellerAmount === null || !isExactSplit) return;

    writeContract({
      address: escrowAddress as Address,
      abi: milestoneEscrowAbi,
      functionName: "proposeDisputeSettlement",
      args: [milestoneId, parsedBuyerAmount, parsedSellerAmount],
    });
  }

  function runAccept() {
    writeContract({
      address: escrowAddress as Address,
      abi: milestoneEscrowAbi,
      functionName: "acceptDisputeSettlement",
      args: [milestoneId],
    });
  }

  function runResolveByTimeout() {
    writeContract({
      address: escrowAddress as Address,
      abi: milestoneEscrowAbi,
      functionName: "resolveDisputeByTimeout",
      args: [milestoneId],
    });
  }

  return (
    <WorkflowSurfacePanel data-testid="dispute-settlement-panel">
      <WorkflowSectionHeader
        eyebrow="Principal settlement"
        title="Settle this dispute without the arbiter"
        description="Buyer and seller can end the dispute themselves: agree on a split by mutual consent, or — after the dispute timeout — force the per-deal fallback outcome. An arbiter ruling remains available the whole time."
      />

      {!isConnected ? (
        <p className="status-text" data-testid="dispute-settlement-disconnected">
          Connect the buyer or seller wallet to propose, accept, or timeout-resolve a settlement
          for this dispute.
        </p>
      ) : (
        <>
          {isWrongChain ? (
            <WorkflowCallout
              tone="degraded"
              title="Wrong chain"
              testId="dispute-settlement-wrong-chain"
            >
              Switch to {configuredChain.name} to act on this dispute.
            </WorkflowCallout>
          ) : null}

          <SwitchChainButton />

          <div className="stack-sm">
            <h3>Mutual consent</h3>
            <p className="status-text">
              Propose a split of the disputed {milestoneAmountText} USDC. It only executes if the
              other party accepts; re-proposing overwrites the pending proposal.
            </p>

            <label className="field stack-sm">
              <span>Buyer amount (USDC)</span>
              <input
                className="text-input"
                data-testid="dispute-settlement-buyer-input"
                inputMode="decimal"
                onChange={(event) => setBuyerAmountInput(event.target.value)}
                placeholder="0.00"
                value={buyerAmountInput}
              />
            </label>

            <label className="field stack-sm">
              <span>Seller amount (USDC)</span>
              <input
                className="text-input"
                data-testid="dispute-settlement-seller-input"
                inputMode="decimal"
                onChange={(event) => setSellerAmountInput(event.target.value)}
                placeholder="0.00"
                value={sellerAmountInput}
              />
            </label>

            <WorkflowStatusRow
              label="Proposed split total"
              value={`${formatUnits(totalAmount, 6)} / ${milestoneAmountText} USDC`}
              testId="dispute-settlement-split-total"
            />

            {hasSplitMismatch ? (
              <WorkflowCallout
                tone="degraded"
                title="Split must match the milestone amount"
                testId="dispute-settlement-split-error"
              >
                Buyer and seller amounts must sum exactly to {milestoneAmountText} USDC.
              </WorkflowCallout>
            ) : null}

            <div className="action-row">
              <button
                className="button button--primary"
                data-testid="dispute-settlement-propose"
                disabled={isBusy || isWrongChain || !isExactSplit}
                onClick={runPropose}
                type="button"
              >
                {hasProposal ? "Re-propose settlement" : "Propose settlement"}
              </button>
            </div>
          </div>

          {hasProposal && proposal ? (
            <div className="stack-sm" data-testid="dispute-settlement-proposal">
              <WorkflowStatusRow label="Pending proposal from" value={proposal[0]} />
              <WorkflowStatusRow
                label="Proposed split"
                value={`Buyer ${formatUsdc(proposal[1])} / Seller ${formatUsdc(proposal[2])}`}
              />
              {isOwnProposal ? (
                <p className="status-text" data-testid="dispute-settlement-waiting">
                  Waiting for the counterparty to accept your proposal. You can re-propose a
                  different split at any time.
                </p>
              ) : (
                <div className="action-row">
                  <button
                    className="button button--primary"
                    data-testid="dispute-settlement-accept"
                    disabled={isBusy || isWrongChain}
                    onClick={runAccept}
                    type="button"
                  >
                    Accept proposed settlement
                  </button>
                </div>
              )}
            </div>
          ) : null}

          <div className="stack-sm">
            <h3>Timeout fallback</h3>
            <p className="status-text">
              If no arbiter ruling or consent settlement lands before the deadline, either
              principal can force the configured fallback. The platform default refunds the buyer,
              and the long timeout makes stalling unattractive — settling or letting the arbiter
              rule is always faster.
            </p>
            <WorkflowStatusRow
              label="Configured fallback"
              value={timeoutFallbackLabel}
              testId="dispute-settlement-timeout-fallback"
            />
            <WorkflowStatusRow
              label="Timeout deadline"
              value={timeoutDeadline !== null ? formatTimestamp(timeoutDeadline) : "Unavailable"}
              testId="dispute-settlement-timeout-deadline"
            />
            {isTimeoutReached ? (
              <div className="action-row">
                <button
                  className="button button--primary"
                  data-testid="dispute-settlement-timeout-resolve"
                  disabled={isBusy || isWrongChain}
                  onClick={runResolveByTimeout}
                  type="button"
                >
                  Resolve by timeout
                </button>
              </div>
            ) : (
              <p className="status-text" data-testid="dispute-settlement-timeout-remaining">
                {remainingSeconds !== null
                  ? `Timeout resolution unlocks in ${formatRemainingDuration(remainingSeconds)}.`
                  : "Timeout resolution only unlocks after the deadline passes."}
              </p>
            )}
          </div>

          {isBusy ? (
            <WorkflowCallout
              tone="trust"
              title="Transaction pending"
              testId="dispute-settlement-pending"
            >
              Settlement transaction submitted. Waiting for confirmation before refreshing the
              dispute state.
            </WorkflowCallout>
          ) : null}

          {hash ? (
            <WorkflowStatusRow
              label="Last submitted tx"
              value={hash}
              testId="dispute-settlement-last-tx"
            />
          ) : null}

          {error ? (
            <WorkflowCallout
              tone="degraded"
              title="Settlement error"
              testId="dispute-settlement-error"
            >
              {error.message}
            </WorkflowCallout>
          ) : null}
        </>
      )}
    </WorkflowSurfacePanel>
  );
}

function parseUsdcInput(value: string): bigint | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  try {
    return parseUnits(trimmed, 6);
  } catch {
    return null;
  }
}

function formatRemainingDuration(totalSeconds: number): string {
  if (totalSeconds <= 0) return "less than a minute";

  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return "less than a minute";
}
