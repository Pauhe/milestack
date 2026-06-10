"use client";

import { useAccount, useSwitchChain } from "wagmi";

import { configuredChain } from "@/lib/chains";

// Self-gating: renders the network-switch action only when a wallet is connected
// and on the wrong chain. Switches to the single configured chain (Base Sepolia),
// which is the only chain in the wagmi config — wallets that don't have it yet are
// prompted to add it by the connector.
export function SwitchChainButton() {
  const { isConnected, chainId } = useAccount();
  const { switchChain, isPending, error } = useSwitchChain();

  if (!isConnected || chainId === configuredChain.id) {
    return null;
  }

  return (
    <div className="stack-sm">
      <button
        className="button button--primary"
        disabled={isPending}
        onClick={() => switchChain({ chainId: configuredChain.id })}
        type="button"
        data-testid="switch-chain-button"
      >
        {isPending ? `Switching to ${configuredChain.name}…` : `Switch to ${configuredChain.name}`}
      </button>
      {error ? <p className="status-text">Network switch failed: {error.message}</p> : null}
    </div>
  );
}
