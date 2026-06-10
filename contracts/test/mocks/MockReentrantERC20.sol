// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import { MilestoneEscrow } from "src/MilestoneEscrow.sol";

/// @dev Hostile token used to prove MilestoneEscrow resists a transfer-callback
/// re-entrancy. It behaves like a plain ERC-20 for funding (transferFrom), but on
/// the outbound payout `transfer` it re-enters `fundMilestone` on the escrow — a
/// re-entry that the status/sequence guards alone would NOT stop (the next
/// milestone is legitimately PendingFunding at that moment). Only the
/// ReentrancyGuard blocks it.
contract MockReentrantERC20 {
    string public name = "Mock Reentrant USDC";
    string public symbol = "mrUSDC";
    uint8 public decimals = 6;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    MilestoneEscrow public escrow;
    uint256 public reentryMilestoneId;
    bool public armed;

    function setReentry(MilestoneEscrow escrow_, uint256 milestoneId) external {
        escrow = escrow_;
        reentryMilestoneId = milestoneId;
    }

    function arm(bool value) external {
        armed = value;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;

        if (armed && address(escrow) != address(0)) {
            // Re-enter the escrow during the payout transfer.
            escrow.fundMilestone(reentryMilestoneId);
        }
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "insufficient allowance");
        require(balanceOf[from] >= amount, "insufficient balance");
        allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}
