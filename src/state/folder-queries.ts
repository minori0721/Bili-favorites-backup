import { ACTIVE_BACKUP_STATUSES } from './backup-policy.js';
import { projectFolderDetailItem } from './folder-projection.js';
import {
  BACKED_UP_STATUSES, displayTitle, displayUpperName, displayCover, displayCoverLocalPath,
  displayDescription, relationTreatsUnavailable, archivedSourceUnavailable,
} from './archive-rules.js';
import { type UnavailablePageCursor, type UnavailablePageFilter } from "../database.js";

import {
  type FailedEntry, type VideoArchiveEntry, type FavoriteRelation, type FolderDetailFilter,
  type FolderDetailItem, type FolderDetailSummary, type FolderIndexSummary, relationKey,
  folderKey,
} from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'database' | 'getFailedEntry' | 'getRelation' | 'isFailed'
  | 'isProcessed' | 'lazyState' | 'observedRelations' | 'state'>;

export function listRetryCandidatesForFolder(ctx: Context, userId: string, mediaId: number, limit = 500) {
  const normalizedLimit = Math.max(1, Math.floor(limit));
  if (ctx.lazyState) return ctx.database.listRetryCandidateBvids(userId, mediaId, normalizedLimit);
  const rows: Array<{ relation: FavoriteRelation; video: VideoArchiveEntry; failed?: FailedEntry }> = [];
  const relations = ctx.observedRelations(() => ctx.database.listRelationsForFolder(userId, mediaId), r => r.userId === userId && r.mediaId === mediaId);
  for (const relation of relations) {
    if (relation.userId !== userId || relation.mediaId !== mediaId) continue;
    const video = ctx.state.videos?.[relation.bvid];
    if (!video) {
      continue;
    }
    const failed = ctx.getFailedEntry(userId, relation.bvid, mediaId);
    rows.push({ relation, video, failed });
  }

  const candidates = rows
    .filter(({ relation, video, failed }) => {
      if (relationTreatsUnavailable(relation, video)) return false;
      const status = relation.backupStatus || video.backupStatus;
      if (BACKED_UP_STATUSES.has(status) || ACTIVE_BACKUP_STATUSES.has(status)) return false;
      if (status === "failed" || status === "missing") return true;
      if (status === "discovered" && (Boolean(failed) || Boolean(relation.lastError))) return true;
      return false;
    })
    .sort((a, b) => {
      const left = Date.parse(a.failed?.failedAt || a.relation.lastSeenAt || a.video.lastSeenAt || "");
      const right = Date.parse(b.failed?.failedAt || b.relation.lastSeenAt || b.video.lastSeenAt || "");
      return right - left;
    })
    .slice(0, normalizedLimit);
  return candidates.map((item) => item.relation.bvid);
}

export function listFolderItemsForUser(ctx: Context,
  userId: string,
  mediaId: number,
  offset: number,
  limit: number,
  filter: FolderDetailFilter = "all"
) {
  const normalizedOffset = Math.max(0, Math.floor(offset));
  const normalizedLimit = Math.max(1, Math.floor(limit));
  if (ctx.lazyState) {
    const query = ctx.database.queryFolderPage(userId, mediaId, filter, normalizedOffset, normalizedLimit);
    const items = query.rows.map(({ relation, video }) => buildFolderDetailItem(ctx, userId, relation, video));
    const nextOffset = normalizedOffset + normalizedLimit < query.totalFiltered ? normalizedOffset + normalizedLimit : null;
    return { items, summary: query.summary, hasMore: nextOffset !== null, nextOffset, totalFiltered: query.totalFiltered };
  }
  const rows = (ctx.observedRelations(() => ctx.database.listRelationsForFolder(userId, mediaId), r => r.userId === userId && r.mediaId === mediaId))
    .filter((relation) => relation.userId === userId && relation.mediaId === mediaId)
    .map((relation) => ({ relation, video: ctx.state.videos?.[relation.bvid] }))
    .filter((item): item is { relation: FavoriteRelation; video: VideoArchiveEntry } => Boolean(item.video))
    .sort((a, b) => {
      if (a.relation.activeInFavorite !== b.relation.activeInFavorite) {
        return a.relation.activeInFavorite ? -1 : 1;
      }
      if (!a.relation.activeInFavorite) {
        return Date.parse(b.relation.lastSeenAt) - Date.parse(a.relation.lastSeenAt);
      }
      const leftOrder = Number.isInteger(a.relation.favOrder) ? Number(a.relation.favOrder) : Number.POSITIVE_INFINITY;
      const rightOrder = Number.isInteger(b.relation.favOrder) ? Number(b.relation.favOrder) : Number.POSITIVE_INFINITY;
      if (leftOrder !== rightOrder) {
        return leftOrder - rightOrder;
      }
      return Date.parse(b.relation.lastSeenAt) - Date.parse(a.relation.lastSeenAt);
    });

  const allItems = rows.map(({ relation, video }) => buildFolderDetailItem(ctx, userId, relation, video));

  const summary: FolderDetailSummary = {
    total: allItems.length,
    activeTotal: 0,
    historicalTotal: 0,
    uploaded: 0,
    pending: 0,
    pendingUnavailable: 0,
    uploadedUnavailable: 0,
  };
  for (const item of allItems) {
    if (item.activeInFavorite) {
      summary.activeTotal += 1;
    } else {
      summary.historicalTotal += 1;
    }
    if (item.processed) {
      summary.uploaded += 1;
    } else if (!item.unavailable) {
      summary.pending += 1;
    }
    if (item.archivedSourceUnavailable) {
      summary.uploadedUnavailable += 1;
    } else if (item.unavailable && !item.processed) {
      summary.pendingUnavailable += 1;
    }
  }

  const filtered = allItems.filter((item) => {
    if (filter === "all") return true;
    if (filter === "uploaded") return item.processed;
    if (filter === "pending") return !item.processed && !item.unavailable;
    if (filter === "pending_unavailable") return !item.processed && item.unavailable;
    if (filter === "uploaded_unavailable") return Boolean(item.archivedSourceUnavailable);
    return true;
  });

  const page = filtered.slice(normalizedOffset, normalizedOffset + normalizedLimit);
  return {
    items: page,
    summary,
    hasMore: normalizedOffset + normalizedLimit < filtered.length,
    nextOffset: normalizedOffset + normalizedLimit < filtered.length ? normalizedOffset + normalizedLimit : null,
    totalFiltered: filtered.length,
  };
}

