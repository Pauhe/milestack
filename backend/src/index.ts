import { pathToFileURL } from "node:url";

import express from "express";
import { rateLimit } from "express-rate-limit";
import { getAddress } from "viem";

import { backendConfig, deploymentManifest } from "./config.js";
import { type SyncHealthState, getSyncHealthState, repairSyncCursor } from "./db.js";
import { deriveEscrowOverviewSemantics, deriveMilestoneSemantics } from "./escrow-semantics.js";
import { deriveActorDetails, deriveTimelineTruth, summarizeTimelineEvent } from "./indexer.js";
import {
  getEscrow,
  getEscrowParticipants,
  getMetadataCache,
  getMilestone,
  getTimeline,
  getUserRoleStats,
  listDiscoveryAggregates,
  listMilestones,
} from "./repository.js";
import { deriveMetadataTruth } from "./metadata.js";
import { runSyncOnce, startSyncLoop, syncLoopState } from "./sync-loop.js";

type FreshnessState = "fresh" | "stale" | "rebuilding" | "unavailable";

type EndpointFreshness = {
  state: FreshnessState;
  degraded: boolean;
  indexedBlock: string | null;
  chainHead: string | null;
  lagBlocks: string | null;
  lastSuccessfulAt: string | null;
  lastAttemptedAt: string | null;
  phase: SyncHealthState["phase"] | "unknown";
  status: SyncHealthState["status"] | "unknown";
  isSyncing: boolean;
  syncLoopError: string | null;
  lastError: string | null;
};

type HealthPayload = {
  indexedBlock: string | null;
  chainHead: string | null;
  lagBlocks: string | null;
  lastSuccessfulAt: string | null;
  lastAttemptedAt: string | null;
  phase: SyncHealthState["phase"] | "unknown";
  status: SyncHealthState["status"] | "unknown";
  freshness: FreshnessState;
  degraded: boolean;
  lastError: string | null;
  loop: {
    isSyncing: boolean;
    activeSyncStartedAt: string | null;
    lastSyncAt: string | null;
    lastSyncError: string | null;
  };
  runtime: {
    deploymentEnv: string;
    chainId: number;
    chainName: string;
    manifestVersion: number;
    manifestEnvironment: string;
    contractAddress: string;
    usdcAddress: string;
    protocolFeeBps: number;
    metadataVisibility: string | null;
  };
};

type HashContextTruth = {
  state: "present" | "missing";
  hash: string | null;
  verified: false;
  degraded: boolean;
  ambiguity: "not-verifiable-from-onchain-hash" | null;
  reason: string | null;
};

type DiscoveryCardRow = {
  identity: {
    chainId: number;
    address: string;
    key: string;
  };
  participants: {
    buyer: string;
    seller: string;
    arbiter: string;
  };
  overview: {
    dealStatus: number;
    milestoneCount: number;
    currentMilestoneIndex: number;
    activeDisputeMilestoneId: string | null;
    totalFunded: string;
    totalReleasedToSeller: string;
    totalRefundedToBuyer: string;
    totalFeesCollected: string;
  };
  milestones: {
    totalCount: number;
    submittedCount: number;
    terminalCount: number;
    current: {
      milestoneId: number;
      status: number;
      amount: string;
      reviewDeadline: string;
    } | null;
  };
  metadata: {
    state: string;
    verified: boolean;
    degraded: boolean;
    metadataHash: string;
    metadataUrl: string | null;
    payloadPresent: boolean;
    updatedAtBlock: string | null;
    error: string | null;
  };
  capability: {
    listingMode: "informational";
    writeActionsExposed: false;
    authorityRankingExposed: false;
    trustClaimsLimitedToIndexedTruth: true;
  };
  roleStats: {
    buyer: {
      completedDealsCount: number;
      completedMilestonesCount: number;
      disputeCount: number;
      disputeWinsCount: number;
      disputeLossesCount: number;
      resolvedDisputeCount: number;
      unresolvedDisputeCount: number;
      disputeSplitCount: number;
      cancellationCount: number;
      totalVolume: string;
      updatedAtBlock: string | null;
      truthState: "available" | "missing" | "ambiguous";
      degraded: boolean;
      reason: string | null;
    };
    seller: {
      completedDealsCount: number;
      completedMilestonesCount: number;
      disputeCount: number;
      disputeWinsCount: number;
      disputeLossesCount: number;
      resolvedDisputeCount: number;
      unresolvedDisputeCount: number;
      disputeSplitCount: number;
      cancellationCount: number;
      totalVolume: string;
      updatedAtBlock: string | null;
      truthState: "available" | "missing" | "ambiguous";
      degraded: boolean;
      reason: string | null;
    };
    arbiter: {
      completedDealsCount: number;
      completedMilestonesCount: number;
      disputeCount: number;
      disputeWinsCount: number;
      disputeLossesCount: number;
      resolvedDisputeCount: number;
      unresolvedDisputeCount: number;
      disputeSplitCount: number;
      cancellationCount: number;
      totalVolume: string;
      updatedAtBlock: string | null;
      truthState: "available" | "missing" | "ambiguous";
      degraded: boolean;
      reason: string | null;
    };
  };
};

function sanitizeErrorMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 512);
}

function readDeploymentEnv() {
  return process.env.DEPLOYMENT_ENV ?? "local";
}

function extractBearerToken(request: express.Request): string | null {
  const header = request.header("authorization");
  if (header?.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  const direct = request.header("x-sync-token");
  return direct ? direct.trim() : null;
}

async function safeReadSyncHealth(): Promise<{ health: SyncHealthState | null; error: string | null }> {
  try {
    return { health: await getSyncHealthState(), error: null };
  } catch (error) {
    return {
      health: null,
      error: `sync health metadata malformed: ${sanitizeErrorMessage(error)}`,
    };
  }
}

function deriveFreshnessState(health: SyncHealthState | null): FreshnessState {
  if (!health) {
    return "unavailable";
  }

  if (health.status === "failed") {
    return "unavailable";
  }

  if (health.status === "rebuilding" || health.phase === "rebuild_projections") {
    return "rebuilding";
  }

  if (health.status === "stale") {
    return "stale";
  }

  if (health.lagBlocks > 0n) {
    return "stale";
  }

  if (health.lastSuccessfulBlock === 0n && health.lastSuccessfulAt === null) {
    return "unavailable";
  }

  return "fresh";
}

async function buildFreshness(): Promise<EndpointFreshness> {
  const { health, error } = await safeReadSyncHealth();
  const state = deriveFreshnessState(health);
  const degraded = state !== "fresh";

  return {
    state,
    degraded,
    indexedBlock: health ? health.lastSuccessfulBlock.toString() : null,
    chainHead: health ? health.chainHeadSeen.toString() : null,
    lagBlocks: health ? health.lagBlocks.toString() : null,
    lastSuccessfulAt: health?.lastSuccessfulAt ?? null,
    lastAttemptedAt: health?.lastAttemptedAt ?? null,
    phase: health?.phase ?? "unknown",
    status: health?.status ?? "unknown",
    isSyncing: syncLoopState.isSyncing,
    syncLoopError: syncLoopState.lastSyncError,
    lastError: error ?? health?.lastError ?? null,
  };
}

async function buildHealthPayload(): Promise<HealthPayload> {
  const freshness = await buildFreshness();

  return {
    indexedBlock: freshness.indexedBlock,
    chainHead: freshness.chainHead,
    lagBlocks: freshness.lagBlocks,
    lastSuccessfulAt: freshness.lastSuccessfulAt,
    lastAttemptedAt: freshness.lastAttemptedAt,
    phase: freshness.phase,
    status: freshness.status,
    freshness: freshness.state,
    degraded: freshness.degraded,
    lastError: freshness.lastError,
    loop: {
      isSyncing: syncLoopState.isSyncing,
      activeSyncStartedAt: syncLoopState.activeSyncStartedAt,
      lastSyncAt: syncLoopState.lastSyncAt,
      lastSyncError: syncLoopState.lastSyncError,
    },
    runtime: {
      deploymentEnv: readDeploymentEnv(),
      chainId: deploymentManifest.chain.chainId,
      chainName: deploymentManifest.chain.name,
      manifestVersion: deploymentManifest.version,
      manifestEnvironment: deploymentManifest.environment,
      contractAddress: deploymentManifest.contracts.escrowFactory.address,
      usdcAddress: deploymentManifest.config.usdc,
      protocolFeeBps: deploymentManifest.config.protocolFeeBps,
      metadataVisibility: deploymentManifest.config.metadataVisibility ?? null,
    },
  };
}

function buildHashContextTruth(hash: string): HashContextTruth {
  if (hash && hash !== "0x0" && hash !== "0x") {
    return {
      state: "present",
      hash,
      verified: false,
      degraded: false,
      ambiguity: "not-verifiable-from-onchain-hash",
      reason: "Onchain hash is present; backend has no canonical payload to verify yet.",
    };
  }

  return {
    state: "missing",
    hash,
    verified: false,
    degraded: false,
    ambiguity: null,
    reason: null,
  };
}

function toLowerHex(value: string) {
  return value.toLowerCase();
}

function readHexField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value.toLowerCase() : "0x";
}

