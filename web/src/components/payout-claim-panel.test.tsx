// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PayoutClaimPanel } from "@/components/payout-claim-panel";

const refreshMock = vi.fn();

const accountState = vi.hoisted(() => ({
  address: undefined as string | undefined,
  chainId: 84532,
  isConnected: false,
}));

const readState = vi.hoisted(() => ({
  pendingCredit: 0n as bigint | undefined,
}));

const writeState = vi.hoisted(() => ({
  hash: null as `0x${string}` | null,
  error: null as Error | null,
  isPending: false,
  isConfirming: false,
  isConfirmed: false,
}));

const writeContractMock = vi.hoisted(() => vi.fn());
const refetchMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock, push: vi.fn() }),
}));

vi.mock("wagmi", () => ({
  useSwitchChain: () => ({ switchChain: () => {}, isPending: false, error: null }),
  useAccount: () => accountState,
  useReadContract: () => ({
    data: readState.pendingCredit,
    refetch: refetchMock,
  }),
  useWriteContract: () => ({
    data: writeState.hash,
    error: writeState.error,
    isPending: writeState.isPending,
    writeContract: writeContractMock,
  }),
  useWaitForTransactionReceipt: () => ({
    isLoading: writeState.isConfirming,
    isSuccess: writeState.isConfirmed,
    data: null,
  }),
}));

const escrowAddress = "0x1111111111111111111111111111111111111111";
const walletAddress = "0x3333333333333333333333333333333333333333";

describe("payout claim panel", () => {
  afterEach(() => {
    cleanup();
    refreshMock.mockReset();
    writeContractMock.mockReset();
    refetchMock.mockReset();

    accountState.address = undefined;
    accountState.chainId = 84532;
    accountState.isConnected = false;

    readState.pendingCredit = 0n;

    writeState.hash = null;
    writeState.error = null;
    writeState.isPending = false;
    writeState.isConfirming = false;
    writeState.isConfirmed = false;
  });

  it("shows the claimable USDC amount and fires withdraw when credit is positive", async () => {
    const user = userEvent.setup();
    accountState.address = walletAddress;
    accountState.isConnected = true;
    readState.pendingCredit = 1_500_000n;

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(screen.getByTestId("payout-claim-panel")).toBeTruthy();
    expect(screen.getByTestId("payout-claim-amount").textContent).toContain("1.5 USDC");
    expect(screen.queryByTestId("payout-claim-empty")).toBeNull();

    await user.click(screen.getByTestId("payout-claim-withdraw"));

    expect(writeContractMock).toHaveBeenCalledTimes(1);
    expect(writeContractMock.mock.calls[0][0]).toMatchObject({
      address: escrowAddress,
      functionName: "withdraw",
      args: [],
    });
  });

  it("shows a quiet zero-credit line without a withdraw button", () => {
    accountState.address = walletAddress;
    accountState.isConnected = true;
    readState.pendingCredit = 0n;

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(screen.getByTestId("payout-claim-empty").textContent).toContain(
      "Nothing is claimable for this wallet"
    );
    expect(screen.queryByTestId("payout-claim-withdraw")).toBeNull();
    expect(screen.queryByTestId("payout-claim-amount")).toBeNull();
  });

  it("keeps the disconnected state read-only with connect guidance", () => {
    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(screen.getByTestId("payout-claim-disconnected").textContent).toContain(
      "Connect a wallet"
    );
    expect(screen.queryByTestId("payout-claim-withdraw")).toBeNull();
    expect(screen.queryByTestId("payout-claim-amount")).toBeNull();
    expect(screen.queryByTestId("payout-claim-empty")).toBeNull();
  });

  it("disables withdraw and surfaces switch-chain guidance on the wrong network", () => {
    accountState.address = walletAddress;
    accountState.isConnected = true;
    accountState.chainId = 1;
    readState.pendingCredit = 2_000_000n;

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(screen.getByTestId("payout-claim-wrong-chain").textContent).toContain(
      "Switch to Base Sepolia"
    );
    expect(screen.getByTestId("switch-chain-button")).toBeTruthy();
    expect((screen.getByTestId("payout-claim-withdraw") as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables withdraw while the transaction is pending and shows the pending callout", () => {
    accountState.address = walletAddress;
    accountState.isConnected = true;
    readState.pendingCredit = 1_000_000n;
    writeState.hash = "0xabc" as `0x${string}`;
    writeState.isConfirming = true;

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect((screen.getByTestId("payout-claim-withdraw") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("payout-claim-pending").textContent).toContain("Withdrawal submitted");
    expect(screen.getByTestId("payout-claim-last-tx").textContent).toContain("0xabc");
  });

  it("refetches the pending credit and refreshes the route after confirmation", () => {
    accountState.address = walletAddress;
    accountState.isConnected = true;
    readState.pendingCredit = 1_000_000n;
    writeState.hash = "0xabc" as `0x${string}`;
    writeState.isConfirmed = true;

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(refetchMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces write errors in a degraded callout", () => {
    accountState.address = walletAddress;
    accountState.isConnected = true;
    readState.pendingCredit = 1_000_000n;
    writeState.error = new Error("withdraw failed");

    render(<PayoutClaimPanel escrowAddress={escrowAddress} />);

    expect(screen.getByTestId("payout-claim-error").textContent).toContain("withdraw failed");
  });
});
