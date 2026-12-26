import { matchesCleanupSnapshot } from './cleanup.js';
import {
  copyRemoteFiles, matchesRemoteCheckEvidence, sharesRemoteUpload, type RemoteCheckEvidence,
  type RemoteCheckOutcome,
} from '../remote-check.js';
import { relationTreatsUnavailable } from './archive-rules.js';
import path from "node:path";

import {
  MANUAL_ARCHIVE_MEDIA_ID, MANUAL_ARCHIVE_FOLDER_TITLE, type RemoteFileRecord,
  type LocalCleanupPlan, type QualityUpgradeOperation, type ObservedFavoriteItem, nowIso,
  relationKey,
} from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'applyVerifiedRemoteFiles' | 'clearFailed' | 'clearFailedEntry' | 'database'
  | 'getLocalCleanupPlans' | 'getRelation' | 'lazyState' | 'listRelationsForBvid'
  | 'markRemoteCheckDeferred' | 'markRemoteCheckMissing' | 'markRemoteCheckOk'
  | 'reconcileLocalCleanupPlans' | 'recordFavoriteItem' | 'refreshVideoAggregateStatus'
  | 'renameRemoteFilesBatch' | 'runAtomic' | 'runBatch' | 'save' | 'setRelationStatus'
  | 'setVideoStatus' | 'state'>;

export function getLocalCleanupPlans(ctx: Context, bvid: string, localDir?: string) {
  return ctx.database.getLocalCleanupPlans(bvid, localDir);
}

export function recordLocalCleanupPlan(ctx: Context, bvid: string, plan: LocalCleanupPlan, jobId?: string) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry || !plan || !plan.localDir || !plan.manifestSessionId || !jobId) return false;
  return ctx.database.recordLocalCleanupPlan(bvid, plan, jobId, Date.now());
}

export function reconcileLocalCleanupPlans(ctx: Context, bvid: string, localDir: string, remainingRelativePaths: Iterable<string>, removedDirectory = false) {
  return ctx.database.reconcileLocalCleanupPlans(bvid, localDir, remainingRelativePaths, removedDirectory, Date.now());
}

export function finishLocalCleanupDirectory(ctx: Context, bvid: string, localDir: string, expectedPlans: readonly LocalCleanupPlan[]) {
  return ctx.runAtomic(() => {
    const entry = ctx.state.videos?.[bvid];
    if (!matchesCleanupSnapshot(localDir, expectedPlans, ctx.getLocalCleanupPlans(bvid, localDir), entry?.downloadSession)) return false;
    ctx.reconcileLocalCleanupPlans(bvid, localDir, [], true);
    if (entry?.localDir === localDir) entry.localDir = undefined;
    if (entry?.downloadSession?.localDir === localDir) entry.downloadSession = undefined;
    ctx.save();
    return true;
  });
}

export function recordManualArchiveItem(ctx: Context,
  userId: string,
  item: ObservedFavoriteItem,
  seenAt = nowIso(),
) {
  if (ctx.database.isArchiveSourceDeletionActive(userId, MANUAL_ARCHIVE_MEDIA_ID, item.bvid)) {
    return {
      wasKnown: Boolean(ctx.state.videos?.[item.bvid]),
      entry: ctx.state.videos?.[item.bvid],
    };
  }
  const result = ctx.recordFavoriteItem(
    userId,
    MANUAL_ARCHIVE_MEDIA_ID,
    MANUAL_ARCHIVE_FOLDER_TITLE,
    item,
    undefined,
    seenAt,
  );
  const relation = ctx.state.relations?.[relationKey(userId, MANUAL_ARCHIVE_MEDIA_ID, item.bvid)];
  if (relation) {
    relation.sourceKind = "manual";
    relation.activeInFavorite = true;
    relation.folderTitle = MANUAL_ARCHIVE_FOLDER_TITLE;
    relation.favOrder = undefined;
    relation.favPage = undefined;
    relation.favIndexInPage = undefined;
    relation.favOrderUpdatedAt = undefined;
    ctx.save();
  }
  return { ...result, relation: relation ? { ...relation } : undefined };
}

export function clearCoverCachePaths(ctx: Context) {
  let changed = false;
  const videos = ctx.lazyState ? ctx.database.listVideos() : Object.values(ctx.state.videos || {});
  ctx.runBatch(() => {
    for (const video of videos) {
      const tracked = ctx.state.videos?.[video.bvid];
      if (!tracked?.originalMeta?.coverLocalPath) continue;
      tracked.originalMeta = { ...tracked.originalMeta, coverLocalPath: undefined };
      changed = true;
    }
  });
  return changed;
}