function pickMilestoneMetadataFromPayload(payload: Record<string, unknown> | null, milestoneId: number) {
  const milestones = payload?.milestones;

  if (!Array.isArray(milestones)) {
    return null;
  }

  return (
    milestones.find((item) => {
      if (typeof item !== "object" || item === null || !("id" in item)) {
        return false;
      }

      const id = (item as { id: unknown }).id;
      if (typeof id === "number") {
        return id === milestoneId;
      }

      if (typeof id === "string") {
        return id === String(milestoneId);
      }

      return false;
    }) ?? null
  );
}

function readMilestoneMetadataTruth(
  metadataPayload: Record<string, unknown> | null,
  milestone: { milestone_id: number; metadata_title: string | null; metadata_description: string | null }
) {
  const entry = pickMilestoneMetadataFromPayload(metadataPayload, milestone.milestone_id);

  if (!entry) {
    return {
      state: metadataPayload ? "missing" : "unavailable",
      verified: false,
      titleVerified: false,
      descriptionVerified: false,
      degraded: Boolean(metadataPayload),
      reason: metadataPayload ? "metadata payload has no milestone entry for this milestoneId" : "deal metadata payload unavailable",
    } as const;
  }

  const title = typeof (entry as Record<string, unknown>).title === "string" ? (entry as Record<string, unknown>).title : null;
  const description =
    typeof (entry as Record<string, unknown>).description === "string"
      ? (entry as Record<string, unknown>).description
      : null;

  const titleVerified = title !== null && milestone.metadata_title === title;
  const descriptionVerified = description !== null && milestone.metadata_description === description;

  if (titleVerified && descriptionVerified) {
    return {
      state: "verified",
      verified: true,
      titleVerified,
      descriptionVerified,
      degraded: false,
      reason: null,
    } as const;
  }

  return {
    state: "mismatched",
    verified: false,
    titleVerified,
    descriptionVerified,
    degraded: false,
    reason: "indexed milestone metadata fields do not fully match verified metadata payload",
  } as const;
}

function emptyRoleStats(reason: string) {
  return {
    completedDealsCount: 0,
    completedMilestonesCount: 0,
    disputeCount: 0,
    disputeWinsCount: 0,
    disputeLossesCount: 0,
    resolvedDisputeCount: 0,
    unresolvedDisputeCount: 0,
    disputeSplitCount: 0,
    cancellationCount: 0,
    totalVolume: "0",
    updatedAtBlock: null,
    truthState: "missing" as const,
    degraded: true,
    reason,
  };
}