export function getFolderItemForUser(ctx: Context, userId: string, mediaId: number, bvid: string) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  const video = ctx.state.videos?.[bvid];
  if (!relation || !video) return null;
  return buildFolderDetailItem(ctx, userId, relation, video);
}

function buildFolderDetailItem(ctx: Context, userId: string, relation: FavoriteRelation, video: VideoArchiveEntry): FolderDetailItem {
  return projectFolderDetailItem(relation, video, ctx.isFailed(userId, video.bvid, relation.mediaId));
}

export function listUnavailableForUser(ctx: Context,
  userId: string,
  options: { filter: UnavailablePageFilter; cursor: UnavailablePageCursor | null; legacyOffset?: number },
  limit: number
) {
  if (ctx.lazyState) {
    const query = ctx.database.queryUnavailablePage(userId, options.filter, options.cursor, limit, options.legacyOffset);
    const items = query.rows.map(({ relation, video, processed, failed }) => ({
      bvid: video.bvid,
      title: displayTitle(video),
      upperName: displayUpperName(video),
      upperMid: video.upperMid,
      cover: displayCover(video),
      coverLocalPath: displayCoverLocalPath(video),
      description: displayDescription(video),
      favoriteUnavailable: relation.favoriteUnavailable,
      selfVisible: relation.selfVisible,
      sourceAvailability: video.sourceAvailability,
      unavailable: true,
      processed,
      failed,
      backupStatus: relation.backupStatus || video.backupStatus,
      mediaId: relation.mediaId,
      folderTitle: relation.folderTitle,
      lastSeenAt: relation.lastSeenAt,
    }));
    return { items, hasMore: query.hasMore, nextCursor: query.nextCursor };
  }
  const dedup = new Map<string, { relation: FavoriteRelation; video: VideoArchiveEntry }>();
  const relations = (ctx.lazyState ? ctx.database.listRelationsForUser(userId) : Object.values(ctx.state.relations || {}))
    .filter((relation) => relation.userId === userId)
    .map((relation) => ({ relation, video: ctx.state.videos?.[relation.bvid] }))
    .filter((item): item is { relation: FavoriteRelation; video: VideoArchiveEntry } =>
      Boolean(item.video && relationTreatsUnavailable(item.relation, item.video))
    )
    .sort((a, b) => Date.parse(b.relation.lastSeenAt) - Date.parse(a.relation.lastSeenAt)
      || a.video.bvid.localeCompare(b.video.bvid)
      || a.relation.mediaId - b.relation.mediaId);

  for (const item of relations) {
    if (!dedup.has(item.video.bvid)) {
      dedup.set(item.video.bvid, item);
    }
  }

  const uniqueRelations = Array.from(dedup.values()).filter(({ relation, video }) => {
    const processed = ctx.isProcessed(userId, video.bvid, relation.mediaId);
    return options.filter === "all" || (options.filter === "uploaded" ? processed : !processed);
  });

  const afterCursor = options.cursor ? uniqueRelations.filter(({ relation, video }) => {
    const lastSeenAt = Date.parse(relation.lastSeenAt) || 0;
    return lastSeenAt < options.cursor!.lastSeenAt
      || (lastSeenAt === options.cursor!.lastSeenAt && video.bvid > options.cursor!.bvid)
      || (lastSeenAt === options.cursor!.lastSeenAt && video.bvid === options.cursor!.bvid && relation.mediaId > options.cursor!.mediaId);
  }) : uniqueRelations;
  const offset = options.cursor ? 0 : Math.max(0, Number(options.legacyOffset || 0));

  const selected = afterCursor.slice(offset, offset + limit);
  const page = selected.map(({ relation, video }) => ({
    bvid: video.bvid,
    title: displayTitle(video),
    upperName: displayUpperName(video),
    upperMid: video.upperMid,
    cover: displayCover(video),
    coverLocalPath: displayCoverLocalPath(video),
    description: displayDescription(video),
      favoriteUnavailable: relation.favoriteUnavailable,
      selfVisible: relation.selfVisible,
    unavailable: true,
    processed: ctx.isProcessed(userId, video.bvid, relation.mediaId),
    failed: ctx.isFailed(userId, video.bvid, relation.mediaId),
    backupStatus: relation.backupStatus || video.backupStatus,
    mediaId: relation.mediaId,
    folderTitle: relation.folderTitle,
    lastSeenAt: relation.lastSeenAt,
  }));

  const last = selected[selected.length - 1];
  const hasMore = offset + limit < afterCursor.length;

  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? {
      lastSeenAt: Date.parse(last.relation.lastSeenAt) || 0,
      bvid: last.video.bvid,
      mediaId: last.relation.mediaId,
    } : null,
  };
}

