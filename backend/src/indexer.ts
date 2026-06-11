import { type Address, decodeEventLog, zeroHash } from "viem";

import { escrowFactoryAbi } from "./abi/escrowFactoryAbi.js";
import { milestoneEscrowAbi } from "./abi/milestoneEscrowAbi.js";
import { publicClient as defaultPublicClient } from "./clients.js";
import { deploymentManifest } from "./config.js";
import { getSyncHealthState, patchSyncHealthState, withTransaction } from "./db.js";
import { recomputeUserRoleStats, recomputeUserRoleStatsFromReadModels } from "./reputation.js";
import { clearDerivedReadModels, getMetadataCache, insertEvent, listAllEvents, listKnownEscrows, listMetadataCache, upsertEscrow, upsertMetadataCache, upsertMilestone } from "./repository.js";
import { type MetadataCacheRow, type VerifiedMetadata, deriveMetadataTruth, loadAndVerifyMetadata } from "./metadata.js";

type DecodedLog = {
  chainId: number;
  escrowAddress: string;
  blockNumber: string;
  txHash: string;
  logIndex: string;
  eventName: string;
  payloadJson: string;
  summary: string;
};

type ParsedEventEnvelope = {
  blockNumber: bigint;
  txHash: string;
  logIndex: bigint;
  eventName: string;
  payload: Record<string, unknown>;
};

type RebuildMilestone = {
  escrowAddress: string;
  milestoneId: number;
  amount: bigint;
  status: number;
  reviewWindowSeconds: number;
  submittedAt: bigint;
  reviewDeadline: bigint;
  evidenceHash: string;
  disputeHash: string;
  buyerAward: bigint;
  sellerAward: bigint;
  metadataTitle: string | null;
  metadataDescription: string | null;
};

type RebuildEscrow = {
  address: string;
  buyerAddress: string;
  sellerAddress: string;
  arbiterAddress: string;
  tokenAddress: string;
  metadataHash: string;
  milestoneCount: number;
  dealStatus: number;
  currentMilestoneIndex: number;
  activeDisputeMilestoneId: string | null;
  totalFunded: bigint;
  totalReleasedToSeller: bigint;
  totalRefundedToBuyer: bigint;
  totalFeesCollected: bigint;
  createdAtBlock: string;
  updatedAtBlock: string;
  milestones: Map<number, RebuildMilestone>;
};

type SyncSummary = {
  escrowsIndexed: number;
  lastSyncedBlock: string;
  insertedEventCount: number;
  replayedEventCount: number;
};

const trackedEventNames = new Set([
  "EscrowCreated",
  "MilestoneFunded",
  "MilestoneSubmitted",
  "MilestoneApproved",
  "MilestoneClaimed",
  "MilestoneDisputed",
  "DisputeResolved",
  "DisputeSettlementProposed",
  "DisputeConsentSettled",
  "DisputeTimeoutResolved",
  "MilestoneCancelled",
  "MilestoneReclaimed",
  "PayoutCredited",
  "Withdrawn",
  "DealCompleted",
  "DealCancelled",
]);

type PublicClientLike = {
  chain: { id: number };
  getBlockNumber: () => Promise<bigint>;
  getLogs: (input: { address: Address | Address[]; fromBlock: bigint }) => Promise<
    Array<{
      address?: Address;
      data: `0x${string}`;
      topics: readonly `0x${string}`[];
      blockNumber?: bigint;
      transactionHash?: `0x${string}`;
      logIndex?: number;
    }>
  >;
};

let activePublicClient: PublicClientLike = defaultPublicClient;

export function setIndexerPublicClient(client: PublicClientLike) {
  activePublicClient = client;
}

export function resetIndexerPublicClient() {
  activePublicClient = defaultPublicClient;
}

export type IndexerMetadataLoader = (metadataUrl: string, expectedHash: string) => Promise<VerifiedMetadata>;

let activeMetadataLoader: IndexerMetadataLoader = loadAndVerifyMetadata;

export function setIndexerMetadataLoader(loader: IndexerMetadataLoader) {
  activeMetadataLoader = loader;
}

export function resetIndexerMetadataLoader() {
  activeMetadataLoader = loadAndVerifyMetadata;
}

