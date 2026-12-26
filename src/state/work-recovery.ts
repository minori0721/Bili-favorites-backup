import { sourceIsConfirmedUnavailable, relationTreatsUnavailable } from './archive-rules.js';
import fs from "node:fs";
import { groupDownloadSessionHistory, readDownloadSession } from "../download-session.js";
import { type UploadFailureRecoveryCursor } from "../database.js";

import {
  type BackupStatus, type DownloadSessionReference, type VideoArchiveEntry,
  type FavoriteRelation, nowIso, relationKey,
} from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'clearFailedEntry' | 'database' | 'findRelationForBvid' | 'getRelation'
  | 'isStaleActiveStatus' | 'lazyState' | 'refreshVideoAggregateStatus' | 'runBatch'
  | 'save' | 'setRelationStatus' | 'setVideoStatus' | 'state'>;

export function normalizePersistedWorkForRecovery(ctx: Context) {
  const marker = "runtime_recovery_normalization_v2";
  if (ctx.database.getMeta(marker) === "complete") return false;
  let changed = false;
  const resumableStatuses = new Set<BackupStatus>(["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing", "failed"]);
  const at = nowIso();
  const normalizeBatch = (videos: VideoArchiveEntry[], relationRows: FavoriteRelation[]) => ctx.runBatch(() => {
    let batchChanged = false;
    const relationsByBvid = new Map<string, FavoriteRelation[]>();
    for (const relation of relationRows) {
      const list = relationsByBvid.get(relation.bvid) || [];
      list.push(relation);
      relationsByBvid.set(relation.bvid, list);
    }
    for (const entry of videos) {
      let videoChanged = false;
      const hasLocalDir = Boolean(entry.localDir && fs.existsSync(entry.localDir));
      const relations = relationsByBvid.get(entry.bvid) || [];
      if (hasLocalDir && entry.localDir) {
        const session = readDownloadSession(entry.localDir);
        const manifest = session.kind === 'valid' ? session.manifest : null;
        const sessionComplete = manifest?.status === "complete" || manifest?.status === "partial";
        const uploadReady = sessionComplete;
        const entryTarget: BackupStatus = uploadReady
          ? (["uploading", "upload_failed", "failed"].includes(entry.backupStatus) ? "upload_failed" : "downloaded")
          : "queued";
        if (manifest) {
          const nextReference: DownloadSessionReference = {
            id: manifest.sessionId,
            localDir: entry.localDir,
            kind: manifest.kind,
            status: manifest.status,
            completedPages: manifest.outputs.length,
            totalPages: manifest.pages.length,
            updatedAt: manifest.updatedAt,
          };
          if (JSON.stringify(entry.downloadSession) !== JSON.stringify(nextReference)) {
            entry.downloadSession = nextReference;
            videoChanged = true;
            batchChanged = true;
            changed = true;
          }
        }
        if (resumableStatuses.has(entry.backupStatus) && entry.backupStatus !== entryTarget) {
          ctx.setVideoStatus(entry, entryTarget, at);
          videoChanged = true;
          batchChanged = true;
          changed = true;
        }
        for (const relation of relations) {
          const current = relation.backupStatus || entry.backupStatus;
          if (!resumableStatuses.has(current)) continue;
          const target: BackupStatus = uploadReady
            ? (["uploading", "upload_failed", "failed"].includes(current) ? "upload_failed" : "downloaded")
            : "queued";
          if (relation.backupStatus !== target) {
            ctx.setRelationStatus(relation, target, at);
            ctx.state.relations![relationKey(relation.userId, relation.mediaId, relation.bvid)] = relation;
            batchChanged = true;
            changed = true;
          }
        }
        if (videoChanged) ctx.state.videos![entry.bvid] = entry;
        continue;
      }

      if (entry.localDir) {
        entry.localDir = undefined;
        entry.downloadSession = undefined;
        videoChanged = true;
        batchChanged = true;
        changed = true;
      }
      if (resumableStatuses.has(entry.backupStatus)) {
        const target = sourceIsConfirmedUnavailable(entry) ? "lost" : "queued";
        if (entry.backupStatus !== target) {
          ctx.setVideoStatus(entry, target, at);
          videoChanged = true;
          batchChanged = true;
          changed = true;
        }
      }
      for (const relation of relations) {
        const current = relation.backupStatus || entry.backupStatus;
        if (!resumableStatuses.has(current)) continue;
        const target = relationTreatsUnavailable(relation, entry) ? "lost" : "queued";
        if (relation.backupStatus !== target) {
          ctx.setRelationStatus(relation, target, at);
          ctx.state.relations![relationKey(relation.userId, relation.mediaId, relation.bvid)] = relation;
          batchChanged = true;
          changed = true;
        }
      }
      if (videoChanged) ctx.state.videos![entry.bvid] = entry;
    }
    if (batchChanged) ctx.save();
  });

  if (ctx.lazyState) {
    let afterBvid = "";
    while (true) {
      const videos = ctx.database.listRecoveryNormalizationVideos(afterBvid, [...resumableStatuses], 500);
      if (videos.length === 0) break;
      const relations = ctx.database.listRelationsForBvids(videos.map((entry) => entry.bvid));
      normalizeBatch(videos, relations);
      afterBvid = videos[videos.length - 1].bvid;
    }
  } else {
    normalizeBatch(
      Object.values(ctx.state.videos || {}).map((entry) => ({ ...entry })),
      Object.values(ctx.state.relations || {}).map((relation) => ({ ...relation }))
    );
  }

  ctx.database.setMeta(marker, "complete");

  return changed;
}

