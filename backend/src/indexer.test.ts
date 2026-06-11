import assert from "node:assert/strict";
import test from "node:test";

import { type Address, encodeEventTopics, keccak256, stringToHex, zeroAddress, zeroHash } from "viem";

import { escrowFactoryAbi } from "./abi/escrowFactoryAbi.js";
import { milestoneEscrowAbi } from "./abi/milestoneEscrowAbi.js";
import { deploymentManifest } from "./config.js";
import { dbRun, getSyncHealthState, patchSyncHealthState, resetAllTables } from "./db.js";
import {
  rebuildIndexerFromPersistedEvents,
  resetIndexerMetadataLoader,
  resetIndexerPublicClient,
  setIndexerMetadataLoader,
  setIndexerPublicClient,
  summarizeTimelineEvent,
  deriveActorDetails,
  deriveActorRole,
  deriveTimelineTruth,
  syncIndexer,
} from "./indexer.js";
import {
  getEscrow,
  getEventCount,
  getMetadataCache,
  getMilestone,
  getTimeline,
  getUserRoleStats,
  upsertMetadataCache,
} from "./repository.js";

const ESCROW_ADDRESS = "0x1000000000000000000000000000000000000001";
const BUYER = "0x2000000000000000000000000000000000000002";
const SELLER = "0x3000000000000000000000000000000000000003";
const ARBITER = "0x4000000000000000000000000000000000000004";
const TOKEN = "0x5000000000000000000000000000000000000005";
const METADATA_JSON = {
  version: 1,
  milestones: [
    { id: 0, title: "Discovery", description: "Initial phase" },
    { id: 1, title: "Delivery", description: "Final phase" },
  ],
};
const METADATA_HASH = keccak256(stringToHex(JSON.stringify(METADATA_JSON)));

const dealStatusCompleted = 2;
const milestoneStatusPaidOut = 7;

test("syncIndexer is replay-safe and preserves deterministic projections across restart + rebuild", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });

  setIndexerPublicClient(client);

  try {
    await patchSyncHealthState({
      lastSuccessfulBlock: 0n,
      chainHeadSeen: 0n,
      lagBlocks: 0n,
      phase: "idle",
      status: "idle",
      lastError: null,
      lastSuccessfulAt: null,
      lastAttemptedAt: null,
      lastAttemptedBlock: 0n,
    });

    await upsertMetadataCache({
      metadataHash: METADATA_HASH,
      metadataUrl: "mock://metadata",
      verified: true,
      payloadJson: JSON.stringify(METADATA_JSON),
      error: null,
      updatedAtBlock: "0",
    });

    const firstRun = await syncIndexer();
    assert.equal(firstRun.insertedEventCount, 6);
    assert.equal(firstRun.replayedEventCount, 6);
    assert.equal(await getEventCount(), 6);

    const escrowAfterFirstRun = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrowAfterFirstRun);
    assert.equal(escrowAfterFirstRun.deal_status, dealStatusCompleted);

    const milestoneAfterFirstRun = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestoneAfterFirstRun);
    assert.equal(milestoneAfterFirstRun.status, milestoneStatusPaidOut);

    const sellerStatsAfterFirstRun = (await getUserRoleStats(SELLER)).find((item) => item.role === "seller");
    assert.ok(sellerStatsAfterFirstRun);
    assert.equal(sellerStatsAfterFirstRun.completed_deals_count, 1);
    assert.equal(sellerStatsAfterFirstRun.completed_milestones_count, 1);

    const secondRun = await syncIndexer();
    assert.equal(secondRun.insertedEventCount, 0, "no new events should be inserted on overlap replay");
    assert.equal(secondRun.replayedEventCount, 6, "rebuild should replay canonical events");
    assert.equal(await getEventCount(), 6, "event ingestion must remain idempotent");

    const healthAfterSecondRun = await getSyncHealthState();
    assert.equal(healthAfterSecondRun.status, "healthy");
    assert.equal(healthAfterSecondRun.phase, "idle");
    assert.equal(healthAfterSecondRun.lastSuccessfulBlock, 200n);
    assert.equal(healthAfterSecondRun.chainHeadSeen, 200n);
    assert.equal(healthAfterSecondRun.lagBlocks, 0n);

    const rebuildResult = await rebuildIndexerFromPersistedEvents();
    assert.equal(rebuildResult.insertedEventCount, 0);
    assert.equal(rebuildResult.replayedEventCount, 6);
    assert.equal(await getEventCount(), 6);

    const escrowAfterRebuild = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrowAfterRebuild);
    assert.equal(escrowAfterRebuild.deal_status, dealStatusCompleted);

    const milestoneAfterRebuild = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestoneAfterRebuild);
    assert.equal(milestoneAfterRebuild.status, milestoneStatusPaidOut);

    const sellerStatsAfterRebuild = (await getUserRoleStats(SELLER)).find((item) => item.role === "seller");
    assert.ok(sellerStatsAfterRebuild);
    assert.equal(sellerStatsAfterRebuild.completed_deals_count, 1);
    assert.equal(sellerStatsAfterRebuild.completed_milestones_count, 1);
  } finally {
    resetIndexerPublicClient();
  }
});

test("syncIndexer batches escrow log discovery into bounded RPC fan-out for high known-escrow sets", async () => {
  await resetDb();

  const client = createMockClient();

  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;
  const highEscrowCount = 24;
  const seededEscrows = Array.from({ length: highEscrowCount }, (_, index) => makeAddress(index + 1));

  client.seed(
    factoryAddress,
    seededEscrows.map((escrowAddress, index) =>
      createLog(
        escrowFactoryAbi,
        "EscrowCreated",
        {
          escrow: escrowAddress,
          buyer: BUYER,
          seller: SELLER,
          arbiter: ARBITER,
          token: TOKEN,
          milestoneCount: 1n,
          metadataHash: METADATA_HASH,
        },
        100n + BigInt(index),
        makeTxHash(1000 + index),
        0
      )
    )
  );

  seededEscrows.forEach((escrowAddress, index) => {
    client.seed(escrowAddress, [
      createLog(
        milestoneEscrowAbi,
        "MilestoneFunded",
        { milestoneId: 0n, amount: BigInt(1000 + index) },
150n + BigInt(index),
        makeTxHash(2000 + index),
        0
      ),
    ]);
  });

  setIndexerPublicClient(client);

  try {
    // Public RPCs cap the eth_getLogs address-array size; the indexer chunks
    // known escrows (default chunk size 5), so 24 escrows fan out into
    // ceil(24 / 5) = 5 bounded calls per sync instead of one unbounded call.
    const chunksPerSync = Math.ceil(highEscrowCount / 5);

    const firstRun = await syncIndexer();

    assert.equal(firstRun.insertedEventCount, highEscrowCount * 2);
    assert.equal(await getEventCount(), highEscrowCount * 2);
    assert.equal(client.getEscrowGetLogsCallCount(), chunksPerSync, "known escrows should be fetched in bounded chunked getLogs calls");
    assert.ok(
      client.getLogsCalls().every((call) => call.addresses.length <= 5),
      "no single getLogs call may exceed the address chunk size"
    );

    const secondRun = await syncIndexer();
    assert.equal(secondRun.insertedEventCount, 0, "overlap replay remains idempotent");
    assert.equal(secondRun.replayedEventCount, highEscrowCount * 2);
    assert.equal(await getEventCount(), highEscrowCount * 2);

    assert.equal(client.getEscrowGetLogsCallCount(), chunksPerSync * 2, "each sync should make one chunked escrow getLogs pass");
    assert.equal(client.getLogsCallCount(), (chunksPerSync + 1) * 2, "two syncs should call getLogs for factory + escrow chunks");
  } finally {
    resetIndexerPublicClient();
  }
});