// Populates metadata_cache for escrows discovered on chain so indexed deals do
// not degrade sync health to stale-by-design. A hash is (re)fetched when no
// cache row exists, or when the previous load failed outright (no payload) —
// that retry path lets transient fetch errors heal on a later sync. Verified
// rows and clean hash mismatches (payload present, error null) are stable.
async function populateMetadataCacheForEscrows(
  rebuildEscrows: Map<string, RebuildEscrow>,
  metadataCache: MetadataCacheRow[],
  updatedAtBlock: string
): Promise<boolean> {
  const metadataUrl = deploymentManifest.frontend?.defaultDealMetadataPath;
  if (!metadataUrl) {
    return false;
  }

  const cacheByHash = new Map(metadataCache.map((row) => [row.metadata_hash, row]));
  const pendingHashes = new Set<string>();

  for (const escrow of rebuildEscrows.values()) {
    const row = cacheByHash.get(escrow.metadataHash);
    if (!row || (row.verified === 0 && row.payload_json === null)) {
      pendingHashes.add(escrow.metadataHash);
    }
  }

  for (const metadataHash of pendingHashes) {
    const result = await activeMetadataLoader(metadataUrl, metadataHash);
    await upsertMetadataCache({
      metadataHash,
      metadataUrl: result.metadataUrl,
      verified: result.verified,
      payloadJson: result.payload ? JSON.stringify(result.payload) : null,
      error: result.error,
      updatedAtBlock,
    });
  }

  return pendingHashes.size > 0;
}

const milestoneTerminalStatus = {
  paidOut: 7,
  refunded: 8,
  cancelled: 9,
} as const;

const dealCompletedStatus = 2;
const dealCancelledStatus = 3;

export async function syncIndexer() {
  const syncBeforeRun = await getSyncHealthState();
  const nowIso = new Date().toISOString();

  let discoveredHead = syncBeforeRun.chainHeadSeen;

  try {
    discoveredHead = await activePublicClient.getBlockNumber();

    // Load-balanced public RPCs can briefly serve a lagging or freshly syncing
    // node. Persisting such a head would move the cursor backwards and strand
    // the indexer on an unbounded getLogs range. Treat it as a failed attempt.
    if (discoveredHead < syncBeforeRun.lastSuccessfulBlock) {
      throw new Error(
        `chain head ${discoveredHead} is behind last successful block ${syncBeforeRun.lastSuccessfulBlock}; refusing sync cursor regression`
      );
    }

    await patchSyncHealthState({
      lastAttemptedBlock: discoveredHead,
      lastAttemptedAt: nowIso,
      chainHeadSeen: discoveredHead,
      lagBlocks: clampLag(discoveredHead, syncBeforeRun.lastSuccessfulBlock),
      phase: "discover_logs",
      status: "syncing",
      lastError: null,
    });

    const discoveredLogs = await discoverLogs(syncBeforeRun.lastSuccessfulBlock);

    await patchSyncHealthState({ phase: "persist_events", status: "syncing" });
    const insertedEventCount = await persistEvents(discoveredLogs);

    await patchSyncHealthState({ phase: "rebuild_projections", status: "rebuilding" });
    const rebuildResult = await rebuildProjectionsFromEvents(discoveredHead, true);

    await patchSyncHealthState({ phase: "persist_outcome", status: "syncing" });
    await persistSuccessfulOutcome(discoveredHead, rebuildResult.degradedError);

    return {
      escrowsIndexed: (await listKnownEscrows(activePublicClient.chain.id)).length,
      lastSyncedBlock: discoveredHead.toString(),
      insertedEventCount,
      replayedEventCount: rebuildResult.replayedEventCount,
    } satisfies SyncSummary;
  } catch (error) {
    await patchSyncHealthState({
      chainHeadSeen: discoveredHead,
      lagBlocks: clampLag(discoveredHead, syncBeforeRun.lastSuccessfulBlock),
      status: "failed",
      lastError: sanitizeSyncError(error),
    });

    throw error;
  }
}

export async function rebuildIndexerFromPersistedEvents() {
  const syncBeforeRun = await getSyncHealthState();
  const nowIso = new Date().toISOString();

  await patchSyncHealthState({
    lastAttemptedBlock: syncBeforeRun.lastSuccessfulBlock,
    lastAttemptedAt: nowIso,
    chainHeadSeen: syncBeforeRun.chainHeadSeen,
    lagBlocks: clampLag(syncBeforeRun.chainHeadSeen, syncBeforeRun.lastSuccessfulBlock),
    phase: "rebuild_projections",
    status: "rebuilding",
    lastError: null,
  });

  try {
    const rebuildResult = await rebuildProjectionsFromEvents(syncBeforeRun.lastSuccessfulBlock);

    await patchSyncHealthState({ phase: "persist_outcome", status: "syncing" });
    await persistSuccessfulOutcome(syncBeforeRun.lastSuccessfulBlock, rebuildResult.degradedError);

    return {
      escrowsIndexed: (await listKnownEscrows(activePublicClient.chain.id)).length,
      lastSyncedBlock: syncBeforeRun.lastSuccessfulBlock.toString(),
      insertedEventCount: 0,
      replayedEventCount: rebuildResult.replayedEventCount,
    } satisfies SyncSummary;
  } catch (error) {
    await patchSyncHealthState({
      status: "failed",
      lastError: sanitizeSyncError(error),
      lagBlocks: clampLag(syncBeforeRun.chainHeadSeen, syncBeforeRun.lastSuccessfulBlock),
    });
    throw error;
  }
}

