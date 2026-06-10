import { dbAll, dbExec, dbGet, dbRun } from "./db.js";

export type EscrowRow = {
  chain_id: number;
  address: string;
  buyer_address: string;
  seller_address: string;
  arbiter_address: string;
  token_address: string;
  metadata_hash: string;
  milestone_count: number;
  deal_status: number;
  current_milestone_index: number;
  active_dispute_milestone_id: string | null;
  total_funded: string;
  total_released_to_seller: string;
  total_refunded_to_buyer: string;
  total_fees_collected: string;
  created_at_block: string;
  updated_at_block: string;
};

export type MilestoneRow = {
  chain_id: number;
  escrow_address: string;
  milestone_id: number;
  amount: string;
  status: number;
  review_window_seconds: number;
  submitted_at: string;
  review_deadline: string;
  evidence_hash: string;
  dispute_hash: string;
  buyer_award: string;
  seller_award: string;
  metadata_title: string | null;
  metadata_description: string | null;
};

export type EventRow = {
  chain_id: number;
  block_number: string;
  tx_hash: string;
  log_index: string;
  escrow_address: string;
  event_name: string;
  summary: string;
  payload_json: string;
};

function normalizeChainAndAddress(chainId: number, address: string) {
  return {
    chainId,
    address: address.toLowerCase(),
  };
}

export async function upsertEscrow(input: {
  chainId: number;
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
  totalFunded: string;
  totalReleasedToSeller: string;
  totalRefundedToBuyer: string;
  totalFeesCollected: string;
  createdAtBlock: string;
  updatedAtBlock: string;
}): Promise<void> {
  const key = normalizeChainAndAddress(input.chainId, input.address);

  await dbRun(
    `
      INSERT INTO escrows (
        chain_id,
        address,
        buyer_address,
        seller_address,
        arbiter_address,
        token_address,
        metadata_hash,
        milestone_count,
        deal_status,
        current_milestone_index,
        active_dispute_milestone_id,
        total_funded,
        total_released_to_seller,
        total_refunded_to_buyer,
        total_fees_collected,
        created_at_block,
        updated_at_block
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (chain_id, address) DO UPDATE SET
        buyer_address = excluded.buyer_address,
        seller_address = excluded.seller_address,
        arbiter_address = excluded.arbiter_address,
        token_address = excluded.token_address,
        metadata_hash = excluded.metadata_hash,
        milestone_count = excluded.milestone_count,
        deal_status = excluded.deal_status,
        current_milestone_index = excluded.current_milestone_index,
        active_dispute_milestone_id = excluded.active_dispute_milestone_id,
        total_funded = excluded.total_funded,
        total_released_to_seller = excluded.total_released_to_seller,
        total_refunded_to_buyer = excluded.total_refunded_to_buyer,
        total_fees_collected = excluded.total_fees_collected,
        updated_at_block = excluded.updated_at_block
    `,
    [
      key.chainId,
      key.address,
      input.buyerAddress,
      input.sellerAddress,
      input.arbiterAddress,
      input.tokenAddress,
      input.metadataHash,
      input.milestoneCount,
      input.dealStatus,
      input.currentMilestoneIndex,
      input.activeDisputeMilestoneId,
      input.totalFunded,
      input.totalReleasedToSeller,
      input.totalRefundedToBuyer,
      input.totalFeesCollected,
      input.createdAtBlock,
      input.updatedAtBlock,
    ]
  );
}

export async function upsertMilestone(input: {
  chainId: number;
  escrowAddress: string;
  milestoneId: number;
  amount: string;
  status: number;
  reviewWindowSeconds: number;
  submittedAt: string;
  reviewDeadline: string;
  evidenceHash: string;
  disputeHash: string;
  buyerAward: string;
  sellerAward: string;
  metadataTitle: string | null;
  metadataDescription: string | null;
}): Promise<void> {
  const key = normalizeChainAndAddress(input.chainId, input.escrowAddress);

  await dbRun(
    `
      INSERT INTO milestones (
        chain_id,
        escrow_address,
        milestone_id,
        amount,
        status,
        review_window_seconds,
        submitted_at,
        review_deadline,
        evidence_hash,
        dispute_hash,
        buyer_award,
        seller_award,
        metadata_title,
        metadata_description
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (chain_id, escrow_address, milestone_id) DO UPDATE SET
        amount = excluded.amount,
        status = excluded.status,
        review_window_seconds = excluded.review_window_seconds,
        submitted_at = excluded.submitted_at,
        review_deadline = excluded.review_deadline,
        evidence_hash = excluded.evidence_hash,
        dispute_hash = excluded.dispute_hash,
        buyer_award = excluded.buyer_award,
        seller_award = excluded.seller_award,
        metadata_title = excluded.metadata_title,
        metadata_description = excluded.metadata_description
    `,
    [
      key.chainId,
      key.address,
      input.milestoneId,
      input.amount,
      input.status,
      input.reviewWindowSeconds,
      input.submittedAt,
      input.reviewDeadline,
      input.evidenceHash,
      input.disputeHash,
      input.buyerAward,
      input.sellerAward,
      input.metadataTitle,
      input.metadataDescription,
    ]
  );
}