test("timeline claim semantics stay ambiguous when adjacent approval is for a different milestone", () => {
  const summary = summarizeTimelineEvent("MilestoneClaimed", {
    payload: { milestoneId: "1" },
    previousEventName: "MilestoneApproved",
    previousPayload: { milestoneId: "0" },
  });
  assert.equal(summary, "Milestone payout finalized (approval or seller timeout claim remains ambiguous)");

  const actorRole = deriveActorRole("MilestoneClaimed", {
    payload: { milestoneId: "1" },
    previousEventName: "MilestoneApproved",
    previousPayload: { milestoneId: "0" },
  });
  assert.equal(actorRole, null);

  const truth = deriveTimelineTruth("MilestoneClaimed", {
    payload: { milestoneId: "1" },
    previousEventName: "MilestoneApproved",
    previousPayload: { milestoneId: "0" },
  });
  assert.equal(truth.ambiguous, true);
  assert.equal(truth.payoutAttribution, "seller_timeout_or_unresolved");
});

test("timeline claim semantics treat next-event approval on the same milestone as buyer-approved", () => {
  const context = {
    payload: { milestoneId: "7" },
    nextEventName: "MilestoneApproved",
    nextPayload: { milestoneId: 7n },
  };

  const summary = summarizeTimelineEvent("MilestoneClaimed", context);
  assert.equal(summary, "Milestone payout finalized after buyer approval");

  const actorRole = deriveActorRole("MilestoneClaimed", context);
  assert.equal(actorRole, "buyer");

  const truth = deriveTimelineTruth("MilestoneClaimed", context);
  assert.equal(truth.ambiguous, false);
  assert.equal(truth.payoutAttribution, "buyer_approved");
});

test("timeline helpers fail closed on malformed milestoneId payloads", () => {
  const malformedContexts = [
    { payload: { milestoneId: "01a" }, nextEventName: "MilestoneApproved", nextPayload: { milestoneId: "01a" } },
    { payload: { milestoneId: 1.25 }, previousEventName: "MilestoneApproved", previousPayload: { milestoneId: 1.25 } },
    { payload: { milestoneId: true }, previousEventName: "MilestoneApproved", previousPayload: { milestoneId: true } },
    { payload: { milestoneId: null }, nextEventName: "MilestoneApproved", nextPayload: { milestoneId: 0 } },
  ] as const;

  for (const context of malformedContexts) {
    const summary = summarizeTimelineEvent("MilestoneClaimed", context);
    assert.equal(summary, "Milestone payout finalized (approval or seller timeout claim remains ambiguous)");

    const actorRole = deriveActorRole("MilestoneClaimed", context);
    assert.equal(actorRole, null);

    const truth = deriveTimelineTruth("MilestoneClaimed", context);
    assert.equal(truth.ambiguous, true);
    assert.equal(truth.payoutAttribution, "seller_timeout_or_unresolved");
  }
});

test("deriveActorDetails resolves actor addresses for each role and preserves conservative claim ambiguity", () => {
  const participants = {
    buyer_address: BUYER,
    seller_address: SELLER,
    arbiter_address: ARBITER,
  };

  const funded = deriveActorDetails("MilestoneFunded", participants);
  assert.deepEqual(funded, { address: BUYER, role: "buyer" });

  const submitted = deriveActorDetails("MilestoneSubmitted", participants);
  assert.deepEqual(submitted, { address: SELLER, role: "seller" });

  const resolved = deriveActorDetails("DisputeResolved", participants);
  assert.deepEqual(resolved, { address: ARBITER, role: "arbiter" });

  const claimedWithApproval = deriveActorDetails("MilestoneClaimed", participants, {
    payload: { milestoneId: "3" },
    previousEventName: "MilestoneApproved",
    previousPayload: { milestoneId: 3 },
  });
  assert.deepEqual(claimedWithApproval, { address: BUYER, role: "buyer" });

  const ambiguousClaimed = deriveActorDetails("MilestoneClaimed", participants, {
    payload: { milestoneId: "3" },
    previousEventName: "MilestoneApproved",
    previousPayload: { milestoneId: 2 },
  });
  assert.equal(ambiguousClaimed, null);

  const unknown = deriveActorDetails("DealCompleted", participants);
  assert.equal(unknown, null);

  const withoutParticipants = deriveActorDetails("MilestoneFunded");
  assert.equal(withoutParticipants, null);
});

test("syncIndexer persists failure state when RPC log discovery fails and keeps last successful checkpoint", async () => {
  await resetDb();

  const erroringClient = {
    chain: { id: 31337 },
    getBlockNumber: async () => 55n,
    getLogs: async () => {
      throw new Error("rpc timeout while reading logs");
    },
    multicall: async () => {
      throw new Error("should not be called");
    },
    readContract: async () => {
      throw new Error("should not be called");
    },
  };

  await patchSyncHealthState({
    lastSuccessfulBlock: 40n,
    chainHeadSeen: 40n,
    lagBlocks: 0n,
    status: "healthy",
    phase: "idle",
    lastError: null,
    lastSuccessfulAt: "2026-01-01T00:00:00.000Z",
  });

  setIndexerPublicClient(erroringClient);

  await assert.rejects(() => syncIndexer(), /rpc timeout while reading logs/);

  const health = await getSyncHealthState();
  assert.equal(health.status, "failed");
  assert.equal(health.phase, "discover_logs");
  assert.equal(health.lastSuccessfulBlock, 40n);
  assert.equal(health.chainHeadSeen, 55n);
  assert.equal(health.lagBlocks, 15n);
  assert.match(health.lastError ?? "", /rpc timeout/);

  resetIndexerPublicClient();
});

test("rebuildIndexerFromPersistedEvents fails on malformed payload JSON and marks sync failed", async () => {
  await resetDb();

  await insertEventRow(deploymentManifest.chain.chainId, "10", "0xmalformed", "0", ESCROW_ADDRESS, "EscrowCreated", "Escrow deployed", "{not-json");

  await patchSyncHealthState({
    status: "healthy",
    phase: "idle",
    lastSuccessfulBlock: 10n,
    chainHeadSeen: 10n,
    lagBlocks: 0n,
    lastError: null,
  });

  await assert.rejects(() => rebuildIndexerFromPersistedEvents(), /Malformed payload_json/);

  const health = await getSyncHealthState();
  assert.equal(health.status, "failed");
  assert.equal(health.phase, "rebuild_projections");
  assert.match(health.lastError ?? "", /Malformed payload_json/);
});