export function listBackupsToResume(ctx: Context) {
  const resumable = ["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing"];
  const videos = ctx.lazyState ? ctx.database.listVideosForResume(resumable) : Object.values(ctx.state.videos || {});
  const videoByBvid = new Map(videos.map((video) => [video.bvid, video]));
  const relations = ctx.lazyState ? ctx.database.listRelationsByStatuses([...resumable, "verified", "partial_verified"]) : Object.values(ctx.state.relations || {});
  const relationWork = relations
    .map((relation) => ({ relation: { ...relation }, video: videoByBvid.get(relation.bvid) }))
    .filter((item): item is { relation: FavoriteRelation; video: VideoArchiveEntry } => {
      if (!item.video) return false;
      if (["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing"].includes(item.relation.backupStatus || "")) return true;
      if (!["verified", "partial_verified"].includes(item.relation.backupStatus || "") || !item.video.localDir) return false;
      const session = readDownloadSession(item.video.localDir);
      if (session.kind === "invalid") return true;
      if (session.kind === "missing") return false;
      const targetKey = `${item.relation.userId}:${item.relation.mediaId}`;
      return groupDownloadSessionHistory(session.manifest).some((group) =>
        group.files.some((file) => !(file.uploadedTargets || []).includes(targetKey))
      );
    });
  if (relationWork.length > 0) {
    return relationWork;
  }
  return videos
    .filter((entry) => ["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing"].includes(entry.backupStatus))
    .map((video) => ({ video: { ...video }, relation: ctx.findRelationForBvid(video.bvid) }));
}

export function listVerifiedLocalCleanupPage(ctx: Context,
  cursor: import("../database.js").VerifiedLocalCleanupCursor | null,
  limit = 25,
) {
  return ctx.database.listVerifiedLocalCleanupPage(cursor, limit);
}