export function commitRemoteCheck(ctx: Context, expected: RemoteCheckEvidence, outcome: RemoteCheckOutcome) {
  return ctx.runAtomic(() => {
    const relation = ctx.getRelation(expected.userId, expected.mediaId, expected.bvid);
    if (!relation || !matchesRemoteCheckEvidence(expected, relation)) return false;
    if (outcome.kind === 'ok') {
      const files = relation.remoteFiles?.length ? copyRemoteFiles(relation.remoteFiles)! : outcome.files;
      ctx.markRemoteCheckOk(expected.bvid, outcome.remotePath, files, expected.userId, expected.mediaId);
    } else if (outcome.kind === 'missing') {
      ctx.markRemoteCheckMissing(expected.bvid, outcome.files, expected.userId, expected.mediaId);
    } else {
      ctx.markRemoteCheckDeferred(expected.bvid, outcome.delayMs, outcome.reason, expected.userId, expected.mediaId);
    }
    return true;
  });
}

export function markRemoteCheckOk(ctx: Context, bvid: string, remotePath?: string, remoteFiles?: RemoteFileRecord[], userId?: string, mediaId?: number) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  const relation = ctx.getRelation(userId, mediaId, bvid);
  const partial = (relation ? relation.backupStatus : entry.backupStatus) === "partial_verified";
  const updatesCanonicalProof = !relation || !entry.remoteFiles?.length || sharesRemoteUpload(entry, relation);
  if (updatesCanonicalProof) {
    if (remotePath) entry.remotePath = remotePath;
    if (remoteFiles?.length) entry.remoteFiles = remoteFiles;
    entry.lastRemoteCheckAt = at;
    entry.nextRemoteCheckAt = undefined;
    entry.remoteMissingCount = 0;
  }
  if (relation) {
    ctx.setRelationStatus(relation, partial ? "partial_verified" : "verified", at);
    if (remotePath) relation.remotePath = remotePath;
    if (Array.isArray(remoteFiles) && remoteFiles.length > 0) relation.remoteFiles = remoteFiles;
    relation.verifiedAt = at;
    relation.lastRemoteCheckAt = at;
    relation.nextRemoteCheckAt = undefined;
    relation.remoteMissingCount = 0;
    relation.lastError = undefined;
    ctx.refreshVideoAggregateStatus(bvid);
  } else {
    ctx.setVideoStatus(entry, partial ? "partial_verified" : "verified", at);
  }
  if (entry.backupStatus === 'verified' || entry.backupStatus === 'partial_verified') {
    entry.verifiedAt = at;
    entry.lastError = undefined;
  } else {
    entry.verifiedAt = undefined;
    entry.lastError = ctx.listRelationsForBvid(bvid)
      .find(item => (item.userId !== userId || item.mediaId !== mediaId) && Boolean(item.lastError))?.lastError;
  }
  if (userId && mediaId) {
    ctx.clearFailed(userId, mediaId, bvid);
  }
  ctx.save();
}

export function markRemoteCheckMissing(ctx: Context, bvid: string, missingFiles: string[], userId?: string, mediaId?: number) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (relation) {
    relation.lastRemoteCheckAt = at;
    relation.remoteMissingCount = (relation.remoteMissingCount || 0) + 1;
    relation.lastError = `Remote files missing: ${missingFiles.join(", ")}`;
    if (relation.remoteMissingCount >= 2) {
      ctx.setRelationStatus(relation, relationTreatsUnavailable(relation, entry) ? "lost" : "missing", at);
    }
    ctx.refreshVideoAggregateStatus(bvid);
    ctx.save();
    return;
  }
  entry.lastRemoteCheckAt = at;
  entry.remoteMissingCount = (entry.remoteMissingCount || 0) + 1;
  entry.lastError = `Remote files missing: ${missingFiles.join(", ")}`;
  if (entry.remoteMissingCount >= 2) {
    ctx.setVideoStatus(entry, entry.biliStatus === "unavailable" ? "lost" : "missing", at);
  }
  ctx.save();
}

