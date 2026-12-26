import { sourceIsConfirmedUnavailable, relationTreatsUnavailable } from './archive-rules.js';
import { readDownloadSession } from "../download-session.js";

import { type FailedEntry, type DownloadSessionReference, nowIso, failedKey } from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'clearFailedEntry' | 'database' | 'getRelation' | 'lazyState' | 'markRetryPending'
  | 'refreshVideoAggregateStatus' | 'save' | 'setRelationStatus' | 'setVideoStatus'
  | 'state' | 'updateTargetRelations'>;

export function markQueued(ctx: Context, bvid: string, remotePath: string, userId?: string, mediaId?: number) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "queued", at);
  entry.remotePath = remotePath;
  entry.lastError = undefined;
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (relation) {
    ctx.setRelationStatus(relation, "queued", at);
    relation.remotePath = remotePath;
    relation.lastError = undefined;
  }
  ctx.save();
}

export function markDownloading(ctx: Context, bvid: string, targets?: Array<{ userId: string; mediaId: number }>) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "downloading", at);
  ctx.updateTargetRelations(bvid, targets, (relation) => {
    ctx.setRelationStatus(relation, "downloading", at);
  });
  ctx.save();
}

export function markDownloadPrepared(ctx: Context,
  bvid: string,
  localDir: string,
  session: DownloadSessionReference,
  targets?: Array<{ userId: string; mediaId: number }>
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "downloading", at);
  entry.localDir = localDir;
  entry.downloadSession = { ...session, localDir, updatedAt: at };
  ctx.updateTargetRelations(bvid, targets, (relation) => {
    ctx.setRelationStatus(relation, "downloading", at);
  });
  ctx.save();
}

export function markDownloadInterrupted(ctx: Context,
  bvid: string,
  localDir: string,
  reason: string,
  targets?: Array<{ userId: string; mediaId: number }>
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "queued", at);
  entry.localDir = localDir;
  entry.lastError = reason;
  const session = readDownloadSession(localDir);
  if (session.kind === 'valid') {
    const manifest = session.manifest;
    entry.downloadSession = {
      id: manifest.sessionId,
      localDir,
      kind: manifest.kind,
      status: manifest.status,
      completedPages: manifest.outputs.length,
      totalPages: manifest.pages.length,
      updatedAt: manifest.updatedAt,
    };
  }
  ctx.updateTargetRelations(bvid, targets, (relation) => {
    ctx.setRelationStatus(relation, "queued", at);
    relation.lastError = reason;
  });
  ctx.save();
}

export function markDownloaded(ctx: Context, bvid: string, localDir: string, targets?: Array<{ userId: string; mediaId: number }>) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "downloaded", at);
  entry.localDir = localDir;
  const session = readDownloadSession(localDir);
  if (session.kind === 'valid') {
    const manifest = session.manifest;
    entry.downloadSession = {
      id: manifest.sessionId,
      localDir,
      kind: manifest.kind,
      status: manifest.status,
      completedPages: manifest.outputs.length,
      totalPages: manifest.pages.length,
      updatedAt: manifest.updatedAt,
    };
  }
  ctx.updateTargetRelations(bvid, targets, (relation) => {
    ctx.setRelationStatus(relation, "downloaded", at);
  });
  ctx.save();
}

export function markUploading(ctx: Context, bvid: string, userId?: string, mediaId?: number) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  ctx.setVideoStatus(entry, "uploading", at);
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (relation) {
    ctx.setRelationStatus(relation, "uploading", at);
  }
  ctx.save();
}

export function markRetryPending(ctx: Context, bvid: string) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  if (sourceIsConfirmedUnavailable(entry)) {
    ctx.setVideoStatus(entry, "lost");
    entry.lastError ||= "Video unavailable while resuming backup.";
    ctx.save();
    return;
  }
  ctx.setVideoStatus(entry, "discovered");
  entry.localDir = undefined;
  entry.downloadSession = undefined;
  ctx.save();
}

export function markRelationRetryPending(ctx: Context, bvid: string, userId?: string, mediaId?: number, reason?: string) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation) {
    ctx.markRetryPending(bvid);
    return;
  }
  ctx.setRelationStatus(relation, entry && relationTreatsUnavailable(relation, entry) ? "lost" : "discovered");
  relation.lastError = reason;
  relation.nextRemoteCheckAt = undefined;
  ctx.refreshVideoAggregateStatus(bvid);
  ctx.save();
}

export function markProcessed(ctx: Context, _userId: string, bvid: string, _mediaId: number) {
  const at = nowIso();
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(_userId, _mediaId, bvid);
  if (entry) {
    ctx.setVideoStatus(entry, relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", at);
    entry.uploadedAt = undefined;
    entry.verifiedAt = undefined;
    entry.lastRemoteCheckAt = undefined;
    entry.remoteMissingCount = 0;
    entry.lastError = "Upload metadata missing; reset to discovered for retry.";
    entry.lastSeenAt = at;
  }
  ctx.save();
}

export function markFailed(ctx: Context, userId: string, bvid: string, mediaId: number, reason: string, permanent = true) {
  const at = nowIso();
  const failure: FailedEntry = {
    bvid,
    mediaId,
    reason,
    permanent,
    failedAt: at,
  };
  if (!ctx.lazyState) {
    ctx.state.failedByUser ||= {};
    if (!ctx.state.failedByUser[userId]) {
      ctx.state.failedByUser[userId] = {};
    }
    ctx.state.failedByUser[userId][failedKey(mediaId, bvid)] = failure;
  }
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (entry) {
    ctx.setVideoStatus(entry, permanent && relationTreatsUnavailable(relation, entry) ? "lost" : "failed", at);
    entry.lastError = reason;
  }
  if (relation) {
    ctx.setRelationStatus(relation, permanent && entry && relationTreatsUnavailable(relation, entry) ? "lost" : "failed", at);
    relation.lastError = reason;
  }
  ctx.save();
  if (ctx.lazyState) ctx.database.upsertFailure(userId, failure);
}

export function clearFailedEntry(ctx: Context, userId: string, mediaId: number, bvid: string) {
  if (ctx.lazyState) return ctx.database.deleteFailure(userId, mediaId, bvid);
  const entries = ctx.state.failedByUser?.[userId];
  if (!entries) return false;
  let changed = false;
  const scoped = failedKey(mediaId, bvid);
  if (entries[scoped]) {
    delete entries[scoped];
    changed = true;
  }
  if (entries[bvid]) {
    delete entries[bvid];
    changed = true;
  }
  if (Object.keys(entries).length === 0) {
    delete ctx.state.failedByUser?.[userId];
    changed = true;
  }
  return changed;
}

export function clearFailed(ctx: Context, userId: string, mediaId: number, bvid: string) {
  const changed = ctx.clearFailedEntry(userId, mediaId, bvid);
  if (changed && !ctx.lazyState) {
    ctx.save();
  }
}
