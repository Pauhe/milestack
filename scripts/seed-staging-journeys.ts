#!/usr/bin/env node
// Staging (live testnet) port of rehearse-journeys.ts.
//
// Differences from the rehearsal script:
// - Uses the already-deployed factory and the real Circle USDC from the
//   environment manifest; never deploys contracts or touches the manifest.
// - Actor keys come from the staging env file (no anvil well-known keys).
// - The timeout journey uses a short on-chain review window and waits for
//   real block timestamps instead of evm_increaseTime.
// - Freshness assertions tolerate the known metadata-cache degradation
//   (the metadata enrichment pipeline is not built yet; every indexed escrow
//   reports "metadata verification degraded" while chain truth stays current).
//
// Run from backend/ so tsx + viem resolve:
//   cd backend && node --import tsx ../scripts/seed-staging-journeys.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  stringToHex,
} from "../backend/node_modules/viem/index.js";
import { privateKeyToAccount } from "../backend/node_modules/viem/accounts/index.js";
import { baseSepolia } from "../backend/node_modules/viem/chains/index.js";

import escrowFactoryArtifact from "../contracts/out/EscrowFactory.sol/EscrowFactory.json" with { type: "json" };
import milestoneEscrowArtifact from "../contracts/out/MilestoneEscrow.sol/MilestoneEscrow.json" with { type: "json" };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const environment = process.env.DEPLOY_ENVIRONMENT ?? "staging-base-sepolia";
const backendUrl = process.env.BACKEND_URL ?? "http://127.0.0.1:4200";
const rpcUrl = process.env.RPC_URL ?? "https://base-sepolia-rpc.publicnode.com";
const mode = process.env.STAGING_SEED_MODE ?? "all"; // bootstrap | execute | all

const manifestPath = path.resolve(rootDir, "deployments", environment, "manifest.json");
const seedPath = path.resolve(rootDir, "deployments", environment, "seeded-journeys.json");
const artifactPath = path.resolve(rootDir, "deployments", environment, "journey-verification.json");

// Seed escrows with the metadata hash of the frontend's default deal metadata so
// the demo deal verifies onchain instead of showing "mismatched". SR-15: must
// mirror the backend verifier and web producer exactly — canonical JSON
// (recursively sorted object keys, arrays in order), then keccak256(stringToHex(...)).
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}

const demoMetadataPath = path.resolve(rootDir, "web", "public", "demo", "deal-metadata.json");
const demoMetadataHash = keccak256(
  stringToHex(JSON.stringify(canonicalize(JSON.parse(fs.readFileSync(demoMetadataPath, "utf8")))))
);

const milestoneAmount = BigInt(process.env.STAGING_MILESTONE_AMOUNT ?? "1000000"); // 1 USDC
const defaultReviewWindowSeconds = Number(process.env.STAGING_REVIEW_WINDOW_SECONDS ?? 432_000);
const timeoutReviewWindowSeconds = Number(process.env.STAGING_TIMEOUT_REVIEW_WINDOW_SECONDS ?? 120);
const disputeBuyerShareBps = Number(process.env.STAGING_DISPUTE_BUYER_SHARE_BPS ?? 4_000);
const timeoutWaitMarginSeconds = Number(process.env.STAGING_TIMEOUT_WAIT_MARGIN_SECONDS ?? 15);
// SR-03: the contract floor (300s) keeps the dispute-timeout journey testable
// live; the platform default (60 days) is deliberately untestable here.
const disputeTimeoutSeconds = Number(process.env.STAGING_DISPUTE_TIMEOUT_SECONDS ?? 300);
const disputeTimeoutFallbackRefundBuyer = 0;

function requireEnvKey(name: string): `0x${string}` {
  const value = process.env[name];
  if (!value || !value.startsWith("0x")) {
    throw new Error(`${name} must be set (load via scripts/with-staging-env.sh)`);
  }
  return value as `0x${string}`;
}

const deployerPrivateKey = requireEnvKey("PRIVATE_KEY");
const buyerPrivateKey = requireEnvKey("BUYER_PRIVATE_KEY");
const sellerPrivateKey = requireEnvKey("SELLER_PRIVATE_KEY");
const arbiterPrivateKey = requireEnvKey("ARBITER_PRIVATE_KEY");

type SeedJourney = {
  escrowAddress: string;
  dealId: string;
  milestoneId: number;
  events: string[];
};