test("rebuildIndexerFromPersistedEvents on empty canonical events table is stable and healthy", async () => {
  await resetDb();

  await patchSyncHealthState({
    status: "healthy",
    phase: "idle",
    lastSuccessfulBlock: 0n,
    chainHeadSeen: 0n,
    lagBlocks: 0n,
    lastError: null,
  });

  const result = await rebuildIndexerFromPersistedEvents();
  assert.equal(result.replayedEventCount, 0);
  assert.equal(result.escrowsIndexed, 0);

  const health = await getSyncHealthState();
  assert.equal(health.status, "healthy");
  assert.equal(health.phase, "idle");
  assert.equal(health.lastSuccessfulBlock, 0n);
  assert.equal(health.lagBlocks, 0n);
});

test("syncIndexer marks stale status when metadata verification is degraded", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });
  setIndexerPublicClient(client);

  try {
    await upsertMetadataCache({
      metadataHash: METADATA_HASH,
      metadataUrl: "mock://broken",
      verified: true,
      payloadJson: null,
      error: null,
      updatedAtBlock: "0",
    });

    const result = await syncIndexer();
    assert.equal(result.insertedEventCount, 6);

    const health = await getSyncHealthState();
    assert.equal(health.status, "stale");
    assert.equal(health.phase, "idle");
    assert.match(health.lastError ?? "", /metadata verification degraded/);
  } finally {
    resetIndexerPublicClient();
  }
});

test("syncIndexer populates metadata cache for discovered escrows and stays healthy when payload verifies", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });
  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl, expectedHash) => {
    assert.equal(expectedHash, METADATA_HASH);
    return { metadataUrl, verified: true, payload: METADATA_JSON, error: null };
  });

  try {
    const result = await syncIndexer();
    assert.equal(result.insertedEventCount, 6);

    const cacheRow = await getMetadataCache(METADATA_HASH);
    assert.ok(cacheRow, "sync should write a metadata cache row for the discovered escrow");
    assert.equal(cacheRow.verified, 1);
    assert.ok(cacheRow.payload_json);
    assert.equal(cacheRow.error, null);

    const milestone = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone);
    assert.equal(milestone.metadata_title, "Discovery", "verified payload should enrich milestone projections");

    const health = await getSyncHealthState();
    assert.equal(health.status, "healthy");
    assert.equal(health.lastError, null);
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer records a clean hash mismatch without degrading health", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });
  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({
    metadataUrl,
    verified: false,
    payload: { version: 1, milestones: [{ id: 0, title: "Other deal", description: "different payload" }] },
    error: null,
  }));

  try {
    await syncIndexer();

    const cacheRow = await getMetadataCache(METADATA_HASH);
    assert.ok(cacheRow);
    assert.equal(cacheRow.verified, 0);
    assert.ok(cacheRow.payload_json, "mismatch keeps the loaded payload for ambiguity display");
    assert.equal(cacheRow.error, null);

    const health = await getSyncHealthState();
    assert.equal(health.status, "healthy", "a clean hash mismatch is deal ambiguity, not infrastructure degradation");
    assert.equal(health.lastError, null);
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer degrades on metadata load failure and heals on a later sync", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });
  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({
    metadataUrl,
    verified: false,
    payload: null,
    error: "Metadata request failed with status 503.",
  }));

  try {
    await syncIndexer();

    const degradedHealth = await getSyncHealthState();
    assert.equal(degradedHealth.status, "stale");
    assert.match(degradedHealth.lastError ?? "", /metadata verification degraded/);

    setIndexerMetadataLoader(async (metadataUrl) => ({
      metadataUrl,
      verified: true,
      payload: METADATA_JSON,
      error: null,
    }));

    await syncIndexer();

    const healedRow = await getMetadataCache(METADATA_HASH);
    assert.ok(healedRow);
    assert.equal(healedRow.verified, 1, "failed fetches must be retried on the next sync");

    const healedHealth = await getSyncHealthState();
    assert.equal(healedHealth.status, "healthy");
    assert.equal(healedHealth.lastError, null);
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer refuses to move the cursor backwards when the RPC head regresses", async () => {
  await resetDb();

  const client = createMockClient();
  seedHistory(client, { includeEscrowCreated: true });

  let head = 200n;
  setIndexerPublicClient({ ...client, getBlockNumber: async () => head });
  setIndexerMetadataLoader(async (metadataUrl) => ({ metadataUrl, verified: true, payload: METADATA_JSON, error: null }));

  try {
    await syncIndexer();
    assert.equal((await getSyncHealthState()).lastSuccessfulBlock, 200n);

    head = 1n; // lagging load-balanced public RPC node
    await assert.rejects(() => syncIndexer(), /refusing sync cursor regression/);

    const healthAfterRegression = await getSyncHealthState();
    assert.equal(healthAfterRegression.lastSuccessfulBlock, 200n, "cursor must never move backwards");
    assert.equal(healthAfterRegression.status, "failed");

    head = 201n; // healthy node again
    await syncIndexer();

    const healedHealth = await getSyncHealthState();
    assert.equal(healedHealth.status, "healthy");
    assert.equal(healedHealth.lastSuccessfulBlock, 201n);
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer ignores non-EscrowCreated factory logs", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  client.seed(factoryAddress, [createNonEscrowFactoryLog(50n, makeTxHash(5001), 0)]);

  setIndexerPublicClient(client);

  try {
    const result = await syncIndexer();

    assert.equal(result.insertedEventCount, 0);
    assert.equal(result.escrowsIndexed, 0);
    assert.equal(await getEventCount(), 0);

    const health = await getSyncHealthState();
    assert.equal(health.status, "healthy");
    assert.equal(health.lastSuccessfulBlock, 200n);
  } finally {
    resetIndexerPublicClient();
  }
});

test("syncIndexer ignores escrow logs from unknown addresses and untracked event topics", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;
  const unknownEscrow = makeAddress(777);

  client.seed(factoryAddress, [
    createLog(
      escrowFactoryAbi,
      "EscrowCreated",
      {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 1n,
        metadataHash: METADATA_HASH,
      },
      80n,
      makeTxHash(8001),
      0
    ),
  ]);

  client.seed(ESCROW_ADDRESS, [createUntrackedMilestoneEscrowLog(ESCROW_ADDRESS, 81n, makeTxHash(8002), 0)]);
  client.seed(unknownEscrow, [createUnknownEscrowEventLog(unknownEscrow, 82n, makeTxHash(8003), 0)]);

  setIndexerPublicClient(client);

  try {
    const result = await syncIndexer();

    assert.equal(result.insertedEventCount, 1, "only EscrowCreated should persist");
    assert.equal(await getEventCount(), 1);

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.total_funded, "0");

    const milestone = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone);
    assert.equal(milestone.status, 0);
  } finally {
    resetIndexerPublicClient();
  }
});