async function discoverLogs(fromBlockExclusive: bigint) {
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address as Address;
  const fromBlock = fromBlockExclusive > 0n ? fromBlockExclusive + 1n : 0n;

  const factoryLogs = await activePublicClient.getLogs({
    address: factoryAddress,
    fromBlock,
  });

  const discoveredEscrows = new Set<string>();

  const decodedFactoryLogs: DecodedLog[] = [];

  for (const log of factoryLogs) {
    const decoded = decodeEventLog({
      abi: escrowFactoryAbi,
      data: log.data,
      topics: [...log.topics] as [signature: `0x${string}`, ...args: `0x${string}`[]],
    });
    if (decoded.eventName !== "EscrowCreated") {
      continue;
    }

    const args = toPayloadRecord(decoded.args);
    const escrow = args.escrow;
    if (typeof escrow !== "string") {
      continue;
    }

    const escrowAddress = escrow.toLowerCase();
    discoveredEscrows.add(escrowAddress);

    decodedFactoryLogs.push({
      chainId: activePublicClient.chain.id,
      escrowAddress,
      blockNumber: String(log.blockNumber ?? 0n),
      txHash: log.transactionHash ?? zeroHash,
      logIndex: String(log.logIndex ?? 0),
      eventName: decoded.eventName,
      payloadJson: JSON.stringify(args),
      summary: summarizeTimelineEvent(decoded.eventName),
    });
  }

  const knownEscrows = [...new Set([...(await listKnownEscrows(activePublicClient.chain.id)), ...discoveredEscrows])];

  const decodedEscrowLogs: DecodedLog[] = [];

  if (knownEscrows.length > 0) {
    const escrowAddressSet = new Set(knownEscrows);

    // Public RPC providers cap the eth_getLogs address-array size, so a single
    // call over every known escrow stops working as deployments accumulate.
    // Chunk the address list and merge the results (idempotent persistence
    // makes any overlap harmless).
    const chunkSize = Math.max(1, Number(process.env.GETLOGS_ADDRESS_CHUNK_SIZE ?? 5));
    const escrowLogs: Awaited<ReturnType<typeof activePublicClient.getLogs>> = [];
    for (let i = 0; i < knownEscrows.length; i += chunkSize) {
      const chunk = knownEscrows.slice(i, i + chunkSize) as Address[];
      escrowLogs.push(
        ...(await activePublicClient.getLogs({
          address: chunk,
          fromBlock,
        }))
      );
    }

    for (const log of escrowLogs) {
      const resolvedEscrowAddress = log.address?.toLowerCase();
      if (!resolvedEscrowAddress || !escrowAddressSet.has(resolvedEscrowAddress)) {
        continue;
      }

      const decoded = decodeEventLog({
        abi: milestoneEscrowAbi,
        data: log.data,
        topics: [...log.topics] as [signature: `0x${string}`, ...args: `0x${string}`[]],
      });
      const eventName = decoded.eventName;
      if (!eventName || !trackedEventNames.has(eventName)) {
        continue;
      }

      decodedEscrowLogs.push({
        chainId: activePublicClient.chain.id,
        escrowAddress: resolvedEscrowAddress,
        blockNumber: String(log.blockNumber ?? 0n),
        txHash: log.transactionHash ?? zeroHash,
        logIndex: String(log.logIndex ?? 0),
        eventName,
        payloadJson: JSON.stringify(toPayloadRecord(decoded.args)),
        summary: summarizeTimelineEvent(eventName),
      });
    }
  }

  return [...decodedFactoryLogs, ...decodedEscrowLogs];
}

async function persistEvents(logs: DecodedLog[]) {
  await withTransaction(async () => {
    for (const entry of logs) {
      await insertEvent({
        chainId: entry.chainId,
        escrowAddress: entry.escrowAddress,
        blockNumber: entry.blockNumber,
        txHash: entry.txHash,
        logIndex: entry.logIndex,
        eventName: entry.eventName,
        summary: entry.summary,
        payloadJson: entry.payloadJson,
      });
    }
  });

  return logs.length;
}