type SeedPayload = {
  version: number;
  environment: string;
  generatedAt: string;
  baseTimestamp: string;
  defaults: {
    reviewWindowSeconds: number;
    metadataVisibility: string;
  };
  participants: {
    buyer: string;
    seller: string;
    arbiter: string;
    token: string;
    feeRecipient?: string;
  };
  journeys: {
    happyPath: SeedJourney;
    timeoutPath: SeedJourney;
    disputePath: SeedJourney;
    consentPath: SeedJourney;
    disputeTimeoutPath: SeedJourney;
  };
};

type Freshness = {
  state: string;
  degraded: boolean;
  status?: string;
  lastError?: string | null;
};

const escrowFactoryAbi = escrowFactoryArtifact.abi;
const milestoneEscrowAbi = milestoneEscrowArtifact.abi;

const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
]);

const helperMilestoneAbi = parseAbi([
  // Must mirror the Milestone struct layout exactly — SR-01 added fundedAt.
  "function getMilestone(uint256 milestoneId) view returns (uint256 amount, uint8 status, uint32 reviewWindowSeconds, uint64 fundedAt, uint64 submittedAt, uint64 reviewDeadline, bytes32 evidenceHash, bytes32 disputeHash, uint256 buyerAward, uint256 sellerAward)",
  "function pendingWithdrawals(address recipient) view returns (uint256)",
  // SR-03: timestamp the active dispute was opened at; drives the timeout wait.
  "function disputedAt() view returns (uint64)",
]);

const publicClient = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });

function nowIso() {
  return new Date().toISOString();
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function normalizeAddress(value: string) {
  return value.toLowerCase();
}

function readJson<T>(filePath: string): T {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required file: ${path.relative(rootDir, filePath)}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function writeJson(filePath: string, value: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = (await response.json()) as T;
  if (!response.ok) {
    throw new Error(`GET ${url} failed with status ${response.status}`);
  }
  return body;
}

async function postJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(60_000) });
  const body = (await response.json()) as T;
  if (!response.ok) {
    throw new Error(`POST ${url} failed with status ${response.status}`);
  }
  return body;
}

async function triggerSyncWithRetry(maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await postJson(`${backendUrl}/sync`);
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }
      await sleep(attempt * 500);
    }
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventHashLabel(label: string): `0x${string}` {
  return keccak256(stringToHex(`${label}-${Date.now()}-${Math.random()}`));
}

// The metadata enrichment pipeline is not built yet, so non-fresh states are
// acceptable ONLY for the documented metadata-cache degradation.
function assertFreshnessContract(freshness: Freshness | null | undefined, scope: string) {
  assertCondition(freshness, `${scope}: missing freshness payload`);

  const state =
    typeof freshness.state === "string"
      ? freshness.state
      : typeof (freshness as Record<string, unknown>).freshness === "string"
        ? ((freshness as Record<string, unknown>).freshness as string)
        : null;

  assertCondition(typeof state === "string", `${scope}: freshness.state missing`);
  assertCondition(typeof freshness.degraded === "boolean", `${scope}: freshness.degraded missing`);

  if (state === "fresh") {
    assertCondition(freshness.degraded === false, `${scope}: fresh state cannot be degraded=true`);
    return;
  }

  assertCondition(freshness.degraded === true, `${scope}: non-fresh state must be degraded=true`);
  assertCondition(state === "stale", `${scope}: only metadata-stale degradation is acceptable on staging, got ${state}`);
  assertCondition(
    typeof freshness.lastError === "string" && freshness.lastError.includes("metadata verification degraded"),
    `${scope}: stale state must stem from metadata-cache degradation, got ${String(freshness.lastError)}`
  );
}

function assertTimelineContainsSubsequence(actual: string[], expected: string[], scope: string) {
  let cursor = 0;
  for (const eventName of actual) {
    if (eventName === expected[cursor]) {
      cursor += 1;
      if (cursor === expected.length) {
        return;
      }
    }
  }
  throw new Error(`${scope}: expected subsequence ${expected.join("->")} not found in ${actual.join("->")}`);
}

async function waitForTimelineEvents(escrowAddress: string, expected: string[], maxAttempts = 20): Promise<string[]> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetch(`${backendUrl}/escrows/${escrowAddress}/timeline`, {
      signal: AbortSignal.timeout(15_000),
    });

    if (response.status === 200) {
      const body = (await response.json()) as { items?: Array<Record<string, unknown>> };
      const items = Array.isArray(body.items) ? body.items : [];
      const types = items
        .map((item) => (typeof item.type === "string" ? item.type : ""))
        .filter((item): item is string => item.length > 0);

      try {
        assertTimelineContainsSubsequence(types, expected, `${escrowAddress}:timeline`);
        return types;
      } catch {
        // Not indexed yet.
      }
    }

    await triggerSyncWithRetry();
    await sleep(Math.min(attempt * 500, 5_000));
  }

  throw new Error(`Timeline for ${escrowAddress} did not include expected sequence after retries`);
}

