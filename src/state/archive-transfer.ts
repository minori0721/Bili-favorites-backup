import path from "node:path";
import type { ExistingArchiveProof } from "../upload-preflight.js";

import {
  type FailedEntry, type RemoteFileRecord, type RemoteConflictCandidateRecord, nowIso,
  failedKey,
} from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'applyVerifiedRemoteFiles' | 'clearFailedEntry' | 'database' | 'getRelation'
  | 'lazyState' | 'markUploadFailed' | 'refreshVideoAggregateStatus' | 'save'
  | 'setRelationStatus' | 'setVideoStatus' | 'state'>;

export function markVerifiedUpload(ctx: Context,
  bvid: string,
  remotePath: string,
  remoteFiles: RemoteFileRecord[],
  _userId?: string,
  _mediaId?: number,
  partial = false
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  if (remoteFiles.length === 0) {
    ctx.markUploadFailed(
      bvid,
      entry.localDir || "",
      _userId,
      _mediaId,
      "Upload finished without verified remote file records."
    );
    return;
  }
  ctx.applyVerifiedRemoteFiles(entry, ctx.getRelation(_userId, _mediaId, bvid), remotePath, remoteFiles, nowIso(), partial);
  ctx.save();
}

export function restoreExistingArchiveProof(ctx: Context,
  bvid: string,
  userId: string | undefined,
  mediaId: number | undefined,
  proof: ExistingArchiveProof,
) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!entry || !relation || !["verified", "partial_verified"].includes(proof.status) || proof.files.length === 0) return false;
  const checkedAt = nowIso();
  const remoteFiles = proof.files.map((file) => ({
    ...file,
    qualityProfile: file.qualityProfile ? { ...file.qualityProfile } : undefined,
    mediaMetadata: file.mediaMetadata ? { ...file.mediaMetadata } : undefined,
    filenameMetadata: file.filenameMetadata ? { ...file.filenameMetadata } : undefined,
    verificationStatus: "verified" as const,
    nextVerifyAt: undefined,
    lastError: undefined,
  }));
  ctx.setRelationStatus(relation, proof.status, checkedAt);
  relation.remotePath = proof.remotePath;
  relation.remoteFiles = remoteFiles;
  relation.uploadedAt = proof.uploadedAt || relation.uploadedAt || checkedAt;
  relation.verifiedAt = proof.verifiedAt || relation.verifiedAt || checkedAt;
  relation.lastRemoteCheckAt = checkedAt;
  relation.nextRemoteCheckAt = undefined;
  relation.remoteMissingCount = 0;
  relation.pendingPartialBackup = proof.status === "partial_verified" || undefined;
  relation.lastError = undefined;
  entry.remotePath = proof.remotePath;
  entry.remoteFiles = remoteFiles;
  entry.uploadedAt = proof.uploadedAt || entry.uploadedAt || relation.uploadedAt;
  entry.verifiedAt = proof.verifiedAt || entry.verifiedAt || relation.verifiedAt;
  entry.lastRemoteCheckAt = checkedAt;
  entry.nextRemoteCheckAt = undefined;
  entry.remoteMissingCount = 0;
  entry.lastError = undefined;
  ctx.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
  ctx.refreshVideoAggregateStatus(bvid);
  ctx.save();
  return true;
}

// Relocation only changes paths. Keep playback metadata, verification schedules
// and any other relation currently supplying the aggregate video.
export function relocateCandidate(ctx: Context, bvid: string, userId: string, mediaId: number,
  source: string, target: string, before: RemoteFileRecord[], after: RemoteFileRecord[]) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!entry || !relation || relation.remotePath !== source || before.length !== after.length) return false;
  function remap(files?: RemoteFileRecord[]) {
    if (!files?.length || files.length !== before.length) throw new Error('归档文件列表已变化');
    return files.map(file=>{
      const index = before.findIndex(f=>f.path === file.path && f.size === file.size);
      if (index < 0) throw new Error('归档文件已变化');
      return {...file, name:after[index].name, path:after[index].path};
    });
  }
  const updated = remap(relation.remoteFiles);
  if (entry.remotePath === source) {
    entry.remoteFiles = remap(entry.remoteFiles);
    entry.remotePath = target;
  }
  relation.remoteFiles = updated;
  relation.remotePath = target;
  ctx.save();
  return true;
}