async function rebuildProjectionsFromEvents(
  updatedAtBlock: bigint,
  populateMetadata = false
): Promise<{ replayedEventCount: number; degradedError: string | null }> {
  await clearDerivedReadModels();

  const eventRows = await listAllEvents(activePublicClient.chain.id);
  const rebuildEscrows = new Map<string, RebuildEscrow>();
  let metadataCache = await listMetadataCache();

  for (const row of eventRows) {
    const envelope = parseEventEnvelope(row);

    if (envelope.eventName === "EscrowCreated") {
      applyEscrowCreatedEvent(rebuildEscrows, envelope);
      continue;
    }

    const escrow = rebuildEscrows.get(`${row.chain_id}:${row.escrow_address.toLowerCase()}`);
    if (!escrow) {
      continue;
    }

    applyEscrowLifecycleEvent(escrow, envelope);
  }

  // Restart replay (rebuildIndexerFromPersistedEvents) stays a pure projection
  // rebuild without external IO; only live syncs fetch metadata.
  if (populateMetadata && (await populateMetadataCacheForEscrows(rebuildEscrows, metadataCache, updatedAtBlock.toString()))) {
    metadataCache = await listMetadataCache();
  }

  const metadataErrorByHash = new Map<string, string>();

  for (const escrow of rebuildEscrows.values()) {
    const metadataPayload = await readMetadataPayload(escrow.metadataHash, metadataCache);
    if (metadataPayload.error) {
      metadataErrorByHash.set(escrow.metadataHash, metadataPayload.error);
    }

    const milestones = [...escrow.milestones.values()].sort((a, b) => a.milestoneId - b.milestoneId);

    await upsertEscrow({
      chainId: activePublicClient.chain.id,
      address: escrow.address,
      buyerAddress: escrow.buyerAddress,
      sellerAddress: escrow.sellerAddress,
      arbiterAddress: escrow.arbiterAddress,
      tokenAddress: escrow.tokenAddress,
      metadataHash: escrow.metadataHash,
      milestoneCount: escrow.milestoneCount,
      dealStatus: escrow.dealStatus,
      currentMilestoneIndex: escrow.currentMilestoneIndex,
      activeDisputeMilestoneId: escrow.activeDisputeMilestoneId,
      totalFunded: escrow.totalFunded.toString(),
      totalReleasedToSeller: escrow.totalReleasedToSeller.toString(),
      totalRefundedToBuyer: escrow.totalRefundedToBuyer.toString(),
      totalFeesCollected: escrow.totalFeesCollected.toString(),
      createdAtBlock: escrow.createdAtBlock,
      updatedAtBlock: escrow.updatedAtBlock,
    });

    for (const milestone of milestones) {
      const metadataMilestone = Array.isArray(metadataPayload.payload?.milestones)
        ? metadataPayload.payload.milestones.find(
            (item) => typeof item === "object" && item !== null && "id" in item && (item as { id: unknown }).id === milestone.milestoneId
          )
        : null;

      await upsertMilestone({
        chainId: activePublicClient.chain.id,
        escrowAddress: escrow.address,
        milestoneId: milestone.milestoneId,
        amount: milestone.amount.toString(),
        status: milestone.status,
        reviewWindowSeconds: milestone.reviewWindowSeconds,
        submittedAt: milestone.submittedAt.toString(),
        reviewDeadline: milestone.reviewDeadline.toString(),
        evidenceHash: milestone.evidenceHash,
        disputeHash: milestone.disputeHash,
        buyerAward: milestone.buyerAward.toString(),
        sellerAward: milestone.sellerAward.toString(),
        metadataTitle: getMetadataField(metadataMilestone, "title"),
        metadataDescription: getMetadataField(metadataMilestone, "description"),
      });
    }
  }

  let degradedError: string | null = null;
  if (metadataErrorByHash.size > 0) {
    const message = [...metadataErrorByHash.entries()]
      .map(([hash, error]) => `${hash}: ${error}`)
      .join("; ");

    degradedError = `metadata verification degraded: ${message}`;

    await patchSyncHealthState({
      status: "stale",
      lastError: degradedError,
    });
  }

  await recomputeUserRoleStatsFromReadModels({
    escrows: [...rebuildEscrows.values()],
    milestones: [...rebuildEscrows.values()].flatMap((escrow) => [...escrow.milestones.values()]),
    updatedAtBlock: updatedAtBlock.toString(),
  });

  return {
    replayedEventCount: eventRows.length,
    degradedError,
  };
}

async function persistSuccessfulOutcome(latestBlock: bigint, degradedError: string | null) {
  // Defense in depth against lagging load-balanced RPC nodes: the sync cursor
  // never moves backwards, regardless of which code path produced the block.
  // A wiped database legitimately resets it to 0 and is unaffected by this floor.
  const previousCursor = (await getSyncHealthState()).lastSuccessfulBlock;
  const flooredBlock = latestBlock > previousCursor ? latestBlock : previousCursor;

  const nowIso = new Date().toISOString();
  await patchSyncHealthState({
    lastSuccessfulBlock: flooredBlock,
    lastSuccessfulAt: nowIso,
    chainHeadSeen: flooredBlock,
    lagBlocks: 0n,
    phase: "idle",
    status: degradedError ? "stale" : "healthy",
    lastError: degradedError,
  });

  // Keep existing SQL-based implementation in sync until all callers migrate.
  await recomputeUserRoleStats(flooredBlock.toString());
}