const accounts = {
  deployer: privateKeyToAccount(deployerPrivateKey),
  buyer: privateKeyToAccount(buyerPrivateKey),
  seller: privateKeyToAccount(sellerPrivateKey),
  arbiter: privateKeyToAccount(arbiterPrivateKey),
};

async function sendTx(fromKey: `0x${string}`, to: `0x${string}`, data: `0x${string}`, gas: bigint) {
  const account = privateKeyToAccount(fromKey);
  const client = createWalletClient({ account, chain: baseSepolia, transport: http(rpcUrl) });
  const hash = await client.sendTransaction({ account, to, data, gas });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assertCondition(receipt.status === "success", `tx ${hash} to ${to} reverted`);
  return hash;
}

type Manifest = {
  contracts: { escrowFactory: { address: string } };
  config: { usdc: string; feeRecipient: string };
};

async function bootstrapStaging() {
  const manifest = readJson<Manifest>(manifestPath);
  const factoryAddress = manifest.contracts.escrowFactory.address as `0x${string}`;
  const usdcAddress = manifest.config.usdc as `0x${string}`;

  const buyerUsdc = (await publicClient.readContract({
    address: usdcAddress,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [accounts.buyer.address],
  })) as bigint;
  assertCondition(
    buyerUsdc >= milestoneAmount * 5n,
    `buyer ${accounts.buyer.address} needs >= ${milestoneAmount * 5n} USDC units, has ${buyerUsdc}`
  );

  async function createFundedEscrow(
    name: "happy" | "timeout" | "dispute" | "consent" | "disputeTimeout",
    reviewWindow: number,
    disputeConfig?: { fallback: number; timeoutSeconds: number }
  ) {
    // SR-03: plain createEscrow applies platform dispute defaults
    // (RefundBuyer, 60 days); createEscrowWithDisputeConfig opts a deal into
    // explicit per-deal dispute economics.
    const createData = disputeConfig
      ? encodeFunctionData({
          abi: escrowFactoryAbi,
          functionName: "createEscrowWithDisputeConfig",
          args: [
            accounts.buyer.address,
            accounts.seller.address,
            accounts.arbiter.address,
            demoMetadataHash,
            [{ amount: milestoneAmount, reviewWindowSeconds: reviewWindow }],
            disputeConfig.fallback,
            disputeConfig.timeoutSeconds,
          ],
        })
      : encodeFunctionData({
          abi: escrowFactoryAbi,
          functionName: "createEscrow",
          args: [
            accounts.buyer.address,
            accounts.seller.address,
            accounts.arbiter.address,
            demoMetadataHash,
            [{ amount: milestoneAmount, reviewWindowSeconds: reviewWindow }],
          ],
        });

    const createHash = await sendTx(deployerPrivateKey, factoryAddress, createData, 5_000_000n);
    const createReceipt = await publicClient.getTransactionReceipt({ hash: createHash });

    const createdLog = createReceipt.logs.find((log) => normalizeAddress(log.address) === normalizeAddress(factoryAddress));
    assertCondition(createdLog, `${name} escrow creation log missing`);

    const decoded = decodeEventLog({
      abi: escrowFactoryAbi,
      data: createdLog.data,
      topics: [...createdLog.topics] as [signature: `0x${string}`, ...args: `0x${string}`[]],
    });
    assertCondition(decoded.eventName === "EscrowCreated", `${name} escrow creation event mismatch`);
    const escrowAddress = (decoded.args as { escrow: string }).escrow as `0x${string}`;

    await sendTx(
      buyerPrivateKey,
      usdcAddress,
      encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [escrowAddress, milestoneAmount] }),
      120_000n
    );

    await sendTx(
      buyerPrivateKey,
      escrowAddress,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "fundMilestone", args: [0n] }),
      500_000n
    );

    console.log(`[seed-staging] created+funded ${name} escrow=${escrowAddress} reviewWindow=${reviewWindow}s`);
    return escrowAddress;
  }

  const happyEscrow = await createFundedEscrow("happy", defaultReviewWindowSeconds);
  const timeoutEscrow = await createFundedEscrow("timeout", timeoutReviewWindowSeconds);
  const disputeEscrow = await createFundedEscrow("dispute", defaultReviewWindowSeconds);
  const consentEscrow = await createFundedEscrow("consent", defaultReviewWindowSeconds);
  const disputeTimeoutEscrow = await createFundedEscrow("disputeTimeout", defaultReviewWindowSeconds, {
    fallback: disputeTimeoutFallbackRefundBuyer,
    timeoutSeconds: disputeTimeoutSeconds,
  });

  const seed: SeedPayload = {
    version: 2,
    environment,
    generatedAt: nowIso(),
    baseTimestamp: nowIso(),
    defaults: {
      reviewWindowSeconds: defaultReviewWindowSeconds,
      metadataVisibility: "public",
    },
    participants: {
      buyer: normalizeAddress(accounts.buyer.address),
      seller: normalizeAddress(accounts.seller.address),
      arbiter: normalizeAddress(accounts.arbiter.address),
      token: normalizeAddress(usdcAddress),
      feeRecipient: normalizeAddress(manifest.config.feeRecipient),
    },
    journeys: {
      happyPath: {
        escrowAddress: happyEscrow,
        dealId: "staging-happy-001",
        milestoneId: 0,
        events: ["EscrowCreated", "MilestoneFunded", "MilestoneSubmitted", "MilestoneClaimed", "MilestoneApproved"],
      },
      timeoutPath: {
        escrowAddress: timeoutEscrow,
        dealId: "staging-timeout-001",
        milestoneId: 0,
        events: ["EscrowCreated", "MilestoneFunded", "MilestoneSubmitted", "MilestoneClaimed"],
      },
      disputePath: {
        escrowAddress: disputeEscrow,
        dealId: "staging-dispute-001",
        milestoneId: 0,
        events: ["EscrowCreated", "MilestoneFunded", "MilestoneSubmitted", "MilestoneDisputed", "DisputeResolved"],
      },
      consentPath: {
        escrowAddress: consentEscrow,
        dealId: "staging-consent-001",
        milestoneId: 0,
        events: [
          "EscrowCreated",
          "MilestoneFunded",
          "MilestoneSubmitted",
          "MilestoneDisputed",
          "DisputeSettlementProposed",
          "DisputeConsentSettled",
          "DisputeResolved",
        ],
      },
      disputeTimeoutPath: {
        escrowAddress: disputeTimeoutEscrow,
        dealId: "staging-dispute-timeout-001",
        milestoneId: 0,
        events: [
          "EscrowCreated",
          "MilestoneFunded",
          "MilestoneSubmitted",
          "MilestoneDisputed",
          "DisputeTimeoutResolved",
          "DisputeResolved",
        ],
      },
    },
  };

  writeJson(seedPath, seed);
  console.log(`[seed-staging] seed=${path.relative(rootDir, seedPath)}`);
  return seed;
}

