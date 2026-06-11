// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DisputeSettlementPanel } from "@/components/dispute-settlement-panel";

const refreshMock = vi.fn();
// Stable router identity: the panel's confirmation effect lists the router in
// its deps, and the clock effect triggers a re-render after mount.
const routerMock = { refresh: refreshMock, push: vi.fn() };

const accountState = vi.hoisted(() => ({
  address: undefined as string | undefined,
  chainId: 84532,
  isConnected: false,
}));

const readState = vi.hoisted(() => ({
  getMilestone: undefined as { amount: bigint; status: number } | undefined,
  disputeSettlementProposal: undefined as readonly [string, bigint, bigint] | undefined,
  disputedAt: undefined as bigint | undefined,
  disputeTimeoutSeconds: undefined as number | undefined,
  disputeTimeoutFallback: undefined as number | undefined,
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
  useRouter: () => routerMock,
}));

vi.mock("wagmi", () => ({
  useSwitchChain: () => ({ switchChain: () => {}, isPending: false, error: null }),
  useAccount: () => accountState,
  useReadContract: ({ functionName }: { functionName: keyof typeof readState }) => ({
    data: readState[functionName],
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
const buyerAddress = "0x2222222222222222222222222222222222222222";
const sellerAddress = "0x3333333333333333333333333333333333333333";
const arbiterAddress = "0x4444444444444444444444444444444444444444";
const zeroAddress = "0x0000000000000000000000000000000000000000";
const milestoneId = 1n;

const SIXTY_DAYS = 60 * 24 * 60 * 60;

function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

function seedActiveDispute({
  amount = 1_000_000n,
  disputedSecondsAgo = 1_000,
  timeoutSeconds = SIXTY_DAYS,
  fallback = 0,
  proposal = [zeroAddress, 0n, 0n] as readonly [string, bigint, bigint],
} = {}) {
  readState.getMilestone = { amount, status: 5 };
  readState.disputeSettlementProposal = proposal;
  readState.disputedAt = nowSeconds() - BigInt(disputedSecondsAgo);
  readState.disputeTimeoutSeconds = timeoutSeconds;
  readState.disputeTimeoutFallback = fallback;
}

function renderPanel() {
  return render(
    <DisputeSettlementPanel
      escrowAddress={escrowAddress}
      milestoneId={milestoneId}
      buyer={buyerAddress}
      seller={sellerAddress}
    />
  );
}

describe("dispute settlement panel", () => {
  afterEach(() => {
    cleanup();
    refreshMock.mockReset();
    writeContractMock.mockReset();
    refetchMock.mockReset();

    accountState.address = undefined;
    accountState.chainId = 84532;
    accountState.isConnected = false;

    readState.getMilestone = undefined;
    readState.disputeSettlementProposal = undefined;
    readState.disputedAt = undefined;
    readState.disputeTimeoutSeconds = undefined;
    readState.disputeTimeoutFallback = undefined;

    writeState.hash = null;
    writeState.error = null;
    writeState.isPending = false;
    writeState.isConfirming = false;
    writeState.isConfirmed = false;
  });

  it("fires proposeDisputeSettlement with the parsed split when amounts sum to the milestone amount", async () => {
    const user = userEvent.setup();
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute({ amount: 1_000_000n });

    renderPanel();

    expect(screen.getByTestId("dispute-settlement-panel")).toBeTruthy();

    await user.type(screen.getByTestId("dispute-settlement-buyer-input"), "0.4");
    await user.type(screen.getByTestId("dispute-settlement-seller-input"), "0.6");
    await user.click(screen.getByTestId("dispute-settlement-propose"));

    expect(writeContractMock).toHaveBeenCalledTimes(1);
    expect(writeContractMock.mock.calls[0][0]).toMatchObject({
      address: escrowAddress,
      functionName: "proposeDisputeSettlement",
      args: [milestoneId, 400_000n, 600_000n],
    });
  });

  it("blocks proposing and surfaces a split error when the amounts do not sum to the milestone amount", async () => {
    const user = userEvent.setup();
    accountState.address = sellerAddress;
    accountState.isConnected = true;
    seedActiveDispute({ amount: 1_000_000n });

    renderPanel();

    await user.type(screen.getByTestId("dispute-settlement-buyer-input"), "0.4");
    await user.type(screen.getByTestId("dispute-settlement-seller-input"), "0.7");

    expect(screen.getByTestId("dispute-settlement-split-error").textContent).toContain(
      "sum exactly to 1 USDC"
    );
    expect(
      (screen.getByTestId("dispute-settlement-propose") as HTMLButtonElement).disabled
    ).toBe(true);

    await user.click(screen.getByTestId("dispute-settlement-propose"));
    expect(writeContractMock).not.toHaveBeenCalled();
  });

  it("shows the pending proposal with an accept button for the counterparty and fires acceptDisputeSettlement", async () => {
    const user = userEvent.setup();
    accountState.address = sellerAddress;
    accountState.isConnected = true;
    seedActiveDispute({
      proposal: [buyerAddress, 250_000n, 750_000n],
    });

    renderPanel();

    const proposalBlock = screen.getByTestId("dispute-settlement-proposal");
    expect(proposalBlock.textContent).toContain(buyerAddress);
    expect(proposalBlock.textContent).toContain("Buyer 0.25 USDC / Seller 0.75 USDC");
    expect(screen.queryByTestId("dispute-settlement-waiting")).toBeNull();

    await user.click(screen.getByTestId("dispute-settlement-accept"));

    expect(writeContractMock).toHaveBeenCalledTimes(1);
    expect(writeContractMock.mock.calls[0][0]).toMatchObject({
      address: escrowAddress,
      functionName: "acceptDisputeSettlement",
      args: [milestoneId],
    });
  });

  it("shows a waiting state without an accept button when the connected wallet is the proposer", () => {
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute({
      proposal: [buyerAddress, 250_000n, 750_000n],
    });

    renderPanel();

    expect(screen.getByTestId("dispute-settlement-waiting").textContent).toContain(
      "Waiting for the counterparty"
    );
    expect(screen.queryByTestId("dispute-settlement-accept")).toBeNull();
    // Re-proposing remains possible: the propose form stays rendered.
    expect(screen.getByTestId("dispute-settlement-propose").textContent).toContain("Re-propose");
  });

  it("hides the timeout-resolve button before the deadline and shows fallback, deadline, and remaining time", () => {
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute({ disputedSecondsAgo: 1_000, timeoutSeconds: SIXTY_DAYS, fallback: 0 });

    renderPanel();

    expect(screen.queryByTestId("dispute-settlement-timeout-resolve")).toBeNull();
    expect(screen.getByTestId("dispute-settlement-timeout-fallback").textContent).toContain(
      "Refund buyer"
    );
    expect(screen.getByTestId("dispute-settlement-timeout-deadline")).toBeTruthy();
    expect(screen.getByTestId("dispute-settlement-timeout-remaining").textContent).toContain(
      "unlocks in 59d"
    );
  });

  it("offers timeout resolution after the deadline and fires resolveDisputeByTimeout", async () => {
    const user = userEvent.setup();
    accountState.address = sellerAddress;
    accountState.isConnected = true;
    seedActiveDispute({
      disputedSecondsAgo: SIXTY_DAYS + 100,
      timeoutSeconds: SIXTY_DAYS,
      fallback: 2,
    });

    renderPanel();

    expect(screen.queryByTestId("dispute-settlement-timeout-remaining")).toBeNull();
    expect(screen.getByTestId("dispute-settlement-timeout-fallback").textContent).toContain(
      "50/50 split"
    );

    await user.click(screen.getByTestId("dispute-settlement-timeout-resolve"));

    expect(writeContractMock).toHaveBeenCalledTimes(1);
    expect(writeContractMock.mock.calls[0][0]).toMatchObject({
      address: escrowAddress,
      functionName: "resolveDisputeByTimeout",
      args: [milestoneId],
    });
  });

  it("keeps the disconnected state read-only with connect guidance", () => {
    seedActiveDispute();

    renderPanel();

    expect(screen.getByTestId("dispute-settlement-disconnected").textContent).toContain(
      "Connect the buyer or seller wallet"
    );
    expect(screen.queryByTestId("dispute-settlement-propose")).toBeNull();
    expect(screen.queryByTestId("dispute-settlement-accept")).toBeNull();
    expect(screen.queryByTestId("dispute-settlement-timeout-resolve")).toBeNull();
  });

  it("disables actions and surfaces switch-chain guidance on the wrong network", async () => {
    const user = userEvent.setup();
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    accountState.chainId = 1;
    seedActiveDispute({
      disputedSecondsAgo: SIXTY_DAYS + 100,
      proposal: [sellerAddress, 500_000n, 500_000n],
    });

    renderPanel();

    expect(screen.getByTestId("dispute-settlement-wrong-chain").textContent).toContain(
      "Switch to Base Sepolia"
    );
    expect(screen.getByTestId("switch-chain-button")).toBeTruthy();

    await user.type(screen.getByTestId("dispute-settlement-buyer-input"), "0.5");
    await user.type(screen.getByTestId("dispute-settlement-seller-input"), "0.5");

    expect(
      (screen.getByTestId("dispute-settlement-propose") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByTestId("dispute-settlement-accept") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByTestId("dispute-settlement-timeout-resolve") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("renders nothing for non-principal wallets, including the arbiter", () => {
    accountState.address = arbiterAddress;
    accountState.isConnected = true;
    seedActiveDispute();

    const { container } = renderPanel();

    expect(container.innerHTML).toBe("");
    expect(screen.queryByTestId("dispute-settlement-panel")).toBeNull();
  });

  it("renders nothing when the milestone is not disputed", () => {
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute();
    readState.getMilestone = { amount: 1_000_000n, status: 2 };

    const { container } = renderPanel();

    expect(container.innerHTML).toBe("");
  });

  it("disables actions while a transaction is pending and shows the pending callout with the tx hash", () => {
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute({ proposal: [sellerAddress, 500_000n, 500_000n] });
    writeState.hash = "0xabc" as `0x${string}`;
    writeState.isConfirming = true;

    renderPanel();

    expect(
      (screen.getByTestId("dispute-settlement-accept") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(screen.getByTestId("dispute-settlement-pending").textContent).toContain(
      "Settlement transaction submitted"
    );
    expect(screen.getByTestId("dispute-settlement-last-tx").textContent).toContain("0xabc");
  });

  it("refetches dispute reads and refreshes the route after confirmation", () => {
    accountState.address = buyerAddress;
    accountState.isConnected = true;
    seedActiveDispute();
    writeState.hash = "0xabc" as `0x${string}`;
    writeState.isConfirmed = true;

    renderPanel();

    // getMilestone + disputeSettlementProposal + disputedAt share the refetch mock.
    expect(refetchMock).toHaveBeenCalledTimes(3);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces write errors in a degraded callout", () => {
    accountState.address = sellerAddress;
    accountState.isConnected = true;
    seedActiveDispute();
    writeState.error = new Error("settlement failed");

    renderPanel();

    expect(screen.getByTestId("dispute-settlement-error").textContent).toContain(
      "settlement failed"
    );
  });
});