// Upper bound on milestones materialized per escrow. The factory does not cap
// milestone count on chain, so a buggy/crafted EscrowCreated event could carry a
// huge value; clamp the placeholder-creation loop so it cannot exhaust indexer
// memory. Real per-milestone state still arrives from escrow logs regardless.
const MAX_MILESTONES_PER_ESCROW = 256;

function applyEscrowCreatedEvent(rebuildEscrows: Map<string, RebuildEscrow>, event: ParsedEventEnvelope) {
  const address = asString(event.payload.escrow, "EscrowCreated.escrow").toLowerCase();
  const mapKey = `${activePublicClient.chain.id}:${address}`;
  const rawMilestoneCount = Number(asBigInt(event.payload.milestoneCount, "EscrowCreated.milestoneCount"));
  const milestoneCount = Math.min(Math.max(rawMilestoneCount, 0), MAX_MILESTONES_PER_ESCROW);

  const escrow: RebuildEscrow = {
    address,
    buyerAddress: asString(event.payload.buyer, "EscrowCreated.buyer").toLowerCase(),
    sellerAddress: asString(event.payload.seller, "EscrowCreated.seller").toLowerCase(),
    arbiterAddress: asString(event.payload.arbiter, "EscrowCreated.arbiter").toLowerCase(),
    tokenAddress: asString(event.payload.token, "EscrowCreated.token").toLowerCase(),
    metadataHash: asString(event.payload.metadataHash, "EscrowCreated.metadataHash"),
    milestoneCount,
    dealStatus: 1,
    currentMilestoneIndex: 0,
    activeDisputeMilestoneId: null,
    totalFunded: 0n,
    totalReleasedToSeller: 0n,
    totalRefundedToBuyer: 0n,
    totalFeesCollected: 0n,
    createdAtBlock: event.blockNumber.toString(),
    updatedAtBlock: event.blockNumber.toString(),
    milestones: new Map<number, RebuildMilestone>(),
  };

  for (let milestoneId = 0; milestoneId < milestoneCount; milestoneId += 1) {
    escrow.milestones.set(milestoneId, {
      escrowAddress: address,
      milestoneId,
      amount: 0n,
      status: 0,
      reviewWindowSeconds: 0,
      submittedAt: 0n,
      reviewDeadline: 0n,
      evidenceHash: zeroHash,
      disputeHash: zeroHash,
      buyerAward: 0n,
      sellerAward: 0n,
      metadataTitle: null,
      metadataDescription: null,
    });
  }

  rebuildEscrows.set(mapKey, escrow);
}