async function verifyJourney(label: string, journey: SeedJourney, expectedMilestoneStatus: number) {
  await waitForTimelineEvents(journey.escrowAddress, journey.events);

  const [health, escrow, milestones, timeline] = await Promise.all([
    getJson<Record<string, unknown>>(`${backendUrl}/health`),
    getJson<Record<string, unknown>>(`${backendUrl}/escrows/${journey.escrowAddress}`),
    getJson<Record<string, unknown>>(`${backendUrl}/escrows/${journey.escrowAddress}/milestones`),
    getJson<Record<string, unknown>>(`${backendUrl}/escrows/${journey.escrowAddress}/timeline`),
  ]);

  assertFreshnessContract((health.sync ?? null) as Freshness | null, `${label} /health.sync`);
  assertFreshnessContract(escrow.freshness as Freshness, `${label} /escrow freshness`);
  assertFreshnessContract(milestones.freshness as Freshness, `${label} /milestones freshness`);
  assertFreshnessContract(timeline.freshness as Freshness, `${label} /timeline freshness`);

  const milestoneItems = (milestones.items ?? []) as Array<Record<string, unknown>>;
  const milestone = milestoneItems.find((item) => Number(item.milestone_id) === journey.milestoneId);
  assertCondition(milestone, `${label}: milestone ${journey.milestoneId} missing from backend`);
  assertCondition(
    Number(milestone.status) === expectedMilestoneStatus,
    `${label}: milestone status mismatch expected=${expectedMilestoneStatus} actual=${String(milestone.status)}`
  );

  const timelineItems = (timeline.items ?? []) as Array<Record<string, unknown>>;
  const claimed = timelineItems.find((item) => item.type === "MilestoneClaimed");
  const claimAttribution =
    claimed && typeof claimed.truth === "object" && claimed.truth !== null
      ? (((claimed.truth as Record<string, unknown>).payoutAttribution as string | undefined) ?? null)
      : null;

  const escrowTruth = (escrow.truth ?? {}) as Record<string, unknown>;
  const activeDispute = (escrowTruth.activeDispute ?? {}) as Record<string, unknown>;

  console.log(`[seed-staging] verify=${label} milestoneStatus=${String(milestone.status)} claimAttribution=${String(claimAttribution)}`);
  return { claimAttribution, activeDisputeState: (activeDispute.state as string | undefined) ?? null };
}