export async function insertEvent(input: {
  chainId: number;
  blockNumber: string;
  txHash: string;
  logIndex: string;
  escrowAddress: string;
  eventName: string;
  summary: string;
  payloadJson: string;
}): Promise<boolean> {
  const result = await dbRun(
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
      ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING
    `,
    [
      input.chainId,
      input.blockNumber,
      input.txHash,
      input.logIndex,
      input.escrowAddress.toLowerCase(),
      input.eventName,
      input.summary,
      input.payloadJson,
    ]
  );

  return result.changes === 1;
}

export async function getEscrow(chainId: number, address: string): Promise<EscrowRow | undefined> {
  const key = normalizeChainAndAddress(chainId, address);
  return dbGet<EscrowRow>("SELECT * FROM escrows WHERE chain_id = ? AND address = ?", [key.chainId, key.address]);
}

export async function getMilestone(chainId: number, address: string, milestoneId: number): Promise<MilestoneRow | undefined> {
  const key = normalizeChainAndAddress(chainId, address);
  return dbGet<MilestoneRow>(
    "SELECT * FROM milestones WHERE chain_id = ? AND escrow_address = ? AND milestone_id = ?",
    [key.chainId, key.address, milestoneId]
  );
}

export async function listMilestones(chainId: number, address: string): Promise<MilestoneRow[]> {
  const key = normalizeChainAndAddress(chainId, address);
  return dbAll<MilestoneRow>(
    `
      SELECT * FROM milestones
      WHERE chain_id = ? AND escrow_address = ?
      ORDER BY milestone_id ASC
    `,
    [key.chainId, key.address]
  );
}

export async function getTimeline(chainId: number, address: string): Promise<EventRow[]> {
  const key = normalizeChainAndAddress(chainId, address);
  return dbAll<EventRow>(
    `
      SELECT * FROM events
      WHERE chain_id = ? AND escrow_address = ?
      ORDER BY CAST(block_number AS BIGINT) ASC, CAST(log_index AS BIGINT) ASC
    `,
    [key.chainId, key.address]
  );
}

export async function getEscrowParticipants(
  chainId: number,
  address: string
): Promise<
  | {
      buyer_address: string;
      seller_address: string;
      arbiter_address: string;
    }
  | undefined
> {
  const key = normalizeChainAndAddress(chainId, address);
  return dbGet(
    `
      SELECT buyer_address, seller_address, arbiter_address
      FROM escrows
      WHERE chain_id = ? AND address = ?
    `,
    [key.chainId, key.address]
  );
}

export async function listKnownEscrows(chainId: number): Promise<string[]> {
  const rows = await dbAll<{ address: string }>("SELECT address FROM escrows WHERE chain_id = ?", [chainId]);
  return rows.map((row) => row.address);
}

export async function listAllEvents(chainId: number): Promise<EventRow[]> {
  return dbAll<EventRow>(
    `
      SELECT * FROM events
      WHERE chain_id = ?
      ORDER BY CAST(block_number AS BIGINT) ASC, CAST(log_index AS BIGINT) ASC
    `,
    [chainId]
  );
}

export async function getEventCount(chainId?: number): Promise<number> {
  if (chainId === undefined) {
    const row = await dbGet<{ count: number }>("SELECT COUNT(*) AS count FROM events");
    return row?.count ?? 0;
  }

  const row = await dbGet<{ count: number }>("SELECT COUNT(*) AS count FROM events WHERE chain_id = ?", [chainId]);
  return row?.count ?? 0;
}

export async function clearDerivedReadModels(): Promise<void> {
  await dbExec(`
    DELETE FROM milestones;
    DELETE FROM escrows;
    DELETE FROM user_role_stats;
  `);
}

export async function clearMetadataCache(): Promise<void> {
  await dbExec("DELETE FROM metadata_cache;");
}

export async function upsertUserRoleStats(input: {
  address: string;
  role: string;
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
  updatedAtBlock: string;
}): Promise<void> {
  await dbRun(
    `
      INSERT INTO user_role_stats (
        address,
        role,
        completed_deals_count,
        completed_milestones_count,
        dispute_count,
        dispute_wins_count,
        dispute_losses_count,
        resolved_dispute_count,
        unresolved_dispute_count,
        dispute_split_count,
        cancellation_count,
        total_volume,
        updated_at_block
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (address, role) DO UPDATE SET
        completed_deals_count = excluded.completed_deals_count,
        completed_milestones_count = excluded.completed_milestones_count,
        dispute_count = excluded.dispute_count,
        dispute_wins_count = excluded.dispute_wins_count,
        dispute_losses_count = excluded.dispute_losses_count,
        resolved_dispute_count = excluded.resolved_dispute_count,
        unresolved_dispute_count = excluded.unresolved_dispute_count,
        dispute_split_count = excluded.dispute_split_count,
        cancellation_count = excluded.cancellation_count,
        total_volume = excluded.total_volume,
        updated_at_block = excluded.updated_at_block
    `,
    [
      input.address.toLowerCase(),
      input.role,
      input.completedDealsCount,
      input.completedMilestonesCount,
      input.disputeCount,
      input.disputeWinsCount,
      input.disputeLossesCount,
      input.resolvedDisputeCount,
      input.unresolvedDisputeCount,
      input.disputeSplitCount,
      input.cancellationCount,
      input.totalVolume,
      input.updatedAtBlock,
    ]
  );
}

export type UserRoleStatsRow = {
  address: string;
  role: string;
  completed_deals_count: number;
  completed_milestones_count: number;
  dispute_count: number;
  dispute_wins_count: number;
  dispute_losses_count: number;
  resolved_dispute_count: number;
  unresolved_dispute_count: number;
  dispute_split_count: number;
  cancellation_count: number;
  total_volume: string;
  updated_at_block: string;
};

export async function getUserRoleStats(address: string): Promise<UserRoleStatsRow[]> {
  return dbAll<UserRoleStatsRow>(
    `
      SELECT * FROM user_role_stats
      WHERE address = ?
    `,
    [address.toLowerCase()]
  );
}

export async function upsertMetadataCache(input: {
  metadataHash: string;
  metadataUrl: string;
  verified: boolean;
  payloadJson: string | null;
  error: string | null;
  updatedAtBlock: string;
}): Promise<void> {
  await dbRun(
    `
      INSERT INTO metadata_cache (
        metadata_hash,
        metadata_url,
        verified,
        payload_json,
        error,
        updated_at_block
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (metadata_hash) DO UPDATE SET
        metadata_url = excluded.metadata_url,
        verified = excluded.verified,
        payload_json = excluded.payload_json,
        error = excluded.error,
        updated_at_block = excluded.updated_at_block
    `,
    [
      input.metadataHash,
      input.metadataUrl,
      input.verified ? 1 : 0,
      input.payloadJson,
      input.error,
      input.updatedAtBlock,
    ]
  );
}

export type MetadataCacheRow = {
  metadata_hash: string;
  metadata_url: string;
  verified: number;
  payload_json: string | null;
  error: string | null;
  updated_at_block: string;
};

export async function getMetadataCache(metadataHash: string): Promise<MetadataCacheRow | undefined> {
  return dbGet<MetadataCacheRow>("SELECT * FROM metadata_cache WHERE metadata_hash = ?", [metadataHash]);
}

export type DiscoveryMilestoneSummary = {
  totalCount: number;
  submittedCount: number;
  terminalCount: number;
};

export type DiscoveryParticipantRoleStats = {
  buyer: UserRoleStatsRow[];
  seller: UserRoleStatsRow[];
  arbiter: UserRoleStatsRow[];
};

export type DiscoveryAggregateRow = {
  identity: {
    chainId: number;
    address: string;
    key: string;
  };
  escrow: EscrowRow;
  milestones: DiscoveryMilestoneSummary;
  currentMilestone: MilestoneRow | null;
  metadataCache: MetadataCacheRow | null;
  roleStats: DiscoveryParticipantRoleStats;
};

export async function listMetadataCache(): Promise<MetadataCacheRow[]> {
  return dbAll<MetadataCacheRow>("SELECT * FROM metadata_cache");
}

export async function listEscrowsByChain(chainId: number): Promise<EscrowRow[]> {
  return dbAll<EscrowRow>(
    `
      SELECT * FROM escrows
      WHERE chain_id = ?
      ORDER BY CAST(updated_at_block AS BIGINT) DESC, address ASC
    `,
    [chainId]
  );
}

async function queryRowsForEscrowAddresses(chainId: number, escrowAddresses: string[]): Promise<MilestoneRow[]> {
  if (escrowAddresses.length === 0) {
    return [];
  }

  const placeholders = escrowAddresses.map(() => "?").join(", ");
  return dbAll<MilestoneRow>(
    `
      SELECT * FROM milestones
      WHERE chain_id = ? AND escrow_address IN (${placeholders})
    `,
    [chainId, ...escrowAddresses]
  );
}

async function queryRowsForMetadataHashes(metadataHashes: string[]): Promise<MetadataCacheRow[]> {
  if (metadataHashes.length === 0) {
    return [];
  }

  const placeholders = metadataHashes.map(() => "?").join(", ");
  return dbAll<MetadataCacheRow>(
    `
      SELECT * FROM metadata_cache
      WHERE metadata_hash IN (${placeholders})
    `,
    metadataHashes
  );
}

async function queryRowsForParticipantAddresses(addresses: string[]): Promise<UserRoleStatsRow[]> {
  if (addresses.length === 0) {
    return [];
  }

  const placeholders = addresses.map(() => "?").join(", ");
  return dbAll<UserRoleStatsRow>(
    `
      SELECT * FROM user_role_stats
      WHERE address IN (${placeholders})
    `,
    addresses
  );
}

export async function listDiscoveryAggregates(chainId: number): Promise<DiscoveryAggregateRow[]> {
  const escrows = await listEscrowsByChain(chainId);
  const escrowAddresses = escrows.map((escrow) => escrow.address);
  const metadataHashes = Array.from(new Set(escrows.map((escrow) => escrow.metadata_hash)));
  const participantAddresses = Array.from(
    new Set(
      escrows.flatMap((escrow) => [escrow.buyer_address.toLowerCase(), escrow.seller_address.toLowerCase(), escrow.arbiter_address.toLowerCase()])
    )
  );

  const milestoneRows = await queryRowsForEscrowAddresses(chainId, escrowAddresses);
  const metadataRows = await queryRowsForMetadataHashes(metadataHashes);
  const participantRoleStatsRows = await queryRowsForParticipantAddresses(participantAddresses);

  const milestonesByEscrowAddress = new Map<string, MilestoneRow[]>();
  for (const milestone of milestoneRows) {
    const key = milestone.escrow_address.toLowerCase();
    const current = milestonesByEscrowAddress.get(key);
    if (current) {
      current.push(milestone);
      continue;
    }

    milestonesByEscrowAddress.set(key, [milestone]);
  }

  const metadataByHash = new Map<string, MetadataCacheRow>();
  for (const row of metadataRows) {
    metadataByHash.set(row.metadata_hash, row);
  }

  const roleStatsByAddress = new Map<string, UserRoleStatsRow[]>();
  for (const row of participantRoleStatsRows) {
    const key = row.address.toLowerCase();
    const current = roleStatsByAddress.get(key);
    if (current) {
      current.push(row);
      continue;
    }

    roleStatsByAddress.set(key, [row]);
  }

  return escrows.map((escrow) => {
    const escrowAddress = escrow.address.toLowerCase();
    const milestoneGroup = milestonesByEscrowAddress.get(escrowAddress) ?? [];
    const currentMilestone = milestoneGroup.find((milestone) => milestone.milestone_id === escrow.current_milestone_index) ?? null;

    return {
      identity: {
        chainId: escrow.chain_id,
        address: escrow.address,
        key: `${escrow.chain_id}:${escrow.address}`,
      },
      escrow,
      milestones: {
        totalCount: milestoneGroup.length,
        submittedCount: milestoneGroup.filter((milestone) => milestone.status === 2).length,
        terminalCount: milestoneGroup.filter((milestone) => milestone.status === 7 || milestone.status === 8).length,
      },
      currentMilestone,
      metadataCache: metadataByHash.get(escrow.metadata_hash) ?? null,
      roleStats: {
        buyer: roleStatsByAddress.get(escrow.buyer_address.toLowerCase()) ?? [],
        seller: roleStatsByAddress.get(escrow.seller_address.toLowerCase()) ?? [],
        arbiter: roleStatsByAddress.get(escrow.arbiter_address.toLowerCase()) ?? [],
      },
    };
  });
}
