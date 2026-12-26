import { detachRelation, reattachRelation } from './favorite-relations.js';
import { mergeFavoriteMetadata } from './video-metadata.js';
import { ACTIVE_BACKUP_STATUSES } from './backup-policy.js';
import {
  BACKED_UP_STATUSES, isPlaceholderTitle, isPlaceholderUpperName, hasUsableFavoriteMeta,
  isSourceAvailabilityError,
} from './archive-rules.js';

import {
  type BackupStatus, type BiliStatus, type VideoMetadataSnapshot, type SourceAvailability,
  type FavoriteRelation, type ObservedFavoriteItem, nowIso, relationKey,
} from './model.js';
import type { StateAccess, StateManager } from '../state.js';

type Context = Pick<StateAccess,
  'batchDepth' | 'database' | 'getRelation'
  | 'initialRelationStatus' | 'listRelationsForUser' | 'observedRelations'
  | 'recordFavoriteItem' | 'refreshVideoAggregateStatus' | 'runAtomic' | 'save'
  | 'setRelationStatus' | 'setVideoStatus' | 'state'>;

export function recordFavoriteItem(ctx: Context,
  userId: string,
  mediaId: number,
  folderTitle: string,
  item: ObservedFavoriteItem,
  orderInfo?: {
    favOrder?: number;
    favPage?: number;
    favIndexInPage?: number;
  },
  seenAt = nowIso()
) {
  if (ctx.database.upSubscriptions.isBlocked(userId, mediaId, item.bvid)) {
    const entry = ctx.state.videos![item.bvid];
    return { wasKnown: Boolean(entry), entry };
  }
  const restoredArchiveSource = ctx.database.restoreCompletedArchiveSource(
    userId, mediaId, item.bvid, Date.parse(seenAt) || Date.now(),
  ) > 0;
  // A source deletion owns the relation until its worker finishes. Do not
  // let a concurrently finishing favorite scan recreate or overwrite that
  // source after the deletion worker has claimed it.
  if (ctx.database.isArchiveSourceDeletionActive(userId, mediaId, item.bvid)) {
    const existing = ctx.state.videos![item.bvid];
    return { wasKnown: Boolean(existing), entry: existing };
  }
  const existing = ctx.state.videos![item.bvid];
  const wasKnown = Boolean(existing);
  const favoriteUnavailable = Boolean(item.favoriteUnavailable || item.unavailable);
  const sourceUnavailable = favoriteUnavailable && !item.selfVisible;
  // A favorite-list flag belongs to this relation. It may open a new probe,
  // but it must not erase a video-detail result or its persisted retry date.
  const sourceAvailability: SourceAvailability | undefined = existing?.sourceAvailability
    || (sourceUnavailable ? {
      state: "pending_confirmation",
      reason: "favorite_flag",
      firstSeenAt: seenAt,
      checkRound: 0,
    } : undefined);
  const globallyConfirmedUnavailable = Boolean(sourceAvailability
    && ["confirmed_unavailable", "dormant"].includes(sourceAvailability.state));
  const confirmedUnavailable = !item.selfVisible && globallyConfirmedUnavailable;
  const biliStatus: BiliStatus = sourceAvailability
    ? (globallyConfirmedUnavailable ? "unavailable" : "unknown")
    : "available";
  const relationStatus: BackupStatus = confirmedUnavailable ? "lost" : "discovered";

  if (!existing) {
    const originalMeta = hasUsableFavoriteMeta(item)
      ? {
          title: isPlaceholderTitle(item.title) ? item.bvid : item.title,
          upperName: isPlaceholderUpperName(item.upperName) ? "Unknown" : item.upperName,
          cover: item.cover,
          description: item.description,
          capturedAt: seenAt,
        }
      : undefined;
    ctx.state.videos![item.bvid] = {
      bvid: item.bvid,
      title: item.title || "Untitled",
      upperName: item.upperName || "Unknown",
      upperMid: item.upperMid,
      cover: item.cover,
      description: item.description,
      originalMeta,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      biliStatus,
      backupStatus: relationStatus,
      statusUpdatedAt: seenAt,
      sourceAvailability,
      favoriteUnavailable: favoriteUnavailable || undefined,
      selfVisible: item.selfVisible || undefined,
    };
  } else {
    mergeFavoriteMetadata(existing, item, seenAt);
    existing.lastSeenAt = seenAt;
    existing.biliStatus = biliStatus;
    existing.sourceAvailability = sourceAvailability;
    // Keep the legacy video flag for old readers; relation flags below are
    // authoritative for each folder and never inherit another folder's flag.
    existing.favoriteUnavailable ||= favoriteUnavailable || undefined;
    existing.selfVisible = item.selfVisible || existing.selfVisible || undefined;
    if (confirmedUnavailable && !BACKED_UP_STATUSES.has(existing.backupStatus)
      && !ACTIVE_BACKUP_STATUSES.has(existing.backupStatus)) {
      ctx.setVideoStatus(existing, "lost", seenAt);
      existing.lastError = "Video became unavailable before a verified backup was found.";
    } else if (!sourceAvailability && !favoriteUnavailable && existing.backupStatus === "lost"
      && isSourceAvailabilityError(existing.lastError)) {
      ctx.setVideoStatus(existing, "discovered", seenAt);
      existing.lastError = undefined;
    }
  }

  const key = relationKey(userId, mediaId, item.bvid);
  const relation = ctx.state.relations![key];
  if (relation) {
    relation.folderTitle = folderTitle;
    relation.lastSeenAt = seenAt;
    relation.activeInFavorite = true;
    relation.accountDetachedAt = undefined;
    relation.activeBeforeDetach = undefined;
    relation.favoriteUnavailable = favoriteUnavailable || undefined;
    relation.selfVisible = item.selfVisible || undefined;
    if (Number.isInteger(orderInfo?.favOrder) && Number(orderInfo!.favOrder) > 0) {
      relation.favOrder = Number(orderInfo!.favOrder);
      relation.favPage = Number.isInteger(orderInfo?.favPage) && Number(orderInfo!.favPage) > 0 ? Number(orderInfo!.favPage) : relation.favPage;
      relation.favIndexInPage = Number.isInteger(orderInfo?.favIndexInPage) && Number(orderInfo!.favIndexInPage) >= 0
        ? Number(orderInfo!.favIndexInPage)
        : relation.favIndexInPage;
      relation.favOrderUpdatedAt = seenAt;
    }
    if (!relation.backupStatus) {
      ctx.setRelationStatus(relation, sourceUnavailable && !confirmedUnavailable
        ? "discovered"
        : ctx.initialRelationStatus(item.bvid, relation), seenAt);
    } else if (confirmedUnavailable && !BACKED_UP_STATUSES.has(relation.backupStatus)
      && !ACTIVE_BACKUP_STATUSES.has(relation.backupStatus)) {
      ctx.setRelationStatus(relation, "lost", seenAt);
      relation.lastError = "Video became unavailable before a verified backup was found.";
    } else if (!sourceAvailability && (!favoriteUnavailable || item.selfVisible)
      && relation.backupStatus === "lost"
      && (isSourceAvailabilityError(relation.lastError)
        || (restoredArchiveSource && relation.lastError === "归档已由用户手动删除。"))) {
      ctx.setRelationStatus(relation, "discovered", seenAt);
      relation.lastError = undefined;
    }
  } else {
    ctx.state.relations![key] = {
      userId,
      mediaId,
      bvid: item.bvid,
      folderTitle,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      favOrder: Number.isInteger(orderInfo?.favOrder) && Number(orderInfo!.favOrder) > 0 ? Number(orderInfo!.favOrder) : undefined,
      favPage: Number.isInteger(orderInfo?.favPage) && Number(orderInfo!.favPage) > 0 ? Number(orderInfo!.favPage) : undefined,
      favIndexInPage: Number.isInteger(orderInfo?.favIndexInPage) && Number(orderInfo!.favIndexInPage) >= 0
        ? Number(orderInfo!.favIndexInPage)
        : undefined,
      favOrderUpdatedAt: Number.isInteger(orderInfo?.favOrder) && Number(orderInfo!.favOrder) > 0 ? seenAt : undefined,
      activeInFavorite: true,
      backupStatus: relationStatus,
      lastError: confirmedUnavailable ? "Video became unavailable before a verified backup was found." : undefined,
      statusUpdatedAt: seenAt,
      favoriteUnavailable: favoriteUnavailable || undefined,
      selfVisible: item.selfVisible || undefined,
    };
  }

  ctx.refreshVideoAggregateStatus(item.bvid);
  ctx.save();
  return { wasKnown, entry: ctx.state.videos![item.bvid] };
}