export function recordRemoteConflictCandidate(ctx: Context,
  bvid: string,
  userId: string | undefined,
  mediaId: number | undefined,
  candidate: Omit<RemoteConflictCandidateRecord, "createdAt"> & { createdAt?: string },
) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation || !candidate.id || candidate.files.length === 0) return false;
  const record: RemoteConflictCandidateRecord = {
    ...candidate,
    createdAt: candidate.createdAt || nowIso(),
    files: candidate.files.map((file) => ({ ...file })),
    existingArchiveProof: candidate.existingArchiveProof ? {
      ...candidate.existingArchiveProof,
      files: candidate.existingArchiveProof.files.map((file) => ({
        ...file,
        qualityProfile: file.qualityProfile ? { ...file.qualityProfile } : undefined,
        mediaMetadata: file.mediaMetadata ? { ...file.mediaMetadata } : undefined,
        filenameMetadata: file.filenameMetadata ? { ...file.filenameMetadata } : undefined,
      })),
    } : undefined,
  };
  const existing = relation.remoteConflictCandidates || [];
  relation.remoteConflictCandidates = [
    ...existing.filter((item) => item.id !== record.id),
    record,
  ].slice(-20);
  ctx.save();
  return true;
}

export function resolveRemoteConflictCandidate(ctx: Context,
  bvid: string,
  userId: string | undefined,
  mediaId: number | undefined,
  candidateId: string,
  resolution: "kept_existing" | "selected_candidate" | "abandoned",
) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!relation?.remoteConflictCandidates?.some((item) => item.id === candidateId)) return false;
  const resolvedAt = nowIso();
  relation.remoteConflictCandidates = relation.remoteConflictCandidates.map((item) => item.id === candidateId
    ? { ...item, resolution, resolvedAt }
    : item);
  ctx.save();
  return true;
}

export function markUploadedPendingVerification(ctx: Context,
  bvid: string,
  remotePath: string,
  remoteFiles: RemoteFileRecord[],
  userId?: string,
  mediaId?: number,
  partial = false
) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry || remoteFiles.length === 0) return;
  const at = nowIso();
  entry.remotePath = remotePath;
  entry.remoteFiles = remoteFiles;
  entry.uploadedAt = at;
  entry.verifiedAt = undefined;
  entry.lastError = undefined;
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (relation) {
    ctx.setRelationStatus(relation, "uploaded", at);
    relation.remotePath = remotePath;
    relation.remoteFiles = remoteFiles;
    relation.pendingPartialBackup = partial || undefined;
    relation.uploadedAt = at;
    relation.verifiedAt = undefined;
    relation.lastError = undefined;
    relation.nextRemoteCheckAt = remoteFiles
      .map((file) => file.nextVerifyAt)
      .filter((value): value is string => Boolean(value))
      .sort()[0];
    ctx.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
    ctx.refreshVideoAggregateStatus(bvid);
  } else {
    ctx.setVideoStatus(entry, "uploaded", at);
  }
  ctx.save();
}