// Resume support: when a prior seeding run settled a journey on-chain but
// aborted before writing the artifact, recover the real tx hash of an already
// emitted event instead of re-sending (which would revert).
async function requireEventTxHash(escrow: `0x${string}`, eventName: string): Promise<`0x${string}`> {
  const manifest = readJson<Manifest & { deployedAt?: { blockNumber?: number } }>(manifestPath);
  const fromBlock = BigInt(manifest.deployedAt?.blockNumber ?? 0);
  const logs = await publicClient.getLogs({ address: escrow, fromBlock });
  for (const log of logs) {
    try {
      const decoded = decodeEventLog({
        abi: milestoneEscrowAbi,
        data: log.data,
        topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
      });
      if (decoded.eventName === eventName && log.transactionHash) {
        return log.transactionHash;
      }
    } catch {
      // Non-escrow or unknown event in the range; skip.
    }
  }
  throw new Error(`resume: no ${eventName} event found on ${escrow}`);
}

async function milestoneStatus(escrow: `0x${string}`): Promise<number> {
  const milestone = await publicClient.readContract({
    address: escrow,
    abi: helperMilestoneAbi,
    functionName: "getMilestone",
    args: [0n],
  });
  return Number(milestone[1]);
}

async function executeJourneys(seed: SeedPayload) {
  // Happy path: submit -> approve (skipped when a prior aborted run already
  // settled it; the artifact then carries the recovered on-chain tx hashes).
  const happyEscrow = seed.journeys.happyPath.escrowAddress as `0x${string}`;
  let happySubmitTx: `0x${string}`;
  let happyApproveTx: `0x${string}`;
  if ((await milestoneStatus(happyEscrow)) === 7) {
    console.log(`[seed-staging] happy already settled on-chain; resuming with recovered tx evidence`);
    happySubmitTx = await requireEventTxHash(happyEscrow, "MilestoneSubmitted");
    happyApproveTx = await requireEventTxHash(happyEscrow, "MilestoneApproved");
  } else {
    happySubmitTx = await sendTx(
      sellerPrivateKey,
      happyEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "submitMilestone", args: [0n, eventHashLabel("staging-happy-evidence")] }),
      500_000n
    );
    await triggerSyncWithRetry();

    happyApproveTx = await sendTx(
      buyerPrivateKey,
      happyEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "approveMilestone", args: [0n] }),
      500_000n
    );
  }
  await triggerSyncWithRetry();

  const happy = await verifyJourney("happy", seed.journeys.happyPath, 7);
  assertCondition(happy.claimAttribution === "buyer_approved", "happy: expected payoutAttribution=buyer_approved");

  // Timeout path: submit -> wait for the real review window to expire -> claim.
  const timeoutEscrow = seed.journeys.timeoutPath.escrowAddress as `0x${string}`;
  const timeoutSubmitTx = await sendTx(
    sellerPrivateKey,
    timeoutEscrow,
    encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "submitMilestone", args: [0n, eventHashLabel("staging-timeout-evidence")] }),
    500_000n
  );
  await triggerSyncWithRetry();

  const timeoutMilestone = await publicClient.readContract({
    address: timeoutEscrow,
    abi: helperMilestoneAbi,
    functionName: "getMilestone",
    args: [0n],
  });
  const reviewDeadline = timeoutMilestone[5] as bigint;
  console.log(`[seed-staging] timeout reviewDeadline=${reviewDeadline} waiting for expiry on-chain`);

  const waitDeadlineMs = Date.now() + (Number(reviewDeadline - BigInt(Math.floor(Date.now() / 1000))) + timeoutWaitMarginSeconds + 120) * 1000;
  for (;;) {
    const block = await publicClient.getBlock();
    if (block.timestamp > reviewDeadline + BigInt(timeoutWaitMarginSeconds)) {
      break;
    }
    assertCondition(Date.now() < waitDeadlineMs, "timeout journey: review window did not expire within wait budget");
    await sleep(10_000);
  }

  const timeoutClaimTx = await sendTx(
    sellerPrivateKey,
    timeoutEscrow,
    encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "claimAfterReviewWindow", args: [0n] }),
    500_000n
  );
  await triggerSyncWithRetry();

  const timeout = await verifyJourney("timeout", seed.journeys.timeoutPath, 7);
  assertCondition(
    timeout.claimAttribution === "seller_timeout_or_unresolved",
    "timeout: expected payoutAttribution=seller_timeout_or_unresolved"
  );

  // Dispute path: submit -> open dispute -> arbiter resolves with a split.
  const disputeEscrow = seed.journeys.disputePath.escrowAddress as `0x${string}`;
  const disputeSubmitTx = await sendTx(
    sellerPrivateKey,
    disputeEscrow,
    encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "submitMilestone", args: [0n, eventHashLabel("staging-dispute-evidence")] }),
    500_000n
  );
  await triggerSyncWithRetry();

  const disputeOpenTx = await sendTx(
    buyerPrivateKey,
    disputeEscrow,
    encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "openDispute", args: [0n, eventHashLabel("staging-dispute-hash")] }),
    500_000n
  );
  await triggerSyncWithRetry();

  const disputeMilestone = await publicClient.readContract({
    address: disputeEscrow,
    abi: helperMilestoneAbi,
    functionName: "getMilestone",
    args: [0n],
  });
  const amount = disputeMilestone[0] as bigint;
  const buyerAward = (amount * BigInt(disputeBuyerShareBps)) / 10_000n;
  const sellerAward = amount - buyerAward;

  const disputeResolveTx = await sendTx(
    arbiterPrivateKey,
    disputeEscrow,
    encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "resolveDispute", args: [0n, buyerAward, sellerAward] }),
    500_000n
  );
  await triggerSyncWithRetry();

  const dispute = await verifyJourney("dispute", seed.journeys.disputePath, sellerAward > 0n ? 7 : 8);
  assertCondition(dispute.activeDisputeState === "none", "dispute: activeDispute.state should be none after resolution");

  // SR-03 consent path: submit -> open dispute -> seller proposes a 50/50
  // split -> buyer accepts. Settles through the shared settlement path
  // (DisputeConsentSettled + DisputeResolved), no MilestoneClaimed ever fires.
  const consentEscrow = seed.journeys.consentPath.escrowAddress as `0x${string}`;
  let consentSubmitTx: `0x${string}`;
  let consentOpenTx: `0x${string}`;
  let consentProposeTx: `0x${string}`;
  let consentAcceptTx: `0x${string}`;
  if ((await milestoneStatus(consentEscrow)) === 7) {
    console.log(`[seed-staging] consent already settled on-chain; resuming with recovered tx evidence`);
    consentSubmitTx = await requireEventTxHash(consentEscrow, "MilestoneSubmitted");
    consentOpenTx = await requireEventTxHash(consentEscrow, "MilestoneDisputed");
    consentProposeTx = await requireEventTxHash(consentEscrow, "DisputeSettlementProposed");
    consentAcceptTx = await requireEventTxHash(consentEscrow, "DisputeConsentSettled");
  } else {
    consentSubmitTx = await sendTx(
      sellerPrivateKey,
      consentEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "submitMilestone", args: [0n, eventHashLabel("staging-consent-evidence")] }),
      500_000n
    );
    await triggerSyncWithRetry();

    consentOpenTx = await sendTx(
      buyerPrivateKey,
      consentEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "openDispute", args: [0n, eventHashLabel("staging-consent-dispute-hash")] }),
      500_000n
    );
    await triggerSyncWithRetry();

    const consentMilestone = await publicClient.readContract({
      address: consentEscrow,
      abi: helperMilestoneAbi,
      functionName: "getMilestone",
      args: [0n],
    });
    const consentAmount = consentMilestone[0] as bigint;
    const consentBuyerAward = consentAmount / 2n;
    const consentSellerAward = consentAmount - consentBuyerAward;

    consentProposeTx = await sendTx(
      sellerPrivateKey,
      consentEscrow,
      encodeFunctionData({
        abi: milestoneEscrowAbi,
        functionName: "proposeDisputeSettlement",
        args: [0n, consentBuyerAward, consentSellerAward],
      }),
      500_000n
    );
    await triggerSyncWithRetry();

    consentAcceptTx = await sendTx(
      buyerPrivateKey,
      consentEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "acceptDisputeSettlement", args: [0n] }),
      500_000n
    );
  }
  await triggerSyncWithRetry();

  // sellerAward > 0 on a 50/50 split -> terminal status 7 (PaidOut).
  const consent = await verifyJourney("consent", seed.journeys.consentPath, 7);
  assertCondition(
    consent.claimAttribution === null,
    "consent: settlement emits no MilestoneClaimed, claimAttribution must be null"
  );
  assertCondition(consent.activeDisputeState === "none", "consent: activeDispute.state should be none after settlement");

  // SR-03 dispute-timeout path: submit -> open dispute -> wait until a chain
  // block timestamp strictly exceeds disputedAt + disputeTimeoutSeconds ->
  // buyer forces the configured RefundBuyer fallback.
  const disputeTimeoutEscrow = seed.journeys.disputeTimeoutPath.escrowAddress as `0x${string}`;
  let disputeTimeoutSubmitTx: `0x${string}`;
  let disputeTimeoutOpenTx: `0x${string}`;
  let disputeTimeoutResolveTx: `0x${string}`;
  if ((await milestoneStatus(disputeTimeoutEscrow)) === 8) {
    console.log(`[seed-staging] disputeTimeout already settled on-chain; resuming with recovered tx evidence`);
    disputeTimeoutSubmitTx = await requireEventTxHash(disputeTimeoutEscrow, "MilestoneSubmitted");
    disputeTimeoutOpenTx = await requireEventTxHash(disputeTimeoutEscrow, "MilestoneDisputed");
    disputeTimeoutResolveTx = await requireEventTxHash(disputeTimeoutEscrow, "DisputeTimeoutResolved");
  } else {
    disputeTimeoutSubmitTx = await sendTx(
      sellerPrivateKey,
      disputeTimeoutEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "submitMilestone", args: [0n, eventHashLabel("staging-dispute-timeout-evidence")] }),
      500_000n
    );
    await triggerSyncWithRetry();

    disputeTimeoutOpenTx = await sendTx(
      buyerPrivateKey,
      disputeTimeoutEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "openDispute", args: [0n, eventHashLabel("staging-dispute-timeout-hash")] }),
      500_000n
    );
    await triggerSyncWithRetry();

    const disputedAt = (await publicClient.readContract({
      address: disputeTimeoutEscrow,
      abi: helperMilestoneAbi,
      functionName: "disputedAt",
    })) as bigint;
    const disputeDeadline = disputedAt + BigInt(disputeTimeoutSeconds);
    console.log(`[seed-staging] disputeTimeout disputedAt=${disputedAt} deadline=${disputeDeadline} waiting for expiry on-chain`);

    const disputeWaitDeadlineMs =
      Date.now() + (Number(disputeDeadline - BigInt(Math.floor(Date.now() / 1000))) + timeoutWaitMarginSeconds + 120) * 1000;
    for (;;) {
      const block = await publicClient.getBlock();
      if (block.timestamp > disputeDeadline + BigInt(timeoutWaitMarginSeconds)) {
        break;
      }
      assertCondition(Date.now() < disputeWaitDeadlineMs, "disputeTimeout journey: dispute timeout did not expire within wait budget");
      await sleep(10_000);
    }

    disputeTimeoutResolveTx = await sendTx(
      buyerPrivateKey,
      disputeTimeoutEscrow,
      encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "resolveDisputeByTimeout", args: [0n] }),
      500_000n
    );
  }
  await triggerSyncWithRetry();

  // RefundBuyer fallback refunds the full amount -> terminal status 8 (Refunded).
  const disputeTimeout = await verifyJourney("disputeTimeout", seed.journeys.disputeTimeoutPath, 8);
  assertCondition(
    disputeTimeout.claimAttribution === null,
    "disputeTimeout: settlement emits no MilestoneClaimed, claimAttribution must be null"
  );
  assertCondition(
    disputeTimeout.activeDisputeState === "none",
    "disputeTimeout: activeDispute.state should be none after timeout resolution"
  );

  // SR-02 pull payments: settlements only credit pendingWithdrawals on each
  // escrow; prove the end-to-end claim flow by withdrawing every non-zero
  // credit for the actors we control. The fee recipient's credits stay pending
  // (its key is not a staging actor) — unclaimed credits are a valid state.
  for (const journey of [
    seed.journeys.happyPath,
    seed.journeys.timeoutPath,
    seed.journeys.disputePath,
    seed.journeys.consentPath,
    seed.journeys.disputeTimeoutPath,
  ]) {
    const escrow = journey.escrowAddress as `0x${string}`;
    for (const [label, key] of [
      ["seller", sellerPrivateKey],
      ["buyer", buyerPrivateKey],
    ] as const) {
      const recipient = privateKeyToAccount(key).address;
      const credit = (await publicClient.readContract({
        address: escrow,
        abi: helperMilestoneAbi,
        functionName: "pendingWithdrawals",
        args: [recipient],
      })) as bigint;
      if (credit === 0n) {
        continue;
      }

      await sendTx(key, escrow, encodeFunctionData({ abi: milestoneEscrowAbi, functionName: "withdraw", args: [] }), 300_000n);

      // The receipt proves the withdraw landed, but reads can be served by a
      // lagging node behind the load-balanced RPC — poll instead of one-shot.
      let remaining = credit;
      const readDeadlineMs = Date.now() + 60_000;
      for (;;) {
        remaining = (await publicClient.readContract({
          address: escrow,
          abi: helperMilestoneAbi,
          functionName: "pendingWithdrawals",
          args: [recipient],
        })) as bigint;
        if (remaining === 0n || Date.now() >= readDeadlineMs) {
          break;
        }
        await sleep(3_000);
      }
      assertCondition(remaining === 0n, `${label} withdraw on ${escrow} should clear the pending credit`);
      console.log(`[seed-staging] withdraw actor=${label} escrow=${escrow} amount=${credit}`);
    }
  }
  await triggerSyncWithRetry();

  return {
    happyPath: {
      escrowAddress: seed.journeys.happyPath.escrowAddress,
      submitTxHash: happySubmitTx,
      approveTxHash: happyApproveTx,
    },
    timeoutPath: {
      escrowAddress: seed.journeys.timeoutPath.escrowAddress,
      submitTxHash: timeoutSubmitTx,
      claimTxHash: timeoutClaimTx,
    },
    disputePath: {
      escrowAddress: seed.journeys.disputePath.escrowAddress,
      submitTxHash: disputeSubmitTx,
      openDisputeTxHash: disputeOpenTx,
      resolveDisputeTxHash: disputeResolveTx,
      buyerAward: buyerAward.toString(),
      sellerAward: sellerAward.toString(),
    },
    consentPath: {
      escrowAddress: seed.journeys.consentPath.escrowAddress,
      submitTxHash: consentSubmitTx,
      openDisputeTxHash: consentOpenTx,
      proposeTxHash: consentProposeTx,
      acceptTxHash: consentAcceptTx,
    },
    disputeTimeoutPath: {
      escrowAddress: seed.journeys.disputeTimeoutPath.escrowAddress,
      submitTxHash: disputeTimeoutSubmitTx,
      openDisputeTxHash: disputeTimeoutOpenTx,
      timeoutResolveTxHash: disputeTimeoutResolveTx,
    },
  };
}