export function recordUpSubscriptionItem(ctx: Context, sourceId: string, userId: string, routingKey: number, title: string, item: ObservedFavoriteItem) {
  return ctx.runAtomic(() => {
    const result = ctx.recordFavoriteItem(userId, routingKey, title, item);
    const relation = ctx.getRelation(userId, routingKey, item.bvid);
    if (relation && !ctx.database.upSubscriptions.isBlocked(userId, routingKey, item.bvid)) {
      relation.sourceKind = 'up';
      relation.sourceId = sourceId;
      ctx.save();
    }
    return result;
  });
}

export function rebindUpSubscriptionRelations(ctx: Context, sourceId: string, oldUserId: string, newUserId: string, routingKey: number) {
  for(const relation of ctx.listRelationsForUser(oldUserId)) {
    if(relation.mediaId!==routingKey || relation.sourceKind!=='up' || relation.sourceId!==sourceId) continue;
    const next={...relation,userId:newUserId,accountDetachedAt:undefined,activeBeforeDetach:undefined};
    ctx.state.relations![relationKey(newUserId,routingKey,relation.bvid)]=next;
    delete ctx.state.relations![relationKey(oldUserId,routingKey,relation.bvid)];
  }
  ctx.save();
}

export function recordCoverCache(ctx: Context, bvid: string, coverLocalPath: string, capturedAt = nowIso()) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry || !coverLocalPath) {
    return false;
  }
  const snapshot: VideoMetadataSnapshot = {
    title: entry.originalMeta?.title || entry.title || bvid,
    upperName: entry.originalMeta?.upperName || entry.upperName || "Unknown",
    cover: entry.originalMeta?.cover || entry.cover,
    coverLocalPath,
    description: entry.originalMeta?.description || entry.description,
    capturedAt: entry.originalMeta?.capturedAt || capturedAt,
  };
  if (entry.originalMeta?.coverLocalPath === coverLocalPath) {
    return false;
  }
  entry.originalMeta = snapshot;
  ctx.save();
  return true;
}