export function getRelationStatus(ctx: Context, userId: string, mediaId: number, bvid: string) {
  const relation = ctx.state.relations?.[relationKey(userId, mediaId, bvid)];
  return relation ? { ...relation, remoteFiles: [...(relation.remoteFiles || [])] } : null;
}

export function getFolderIndexSummary(ctx: Context, userId: string, mediaId: number, biliTotal?: number, pageSummary?: FolderDetailSummary): FolderIndexSummary {
  if (ctx.lazyState) {
    const summary = pageSummary ?? ctx.database.queryFolderPage(userId, mediaId, "all", 0, 1).summary;
    const scan = ctx.state.folderScans?.[folderKey(userId, mediaId)];
    const effectiveBiliTotal = typeof biliTotal === "number" ? biliTotal : scan?.total;
    const scanComplete = scan?.initStatus === "complete";
    const unreturnedCount = scanComplete && typeof effectiveBiliTotal === "number" ? Math.max(0, effectiveBiliTotal - summary.activeTotal) : 0;
    return {
      ...summary,
      indexed: summary.activeTotal,
      biliTotal: effectiveBiliTotal,
      complete: scanComplete || (typeof effectiveBiliTotal === "number" ? summary.activeTotal >= effectiveBiliTotal : false),
      scanStatus: scan?.initStatus || "pending",
      scanComplete,
      scannedTotal: summary.activeTotal,
      unreturnedCount,
    };
  }
  const rows = (ctx.observedRelations(() => ctx.database.listRelationsForFolder(userId, mediaId), r => r.userId === userId && r.mediaId === mediaId))
    .filter((relation) => relation.userId === userId && relation.mediaId === mediaId)
    .map((relation) => ({ relation, video: ctx.state.videos?.[relation.bvid] }))
    .filter((item): item is { relation: FavoriteRelation; video: VideoArchiveEntry } => Boolean(item.video));
  const scan = ctx.state.folderScans?.[folderKey(userId, mediaId)];
  const effectiveBiliTotal = typeof biliTotal === "number" ? biliTotal : scan?.total;
  const scanComplete = scan?.initStatus === "complete";
  const activeTotal = rows.filter(({ relation }) => relation.activeInFavorite).length;
  const unreturnedCount = scanComplete && typeof effectiveBiliTotal === "number" ? Math.max(0, effectiveBiliTotal - activeTotal) : 0;
  const summary: FolderIndexSummary = {
    total: rows.length,
    activeTotal,
    historicalTotal: rows.length - activeTotal,
    indexed: activeTotal,
    biliTotal: effectiveBiliTotal,
    complete: scanComplete || (typeof effectiveBiliTotal === "number" ? activeTotal >= effectiveBiliTotal : false),
    scanStatus: scan?.initStatus || "pending",
    scanComplete,
    scannedTotal: activeTotal,
    unreturnedCount,
    uploaded: 0,
    pending: 0,
    pendingUnavailable: 0,
    uploadedUnavailable: 0,
  };
  for (const { relation, video } of rows) {
    const unavailable = relationTreatsUnavailable(relation, video);
    const processed = ctx.isProcessed(userId, video.bvid, mediaId);
    if (processed) {
      summary.uploaded += 1;
    } else if (!unavailable) {
      summary.pending += 1;
    }
    if (archivedSourceUnavailable(relation, video)) {
      summary.uploadedUnavailable += 1;
    } else if (unavailable && !processed) {
      summary.pendingUnavailable += 1;
    }
  }
  return summary;
}