export function listStaleActiveBackups(ctx: Context, maxAgeMs: number) {
  const active = ["queued", "downloading", "downloaded", "uploading"];
  const relationSource = ctx.lazyState ? ctx.database.listStaleRelations(active, Date.now() - maxAgeMs) : Object.values(ctx.state.relations || {});
  const relationItems = relationSource
    .filter((relation) => ctx.isStaleActiveStatus(relation.backupStatus, relation.statusUpdatedAt, maxAgeMs))
    .flatMap((relation) => {
      const video = ctx.state.videos?.[relation.bvid];
      return video ? [{ relation: { ...relation }, video }] : [];
    });
  const relationKeys = new Set(relationItems.map((item) => relationKey(item.relation.userId, item.relation.mediaId, item.relation.bvid)));
  const videoSource = ctx.lazyState ? ctx.database.listStaleVideos(active, Date.now() - maxAgeMs) : Object.values(ctx.state.videos || {});
  const videoItems = videoSource
    .filter((entry) => ctx.isStaleActiveStatus(entry.backupStatus, entry.statusUpdatedAt, maxAgeMs))
    .flatMap((video) => {
      const relation = ctx.findRelationForBvid(video.bvid);
      if (!relation || relationKeys.has(relationKey(relation.userId, relation.mediaId, relation.bvid))) {
        return [];
      }
      return [{ video: { ...video }, relation }];
    });
  return [...relationItems, ...videoItems];
}

export function resetRelationForRetry(ctx: Context,
  bvid: string,
  userId: string,
  mediaId: number,
  reason: string,
  options: { clearFailure?: boolean } = {},
) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  const at = nowIso();
  if (relation) {
    ctx.setRelationStatus(relation, entry && relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", at);
    relation.lastError = reason;
    relation.nextRemoteCheckAt = undefined;
    relation.qualityUpgrade = undefined;
  }
  if (entry) {
    entry.localDir = undefined;
    entry.lastError = reason;
    ctx.refreshVideoAggregateStatus(bvid);
    if (!relation) {
      ctx.setVideoStatus(entry, entry.biliStatus === "unavailable" ? "lost" : "discovered", at);
      entry.lastError = reason;
    }
  }
  if (options.clearFailure) {
    ctx.clearFailedEntry(userId, mediaId, bvid);
  }
  ctx.save();
}

export function listVideosForRemoteVerify(ctx: Context, limit?: number, includeDeferred = false) {
  const relations = ctx.lazyState
    ? ctx.database.listRelationsForRemoteVerify(limit, includeDeferred)
    : Object.values(ctx.state.relations || {}).filter((relation) =>
      ["verified", "partial_verified"].includes(relation.backupStatus || "")
      && (includeDeferred || !relation.nextRemoteCheckAt || Date.parse(relation.nextRemoteCheckAt) <= Date.now())
    ).slice(0, typeof limit === "number" ? limit : undefined);
  return relations.flatMap((relation) => {
    const video = ctx.state.videos?.[relation.bvid];
    if (!video) return [];
    const relationFiles = relation.remoteFiles || [];
    return [{
      ...video,
      remotePath: relation.remotePath,
      remoteFiles: [...relationFiles],
      lastRemoteCheckAt: relation.lastRemoteCheckAt || video.lastRemoteCheckAt,
      nextRemoteCheckAt: relation.nextRemoteCheckAt || video.nextRemoteCheckAt,
      remoteMissingCount: relation.remoteMissingCount || video.remoteMissingCount,
      relation: { ...relation, remoteFiles: [...relationFiles] },
    }];
  });
}

export function listUploadFailuresForRecoveryPage(ctx: Context, cursor: UploadFailureRecoveryCursor | null, limit: number) {
  return ctx.database.listUploadFailuresForRecoveryPage(cursor, limit);
}

export function countVideosForRemoteVerify(ctx: Context, includeDeferred = false) {
  if (ctx.lazyState) return ctx.database.countRelationsForRemoteVerify(includeDeferred);
  const now = Date.now();
  return Object.values(ctx.state.relations || {}).filter((relation) =>
    ["verified", "partial_verified"].includes(relation.backupStatus || "") &&
    (includeDeferred || !relation.nextRemoteCheckAt || Date.parse(relation.nextRemoteCheckAt) <= now)
  ).length;
}