function applyEscrowLifecycleEvent(escrow: RebuildEscrow, event: ParsedEventEnvelope) {
  escrow.updatedAtBlock = event.blockNumber.toString();

  const milestoneId = event.payload.milestoneId !== undefined ? Number(asBigInt(event.payload.milestoneId, `${event.eventName}.milestoneId`)) : null;
  const milestone = milestoneId !== null ? ensureMilestone(escrow, milestoneId) : null;

  switch (event.eventName) {
    case "MilestoneFunded": {
      if (!milestone) {
        return;
      }

      milestone.amount = asBigInt(event.payload.amount, "MilestoneFunded.amount");
      milestone.status = 1;
      escrow.totalFunded += milestone.amount;
      break;
    }
    case "MilestoneSubmitted": {
      if (!milestone) {
        return;
      }

      milestone.status = 2;
      milestone.evidenceHash = asString(event.payload.evidenceHash, "MilestoneSubmitted.evidenceHash");
      milestone.submittedAt = asBigInt(event.payload.submittedAt, "MilestoneSubmitted.submittedAt");
      milestone.reviewDeadline = asBigInt(event.payload.reviewDeadline, "MilestoneSubmitted.reviewDeadline");
      break;
    }
    case "MilestoneApproved": {
      if (!milestone) {
        return;
      }

      if (milestone.status !== milestoneTerminalStatus.paidOut) {
        milestone.status = 3;
      }
      break;
    }
    case "MilestoneDisputed": {
      if (!milestone) {
        return;
      }

      milestone.status = 5;
      milestone.disputeHash = asString(event.payload.disputeHash, "MilestoneDisputed.disputeHash");
      escrow.activeDisputeMilestoneId = milestoneId?.toString() ?? null;

      // SR-03: openDispute parks the disputed milestone and advances
      // currentMilestoneIndex on chain so the rest of the deal keeps
      // progressing. Mirror that here — the disputed milestone is no longer
      // the current one (unless it is the last milestone, where there is
      // nothing left to advance to).
      advanceCurrentMilestonePast(escrow, milestoneId ?? 0);
      break;
    }
    case "DisputeResolved": {
      if (!milestone) {
        return;
      }

      const buyerAmount = asBigInt(event.payload.buyerAmount, "DisputeResolved.buyerAmount");
      const sellerAmount = asBigInt(event.payload.sellerAmount, "DisputeResolved.sellerAmount");
      const feeAmount = asBigInt(event.payload.feeAmount, "DisputeResolved.feeAmount");

      milestone.buyerAward = buyerAmount;
      milestone.sellerAward = sellerAmount;
      milestone.status = sellerAmount === 0n ? milestoneTerminalStatus.refunded : milestoneTerminalStatus.paidOut;

      escrow.totalRefundedToBuyer += buyerAmount;
      escrow.totalReleasedToSeller += sellerAmount;
      escrow.totalFeesCollected += feeAmount;
      escrow.activeDisputeMilestoneId = null;

      // SR-03: the index already advanced when the dispute was parked at
      // openDispute; the Math.max inside keeps this a no-op for parked
      // disputes settled after later milestones progressed.
      advanceCurrentMilestonePast(escrow, milestoneId ?? 0);
      break;
    }
    // SR-03 settlement context events are timeline-only. Every settlement path
    // (arbiter ruling, mutual consent, timeout fallback) still emits the
    // standard DisputeResolved, which carries the projection effects above.
    case "DisputeSettlementProposed":
    case "DisputeConsentSettled":
    case "DisputeTimeoutResolved":
      break;
    case "MilestoneClaimed": {
      if (!milestone) {
        return;
      }

      const sellerAmount = asBigInt(event.payload.sellerAmount, "MilestoneClaimed.sellerAmount");
      const feeAmount = asBigInt(event.payload.feeAmount, "MilestoneClaimed.feeAmount");

      milestone.sellerAward = sellerAmount;
      milestone.status = milestoneTerminalStatus.paidOut;

      escrow.totalReleasedToSeller += sellerAmount;
      escrow.totalFeesCollected += feeAmount;

      advanceCurrentMilestonePast(escrow, milestoneId ?? 0);
      break;
    }
    case "MilestoneCancelled": {
      if (!milestone) {
        return;
      }

      milestone.status = milestoneTerminalStatus.cancelled;
      break;
    }
    case "MilestoneReclaimed": {
      if (!milestone) {
        return;
      }

      // SR-01: buyer reclaimed a funded-but-never-submitted milestone. The
      // contract refunds the full amount (no fee), finalizes the milestone as
      // Refunded, and advances the deal — mirroring a DisputeResolved with
      // sellerAmount == 0. Deal completion on the last milestone arrives as a
      // separate DealCompleted event in the same transaction.
      const reclaimedAmount = asBigInt(event.payload.amount, "MilestoneReclaimed.amount");

      milestone.buyerAward = reclaimedAmount;
      milestone.sellerAward = 0n;
      milestone.status = milestoneTerminalStatus.refunded;

      escrow.totalRefundedToBuyer += reclaimedAmount;

      advanceCurrentMilestonePast(escrow, milestoneId ?? 0);
      break;
    }
    // PayoutCredited / Withdrawn are timeline-only (SR-02 pull payments). The
    // web reads pendingWithdrawals on chain, so no read-model projection here.
    case "PayoutCredited":
    case "Withdrawn":
      break;
    case "DealCompleted": {
      escrow.dealStatus = dealCompletedStatus;
      break;
    }
    case "DealCancelled": {
      escrow.dealStatus = dealCancelledStatus;
      break;
    }
    default:
      break;
  }
}

function ensureMilestone(escrow: RebuildEscrow, milestoneId: number) {
  const existing = escrow.milestones.get(milestoneId);
  if (existing) {
    return existing;
  }

  const created: RebuildMilestone = {
    escrowAddress: escrow.address,
    milestoneId,
    amount: 0n,
    status: 0,
    reviewWindowSeconds: 0,
    submittedAt: 0n,
    reviewDeadline: 0n,
    evidenceHash: zeroHash,
    disputeHash: zeroHash,
    buyerAward: 0n,
    sellerAward: 0n,
    metadataTitle: null,
    metadataDescription: null,
  };
  escrow.milestones.set(milestoneId, created);
  return created;
}