function selectRoleStats(rows: Awaited<ReturnType<typeof getUserRoleStats>>, role: "buyer" | "seller" | "arbiter") {
  const matches = rows.filter((item) => item.role === role);

  if (matches.length === 0) {
    return emptyRoleStats(`No indexed ${role} role stats available.`);
  }

  if (matches.length > 1) {
    const newest = [...matches].sort(
      (left, right) => Number(BigInt(right.updated_at_block) - BigInt(left.updated_at_block))
    )[0];

    return {
      completedDealsCount: newest.completed_deals_count,
      completedMilestonesCount: newest.completed_milestones_count,
      disputeCount: newest.dispute_count,
      disputeWinsCount: newest.dispute_wins_count,
      disputeLossesCount: newest.dispute_losses_count,
      resolvedDisputeCount: newest.resolved_dispute_count,
      unresolvedDisputeCount: newest.unresolved_dispute_count,
      disputeSplitCount: newest.dispute_split_count,
      cancellationCount: newest.cancellation_count,
      totalVolume: newest.total_volume,
      updatedAtBlock: newest.updated_at_block,
      truthState: "ambiguous" as const,
      degraded: true,
      reason: `Multiple indexed ${role} stats rows found; newest row selected conservatively.`,
    };
  }

  const stats = matches[0];

  return {
    completedDealsCount: stats.completed_deals_count,
    completedMilestonesCount: stats.completed_milestones_count,
    disputeCount: stats.dispute_count,
    disputeWinsCount: stats.dispute_wins_count,
    disputeLossesCount: stats.dispute_losses_count,
    resolvedDisputeCount: stats.resolved_dispute_count,
    unresolvedDisputeCount: stats.unresolved_dispute_count,
    disputeSplitCount: stats.dispute_split_count,
    cancellationCount: stats.cancellation_count,
    totalVolume: stats.total_volume,
    updatedAtBlock: stats.updated_at_block,
    truthState: "available" as const,
    degraded: false,
    reason: null,
  };
}

function metadataVisibilitySummary() {
  if (deploymentManifest.config.metadataVisibility === "public") {
    return {
      state: "public",
      degraded: false,
      reason: null,
    } as const;
  }

  return {
    state: "unknown",
    degraded: true,
    reason: "Deployment metadata visibility is not explicitly public.",
  } as const;
}

export const discoveryReaders = {
  listDiscoveryAggregates,
};

function deriveFreshnessTruthSummary(freshness: EndpointFreshness) {
  if (freshness.state === "fresh") {
    return {
      state: "healthy",
      degraded: false,
      reason: null,
    } as const;
  }

  return {
    state: "degraded",
    degraded: true,
    reason: freshness.lastError ?? `Backend freshness is ${freshness.state}.`,
  } as const;
}

function normalizeRoleStatsRows(rows: unknown, role: "buyer" | "seller" | "arbiter") {
  if (!Array.isArray(rows)) {
    return [emptyRoleStats(`Malformed indexed ${role} role stats state; using conservative fallback.`)];
  }

  const validRows = rows.filter((row) => {
    if (typeof row !== "object" || row === null) {
      return false;
    }

    const candidate = row as Record<string, unknown>;
    return typeof candidate.role === "string";
  }) as Awaited<ReturnType<typeof getUserRoleStats>>;

  if (validRows.length !== rows.length) {
    return [emptyRoleStats(`Malformed indexed ${role} role stats rows detected; using conservative fallback.`)];
  }

  return [selectRoleStats(validRows, role)];
}

function fallbackDiscoverPayload(freshness: EndpointFreshness, reason: string, page: ReturnType<typeof buildPageInfo>) {
  return {
    items: [],
    page,
    freshness: {
      ...freshness,
      degraded: true,
      state: "unavailable" as const,
      lastError: freshness.lastError ?? reason,
    },
    truth: {
      listingContract: "informational_read_model_only",
      capabilitySummary: {
        writeActionsExposed: false,
        authorityRankingExposed: false,
        roleStatsAreDirectionalOnly: true,
        metadataVisibility: {
          ...metadataVisibilitySummary(),
          degraded: true,
          reason,
        },
      },
      freshnessSummary: {
        state: "degraded",
        degraded: true,
        reason,
      },
    },
  };
}

