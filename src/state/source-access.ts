import { applyAvailability } from './availability.js';
import { BACKED_UP_STATUSES, isSourceAvailabilityError, relationTreatsUnavailable } from './archive-rules.js';

import { type SourceAvailabilityState, type SourceAvailabilityReason, nowIso, relationKey } from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'batchDepth' | 'clearFailedEntry' | 'database' | 'getFailedEntry' | 'getRelation'
  | 'lazyState' | 'listChargingRestrictedVideos' | 'listRelationsForBvid'
  | 'markAvailabilityConfirmedUnavailable' | 'markAvailabilityRecovered'
  | 'refreshVideoAggregateStatus' | 'save' | 'setRelationStatus' | 'setVideoStatus'
  | 'state'>;

export function markChargingRestricted(ctx: Context,
  bvid: string,
  value: {
    checkedAt: string;
    nextCheckAt: string;
    previewAvailable?: boolean;
    checkedAccountUids: string[];
    lastError?: string;
  }
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const current = entry.accessRestriction;
  entry.accessRestriction = {
    type: "charging",
    detectedAt: current?.detectedAt || value.checkedAt,
    lastCheckedAt: value.checkedAt,
    nextCheckAt: value.nextCheckAt,
    previewAvailable: value.previewAvailable ?? current?.previewAvailable,
    checkedAccountUids: [...new Set(value.checkedAccountUids.map(String))],
    lastError: value.lastError,
  };
  entry.accessClassification = {
    purpose: "legacy_failure_classification",
    classifiedAt: value.checkedAt,
    result: "charging",
    nextCheckAt: value.nextCheckAt,
  };
  entry.lastError = undefined;
  for (const relation of ctx.listRelationsForBvid(bvid)) {
    if (!relation.activeInFavorite || BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")) continue;
    ctx.setRelationStatus(relation, "charging_restricted", value.checkedAt);
    relation.lastError = undefined;
    ctx.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
    ctx.clearFailedEntry(relation.userId, relation.mediaId, bvid);
  }
  ctx.refreshVideoAggregateStatus(bvid);
  if (entry.backupStatus !== "verified" && entry.backupStatus !== "partial_verified" && entry.backupStatus !== "uploaded") {
    ctx.setVideoStatus(entry, "charging_restricted", value.checkedAt);
  }
  ctx.save();
}

export function clearChargingRestriction(ctx: Context, bvid: string, checkedAt = nowIso()) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  delete entry.accessRestriction;
  for (const relation of ctx.listRelationsForBvid(bvid)) {
    if (relation.backupStatus !== "charging_restricted") continue;
    ctx.setRelationStatus(relation, relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", checkedAt);
    relation.lastError = undefined;
    ctx.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
    ctx.clearFailedEntry(relation.userId, relation.mediaId, bvid);
  }
  if (entry.backupStatus === "charging_restricted") ctx.setVideoStatus(entry, "discovered", checkedAt);
  entry.lastError = undefined;
  ctx.refreshVideoAggregateStatus(bvid);
  ctx.save();
}

export function markUnavailableFromAccessProbe(ctx: Context, bvid: string, checkedAt = nowIso()) {
  ctx.markAvailabilityConfirmedUnavailable(bvid, "api_not_found", checkedAt);
}

export function getSourceAvailability(ctx: Context, bvid: string) {
  const value = ctx.state.videos?.[bvid]?.sourceAvailability;
  return value ? { ...value } : undefined;
}

function updateSourceAvailability(ctx: Context,
  bvid: string,
  value: {
    state: SourceAvailabilityState;
    reason: SourceAvailabilityReason;
    checkedAt?: string;
    nextCheckAt?: string;
    checkRound?: number;
  }
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return false;
  const checkedAt = value.checkedAt || nowIso();
  let { changed, unavailable } = applyAvailability(entry, value, checkedAt);
  for (const relation of ctx.listRelationsForBvid(bvid)) {
    if (relation.sourceKind === "manual"
      || !relation.activeInFavorite
      || relation.selfVisible
      || BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")) continue;
    const beforeStatus = relation.backupStatus;
    const beforeLastError = relation.lastError;
    if (unavailable) {
      ctx.setRelationStatus(relation, "lost", checkedAt);
      relation.lastError = entry.lastError;
    } else if (relation.backupStatus === "lost" && isSourceAvailabilityError(relation.lastError)) {
      ctx.setRelationStatus(relation, "discovered", checkedAt);
      relation.lastError = undefined;
    } else if (isSourceAvailabilityError(relation.lastError)) {
      relation.lastError = undefined;
    }
    ctx.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
    changed ||= beforeStatus !== relation.backupStatus || beforeLastError !== relation.lastError;
  }
  ctx.refreshVideoAggregateStatus(bvid);
  if (changed || unavailable) ctx.save();
  return changed;
}

export function markAvailabilityPending(ctx: Context,
  bvid: string,
  reason: SourceAvailabilityReason = "favorite_flag",
  checkedAt = nowIso(),
  nextCheckAt?: string,
) {
  const state = ctx.state.videos?.[bvid]?.sourceAvailability?.state;
  if (state === "confirmed_unavailable" || state === "dormant") return false;
  return updateSourceAvailability(ctx, bvid, {
    state: "pending_confirmation",
    reason,
    checkedAt,
    nextCheckAt,
  });
}

export function markAvailabilityUnknown(ctx: Context,
  bvid: string,
  reason: SourceAvailabilityReason = "temporary_error",
  checkedAt = nowIso(),
  nextCheckAt?: string,
  checkRound?: number,
) {
  return updateSourceAvailability(ctx, bvid, {
    state: "unknown",
    reason,
    checkedAt,
    nextCheckAt,
    checkRound,
  });
}

export function markAvailabilityConfirmedUnavailable(ctx: Context,
  bvid: string,
  reason: SourceAvailabilityReason = "api_not_found",
  checkedAt = nowIso(),
  nextCheckAt?: string,
  checkRound?: number,
) {
  delete ctx.state.videos?.[bvid]?.accessRestriction;
  return updateSourceAvailability(ctx, bvid, {
    state: "confirmed_unavailable",
    reason,
    checkedAt,
    nextCheckAt,
    checkRound,
  });
}

export function markAvailabilityDormant(ctx: Context,
  bvid: string,
  reason: SourceAvailabilityReason = "api_not_found",
  checkedAt = nowIso(),
  checkRound?: number,
) {
  delete ctx.state.videos?.[bvid]?.accessRestriction;
  return updateSourceAvailability(ctx, bvid, {
    state: "dormant",
    reason,
    checkedAt,
    checkRound,
  });
}

export function markAvailabilityRecovered(ctx: Context, bvid: string, recoveredAt = nowIso()) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return false;
  const previousAvailability = entry.sourceAvailability;
  const previousStatus = entry.biliStatus;
  const previousLastError = entry.lastError;
  let changed = Boolean(previousAvailability)
    || previousStatus !== "available"
    || isSourceAvailabilityError(previousLastError);
  delete entry.sourceAvailability;
  entry.biliStatus = "available";
  if (isSourceAvailabilityError(entry.lastError)) entry.lastError = undefined;
  for (const relation of ctx.listRelationsForBvid(bvid)) {
    const sourceFailure = isSourceAvailabilityError(relation.lastError);
    if (relation.selfVisible && !sourceFailure) continue;
    const beforeStatus = relation.backupStatus;
    const beforeLastError = relation.lastError;
    if (relation.activeInFavorite && relation.backupStatus === "lost" && sourceFailure) {
      ctx.setRelationStatus(relation, "discovered", recoveredAt);
      relation.lastError = undefined;
      ctx.clearFailedEntry(relation.userId, relation.mediaId, bvid);
    } else if (sourceFailure) {
      relation.lastError = undefined;
    }
    ctx.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
    changed ||= beforeStatus !== relation.backupStatus || beforeLastError !== relation.lastError;
  }
  ctx.refreshVideoAggregateStatus(bvid);
  if (changed) ctx.save();
  return changed;
}

export function getChargingRestriction(ctx: Context, bvid: string) {
  return ctx.state.videos?.[bvid]?.accessRestriction;
}

export function listChargingRestrictedVideos(ctx: Context) {
  const videos = ctx.lazyState ? ctx.database.listChargingRestrictedVideos() : Object.values(ctx.state.videos || {});
  return videos.filter((video) => video.accessRestriction?.type === "charging" && ctx.listRelationsForBvid(video.bvid)
    .some((relation) => relation.activeInFavorite && !BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")));
}

export function listAvailabilityCheckVideos(ctx: Context, limit = 10_000) {
  const videos = ctx.lazyState
    ? ctx.database.listAvailabilityCheckVideos(limit)
    : Object.values(ctx.state.videos || {}).filter((video) => [
      "pending_confirmation", "unknown", "confirmed_unavailable", "dormant",
    ].includes(video.sourceAvailability?.state || "")
      || (!video.sourceAvailability && video.biliStatus === "unavailable" && video.favoriteUnavailable));
  // SQLite already filters active favorite owners with EXISTS.
  if (ctx.lazyState && !ctx.batchDepth) return videos.slice(0, Math.max(1, Math.floor(limit)));
  return videos
    .filter((video) => ctx.listRelationsForBvid(video.bvid).some((relation) =>
      relation.activeInFavorite
      && relation.sourceKind !== "manual"
      && !relation.selfVisible
      && !BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")))
    .slice(0, Math.max(1, Math.floor(limit)));
}

export function listDormantAvailabilityVideos(ctx: Context, limit = 10_000) {
  return ctx.lazyState
    ? ctx.database.listDormantAvailabilityVideos(limit)
    : Object.values(ctx.state.videos || {})
        .filter((video) => video.sourceAvailability?.state === "dormant")
        .slice(0, Math.max(1, Math.floor(limit)));
}

export function getChargingRestrictionSummary(ctx: Context) {
  if (ctx.lazyState) return ctx.database.getChargingRestrictionSummary();
  const videos = ctx.listChargingRestrictedVideos();
  return {
    count: videos.length,
    lastCheckedAt: videos.map((video) => video.accessRestriction?.lastCheckedAt).filter(Boolean).sort().pop(),
  };
}

export function listLegacyFailureClassificationCandidates(ctx: Context, limit = 10_000) {
  return ctx.database.listPermanentFailureRelations(limit);
}

export function markLegacyAccessClassification(ctx: Context,
  bvid: string,
  value: {
    result?: "available" | "unavailable" | "other_restricted";
    classifiedAt?: string;
    nextCheckAt?: string;
  }
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  entry.accessClassification = {
    purpose: "legacy_failure_classification",
    result: value.result,
    classifiedAt: value.classifiedAt,
    nextCheckAt: value.nextCheckAt,
  };
  if (value.result === "available") {
    const recoveredAt = value.classifiedAt || nowIso();
    ctx.markAvailabilityRecovered(bvid, recoveredAt);
    for (const relation of ctx.listRelationsForBvid(bvid)) {
      if (!relation.activeInFavorite
        || ["uploaded", "verified", "partial_verified"].includes(relation.backupStatus || "")) continue;
      const failure = ctx.getFailedEntry(relation.userId, bvid, relation.mediaId);
      if (!failure?.permanent) continue;
      const tracked = ctx.getRelation(relation.userId, relation.mediaId, bvid);
      if (!tracked) continue;
      ctx.clearFailedEntry(relation.userId, relation.mediaId, bvid);
      ctx.setRelationStatus(tracked, "discovered", recoveredAt);
      tracked.lastError = undefined;
    }
    ctx.refreshVideoAggregateStatus(bvid);
  }
  ctx.save();
}
