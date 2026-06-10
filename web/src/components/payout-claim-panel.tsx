"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { type Address } from "viem";
import {
  useAccount,
  useReadContract,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";

import { configuredChain } from "@/lib/chains";
import { milestoneEscrowAbi } from "@/lib/contracts/milestone-escrow-abi";
import { formatUsdc } from "@/lib/format";
import { SwitchChainButton } from "@/components/switch-chain-button";
import {
  WorkflowCallout,
  WorkflowSectionHeader,
  WorkflowStatusRow,
  WorkflowSurfacePanel,
} from "@/components/workflow-surface";

type PayoutClaimPanelProps = {
  escrowAddress: string;
};

// SR-02 pull-payment surface: settlements credit pendingWithdrawals(address)
// on the escrow, and each recipient withdraws their own balance. This panel
// reads the connected wallet's credit and exposes the withdraw() write.
export function PayoutClaimPanel({ escrowAddress }: PayoutClaimPanelProps) {
  const router = useRouter();
  const { address, chainId, isConnected } = useAccount();
  const { data: hash, error, isPending, writeContract } = useWriteContract();

  const {
    data: pendingCredit,
    refetch: refetchPendingCredit,
  } = useReadContract({
    address: escrowAddress as Address,
    abi: milestoneEscrowAbi,
    functionName: "pendingWithdrawals",
    args: address ? [address] : undefined,
    query: {
      enabled: Boolean(address),
    },
  });

  const { isLoading: isConfirming, isSuccess: isConfirmed } = useWaitForTransactionReceipt({
    hash,
    query: {
      enabled: Boolean(hash),
    },
  });

  useEffect(() => {
    if (!isConfirmed) return;

    refetchPendingCredit();
    router.refresh();
  }, [isConfirmed, refetchPendingCredit, router]);

  const isWrongChain = isConnected && chainId !== configuredChain.id;
  const isBusy = isPending || isConfirming;
  const credit = typeof pendingCredit === "bigint" ? pendingCredit : 0n;

  function runWithdraw() {
    writeContract({
      address: escrowAddress as Address,
      abi: milestoneEscrowAbi,
      functionName: "withdraw",
      args: [],
    });
  }

  return (
    <WorkflowSurfacePanel data-testid="payout-claim-panel">
      <WorkflowSectionHeader
        eyebrow="Claim your funds"
        title="Withdrawable balance"
        description="Settled payouts and refunds are credited to a withdrawable balance on the escrow. Each recipient withdraws their own USDC."
      />

      {!isConnected ? (
        <p className="status-text" data-testid="payout-claim-disconnected">
          Connect a wallet to check whether this escrow holds withdrawable funds for you.
        </p>
      ) : (
        <>
          {isWrongChain ? (
            <WorkflowCallout tone="degraded" title="Wrong chain" testId="payout-claim-wrong-chain">
              Switch to {configuredChain.name} to read your balance and withdraw funds.
            </WorkflowCallout>
          ) : null}

          <SwitchChainButton />

          {credit > 0n ? (
            <div className="stack-sm">
              <WorkflowStatusRow
                label="Claimable now"
                value={formatUsdc(credit)}
                testId="payout-claim-amount"
              />
              <div className="action-row">
                <button
                  className="button button--primary"
                  data-testid="payout-claim-withdraw"
                  disabled={isBusy || isWrongChain}
                  onClick={runWithdraw}
                  type="button"
                >
                  Withdraw
                </button>
              </div>
            </div>
          ) : (
            <p className="status-text" data-testid="payout-claim-empty">
              Nothing is claimable for this wallet on this escrow right now.
            </p>
          )}

          {isBusy ? (
            <WorkflowCallout tone="trust" title="Transaction pending" testId="payout-claim-pending">
              Withdrawal submitted. Waiting for confirmation before refreshing your balance.
            </WorkflowCallout>
          ) : null}

          {hash ? (
            <WorkflowStatusRow label="Last submitted tx" value={hash} testId="payout-claim-last-tx" />
          ) : null}

          {error ? (
            <WorkflowCallout tone="degraded" title="Withdraw error" testId="payout-claim-error">
              {error.message}
            </WorkflowCallout>
          ) : null}
        </>
      )}
    </WorkflowSurfacePanel>
  );
}