export function markRemoteCheckDeferred(ctx: Context, bvid: string, delayMs: number, reason?: string, userId?: string, mediaId?: number) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (relation) {
    relation.lastRemoteCheckAt = at;
    relation.nextRemoteCheckAt = new Date(Date.now() + Math.max(1000, delayMs)).toISOString();
    if (reason) {
      relation.lastError = reason;
    }
    ctx.save();
    return;
  }
  entry.lastRemoteCheckAt = at;
  entry.nextRemoteCheckAt = new Date(Date.now() + Math.max(1000, delayMs)).toISOString();
  if (reason) {
    entry.lastError = reason;
  }
  ctx.save();
}

export function markQualityUpgradeReplacing(ctx: Context,
  bvid: string,
  userId: string,
  mediaId: number,
  operation: Omit<QualityUpgradeOperation, "startedAt" | "finalizedAt">
) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation) return false;
  const existing = relation.qualityUpgrade;
  const sameOperation = existing
    && String(existing.artifactKey || "") === String(operation.artifactKey || "")
    && existing.stageRemotePath === operation.stageRemotePath
    && existing.backupRemotePath === operation.backupRemotePath
    && existing.oldRemotePath === operation.oldRemotePath;
  if (existing && !sameOperation) return false;
  relation.qualityUpgrade = {
    ...(sameOperation ? existing : undefined),
    ...operation,
    startedAt: sameOperation ? existing!.startedAt : nowIso(),
    oldFiles: sameOperation && existing!.oldFiles.length > 0 ? existing!.oldFiles : operation.oldFiles,
    backupFiles: sameOperation ? existing!.backupFiles : undefined,
    newFiles: sameOperation ? existing!.newFiles : undefined,
    finalizedAt: sameOperation ? existing!.finalizedAt : undefined,
  };
  relation.lastError = "Quality upgrade is replacing remote files.";
  ctx.save();
  return true;
}

export function getQualityUpgradeOperation(ctx: Context, userId: string, mediaId: number, bvid: string) {
  const operation = ctx.getRelation(userId, mediaId, bvid)?.qualityUpgrade;
  if (!operation) return null;
  return {
    ...operation,
    oldFiles: operation.oldFiles.map((file) => ({ ...file })),
    backupFiles: operation.backupFiles?.map((file) => ({ ...file })),
    newFiles: operation.newFiles?.map((file) => ({ ...file })),
  };
}

export function listInterruptedQualityUpgrades(ctx: Context) {
  return (ctx.lazyState ? ctx.database.listInterruptedQualityRelations() : Object.values(ctx.state.relations || {}))
    .filter((relation) => Boolean(relation.qualityUpgrade))
    .map((relation) => ({ ...relation, remoteFiles: [...(relation.remoteFiles || [])], qualityUpgrade: relation.qualityUpgrade! }));
}

export function recordQualityUpgradeBackupFile(ctx: Context, bvid: string, userId: string, mediaId: number, backupFile: RemoteFileRecord) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation?.qualityUpgrade) return false;
  const files = relation.qualityUpgrade.backupFiles || [];
  relation.qualityUpgrade = {
    ...relation.qualityUpgrade,
    backupFiles: [...files.filter((file) => file.path !== backupFile.path), backupFile],
  };
  ctx.save();
  return true;
}

export function recordQualityUpgradeFinalFile(ctx: Context, bvid: string, userId: string, mediaId: number, remoteFile: RemoteFileRecord) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation?.qualityUpgrade) return false;
  const files = relation.qualityUpgrade.newFiles || [];
  relation.qualityUpgrade = {
    ...relation.qualityUpgrade,
    newFiles: [...files.filter((file) => file.path !== remoteFile.path), remoteFile],
  };
  ctx.save();
  return true;
}

export function finalizeQualityUpgradeRemoteFiles(ctx: Context, bvid: string, userId: string, mediaId: number, remotePath: string, remoteFiles: RemoteFileRecord[]) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation?.qualityUpgrade || remoteFiles.length === 0) return false;
  const existing = relation.qualityUpgrade.newFiles || [];
  const byKey = new Map<string, RemoteFileRecord>();
  for (const file of existing) byKey.set(file.path || file.name, file);
  for (const file of remoteFiles) byKey.set(file.path || file.name, file);
  relation.qualityUpgrade = {
    ...relation.qualityUpgrade,
    newFiles: [...byKey.values()],
    finalizedAt: nowIso(),
  };
  ctx.save();
  return true;
}

export function completeQualityUpgrade(ctx: Context, bvid: string, userId: string, mediaId: number, remotePath: string, remoteFiles: RemoteFileRecord[]) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!entry || !relation || remoteFiles.length === 0) return false;
  ctx.applyVerifiedRemoteFiles(entry, relation, remotePath, remoteFiles, nowIso());
  relation.qualityUpgrade = undefined;
  ctx.clearFailedEntry(userId, mediaId, bvid);
  ctx.save();
  return true;
}

