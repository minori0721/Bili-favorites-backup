import { relationTreatsUnavailable } from './archive-rules.js';
import fs from "node:fs";
import { readDownloadSession } from "../download-session.js";

import { type FailedEntry, nowIso, relationKey, failedKey } from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'refreshVideoAggregateStatus' | 'save' | 'state'>;

export function migrateLegacyState(ctx: Context) {
  let changed = false;
  if ((ctx.state.schemaVersion || 1) < 2) {
    for (const [userId, entries] of Object.entries(ctx.state.processedByUser || {})) {
      for (const entry of Object.values(entries)) {
        if (!ctx.state.videos![entry.bvid]) {
          ctx.state.videos![entry.bvid] = {
            bvid: entry.bvid,
            title: entry.bvid,
            upperName: "Unknown",
            firstSeenAt: entry.processedAt,
            lastSeenAt: entry.processedAt,
            biliStatus: "unknown",
            backupStatus: "discovered",
          };
        }
        const key = relationKey(userId, entry.mediaId, entry.bvid);
        if (!ctx.state.relations![key]) {
          ctx.state.relations![key] = {
            userId,
            mediaId: entry.mediaId,
            bvid: entry.bvid,
            folderTitle: "Legacy favorite",
            firstSeenAt: entry.processedAt,
            lastSeenAt: entry.processedAt,
            activeInFavorite: true,
          };
        }
      }
    }
    for (const [userId, entries] of Object.entries(ctx.state.failedByUser || {})) {
      for (const entry of Object.values(entries)) {
        if (!ctx.state.videos![entry.bvid]) {
          ctx.state.videos![entry.bvid] = {
            bvid: entry.bvid,
            title: entry.bvid,
            upperName: "Unknown",
            firstSeenAt: entry.failedAt,
            lastSeenAt: entry.failedAt,
            biliStatus: "unknown",
            backupStatus: "failed",
            lastError: entry.reason,
          };
        }
        const key = relationKey(userId, entry.mediaId, entry.bvid);
        if (!ctx.state.relations![key]) {
          ctx.state.relations![key] = {
            userId,
            mediaId: entry.mediaId,
            bvid: entry.bvid,
            folderTitle: "Legacy favorite",
            firstSeenAt: entry.failedAt,
            lastSeenAt: entry.failedAt,
            activeInFavorite: true,
          };
        }
      }
    }
    ctx.state.schemaVersion = 2;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 3) {
    for (const entry of Object.values(ctx.state.videos || {})) {
      const hasRemoteProof = Boolean(entry.remotePath) || Boolean(entry.remoteFiles?.length);
      if ((entry.backupStatus === "uploaded" || entry.backupStatus === "verified") && !hasRemoteProof) {
        entry.backupStatus = entry.biliStatus === "unavailable" ? "lost" : "discovered";
        entry.uploadedAt = undefined;
        entry.verifiedAt = undefined;
        entry.lastRemoteCheckAt = undefined;
        entry.remoteMissingCount = 0;
        entry.lastError = "Legacy uploaded state without remote proof has been reset and will be backed up again.";
        changed = true;
      }
      if (entry.legacyProcessed) {
        delete entry.legacyProcessed;
        changed = true;
      }
    }
    ctx.state.schemaVersion = 3;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 4) {
    for (const entry of Object.values(ctx.state.videos || {})) {
      if (entry.nextRemoteCheckAt) {
        delete entry.nextRemoteCheckAt;
        changed = true;
      }
    }
    ctx.state.schemaVersion = 4;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 5) {
    for (const relation of Object.values(ctx.state.relations || {})) {
      const video = ctx.state.videos?.[relation.bvid];
      if (!relation.backupStatus) {
        relation.backupStatus = video && relationTreatsUnavailable(relation, video) ? "lost" : "discovered";
      }
    }
    ctx.state.schemaVersion = 5;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 6) {
    for (const relation of Object.values(ctx.state.relations || {})) {
      const video = ctx.state.videos?.[relation.bvid];
      if (!video || relationTreatsUnavailable(relation, video)) continue;
      const hasGlobalProof = Boolean(video.remoteFiles?.length) ||
        Boolean(video.uploadedAt) ||
        Boolean(video.verifiedAt);
      if (!hasGlobalProof) continue;
      if (relation.backupStatus === "missing" || relation.backupStatus === "lost") continue;
      if (relation.backupStatus !== "uploaded" && relation.backupStatus !== "verified") {
        relation.backupStatus = "verified";
        relation.remoteFiles = undefined;
        relation.lastRemoteCheckAt = undefined;
        relation.nextRemoteCheckAt = undefined;
        relation.remoteMissingCount = 0;
        relation.lastError = "Imported legacy global backup state; waiting for AList verification.";
        changed = true;
      }
    }
    ctx.state.schemaVersion = 6;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 7) {
    for (const [userId, entries] of Object.entries(ctx.state.failedByUser || {})) {
      const migrated: Record<string, FailedEntry> = {};
      for (const [key, entry] of Object.entries(entries || {})) {
        if (!entry) continue;
        const normalizedBvid = entry.bvid || key;
        const normalizedMediaId = Number(entry.mediaId || 0);
        if (!Number.isFinite(normalizedMediaId) || normalizedMediaId <= 0) {
          continue;
        }
        const targetKey = failedKey(normalizedMediaId, normalizedBvid);
        const prev = migrated[targetKey];
        if (!prev) {
          migrated[targetKey] = { ...entry, bvid: normalizedBvid, mediaId: normalizedMediaId };
          continue;
        }
        const prevAt = Date.parse(prev.failedAt || "");
        const nextAt = Date.parse(entry.failedAt || "");
        if (!Number.isFinite(prevAt) || (Number.isFinite(nextAt) && nextAt > prevAt)) {
          migrated[targetKey] = { ...entry, bvid: normalizedBvid, mediaId: normalizedMediaId };
        }
      }
      ctx.state.failedByUser![userId] = migrated;
    }

    for (const relation of Object.values(ctx.state.relations || {})) {
      if (relation.lastError !== "Imported legacy global backup state; waiting for AList verification.") {
        continue;
      }
      const video = ctx.state.videos?.[relation.bvid];
      relation.backupStatus = video && relationTreatsUnavailable(relation, video) ? "lost" : "discovered";
      relation.remoteFiles = undefined;
      relation.uploadedAt = undefined;
      relation.verifiedAt = undefined;
      relation.lastRemoteCheckAt = undefined;
      relation.nextRemoteCheckAt = undefined;
      relation.remoteMissingCount = 0;
      relation.lastError = "Legacy relation status reset; waiting for real remote verification.";
      ctx.refreshVideoAggregateStatus(relation.bvid);
    }

    ctx.state.schemaVersion = 7;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 8) {
    for (const relation of Object.values(ctx.state.relations || {})) {
      const video = ctx.state.videos?.[relation.bvid];
      if (!video) {
        continue;
      }
      if (relation.selfVisible && relation.backupStatus === "lost") {
        relation.backupStatus = "discovered";
        relation.lastError = undefined;
        relation.statusUpdatedAt = nowIso();
        changed = true;
      } else if (!relation.selfVisible && video.biliStatus === "unavailable" && relation.backupStatus === "discovered") {
        relation.backupStatus = "lost";
        relation.statusUpdatedAt = nowIso();
        changed = true;
      }
      ctx.refreshVideoAggregateStatus(relation.bvid);
    }
    ctx.state.schemaVersion = 8;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 9) {
    const migratedBvids = new Set<string>();
    for (const entry of Object.values(ctx.state.videos || {})) {
      const hasLocalDir = Boolean(entry.localDir && fs.existsSync(entry.localDir));
      if (!hasLocalDir || entry.backupStatus !== "failed") {
        continue;
      }
      entry.backupStatus = "upload_failed";
      entry.statusUpdatedAt = nowIso();
      migratedBvids.add(entry.bvid);
      changed = true;
    }
    for (const relation of Object.values(ctx.state.relations || {})) {
      const entry = ctx.state.videos?.[relation.bvid];
      const hasLocalDir = Boolean(entry?.localDir && fs.existsSync(entry.localDir));
      if (!hasLocalDir || relation.backupStatus !== "failed") continue;
      relation.backupStatus = "upload_failed";
      relation.statusUpdatedAt = nowIso();
      migratedBvids.add(relation.bvid);
      changed = true;
    }
    for (const bvid of migratedBvids) {
      ctx.refreshVideoAggregateStatus(bvid);
    }
    ctx.state.schemaVersion = 9;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 10) {
    for (const entry of Object.values(ctx.state.videos || {})) {
      if (!entry.localDir || !fs.existsSync(entry.localDir)) continue;
      const session = readDownloadSession(entry.localDir);
      if (session.kind !== 'valid') continue;
      const manifest = session.manifest;
      entry.downloadSession = {
        id: manifest.sessionId,
        localDir: entry.localDir,
        kind: manifest.kind,
        status: manifest.status,
        completedPages: manifest.outputs.length,
        totalPages: manifest.pages.length,
        updatedAt: manifest.updatedAt,
      };
      changed = true;
    }
    ctx.state.schemaVersion = 10;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 11) {
    ctx.state.schemaVersion = 11;
    changed = true;
  }

  if ((ctx.state.schemaVersion || 1) < 12) {
    ctx.state.schemaVersion = 12;
    changed = true;
  }
  if ((ctx.state.schemaVersion || 1) < 13) {
    ctx.state.schemaVersion = 13;
    changed = true;
  }

  if (Object.keys(ctx.state.processedByUser || {}).length > 0) {
    ctx.state.processedByUser = {};
    changed = true;
  }

  if (changed) {
    ctx.save();
  }
}