// Moves the deal cursor past a milestone that became terminal or was parked by
// a dispute (SR-03). Math.max keeps replays monotonic: settling a parked
// dispute after later milestones already progressed never moves the cursor
// backwards.
function advanceCurrentMilestonePast(escrow: RebuildEscrow, milestoneId: number) {
  if (milestoneId + 1 < escrow.milestoneCount) {
    escrow.currentMilestoneIndex = Math.max(escrow.currentMilestoneIndex, milestoneId + 1);
  }
}

function parseEventEnvelope(row: {
  block_number: string;
  tx_hash: string;
  log_index: string;
  event_name: string;
  payload_json: string;
}) {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new Error(`Malformed payload_json for event ${row.event_name} at tx=${row.tx_hash},logIndex=${row.log_index}`);
  }

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error(`Malformed payload_json object for event ${row.event_name} at tx=${row.tx_hash},logIndex=${row.log_index}`);
  }

  return {
    blockNumber: BigInt(row.block_number),
    txHash: row.tx_hash,
    logIndex: BigInt(row.log_index),
    eventName: row.event_name,
    payload: payload as Record<string, unknown>,
  } satisfies ParsedEventEnvelope;
}

async function readMetadataPayload(
  metadataHash: string,
  rows: Array<{ metadata_hash: string; metadata_url: string; verified: number; payload_json: string | null; error: string | null; updated_at_block: string }>
): Promise<{ payload: Record<string, unknown> | null; error: string | null }> {
  const row = rows.find((item) => item.metadata_hash === metadataHash) ?? (await getMetadataCache(metadataHash));
  const truth = deriveMetadataTruth(metadataHash, row);

  return {
    payload: truth.state === "verified" || truth.state === "mismatched" ? truth.payload : null,
    error: truth.state === "verified" ? null : truth.error,
  };
}

function asString(value: unknown, fieldName: string) {
  if (typeof value === "string") {
    return value;
  }

  throw new Error(`Malformed event payload for ${fieldName}`);
}

function asBigInt(value: unknown, fieldName: string) {
  if (typeof value === "bigint") {
    return value;
  }

  if (typeof value === "number") {
    return BigInt(value);
  }

  if (typeof value === "string") {
    return BigInt(value);
  }

  throw new Error(`Malformed event payload for ${fieldName}`);
}

function sanitizeSyncError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 512);
}

function clampLag(chainHeadSeen: bigint, lastSuccessfulBlock: bigint) {
  return chainHeadSeen > lastSuccessfulBlock ? chainHeadSeen - lastSuccessfulBlock : 0n;
}

function summarizeBaseEvent(eventName: string) {
  switch (eventName) {
    case "EscrowCreated":
      return "Escrow deployed";
    case "MilestoneFunded":
      return "Buyer funded milestone";
    case "MilestoneSubmitted":
      return "Seller submitted milestone evidence";
    case "MilestoneApproved":
      return "Buyer approved milestone";
    case "MilestoneClaimed":
      return "Milestone payout finalized";
    case "MilestoneDisputed":
      return "Buyer opened a dispute";
    case "DisputeResolved":
      return "Arbiter resolved disputed milestone";
    case "DisputeSettlementProposed":
      return "Principal proposed a dispute settlement split";
    case "DisputeConsentSettled":
      return "Dispute settled by mutual consent";
    case "DisputeTimeoutResolved":
      return "Dispute resolved by timeout fallback";
    case "MilestoneCancelled":
      return "Remaining milestone cancelled";
    case "MilestoneReclaimed":
      return "Buyer reclaimed unsubmitted milestone funds";
    case "PayoutCredited":
      return "Payout credited for withdrawal";
    case "Withdrawn":
      return "Recipient withdrew available funds";
    case "DealCompleted":
      return "Deal completed";
    case "DealCancelled":
      return "Deal cancelled";
    default:
      return eventName;
  }
}

type TimelineSummaryContext = {
  payload?: Record<string, unknown>;
  previousEventName?: string | null;
  nextEventName?: string | null;
  previousPayload?: Record<string, unknown> | null;
  nextPayload?: Record<string, unknown> | null;
};

function readMilestoneId(payload?: Record<string, unknown> | null): bigint | null {
  if (!payload || payload.milestoneId === undefined || payload.milestoneId === null) {
    return null;
  }

  const raw = payload.milestoneId;
  if (typeof raw === "bigint") {
    return raw;
  }

  if (typeof raw === "number" && Number.isInteger(raw)) {
    return BigInt(raw);
  }

  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }

  return null;
}