test("rebuildIndexerFromPersistedEvents tolerates orphan lifecycle events and still persists healthy outcome", async () => {
  await resetDb();

  const chainId = 31337;
  const client = createMockClient();
  setIndexerPublicClient(client);

  await insertEventRow(chainId, "42", makeTxHash(4200), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: 0, amount: "1000" }));

  await patchSyncHealthState({
    status: "healthy",
    phase: "idle",
    lastSuccessfulBlock: 42n,
    chainHeadSeen: 42n,
    lagBlocks: 0n,
    lastError: null,
  });

  const result = await rebuildIndexerFromPersistedEvents();

  assert.equal(result.replayedEventCount, 1);
  assert.equal(result.escrowsIndexed, 0);
  assert.equal(await getEscrow(31337, ESCROW_ADDRESS), undefined);

  const health = await getSyncHealthState();
  assert.equal(health.status, "healthy");
  assert.equal(health.phase, "idle");

  resetIndexerPublicClient();
});

test("rebuildIndexerFromPersistedEvents fails when payload_json is not an object", async () => {
  await resetDb();

  const chainId = 31337;
  const client = createMockClient();
  setIndexerPublicClient(client);

  await insertEventRow(chainId, "11", makeTxHash(1100), "0", ESCROW_ADDRESS, "EscrowCreated", "Escrow deployed", JSON.stringify(["not", "object"]));

  await patchSyncHealthState({
    status: "healthy",
    phase: "idle",
    lastSuccessfulBlock: 11n,
    chainHeadSeen: 11n,
    lagBlocks: 0n,
    lastError: null,
  });

  await assert.rejects(() => rebuildIndexerFromPersistedEvents(), /Malformed payload_json object/);

  const health = await getSyncHealthState();
  assert.equal(health.status, "failed");
  assert.equal(health.phase, "rebuild_projections");

  resetIndexerPublicClient();
});

test("rebuildIndexerFromPersistedEvents applies dispute lifecycle events and metadata fallback behavior", async () => {
  await resetDb();

  const client = createMockClient();
  const chainId = 31337;
  const metadataHashNoPayload = "0x" + "ab".repeat(32);

  client.seed(deploymentManifest.contracts.escrowFactory.address, []);
  setIndexerPublicClient(client);

  await insertEventRow(
    chainId,
    "10",
    makeTxHash(10000),
    "0",
    ESCROW_ADDRESS,
    "EscrowCreated",
    "Escrow deployed",
    JSON.stringify({
      escrow: ESCROW_ADDRESS,
      buyer: BUYER,
      seller: SELLER,
      arbiter: ARBITER,
      token: TOKEN,
      milestoneCount: "2",
      metadataHash: metadataHashNoPayload,
    })
  );

  await insertEventRow(chainId, "11", makeTxHash(10001), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: "0", amount: "111" }));
  await insertEventRow(chainId, "12", makeTxHash(10002), "0", ESCROW_ADDRESS, "MilestoneSubmitted", "Seller submitted milestone evidence", JSON.stringify({ milestoneId: "0", evidenceHash: zeroHash, submittedAt: "12", reviewDeadline: "112" }));
  await insertEventRow(chainId, "13", makeTxHash(10003), "0", ESCROW_ADDRESS, "MilestoneDisputed", "Buyer opened a dispute", JSON.stringify({ milestoneId: "0", disputeHash: zeroHash }));
  await insertEventRow(chainId, "14", makeTxHash(10004), "0", ESCROW_ADDRESS, "DisputeResolved", "Arbiter resolved disputed milestone", JSON.stringify({ milestoneId: "0", buyerAmount: "0", sellerAmount: "100", feeAmount: "11" }));
  await insertEventRow(chainId, "15", makeTxHash(10005), "0", ESCROW_ADDRESS, "MilestoneCancelled", "Remaining milestone cancelled", JSON.stringify({ milestoneId: "1" }));
  await insertEventRow(chainId, "16", makeTxHash(10006), "0", ESCROW_ADDRESS, "DealCancelled", "Deal cancelled", JSON.stringify({}));

  await upsertMetadataCache({
    metadataHash: metadataHashNoPayload,
    metadataUrl: "mock://degraded",
    verified: false,
    payloadJson: JSON.stringify({ milestones: [{ id: 0, title: 12345, description: "ok" }] }),
    error: "signature mismatch",
    updatedAtBlock: "16",
  });

  try {
    const result = await rebuildIndexerFromPersistedEvents();

    assert.equal(result.replayedEventCount, 7);

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.deal_status, 3);
    assert.equal(escrow.current_milestone_index, 1);
    assert.equal(escrow.active_dispute_milestone_id, null);
    assert.equal(escrow.total_released_to_seller, "100");
    assert.equal(escrow.total_fees_collected, "11");

    const milestone0 = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone0);
    assert.equal(milestone0.status, 7);
    assert.equal(milestone0.amount, "111");
    assert.equal(milestone0.metadata_title, null, "non-string metadata title should fail soft to null");
    assert.equal(milestone0.metadata_description, "ok");

    const milestone1 = await getMilestone(31337, ESCROW_ADDRESS, 1);
    assert.ok(milestone1);
    assert.equal(milestone1.status, 9);

    const health = await getSyncHealthState();
    assert.equal(health.status, "stale");
    assert.match(health.lastError ?? "", /metadata verification degraded/);
  } finally {
    resetIndexerPublicClient();
  }
});

test("rebuildIndexerFromPersistedEvents preserves terminal paidOut milestone against late MilestoneApproved", async () => {
  await resetDb();

  const chainId = 31337;
  const client = createMockClient();
  setIndexerPublicClient(client);

  await insertEventRow(
    chainId,
    "10",
    makeTxHash(12000),
    "0",
    ESCROW_ADDRESS,
    "EscrowCreated",
    "Escrow deployed",
    JSON.stringify({
      escrow: ESCROW_ADDRESS,
      buyer: BUYER,
      seller: SELLER,
      arbiter: ARBITER,
      token: TOKEN,
      milestoneCount: "1",
      metadataHash: METADATA_HASH,
    })
  );
  await insertEventRow(chainId, "11", makeTxHash(12001), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: 0, amount: "1500" }));
  await insertEventRow(chainId, "12", makeTxHash(12002), "0", ESCROW_ADDRESS, "MilestoneClaimed", "Milestone payout finalized", JSON.stringify({ milestoneId: 0, sellerAmount: "1490", feeAmount: "10" }));
  await insertEventRow(chainId, "13", makeTxHash(12003), "0", ESCROW_ADDRESS, "MilestoneApproved", "Buyer approved milestone", JSON.stringify({ milestoneId: 0 }));

  try {
    const result = await rebuildIndexerFromPersistedEvents();
    assert.equal(result.replayedEventCount, 4);

    const milestone = await getMilestone(chainId, ESCROW_ADDRESS, 0);
    assert.ok(milestone);
    assert.equal(milestone.status, 7, "late approval must not downgrade already-terminal payout status");
    assert.equal(milestone.seller_award, "1490");

    const escrow = await getEscrow(chainId, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.total_released_to_seller, "1490");
  } finally {
    resetIndexerPublicClient();
  }
});