export function missingFavoriteBvids(ctx: Context, userId: string, mediaId: number, seenBvids: ReadonlySet<string>) {
  const relations = ctx.observedRelations(() => ctx.database.listRelationsForFolder(userId, mediaId), r => r.userId === userId && r.mediaId === mediaId);
  return relations.filter(r => r.userId === userId && r.mediaId === mediaId && r.activeInFavorite && !seenBvids.has(r.bvid))
    .map(r => ({ bvid: r.bvid, lastSeenAt: r.lastSeenAt }));
}

export function markMissingFavoritesInactive(ctx: Context, userId: string, mediaId: number, candidates: ReturnType<StateManager['missingFavoriteBvids']>) {
  let changed = false;
  for (const { bvid, lastSeenAt } of candidates) {
    const tracked = ctx.getRelation(userId, mediaId, bvid);
    if (!tracked?.activeInFavorite || tracked.lastSeenAt !== lastSeenAt) continue;
    tracked.activeInFavorite = false;
    changed = true;
  }
  if (changed) ctx.save();
}

function changeAccountRelations(ctx: Context, userId: string, change: (row: FavoriteRelation) => boolean) {
  const apply = () => {
    let changed = 0;
    for (const relation of ctx.listRelationsForUser(userId)) {
      const tracked = ctx.getRelation(userId, relation.mediaId, relation.bvid);
      if (tracked && change(tracked)) changed += 1;
    }
    return changed;
  };
  // Source deletion already owns the outer transaction and its rollback.
  return ctx.database.db.inTransaction && ctx.batchDepth ? apply() : ctx.runAtomic(apply);
}

export function detachUserRelations(ctx: Context, userId: string, detachedAt = nowIso()) {
  return changeAccountRelations(ctx, userId, relation => detachRelation(relation, detachedAt));
}

export function reattachUserRelations(ctx: Context, userId: string) {
  return changeAccountRelations(ctx, userId, reattachRelation);
}
