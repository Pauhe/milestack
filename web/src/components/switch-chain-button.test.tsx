// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SwitchChainButton } from "@/components/switch-chain-button";

const accountState = vi.hoisted(() => ({ isConnected: false, chainId: 84532 }));
const switchState = vi.hoisted(() => ({ isPending: false, error: null as Error | null }));
const switchChainMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/chains", () => ({
  configuredChain: { id: 84532, name: "Base Sepolia" },
}));

vi.mock("wagmi", () => ({
  useAccount: () => accountState,
  useSwitchChain: () => ({
    switchChain: switchChainMock,
    isPending: switchState.isPending,
    error: switchState.error,
  }),
}));

afterEach(() => {
  cleanup();
  switchChainMock.mockReset();
  accountState.isConnected = false;
  accountState.chainId = 84532;
  switchState.isPending = false;
  switchState.error = null;
});

describe("SwitchChainButton", () => {
  it("renders nothing when no wallet is connected", () => {
    accountState.isConnected = false;
    const { container } = render(<SwitchChainButton />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when already on the configured chain", () => {
    accountState.isConnected = true;
    accountState.chainId = 84532;
    const { container } = render(<SwitchChainButton />);
    expect(container.firstChild).toBeNull();
  });

  it("offers a switch and calls switchChain with the configured chain on the wrong network", () => {
    accountState.isConnected = true;
    accountState.chainId = 8453; // Base mainnet
    render(<SwitchChainButton />);

    const button = screen.getByTestId("switch-chain-button");
    expect(button.textContent).toContain("Switch to Base Sepolia");

    fireEvent.click(button);
    expect(switchChainMock).toHaveBeenCalledWith({ chainId: 84532 });
  });

  it("disables the button while a switch is pending", () => {
    accountState.isConnected = true;
    accountState.chainId = 8453;
    switchState.isPending = true;
    render(<SwitchChainButton />);

    const button = screen.getByTestId("switch-chain-button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("Switching to Base Sepolia");
  });
});