async function run() {
  const startedAt = nowIso();
  const phases: Array<Record<string, string>> = [];

  const markPhase = (phase: string, status: string, details: string) => {
    phases.push({ phase, status, details, at: nowIso() });
    console.log(`[seed-staging] phase=${phase} status=${status} details=${details}`);
  };

  try {
    const health = await getJson<Record<string, unknown>>(`${backendUrl}/health`);
    assertCondition(health.ok === true, "backend health returned ok=false");
    assertCondition(
      health.environment === environment,
      `backend environment ${String(health.environment)} != ${environment}`
    );

    let seed: SeedPayload;
    if (mode === "bootstrap" || mode === "all") {
      markPhase("bootstrap", "running", "create + fund escrows through the live factory");
      seed = await bootstrapStaging();
      markPhase("bootstrap", "complete", "seeded-journeys.json written");
    } else {
      seed = readJson<SeedPayload>(seedPath);
    }

    let executeOutput: Record<string, unknown> | null = null;
    if (mode === "execute" || mode === "all") {
      assertCondition(
        seed.journeys.consentPath && seed.journeys.disputeTimeoutPath,
        "seed file predates the SR-03 journeys (consentPath/disputeTimeoutPath); re-run with STAGING_SEED_MODE=bootstrap first"
      );
      markPhase("execute", "running", `backend=${backendUrl}`);
      executeOutput = await executeJourneys(seed);
      markPhase("execute", "complete", "all journeys verified through backend truth surfaces");
    }

    writeJson(artifactPath, {
      ok: true,
      environment,
      mode,
      rpcUrl,
      backendUrl,
      startedAt,
      completedAt: nowIso(),
      phases,
      execute: executeOutput,
    });
    console.log(`[seed-staging] artifact=${path.relative(rootDir, artifactPath)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    markPhase("fatal", "failed", message);
    writeJson(artifactPath, {
      ok: false,
      environment,
      mode,
      rpcUrl,
      backendUrl,
      startedAt,
      completedAt: nowIso(),
      phases,
      error: message,
    });
    throw error;
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