// SR-14: read-API hardening — rate limiting, explicit CORS, body-size limits and
// pagination. All knobs are read at createApp() time so tests and operators can
// reconfigure via environment without rebuilding.

const DEFAULT_RATE_LIMIT_MAX = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const JSON_BODY_LIMIT = "100kb";

function readBoundedIntegerEnv(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Rate limiting is disabled when NODE_ENV === "test" or RATE_LIMIT_DISABLED is
// set to "1"/"true". The explicit flag exists for the staging gate scripts,
// which burst health polls against a deployed backend and must not trip the
// limiter; production deployments leave both unset.
function rateLimitDisabled() {
  if (process.env.NODE_ENV === "test") {
    return true;
  }

  const flag = (process.env.RATE_LIMIT_DISABLED ?? "").trim().toLowerCase();
  return flag === "1" || flag === "true";
}

// Explicit CORS policy: when CORS_ORIGINS (comma-separated) is set, only those
// origins are allowed; unset allows any origin — the pre-hardening behavior,
// kept as the documented dev default.
function createCorsMiddleware(): express.RequestHandler {
  const configured = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, "").toLowerCase())
    .filter((origin) => origin.length > 0);

  return (request, response, next) => {
    const requestOrigin = request.header("origin");

    if (configured.length === 0) {
      response.setHeader("Access-Control-Allow-Origin", "*");
    } else {
      response.setHeader("Vary", "Origin");
      if (requestOrigin && configured.includes(requestOrigin.replace(/\/$/, "").toLowerCase())) {
        response.setHeader("Access-Control-Allow-Origin", requestOrigin);
      }
      // Disallowed origins get no Access-Control-Allow-Origin header at all,
      // so the browser blocks the cross-origin read.
    }

    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Sync-Token");
      response.status(204).end();
      return;
    }

    next();
  };
}

type PaginationResult = { ok: true; limit: number; offset: number } | { ok: false; error: string };

// limit defaults to 50 (max 200, clamped), offset defaults to 0. Values must be
// non-negative integers; anything else is rejected explicitly instead of being
// silently coerced.
function parsePagination(query: Record<string, unknown>): PaginationResult {
  const parseParam = (name: "limit" | "offset", fallback: number): number | null => {
    const raw = query[name];
    if (raw === undefined) {
      return fallback;
    }

    if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
      return null;
    }

    return Number(raw);
  };

  const limit = parseParam("limit", DEFAULT_PAGE_LIMIT);
  if (limit === null) {
    return { ok: false, error: "limit must be a non-negative integer" };
  }

  const offset = parseParam("offset", 0);
  if (offset === null) {
    return { ok: false, error: "offset must be a non-negative integer" };
  }

  return {
    ok: true,
    limit: Math.min(Math.max(limit, 1), MAX_PAGE_LIMIT),
    offset,
  };
}

function buildPageInfo(limit: number, offset: number, total: number) {
  return {
    limit,
    offset,
    total,
    hasMore: offset + limit < total,
  };
}