export function listPendingUploadVerifications(ctx: Context, limit = 100, offset = 0) {
  const rows: Array<{
    bvid: string;
    userId: string;
    mediaId: number;
    remotePath: string;
    localDir?: string;
    partialBackup?: boolean;
    files: RemoteFileRecord[];
  }> = [];
  const pending = ctx.lazyState
    ? ctx.database.listPendingUploadVerifications(limit, offset)
    : Object.values(ctx.state.relations || {}).map((relation) => ({ relation, localDir: ctx.state.videos?.[relation.bvid]?.localDir }));
  let skipped = 0;
  for (const { relation, localDir } of pending) {
    if (relation.backupStatus !== "uploaded") continue;
    const files = (relation.remoteFiles || []).filter((file) => file.verificationStatus === "awaiting_verification");
    if (files.length === 0) continue;
    if (!ctx.lazyState && skipped++ < offset) continue;
    rows.push({
      bvid: relation.bvid,
      userId: relation.userId,
      mediaId: relation.mediaId,
      remotePath: relation.remotePath || path.posix.dirname(files[0].path),
      localDir,
      partialBackup: Boolean(relation.pendingPartialBackup),
      files: files.map((file) => ({ ...file })),
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

export function markUploadFileVerified(ctx: Context, bvid: string, userId: string, mediaId: number, remoteFile: string, options?: { partOnly: boolean }) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!entry || !relation?.remoteFiles?.length) return false;
  const file = relation.remoteFiles.find((candidate) => candidate.path === remoteFile);
  if (!file || (options?.partOnly && file.verificationStatus !== "awaiting_verification")) return false;
  file.verificationStatus = "verified";
  file.nextVerifyAt = undefined;
  file.lastError = undefined;
  file.verifyAttempts = Number(file.verifyAttempts || 0) + 1;
  // A partial session cannot finalize the archive or authorize cleanup.
  const allVerified = !options?.partOnly && relation.remoteFiles.every((candidate) => candidate.verificationStatus !== "awaiting_verification" && candidate.verificationStatus !== "failed");
  if (allVerified) {
    const verifiedFiles = relation.remoteFiles.map((candidate) => ({
      ...candidate,
      verificationStatus: "verified" as const,
      nextVerifyAt: undefined,
      lastError: undefined,
    }));
    const partial = Boolean(relation.pendingPartialBackup);
    ctx.applyVerifiedRemoteFiles(entry, relation, relation.remotePath || path.posix.dirname(remoteFile), verifiedFiles, nowIso(), partial);
  }
  ctx.save();
  return allVerified;
}

export function deferUploadFileVerification(ctx: Context,
  bvid: string,
  userId: string,
  mediaId: number,
  remoteFile: string,
  nextVerifyAt: number,
  reason: string
) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  const file = relation?.remoteFiles?.find((candidate) => candidate.path === remoteFile);
  if (!relation || !file) return;
  file.verificationStatus = "awaiting_verification";
  file.verifyAttempts = Number(file.verifyAttempts || 0) + 1;
  file.nextVerifyAt = new Date(nextVerifyAt).toISOString();
  file.lastError = reason;
  relation.nextRemoteCheckAt = file.nextVerifyAt;
  relation.lastError = reason;
  ctx.save();
}

export function failUploadFileVerification(ctx: Context,
  bvid: string,
  userId: string,
  mediaId: number,
  remoteFile: string,
  reason: string
) {
  const relation = ctx.getRelation(userId, mediaId, bvid);
  const file = relation?.remoteFiles?.find((candidate) => candidate.path === remoteFile);
  if (file) {
    file.verificationStatus = "failed";
    file.nextVerifyAt = undefined;
    file.lastError = reason;
  }
  ctx.markUploadFailed(bvid, ctx.state.videos?.[bvid]?.localDir || "", userId, mediaId, reason);
}

export function markUploadFailed(ctx: Context, bvid: string, localDir: string, userId?: string, mediaId?: number, reason = "Upload failure") {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  const at = nowIso();
  if (localDir) {
    entry.localDir = localDir;
  }
  entry.lastError = reason;
  const relation = ctx.getRelation(userId, mediaId, bvid);
  let failure: FailedEntry | undefined;
  if (relation) {
    ctx.setRelationStatus(relation, "upload_failed", at);
    relation.lastError = reason;
    relation.nextRemoteCheckAt = undefined;
    failure = {
      bvid,
      mediaId: relation.mediaId,
      failedAt: at,
      reason,
      permanent: false,
    };
    if (!ctx.lazyState) {
      ctx.state.failedByUser ||= {};
      ctx.state.failedByUser[relation.userId] ||= {};
      ctx.state.failedByUser[relation.userId][failedKey(relation.mediaId, bvid)] = failure;
    }
    ctx.refreshVideoAggregateStatus(bvid);
  } else {
    ctx.setVideoStatus(entry, "upload_failed", at);
  }
  ctx.save();
  if (ctx.lazyState && relation && failure) ctx.database.upsertFailure(relation.userId, failure);
}

export function markRemoteConflictArchived(ctx: Context,
  bvid: string,
  userId: string | undefined,
  mediaId: number | undefined,
  archive: { archivePath: string; files: Array<{ name: string; oldPath: string; archivedPath: string; size?: number }> }
) {
  const entry = ctx.state.videos?.[bvid];
  const relation = ctx.getRelation(userId, mediaId, bvid);
  if (!entry || !relation || archive.files.length === 0) return false;
  const at = nowIso();
  const previousPaths = new Set((relation.remoteFiles || []).map((file) => file.path));
  const existingArchive = (relation.remoteConflictArchives || [])
    .find((item) => item.archivePath === archive.archivePath);
  relation.remoteConflictArchives = existingArchive
    ? (relation.remoteConflictArchives || []).map((item) => item.archivePath === archive.archivePath
      ? { ...item, files: archive.files.map((file) => ({ ...file })) }
      : item)
    : [
      ...(relation.remoteConflictArchives || []),
      { archivePath: archive.archivePath, archivedAt: at, files: archive.files.map((file) => ({ ...file })) },
    ].slice(-20);
  relation.remoteFiles = undefined;
  relation.uploadedAt = undefined;
  relation.verifiedAt = undefined;
  relation.lastRemoteCheckAt = undefined;
  relation.nextRemoteCheckAt = undefined;
  relation.remoteMissingCount = 0;
  relation.lastError = `远端旧版已归档到 ${archive.archivePath}，正在上传当前版本。`;
  if (entry.remoteFiles?.some((file) => previousPaths.has(file.path))) {
    entry.remoteFiles = undefined;
    entry.uploadedAt = undefined;
    entry.verifiedAt = undefined;
    entry.lastRemoteCheckAt = undefined;
    entry.nextRemoteCheckAt = undefined;
  }
  entry.lastError = relation.lastError;
  ctx.save();
  return true;
}

export function markLocalUploadGroupComplete(ctx: Context, bvid: string, localDir: string) {
  const entry = ctx.state.videos?.[bvid];
  if (!entry) return;
  if (entry.localDir === localDir) {
    entry.localDir = undefined;
    entry.downloadSession = undefined;
  }
  ctx.refreshVideoAggregateStatus(bvid);
  ctx.save();
}