function hasAdjacentApprovalForSameMilestone(context?: TimelineSummaryContext) {
  if (!context) {
    return false;
  }

  const claimedMilestoneId = readMilestoneId(context.payload);

  const previousMatches =
    context.previousEventName === "MilestoneApproved" &&
    claimedMilestoneId !== null &&
    readMilestoneId(context.previousPayload) === claimedMilestoneId;

  if (previousMatches) {
    return true;
  }

  return (
    context.nextEventName === "MilestoneApproved" &&
    claimedMilestoneId !== null &&
    readMilestoneId(context.nextPayload) === claimedMilestoneId
  );
}

export function summarizeTimelineEvent(eventName: string, context?: TimelineSummaryContext) {
  if (eventName !== "MilestoneClaimed") {
    return summarizeBaseEvent(eventName);
  }

  if (hasAdjacentApprovalForSameMilestone(context)) {
    return "Milestone payout finalized after buyer approval";
  }

  return "Milestone payout finalized (approval or seller timeout claim remains ambiguous)";
}

export type TimelineTruth = {
  ambiguous: boolean;
  ambiguityReason: string | null;
  payoutAttribution: "buyer_approved" | "seller_timeout_or_unresolved" | "n/a";
};

export function deriveTimelineTruth(eventName: string, context?: TimelineSummaryContext): TimelineTruth {
  if (eventName !== "MilestoneClaimed") {
    return {
      ambiguous: false,
      ambiguityReason: null,
      payoutAttribution: "n/a",
    };
  }

  if (hasAdjacentApprovalForSameMilestone(context)) {
    return {
      ambiguous: false,
      ambiguityReason: null,
      payoutAttribution: "buyer_approved",
    };
  }

  return {
    ambiguous: true,
    ambiguityReason: "MilestoneClaimed has no adjacent same-milestone approval context.",
    payoutAttribution: "seller_timeout_or_unresolved",
  };
}

export function deriveActorRole(eventName: string, context?: TimelineSummaryContext) {
  switch (eventName) {
    case "MilestoneFunded":
    case "MilestoneApproved":
    case "MilestoneDisputed":
    case "MilestoneReclaimed":
      return "buyer";
    case "MilestoneSubmitted":
      return "seller";
    case "MilestoneClaimed":
      return hasAdjacentApprovalForSameMilestone(context) ? "buyer" : null;
    case "DisputeResolved":
      return "arbiter";
    // SR-03: the proposer is a principal address in the payload; without the
    // deal participants we cannot prove which role it maps to. Acceptance and
    // timeout resolution can come from either principal, so they stay
    // unattributed rather than guessed.
    case "DisputeSettlementProposed":
    case "DisputeConsentSettled":
    case "DisputeTimeoutResolved":
      return null;
    default:
      return null;
  }
}

function readProposerRole(
  context: TimelineSummaryContext | undefined,
  participants: { buyer_address: string; seller_address: string }
): "buyer" | "seller" | null {
  const proposer = context?.payload?.proposer;
  if (typeof proposer !== "string") {
    return null;
  }

  const normalized = proposer.toLowerCase();
  if (normalized === participants.buyer_address.toLowerCase()) return "buyer";
  if (normalized === participants.seller_address.toLowerCase()) return "seller";
  return null;
}

export function deriveActorDetails(
  eventName: string,
  participants?: { buyer_address: string; seller_address: string; arbiter_address: string },
  context?: {
    payload?: Record<string, unknown>;
    previousEventName?: string | null;
    nextEventName?: string | null;
    previousPayload?: Record<string, unknown> | null;
    nextPayload?: Record<string, unknown> | null;
  }
) {
  // SR-03: the settlement proposer is provable from the event payload once the
  // deal participants are known — attribute buyer/seller from the proposer
  // address instead of guessing from the event name.
  if (eventName === "DisputeSettlementProposed") {
    if (!participants) {
      return null;
    }

    const proposerRole = readProposerRole(context, participants);
    if (!proposerRole) {
      return null;
    }

    return {
      address: proposerRole === "buyer" ? participants.buyer_address : participants.seller_address,
      role: proposerRole,
    };
  }

  const actorRole = deriveActorRole(eventName, context);

  if (!actorRole || !participants) {
    return null;
  }

  const actorAddress =
    actorRole === "buyer"
      ? participants.buyer_address
      : actorRole === "seller"
        ? participants.seller_address
        : participants.arbiter_address;

  return {
    address: actorAddress,
    role: actorRole,
  };
}

function normalizePayload(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizePayload(item));
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, normalizePayload(item)])
    );
  }

  return value;
}

function toPayloadRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return normalizePayload(value) as Record<string, unknown>;
  }

  return { value: normalizePayload(value) };
}

function getMetadataField(value: unknown, field: "title" | "description") {
  if (typeof value === "object" && value !== null && field in value) {
    const candidate = (value as Record<string, unknown>)[field];
    return typeof candidate === "string" ? candidate : null;
  }

  return null;
}