export function createApp() {
  const app = express();

  app.use(createCorsMiddleware());

  if (!rateLimitDisabled()) {
    app.use(
      rateLimit({
        windowMs: readBoundedIntegerEnv("RATE_LIMIT_WINDOW_MS", DEFAULT_RATE_LIMIT_WINDOW_MS),
        limit: readBoundedIntegerEnv("RATE_LIMIT_MAX", DEFAULT_RATE_LIMIT_MAX),
        standardHeaders: true,
        legacyHeaders: false,
      })
    );
  }

  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  app.get("/health", async (_request, response) => {
    response.json({
      ok: true,
      environment: deploymentManifest.environment,
      chainId: deploymentManifest.chain.chainId,
      factoryAddress: deploymentManifest.contracts.escrowFactory.address,
      sync: await buildHealthPayload(),
      runtime: {
        deploymentEnv: readDeploymentEnv(),
        manifestVersion: deploymentManifest.version,
      },
    });
  });

  app.post("/sync", async (request, response) => {
    // POST /sync forces a full re-index. When SYNC_AUTH_TOKEN is configured it is
    // required, so a public deployment cannot be driven into RPC-amplification DoS
    // by anonymous callers. Unset (local/dev) leaves it open for convenience.
    const requiredToken = process.env.SYNC_AUTH_TOKEN;
    if (requiredToken && extractBearerToken(request) !== requiredToken) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }

    try {
      await runSyncOnce();
      response.json({
        ok: true,
        indexedBlock: (await buildFreshness()).indexedBlock,
      });
    } catch (error) {
      response.status(500).json({ error: sanitizeErrorMessage(error) });
    }
  });

  app.get("/discover", async (request, response) => {
    const pagination = parsePagination(request.query as Record<string, unknown>);
    if (!pagination.ok) {
      response.status(400).json({ error: pagination.error });
      return;
    }

    const freshness = await buildFreshness();

    try {
      const aggregates = await discoveryReaders.listDiscoveryAggregates(deploymentManifest.chain.chainId);
      const pagedAggregates = aggregates.slice(pagination.offset, pagination.offset + pagination.limit);
      const rows = pagedAggregates.map((aggregate): DiscoveryCardRow => {
        const metadata = deriveMetadataTruth(aggregate.escrow.metadata_hash, aggregate.metadataCache ?? undefined);
        const buyerStats = normalizeRoleStatsRows(aggregate.roleStats.buyer, "buyer")[0];
        const sellerStats = normalizeRoleStatsRows(aggregate.roleStats.seller, "seller")[0];
        const arbiterStats = normalizeRoleStatsRows(aggregate.roleStats.arbiter, "arbiter")[0];

        return {
          identity: aggregate.identity,
          participants: {
            buyer: aggregate.escrow.buyer_address,
            seller: aggregate.escrow.seller_address,
            arbiter: aggregate.escrow.arbiter_address,
          },
          overview: {
            dealStatus: aggregate.escrow.deal_status,
            milestoneCount: aggregate.escrow.milestone_count,
            currentMilestoneIndex: aggregate.escrow.current_milestone_index,
            activeDisputeMilestoneId: aggregate.escrow.active_dispute_milestone_id,
            totalFunded: aggregate.escrow.total_funded,
            totalReleasedToSeller: aggregate.escrow.total_released_to_seller,
            totalRefundedToBuyer: aggregate.escrow.total_refunded_to_buyer,
            totalFeesCollected: aggregate.escrow.total_fees_collected,
          },
          milestones: {
            totalCount: aggregate.milestones.totalCount,
            submittedCount: aggregate.milestones.submittedCount,
            terminalCount: aggregate.milestones.terminalCount,
            current: aggregate.currentMilestone
              ? {
                  milestoneId: aggregate.currentMilestone.milestone_id,
                  status: aggregate.currentMilestone.status,
                  amount: aggregate.currentMilestone.amount,
                  reviewDeadline: aggregate.currentMilestone.review_deadline,
                }
              : null,
          },
          metadata: {
            state: metadata.state,
            verified: metadata.verified,
            degraded: metadata.degraded,
            metadataHash: metadata.metadataHash,
            metadataUrl: metadata.metadataUrl,
            payloadPresent: metadata.payloadPresent,
            updatedAtBlock: metadata.updatedAtBlock,
            error: metadata.error,
          },
          capability: {
            listingMode: "informational",
            writeActionsExposed: false,
            authorityRankingExposed: false,
            trustClaimsLimitedToIndexedTruth: true,
          },
          roleStats: {
            buyer: buyerStats,
            seller: sellerStats,
            arbiter: arbiterStats,
          },
        };
      });

      response.json({
        items: rows,
        page: buildPageInfo(pagination.limit, pagination.offset, aggregates.length),
        freshness,
        truth: {
          listingContract: "informational_read_model_only",
          capabilitySummary: {
            writeActionsExposed: false,
            authorityRankingExposed: false,
            roleStatsAreDirectionalOnly: true,
            metadataVisibility: metadataVisibilitySummary(),
          },
          freshnessSummary: deriveFreshnessTruthSummary(freshness),
        },
      });
    } catch (error) {
      response.json(
        fallbackDiscoverPayload(freshness, `discover aggregation degraded: ${sanitizeErrorMessage(error)}`, buildPageInfo(pagination.limit, pagination.offset, 0))
      );
    }
  });

  app.get("/escrows/:address/milestones", async (request, response) => {
    try {
      const address = getAddress(request.params.address);
      const escrow = await getEscrow(deploymentManifest.chain.chainId, address);
      if (!escrow) {
        response.status(404).json({ error: "Escrow not indexed" });
        return;
      }

      const metadataTruth = deriveMetadataTruth(escrow.metadata_hash, await getMetadataCache(escrow.metadata_hash));
      const nowUnixSeconds = Math.floor(Date.now() / 1000);
      const milestoneRows = await listMilestones(deploymentManifest.chain.chainId, address);
      const milestones = milestoneRows.map((milestone) => {
        const metadataVerification = readMilestoneMetadataTruth(metadataTruth.payload, milestone);

        return {
          ...milestone,
          derived: deriveMilestoneSemantics(milestone, escrow, nowUnixSeconds),
          truth: {
            metadataVerification,
            evidence: buildHashContextTruth(toLowerHex(milestone.evidence_hash)),
            disputeContext: buildHashContextTruth(toLowerHex(milestone.dispute_hash)),
          },
        };
      });

      response.json({
        items: milestones,
        metadata: metadataTruth,
        freshness: await buildFreshness(),
      });
    } catch (error) {
      response.status(400).json({ error: sanitizeErrorMessage(error) });
    }
  });

  app.get("/escrows/:address", async (request, response) => {
    try {
      const address = getAddress(request.params.address);
      const overview = await getEscrow(deploymentManifest.chain.chainId, address);
      if (!overview) {
        response.status(404).json({ error: "Escrow not indexed" });
        return;
      }

      const metadata = deriveMetadataTruth(overview.metadata_hash, await getMetadataCache(overview.metadata_hash));

      response.json({
        ...overview,
        derived: deriveEscrowOverviewSemantics(overview),
        truth: {
          metadata,
          activeDispute: overview.active_dispute_milestone_id
            ? {
                state: "present",
                milestoneId: overview.active_dispute_milestone_id,
                verified: true,
                degraded: false,
                reason: null,
              }
            : {
                state: "none",
                milestoneId: null,
                verified: true,
                degraded: false,
                reason: null,
              },
        },
        freshness: await buildFreshness(),
      });
    } catch (error) {
      response.status(400).json({ error: sanitizeErrorMessage(error) });
    }
  });

  app.get("/escrows/:address/milestones/:milestoneId", async (request, response) => {
    try {
      const address = getAddress(request.params.address);
      const milestoneId = Number(request.params.milestoneId);
      const escrow = await getEscrow(deploymentManifest.chain.chainId, address);
      if (!escrow) {
        response.status(404).json({ error: "Escrow not indexed" });
        return;
      }

      const milestone = await getMilestone(deploymentManifest.chain.chainId, address, milestoneId);
      if (!milestone) {
        response.status(404).json({ error: "Milestone not indexed" });
        return;
      }

      const metadataTruth = deriveMetadataTruth(escrow.metadata_hash, await getMetadataCache(escrow.metadata_hash));

      response.json({
        ...milestone,
        truth: {
          metadataVerification: readMilestoneMetadataTruth(metadataTruth.payload, milestone),
          evidence: buildHashContextTruth(toLowerHex(milestone.evidence_hash)),
          disputeContext: buildHashContextTruth(toLowerHex(milestone.dispute_hash)),
        },
        freshness: await buildFreshness(),
      });
    } catch (error) {
      response.status(400).json({ error: sanitizeErrorMessage(error) });
    }
  });

  app.get("/escrows/:address/timeline", async (request, response) => {
    const pagination = parsePagination(request.query as Record<string, unknown>);
    if (!pagination.ok) {
      response.status(400).json({ error: pagination.error });
      return;
    }

    try {
      const address = getAddress(request.params.address);
      const participants = await getEscrowParticipants(deploymentManifest.chain.chainId, address);
      const rawTimeline = (await getTimeline(deploymentManifest.chain.chainId, address)) as Array<{ event_name: string; payload_json: string; summary: string }>;

      // Adjacency context (previous/next event) is derived from the full event
      // list so claim-attribution truth stays identical across page boundaries.
      const pagedTimeline = rawTimeline.slice(pagination.offset, pagination.offset + pagination.limit);
      const timeline = pagedTimeline.map((event, pageIndex) => {
        const index = pagination.offset + pageIndex;
        const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
        const previousPayload =
          index > 0 ? (JSON.parse(rawTimeline[index - 1]?.payload_json ?? "{}") as Record<string, unknown>) : null;
        const nextPayload =
          index < rawTimeline.length - 1
            ? (JSON.parse(rawTimeline[index + 1]?.payload_json ?? "{}") as Record<string, unknown>)
            : null;

        const context = {
          payload,
          previousEventName: index > 0 ? rawTimeline[index - 1]?.event_name : null,
          nextEventName: index < rawTimeline.length - 1 ? rawTimeline[index + 1]?.event_name : null,
          previousPayload,
          nextPayload,
        };

        const actor = deriveActorDetails(event.event_name, participants, context);
        const truth = deriveTimelineTruth(event.event_name, context);

        return {
          time: null,
          type: event.event_name,
          summary: summarizeTimelineEvent(event.event_name, context),
          actor,
          payload,
          truth: {
            ...truth,
            evidence: event.event_name === "MilestoneSubmitted" ? buildHashContextTruth(readHexField(payload, "evidenceHash")) : null,
            disputeContext:
              event.event_name === "MilestoneDisputed" || event.event_name === "DisputeResolved"
                ? buildHashContextTruth(readHexField(payload, "disputeHash"))
                : null,
          },
        };
      });

      response.json({
        items: timeline,
        page: buildPageInfo(pagination.limit, pagination.offset, rawTimeline.length),
        freshness: await buildFreshness(),
      });
    } catch (error) {
      response.status(400).json({ error: sanitizeErrorMessage(error) });
    }
  });

  app.get("/users/:address/reputation", async (request, response) => {
    try {
      const address = getAddress(request.params.address);
      const stats = await getUserRoleStats(address);

      response.json({
        address,
        buyerStats: stats.find((item) => item.role === "buyer") ?? null,
        sellerStats: stats.find((item) => item.role === "seller") ?? null,
        arbiterStats: stats.find((item) => item.role === "arbiter") ?? null,
        truth: {
          canonicalSource: "derived_from_events",
          ambiguityPolicy: "claim_attribution_ambiguous_without_adjacent_same_milestone_approval",
          disputeOutcomePolicy:
            "count_only_recorded_disputes_with_replayable_resolution_signals; unresolved_or_ambiguous_outcomes_never_counted_as_wins",
        },
        freshness: await buildFreshness(),
      });
    } catch (error) {
      response.status(400).json({ error: sanitizeErrorMessage(error) });
    }
  });

  return app;
}

export const app = createApp();

let syncTimer: ReturnType<typeof setInterval> | null = null;

export function startServer() {
  // Seeds a fresh index and self-repairs a cursor poisoned below the deploy
  // block; public RPCs cap eth_getLogs ranges, so an invalid low cursor would
  // strand the indexer on an unbounded scan. The repair must complete before
  // the first sync runs, hence the sequenced async block.
  void (async () => {
    await repairSyncCursor(BigInt(deploymentManifest.deployedAt.blockNumber));
    await runSyncOnce();
  })().catch(() => {
    // Error state is reflected through persisted sync health and syncLoopState.
  });

  if (!syncTimer) {
    syncTimer = startSyncLoop();
  }

  return app.listen(backendConfig.port, () => {
    console.log(`Milestack backend listening on http://localhost:${backendConfig.port}`);
  });
}

const isEntrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;

if (isEntrypoint) {
  startServer();
}