export function renameRemoteFile(ctx: Context, bvid: string, oldPath: string, newPath: string) {
  return ctx.renameRemoteFilesBatch(bvid, [{ oldPath, newPath }]);
}

export function renameRemoteFilesBatch(ctx: Context, bvid: string, renames: Array<{ oldPath: string; newPath: string }>) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry || renames.length === 0) return false;
  const at = nowIso();
  const normalized = renames.map((item) => ({
    oldPath: item.oldPath.replace(/\\/g, "/"),
    newPath: item.newPath.replace(/\\/g, "/"),
    oldName: path.posix.basename(item.oldPath.replace(/\\/g, "/")),
    newName: path.posix.basename(item.newPath.replace(/\\/g, "/")),
    oldDir: path.posix.dirname(item.oldPath.replace(/\\/g, "/")),
    newDir: path.posix.dirname(item.newPath.replace(/\\/g, "/")),
  }));
  const byOldPath = new Map(normalized.map((item) => [item.oldPath, item]));
  const byOldNameDir = new Map<string, typeof normalized[number] | null>();
  for (const item of normalized) {
    const key = `${item.oldDir}\0${item.oldName}`;
    byOldNameDir.set(key, byOldNameDir.has(key) ? null : item);
  }
  const updateFiles = (files?: RemoteFileRecord[]) => {
    if (!Array.isArray(files)) return new Set<string>();
    const matched = new Set<string>();
    const updates: Array<{ file: RemoteFileRecord; target: typeof normalized[number] }> = [];
    for (const file of files) {
      const filePath = file.path.replace(/\\/g, "/");
      const direct = byOldPath.get(filePath);
      const fallback = direct ? undefined : byOldNameDir.get(`${path.posix.dirname(filePath)}\0${file.name}`);
      const target = direct || fallback || undefined;
      if (target) updates.push({ file, target });
    }
    for (const { file, target } of updates) {
      file.path = target.newPath;
      file.name = target.newName;
      matched.add(target.oldPath);
    }
    return matched;
  };
  const entryMatches = updateFiles(entry.remoteFiles);
  let changed = entryMatches.size > 0;
  entry.remoteFiles ||= [];
  for (const item of normalized) {
    if (!entryMatches.has(item.oldPath) && !entry.remoteFiles.some((file) => file.path === item.newPath)) {
      entry.remoteFiles.push({ name: item.newName, path: item.newPath });
      changed = true;
    }
  }
  ctx.setVideoStatus(entry, "verified", at);
  const entryRename = normalized.find((item) => !entry.remotePath || entry.remotePath === item.oldDir || entry.remotePath === item.newDir);
  if (entryRename) entry.remotePath = entryRename.newDir;
  entry.verifiedAt = at;
  entry.lastRemoteCheckAt = at;
  entry.nextRemoteCheckAt = undefined;
  entry.remoteMissingCount = 0;
  entry.lastError = undefined;
  for (const relationSnapshot of ctx.listRelationsForBvid(bvid)) {
    const relation = ctx.getRelation(relationSnapshot.userId, relationSnapshot.mediaId, bvid);
    if (!relation) continue;
    const relationMatches = updateFiles(relation.remoteFiles);
    const relationDir = relation.remotePath || path.posix.dirname(relation.remoteFiles?.[0]?.path || "");
    const relevant = normalized.filter((item) => !relationDir || relationDir === item.oldDir || relationDir === item.newDir);
    if (relevant.length > 0) {
      relation.remoteFiles ||= [];
      for (const item of relevant) {
        if (!relationMatches.has(item.oldPath) && !relation.remoteFiles.some((file) => file.path === item.newPath)) {
          relation.remoteFiles.push({ name: item.newName, path: item.newPath });
        }
      }
    }
    if (relationMatches.size > 0 || relevant.length > 0) {
      ctx.setRelationStatus(relation, "verified", at);
      relation.remotePath = relevant[0]?.newDir || relation.remotePath;
      relation.verifiedAt = at;
      relation.lastRemoteCheckAt = at;
      relation.nextRemoteCheckAt = undefined;
      relation.remoteMissingCount = 0;
      relation.lastError = undefined;
      changed = true;
    }
  }
  if (changed) {
    ctx.save();
  }
  return changed;
}