async function resetDb() {
  await resetAllTables();
}

function insertEventRow(...params: unknown[]) {
  return dbRun(
    `
      INSERT INTO events (
        chain_id,
        block_number,
        tx_hash,
        log_index,
        escrow_address,
        event_name,
        summary,
        payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    params
  );
}

function createMockClient() {
  const logsByAddress = new Map<string, MockLog[]>();
  const getLogsCalls: Array<{ addresses: string[]; fromBlock?: bigint }> = [];

  return {
    chain: { id: 31337 },
    getBlockNumber: async () => 200n,
    getLogs: async ({ address, fromBlock }: { address: string | readonly string[]; fromBlock?: bigint }) => {
      const addresses = (Array.isArray(address) ? [...address] : [address]).map((item) => item.toLowerCase());
      getLogsCalls.push({ addresses, fromBlock });

      const start = fromBlock ?? 0n;
      const logs = addresses.flatMap((item) => logsByAddress.get(item) ?? []);

      return logs
        .filter((item) => item.blockNumber >= start)
        .sort((a, b) => {
          if (a.blockNumber !== b.blockNumber) {
            return a.blockNumber < b.blockNumber ? -1 : 1;
          }

          if (a.transactionHash !== b.transactionHash) {
            return a.transactionHash.localeCompare(b.transactionHash);
          }

          return a.logIndex - b.logIndex;
        });
    },
    multicall: async () => {
      throw new Error("multicall not expected in event-driven rebuild tests");
    },
    readContract: async () => {
      throw new Error("readContract not expected in event-driven rebuild tests");
    },
    seed(address: string, logs: MockLog[]) {
      const normalizedAddress = address.toLowerCase();
      logsByAddress.set(
        normalizedAddress,
        logs.map((log) => ({
          ...log,
          address: normalizedAddress as Address,
        }))
      );
    },
    getLogsCallCount() {
      return getLogsCalls.length;
    },
    getEscrowGetLogsCallCount() {
      const factoryAddress = deploymentManifest.contracts.escrowFactory.address.toLowerCase();
      return getLogsCalls.filter((call) => !call.addresses.includes(factoryAddress)).length;
    },
    getLogsCalls() {
      return [...getLogsCalls];
    },
  };
}

type MockLog = {
  address?: Address;
  data: `0x${string}`;
  topics: [signature: `0x${string}`, ...args: `0x${string}`[]];
  blockNumber: bigint;
  transactionHash: `0x${string}`;
  logIndex: number;
};

function seedHistory(client: ReturnType<typeof createMockClient>, options: { includeEscrowCreated: boolean }) {
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  const factoryLogs: MockLog[] = [];
  if (options.includeEscrowCreated) {
    factoryLogs.push(
      createLog(escrowFactoryAbi, "EscrowCreated", {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 2n,
        metadataHash: METADATA_HASH,
      }, 100n, "0x1000000000000000000000000000000000000000000000000000000000000100", 0)
    );
  }

  client.seed(factoryAddress, factoryLogs);

  client.seed(ESCROW_ADDRESS, [
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 0n, amount: 1000n }, 101n, "0x1000000000000000000000000000000000000000000000000000000000000101", 0),
    createLog(
      milestoneEscrowAbi,
      "MilestoneSubmitted",
      { milestoneId: 0n, evidenceHash: zeroHash, submittedAt: 102n, reviewDeadline: 202n },
      102n,
      "0x1000000000000000000000000000000000000000000000000000000000000102",
      0
    ),
    createLog(
      milestoneEscrowAbi,
      "MilestoneClaimed",
      { milestoneId: 0n, sellerAmount: 990n, feeAmount: 10n },
      103n,
      "0x1000000000000000000000000000000000000000000000000000000000000103",
      0
    ),
    createLog(milestoneEscrowAbi, "MilestoneApproved", { milestoneId: 0n }, 103n, "0x1000000000000000000000000000000000000000000000000000000000000103", 1),
    createLog(milestoneEscrowAbi, "DealCompleted", {}, 104n, "0x1000000000000000000000000000000000000000000000000000000000000104", 0),
  ]);
}

function createNonEscrowFactoryLog(blockNumber: bigint, txHash: `0x${string}`, logIndex: number): MockLog {
  return createLog(
    escrowFactoryAbi,
    "EscrowCreatedWidened",
    {
      escrow: ESCROW_ADDRESS,
      authorityModelVersion: 1,
      participantCount: 2,
      delegationCount: 0,
    },
    blockNumber,
    txHash,
    logIndex
  );
}

function createUnknownEscrowEventLog(address: Address, blockNumber: bigint, txHash: `0x${string}`, logIndex: number): MockLog {
  return {
    address,
    data: "0x",
    topics: [zeroHash],
    blockNumber,
    transactionHash: txHash,
    logIndex,
  };
}

function createUntrackedMilestoneEscrowLog(address: Address, blockNumber: bigint, txHash: `0x${string}`, logIndex: number): MockLog {
  return createLog(
    milestoneEscrowAbi,
    "WidenedAuthorityConfigured",
    {
      authorityModelVersion: 1,
      participantCount: 2,
      delegationCount: 0,
    },
    blockNumber,
    txHash,
    logIndex
  );
}

function createLog(
  abi: readonly unknown[],
  eventName: string,
  args: Record<string, PrimitiveArg>,
  blockNumber: bigint,
  txHash: `0x${string}`,
  logIndex: number
): MockLog {
  const topics = encodeEventTopics({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    abi: abi as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    eventName: eventName as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args: args as any,
  });

  if (!topics || !Array.isArray(topics) || topics.length === 0 || typeof topics[0] !== "string") {
    throw new Error(`Unable to encode topics for ${eventName}`);
  }

  const encoded = encodeNonIndexedData(eventName, args);

  return {
    data: encoded,
    topics: topics as [signature: `0x${string}`, ...args: `0x${string}`[]],
    blockNumber,
    transactionHash: txHash,
    logIndex,
  };
}

type PrimitiveArg = string | number | bigint | boolean;

function encodeNonIndexedData(eventName: string, args: Record<string, PrimitiveArg>): `0x${string}` {
  if (eventName === "EscrowCreated") {
    const arbiter = String(args.arbiter ?? zeroAddress);
    const token = String(args.token ?? zeroAddress);
    const milestoneCount = BigInt(args.milestoneCount ?? 0n);
    const metadataHash = String(args.metadataHash ?? zeroHash);

    return padAddress(arbiter) + padAddress(token).slice(2) + padUint(milestoneCount).slice(2) + metadataHash.slice(2) as `0x${string}`;
  }

  if (eventName === "EscrowCreatedWidened") {
    return (padUint(BigInt(args.participantCount ?? 0n)) + padUint(BigInt(args.delegationCount ?? 0n)).slice(2)) as `0x${string}`;
  }

  if (eventName === "MilestoneFunded") {
    return padUint(BigInt(args.amount ?? 0n));
  }

  if (eventName === "MilestoneSubmitted") {
    return (
      (args.evidenceHash as string) +
      padUint(BigInt(args.submittedAt ?? 0n)).slice(2) +
      padUint(BigInt(args.reviewDeadline ?? 0n)).slice(2)
    ) as `0x${string}`;
  }

  if (eventName === "MilestoneClaimed") {
    return (padUint(BigInt(args.sellerAmount ?? 0n)) + padUint(BigInt(args.feeAmount ?? 0n)).slice(2)) as `0x${string}`;
  }

  if (eventName === "MilestoneReclaimed" || eventName === "PayoutCredited" || eventName === "Withdrawn") {
    return padUint(BigInt(args.amount ?? 0n));
  }

  if (eventName === "MilestoneDisputed") {
    return (args.disputeHash as `0x${string}`) ?? zeroHash;
  }

  if (eventName === "DisputeSettlementProposed") {
    return (padUint(BigInt(args.buyerAmount ?? 0n)) + padUint(BigInt(args.sellerAmount ?? 0n)).slice(2)) as `0x${string}`;
  }

  if (eventName === "DisputeTimeoutResolved") {
    return padUint(BigInt(args.fallbackApplied ?? 0n));
  }

  if (eventName === "DisputeResolved") {
    return (
      padUint(BigInt(args.buyerAmount ?? 0n)) +
      padUint(BigInt(args.sellerAmount ?? 0n)).slice(2) +
      padUint(BigInt(args.feeAmount ?? 0n)).slice(2)
    ) as `0x${string}`;
  }

  if (eventName === "WidenedAuthorityConfigured") {
    return (padUint(BigInt(args.participantCount ?? 0n)) + padUint(BigInt(args.delegationCount ?? 0n)).slice(2)) as `0x${string}`;
  }

  return "0x";
}

function makeAddress(index: number): Address {
  return `0x${index.toString(16).padStart(40, "0")}` as Address;
}

function makeTxHash(index: number): `0x${string}` {
  return `0x${index.toString(16).padStart(64, "0")}`;
}

function padAddress(value: string): `0x${string}` {
  const raw = value.toLowerCase().replace(/^0x/, "");
  return `0x${raw.padStart(64, "0")}`;
}

function padUint(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

test("syncIndexer projects MilestoneReclaimed as a full refund and keeps PayoutCredited/Withdrawn timeline-only", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  client.seed(factoryAddress, [
    createLog(
      escrowFactoryAbi,
      "EscrowCreated",
      {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 2n,
        metadataHash: METADATA_HASH,
      },
      100n,
      makeTxHash(13000),
      0
    ),
  ]);

  client.seed(ESCROW_ADDRESS, [
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 0n, amount: 1000n }, 101n, makeTxHash(13001), 0),
    createLog(milestoneEscrowAbi, "MilestoneReclaimed", { milestoneId: 0n, amount: 1000n }, 150n, makeTxHash(13002), 0),
    createLog(milestoneEscrowAbi, "PayoutCredited", { recipient: BUYER, amount: 1000n }, 150n, makeTxHash(13002), 1),
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 1n, amount: 500n }, 151n, makeTxHash(13003), 0),
    createLog(milestoneEscrowAbi, "MilestoneReclaimed", { milestoneId: 1n, amount: 500n }, 190n, makeTxHash(13004), 0),
    createLog(milestoneEscrowAbi, "PayoutCredited", { recipient: BUYER, amount: 500n }, 190n, makeTxHash(13004), 1),
    createLog(milestoneEscrowAbi, "DealCompleted", {}, 190n, makeTxHash(13004), 2),
    createLog(milestoneEscrowAbi, "Withdrawn", { recipient: BUYER, amount: 1500n }, 195n, makeTxHash(13005), 0),
  ]);

  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({ metadataUrl, verified: true, payload: METADATA_JSON, error: null }));

  try {
    const result = await syncIndexer();
    assert.equal(result.insertedEventCount, 9);

    const milestone0 = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone0);
    assert.equal(milestone0.status, 8, "reclaim must finalize the milestone as Refunded");
    assert.equal(milestone0.buyer_award, "1000");
    assert.equal(milestone0.seller_award, "0");

    const milestone1 = await getMilestone(31337, ESCROW_ADDRESS, 1);
    assert.ok(milestone1);
    assert.equal(milestone1.status, 8);
    assert.equal(milestone1.buyer_award, "500");

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.total_funded, "1500");
    assert.equal(escrow.total_refunded_to_buyer, "1500");
    assert.equal(escrow.total_released_to_seller, "0");
    assert.equal(escrow.total_fees_collected, "0");
    assert.equal(escrow.current_milestone_index, 1, "reclaim of a non-last milestone advances the index");
    assert.equal(escrow.deal_status, dealStatusCompleted, "DealCompleted emitted with the last reclaim completes the deal");

    const timeline = await getTimeline(31337, ESCROW_ADDRESS);
    const summariesByEvent = new Map(timeline.map((row) => [row.event_name, row.summary]));
    assert.equal(summariesByEvent.get("MilestoneReclaimed"), "Buyer reclaimed unsubmitted milestone funds");
    assert.equal(summariesByEvent.get("PayoutCredited"), "Payout credited for withdrawal");
    assert.equal(summariesByEvent.get("Withdrawn"), "Recipient withdrew available funds");
    assert.equal(timeline.filter((row) => row.event_name === "PayoutCredited").length, 2);
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("rebuildIndexerFromPersistedEvents advances past a reclaimed milestone without completing the deal early", async () => {
  await resetDb();

  const chainId = 31337;
  const client = createMockClient();
  setIndexerPublicClient(client);

  await insertEventRow(
    chainId,
    "10",
    makeTxHash(14000),
    "0",
    ESCROW_ADDRESS,
    "EscrowCreated",
    "Escrow deployed",
    JSON.stringify({
      escrow: ESCROW_ADDRESS,
      buyer: BUYER,
      seller: SELLER,
      arbiter: ARBITER,
      token: TOKEN,
      milestoneCount: "2",
      metadataHash: METADATA_HASH,
    })
  );
  await insertEventRow(chainId, "11", makeTxHash(14001), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: "0", amount: "700" }));
  await insertEventRow(chainId, "12", makeTxHash(14002), "0", ESCROW_ADDRESS, "MilestoneReclaimed", "Buyer reclaimed unsubmitted milestone funds", JSON.stringify({ milestoneId: "0", amount: "700" }));
  await insertEventRow(chainId, "12", makeTxHash(14002), "1", ESCROW_ADDRESS, "PayoutCredited", "Payout credited for withdrawal", JSON.stringify({ recipient: BUYER, amount: "700" }));

  await upsertMetadataCache({
    metadataHash: METADATA_HASH,
    metadataUrl: "mock://metadata",
    verified: true,
    payloadJson: JSON.stringify(METADATA_JSON),
    error: null,
    updatedAtBlock: "12",
  });

  try {
    const result = await rebuildIndexerFromPersistedEvents();
    assert.equal(result.replayedEventCount, 4);

    const milestone0 = await getMilestone(chainId, ESCROW_ADDRESS, 0);
    assert.ok(milestone0);
    assert.equal(milestone0.status, 8);
    assert.equal(milestone0.buyer_award, "700");

    const milestone1 = await getMilestone(chainId, ESCROW_ADDRESS, 1);
    assert.ok(milestone1);
    assert.equal(milestone1.status, 0, "next milestone stays untouched by the reclaim");

    const escrow = await getEscrow(chainId, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.current_milestone_index, 1);
    assert.equal(escrow.deal_status, 1, "deal stays active until a DealCompleted event arrives");
    assert.equal(escrow.total_refunded_to_buyer, "700");
  } finally {
    resetIndexerPublicClient();
  }
});

test("syncIndexer clamps a maliciously large milestoneCount on EscrowCreated", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  client.seed(factoryAddress, [
    createLog(
      escrowFactoryAbi,
      "EscrowCreated",
      {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 1_000_000n,
        metadataHash: METADATA_HASH,
      },
      80n,
      makeTxHash(9001),
      0
    ),
  ]);

  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({ metadataUrl, verified: true, payload: METADATA_JSON, error: null }));

  try {
    await syncIndexer();

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow, "escrow should still be indexed");

    // Placeholder milestones are clamped to the cap (256): id 0 exists, id 256+ does not.
    assert.ok(await getMilestone(31337, ESCROW_ADDRESS, 0), "milestone 0 should exist");
    assert.equal(await getMilestone(31337, ESCROW_ADDRESS, 256), undefined, "milestones beyond the cap must not be created");
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer keeps SR-03 settlement events timeline-only and projects a parked consent settlement", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  client.seed(factoryAddress, [
    createLog(
      escrowFactoryAbi,
      "EscrowCreated",
      {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 2n,
        metadataHash: METADATA_HASH,
      },
      100n,
      makeTxHash(15000),
      0
    ),
  ]);

  client.seed(ESCROW_ADDRESS, [
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 0n, amount: 1000n }, 101n, makeTxHash(15001), 0),
    createLog(milestoneEscrowAbi, "MilestoneSubmitted", { milestoneId: 0n, evidenceHash: zeroHash, submittedAt: 101n, reviewDeadline: 901n }, 102n, makeTxHash(15002), 0),
    createLog(milestoneEscrowAbi, "MilestoneDisputed", { milestoneId: 0n, disputeHash: makeTxHash(7777) }, 103n, makeTxHash(15003), 0),
    // Parked dispute: milestone 1 progresses to payout while the dispute on 0 is open.
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 1n, amount: 500n }, 104n, makeTxHash(15004), 0),
    createLog(milestoneEscrowAbi, "MilestoneSubmitted", { milestoneId: 1n, evidenceHash: zeroHash, submittedAt: 104n, reviewDeadline: 904n }, 105n, makeTxHash(15005), 0),
    createLog(milestoneEscrowAbi, "MilestoneClaimed", { milestoneId: 1n, sellerAmount: 495n, feeAmount: 5n }, 106n, makeTxHash(15006), 0),
    createLog(milestoneEscrowAbi, "MilestoneApproved", { milestoneId: 1n }, 106n, makeTxHash(15006), 1),
    // Mutual-consent settlement of the parked dispute.
    createLog(milestoneEscrowAbi, "DisputeSettlementProposed", { milestoneId: 0n, proposer: SELLER, buyerAmount: 500n, sellerAmount: 500n }, 107n, makeTxHash(15007), 0),
    createLog(milestoneEscrowAbi, "DisputeConsentSettled", { milestoneId: 0n }, 108n, makeTxHash(15008), 0),
    createLog(milestoneEscrowAbi, "DisputeResolved", { milestoneId: 0n, buyerAmount: 500n, sellerAmount: 500n, feeAmount: 5n }, 108n, makeTxHash(15008), 1),
    createLog(milestoneEscrowAbi, "DealCompleted", {}, 108n, makeTxHash(15008), 2),
  ]);

  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({ metadataUrl, verified: true, payload: METADATA_JSON, error: null }));

  try {
    const result = await syncIndexer();
    assert.equal(result.insertedEventCount, 12);

    const milestone0 = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone0);
    assert.equal(milestone0.status, 7, "consent settlement with sellerAmount > 0 finalizes as PaidOut");
    assert.equal(milestone0.buyer_award, "500");
    assert.equal(milestone0.seller_award, "500");

    const milestone1 = await getMilestone(31337, ESCROW_ADDRESS, 1);
    assert.ok(milestone1);
    assert.equal(milestone1.status, 7);

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.active_dispute_milestone_id, null);
    assert.equal(escrow.current_milestone_index, 1);
    assert.equal(escrow.deal_status, dealStatusCompleted);

    const timeline = await getTimeline(31337, ESCROW_ADDRESS);
    const summariesByEvent = new Map(timeline.map((row) => [row.event_name, row.summary]));
    assert.equal(summariesByEvent.get("DisputeSettlementProposed"), "Principal proposed a dispute settlement split");
    assert.equal(summariesByEvent.get("DisputeConsentSettled"), "Dispute settled by mutual consent");
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("syncIndexer records DisputeTimeoutResolved as timeline-only context for a fallback refund", async () => {
  await resetDb();

  const client = createMockClient();
  const factoryAddress = deploymentManifest.contracts.escrowFactory.address;

  client.seed(factoryAddress, [
    createLog(
      escrowFactoryAbi,
      "EscrowCreated",
      {
        escrow: ESCROW_ADDRESS,
        buyer: BUYER,
        seller: SELLER,
        arbiter: ARBITER,
        token: TOKEN,
        milestoneCount: 1n,
        metadataHash: METADATA_HASH,
      },
      100n,
      makeTxHash(16000),
      0
    ),
  ]);

  client.seed(ESCROW_ADDRESS, [
    createLog(milestoneEscrowAbi, "MilestoneFunded", { milestoneId: 0n, amount: 1000n }, 101n, makeTxHash(16001), 0),
    createLog(milestoneEscrowAbi, "MilestoneSubmitted", { milestoneId: 0n, evidenceHash: zeroHash, submittedAt: 101n, reviewDeadline: 901n }, 102n, makeTxHash(16002), 0),
    createLog(milestoneEscrowAbi, "MilestoneDisputed", { milestoneId: 0n, disputeHash: makeTxHash(8888) }, 103n, makeTxHash(16003), 0),
    createLog(milestoneEscrowAbi, "DisputeTimeoutResolved", { milestoneId: 0n, fallbackApplied: 0n }, 110n, makeTxHash(16004), 0),
    createLog(milestoneEscrowAbi, "DisputeResolved", { milestoneId: 0n, buyerAmount: 1000n, sellerAmount: 0n, feeAmount: 0n }, 110n, makeTxHash(16004), 1),
    createLog(milestoneEscrowAbi, "DealCompleted", {}, 110n, makeTxHash(16004), 2),
  ]);

  setIndexerPublicClient(client);
  setIndexerMetadataLoader(async (metadataUrl) => ({ metadataUrl, verified: true, payload: METADATA_JSON, error: null }));

  try {
    const result = await syncIndexer();
    assert.equal(result.insertedEventCount, 7);

    const milestone = await getMilestone(31337, ESCROW_ADDRESS, 0);
    assert.ok(milestone);
    assert.equal(milestone.status, 8, "RefundBuyer fallback (sellerAmount = 0) finalizes as Refunded");
    assert.equal(milestone.buyer_award, "1000");
    assert.equal(milestone.seller_award, "0");

    const escrow = await getEscrow(31337, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.active_dispute_milestone_id, null);
    assert.equal(escrow.total_refunded_to_buyer, "1000");
    assert.equal(escrow.deal_status, dealStatusCompleted);

    const timeline = await getTimeline(31337, ESCROW_ADDRESS);
    const summariesByEvent = new Map(timeline.map((row) => [row.event_name, row.summary]));
    assert.equal(summariesByEvent.get("DisputeTimeoutResolved"), "Dispute resolved by timeout fallback");
  } finally {
    resetIndexerPublicClient();
    resetIndexerMetadataLoader();
  }
});

test("rebuildIndexerFromPersistedEvents projects a parked dispute: later milestones progress while the dispute stays open", async () => {
  await resetDb();

  const chainId = 31337;
  const client = createMockClient();
  setIndexerPublicClient(client);

  await insertEventRow(
    chainId,
    "10",
    makeTxHash(17000),
    "0",
    ESCROW_ADDRESS,
    "EscrowCreated",
    "Escrow deployed",
    JSON.stringify({
      escrow: ESCROW_ADDRESS,
      buyer: BUYER,
      seller: SELLER,
      arbiter: ARBITER,
      token: TOKEN,
      milestoneCount: "2",
      metadataHash: METADATA_HASH,
    })
  );
  await insertEventRow(chainId, "11", makeTxHash(17001), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: "0", amount: "1000" }));
  await insertEventRow(chainId, "12", makeTxHash(17002), "0", ESCROW_ADDRESS, "MilestoneSubmitted", "Seller submitted milestone evidence", JSON.stringify({ milestoneId: "0", evidenceHash: zeroHash, submittedAt: "12", reviewDeadline: "912" }));
  // SR-03: openDispute parks milestone 0 and advances the chain index to 1.
  await insertEventRow(chainId, "13", makeTxHash(17003), "0", ESCROW_ADDRESS, "MilestoneDisputed", "Buyer opened a dispute", JSON.stringify({ milestoneId: "0", disputeHash: makeTxHash(9999) }));
  await insertEventRow(chainId, "14", makeTxHash(17004), "0", ESCROW_ADDRESS, "MilestoneFunded", "Buyer funded milestone", JSON.stringify({ milestoneId: "1", amount: "500" }));
  await insertEventRow(chainId, "15", makeTxHash(17005), "0", ESCROW_ADDRESS, "MilestoneSubmitted", "Seller submitted milestone evidence", JSON.stringify({ milestoneId: "1", evidenceHash: zeroHash, submittedAt: "15", reviewDeadline: "915" }));
  await insertEventRow(chainId, "16", makeTxHash(17006), "0", ESCROW_ADDRESS, "MilestoneClaimed", "Milestone payout finalized", JSON.stringify({ milestoneId: "1", sellerAmount: "495", feeAmount: "5" }));
  await insertEventRow(chainId, "16", makeTxHash(17006), "1", ESCROW_ADDRESS, "MilestoneApproved", "Buyer approved milestone", JSON.stringify({ milestoneId: "1" }));

  await upsertMetadataCache({
    metadataHash: METADATA_HASH,
    metadataUrl: "mock://metadata",
    verified: true,
    payloadJson: JSON.stringify(METADATA_JSON),
    error: null,
    updatedAtBlock: "16",
  });

  try {
    const result = await rebuildIndexerFromPersistedEvents();
    assert.equal(result.replayedEventCount, 8);

    const milestone0 = await getMilestone(chainId, ESCROW_ADDRESS, 0);
    assert.ok(milestone0);
    assert.equal(milestone0.status, 5, "the parked milestone stays Disputed until a settlement path resolves it");

    const milestone1 = await getMilestone(chainId, ESCROW_ADDRESS, 1);
    assert.ok(milestone1);
    assert.equal(milestone1.status, 7, "milestone 1 progresses to payout during the open dispute");
    assert.equal(milestone1.seller_award, "495");

    const escrow = await getEscrow(chainId, ESCROW_ADDRESS);
    assert.ok(escrow);
    assert.equal(escrow.current_milestone_index, 1, "the index advances past the parked dispute at openDispute");
    assert.equal(escrow.active_dispute_milestone_id, "0", "the dispute stays open behind the index");
    assert.equal(escrow.deal_status, 1, "the deal cannot complete while a dispute is open");
  } finally {
    resetIndexerPublicClient();
  }
});

test("deriveActorDetails attributes DisputeSettlementProposed to the proposer principal and stays conservative otherwise", () => {
  const participants = {
    buyer_address: BUYER,
    seller_address: SELLER,
    arbiter_address: ARBITER,
  };

  const sellerProposal = deriveActorDetails("DisputeSettlementProposed", participants, {
    payload: { milestoneId: "0", proposer: SELLER, buyerAmount: "500", sellerAmount: "500" },
  });
  assert.deepEqual(sellerProposal, { address: SELLER, role: "seller" });

  const buyerProposal = deriveActorDetails("DisputeSettlementProposed", participants, {
    payload: { milestoneId: "0", proposer: BUYER.toUpperCase().replace("0X", "0x"), buyerAmount: "500", sellerAmount: "500" },
  });
  assert.deepEqual(buyerProposal, { address: BUYER, role: "buyer" });

  const unknownProposer = deriveActorDetails("DisputeSettlementProposed", participants, {
    payload: { milestoneId: "0", proposer: TOKEN, buyerAmount: "500", sellerAmount: "500" },
  });
  assert.equal(unknownProposer, null);

  const missingProposer = deriveActorDetails("DisputeSettlementProposed", participants, { payload: { milestoneId: "0" } });
  assert.equal(missingProposer, null);

  const missingParticipants = deriveActorDetails("DisputeSettlementProposed", undefined, {
    payload: { milestoneId: "0", proposer: SELLER },
  });
  assert.equal(missingParticipants, null);

  // Consent acceptance and timeout resolution can come from either principal —
  // never guessed.
  assert.equal(deriveActorRole("DisputeConsentSettled"), null);
  assert.equal(deriveActorRole("DisputeTimeoutResolved"), null);
  assert.equal(deriveActorDetails("DisputeConsentSettled", participants), null);
  assert.equal(deriveActorDetails("DisputeTimeoutResolved", participants), null);

  assert.equal(summarizeTimelineEvent("DisputeSettlementProposed"), "Principal proposed a dispute settlement split");
  assert.equal(summarizeTimelineEvent("DisputeConsentSettled"), "Dispute settled by mutual consent");
  assert.equal(summarizeTimelineEvent("DisputeTimeoutResolved"), "Dispute resolved by timeout fallback");
});
