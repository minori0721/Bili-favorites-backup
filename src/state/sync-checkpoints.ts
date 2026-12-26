import type { PersistedDownloadApiCooldown } from "../download-api-health.js";
import type { PersistedUploadCooldown } from "../upload-health.js";
import {
  decodeDownloadApiCooldown, decodeUploadCooldown, decodeUserCooldown,
} from "../repositories/domain-decoders.js";

import { type FolderScanState, type UserCooldown, nowIso, folderKey } from './model.js';
import type { StateAccess } from '../state.js';

type Context = Pick<StateAccess,
  'database' | 'lazyState' | 'save' | 'state'>;

export function getFolderScan(ctx: Context, userId: string, mediaId: number, folderTitle: string) {
  const key = folderKey(userId, mediaId);
  if (!ctx.state.folderScans![key]) {
    ctx.state.folderScans![key] = {
      userId,
      mediaId,
      folderTitle,
      initStatus: "pending",
      nextHistoryPage: 1,
      catchupPage: 1,
    };
    ctx.save();
  } else {
    ctx.state.folderScans![key].folderTitle = folderTitle;
    ctx.state.folderScans![key].catchupPage ||= 1;
  }
  return { ...ctx.state.folderScans![key] };
}

export function getExistingFolderScan(ctx: Context, userId: string, mediaId: number) {
  const scan = ctx.state.folderScans?.[folderKey(userId, mediaId)];
  return scan ? { ...scan } : null;
}

export function updateFolderScan(ctx: Context, userId: string, mediaId: number, patch: Partial<FolderScanState>) {
  const key = folderKey(userId, mediaId);
  if (!ctx.state.folderScans![key]) {
    ctx.state.folderScans![key] = {
      userId,
      mediaId,
      folderTitle: patch.folderTitle || "favorites",
      initStatus: "pending",
      nextHistoryPage: 1,
      catchupPage: 1,
    };
  }
  ctx.state.folderScans![key] = {
    ...ctx.state.folderScans![key],
    ...patch,
    lastScannedAt: nowIso(),
  };
  ctx.save();
}

export function setUserCooldown(ctx: Context, userId: string, reason: string, cooldownMs: number) {
  const cooldown: UserCooldown = {
    userId,
    until: Date.now() + cooldownMs,
    reason,
    setAt: nowIso(),
  };
  if (ctx.lazyState) {
    ctx.database.setCooldown("user", userId, cooldown.until, reason, {
      userId: cooldown.userId,
      until: cooldown.until,
      reason: cooldown.reason,
      setAt: cooldown.setAt,
    });
    return;
  }
  ctx.state.userCooldowns![userId] = cooldown;
  ctx.save();
}

export function getUserCooldown(ctx: Context, userId: string) {
  const cooldown = ctx.lazyState
    ? (() => {
        const payload = ctx.database.getCooldown("user", userId);
        return payload ? decodeUserCooldown({ ...payload, userId }, `user cooldown ${userId}`) : null;
      })()
    : ctx.state.userCooldowns?.[userId];
  if (!cooldown) return null;
  if (cooldown.until <= Date.now()) {
    if (ctx.lazyState) ctx.database.clearCooldown("user", userId);
    else {
      delete ctx.state.userCooldowns?.[userId];
      ctx.save();
    }
    return null;
  }
  return { ...cooldown };
}

export function getAllCooldowns(ctx: Context) {
  if (ctx.lazyState) {
    const active: Record<string, UserCooldown> = {};
    for (const row of ctx.database.listCooldowns("user", Date.now())) {
      active[row.scopeId] = decodeUserCooldown({ ...row.payload, userId: row.scopeId }, `user cooldown ${row.scopeId}`);
    }
    return active;
  }
  const active: Record<string, UserCooldown> = {};
  for (const [userId, cooldown] of Object.entries(ctx.state.userCooldowns || {})) {
    if (cooldown.until > Date.now()) {
      active[userId] = { ...cooldown, userId };
    }
  }
  return active;
}

export function setDownloadApiCooldown(ctx: Context, value: PersistedDownloadApiCooldown) {
  if (ctx.lazyState) {
    ctx.database.setCooldown(
      "download_api",
      "global",
      Number(value.until || 0),
      value.reason || "",
      {
        until: value.until,
        reason: value.reason,
        probeBvid: value.probeBvid,
        probeUserId: value.probeUserId,
        probeMode: value.probeMode,
        setAt: value.setAt,
      }
    );
    return;
  }
  ctx.state.downloadApiCooldown = { ...value };
  ctx.save();
}

export function getDownloadApiCooldown(ctx: Context) {
  if (ctx.lazyState) {
    const payload = ctx.database.getCooldown("download_api", "global");
    return payload ? decodeDownloadApiCooldown(payload) : null;
  }
  return ctx.state.downloadApiCooldown ? { ...ctx.state.downloadApiCooldown } : null;
}

export function clearDownloadApiCooldown(ctx: Context) {
  if (ctx.lazyState) {
    ctx.database.clearCooldown("download_api", "global");
    return;
  }
  if (!ctx.state.downloadApiCooldown) return;
  ctx.state.downloadApiCooldown = undefined;
  ctx.save();
}

export function getUploadCooldown(ctx: Context): PersistedUploadCooldown | null {
  const payload = ctx.database.getCooldown("upload", "global");
  return payload ? decodeUploadCooldown(payload) : null;
}

export function setUploadCooldown(ctx: Context, value: PersistedUploadCooldown) {
  const payload: Record<string, unknown> = {
    state: value.state,
    reason: value.reason,
    category: value.category,
    consecutiveFailures: value.consecutiveFailures,
    openedAt: value.openedAt,
    retryAt: value.retryAt,
    probeInFlight: value.probeInFlight,
    pausedDownloads: value.pausedDownloads,
  };
  ctx.database.setCooldown(
    "upload",
    "global",
    Number(value.retryAt || 0),
    String(value.reason || ""),
    payload
  );
}

export function clearUploadCooldown(ctx: Context) {
  ctx.database.clearCooldown("upload", "global");
}

export function hasPersistentJobBootstrap(ctx: Context) {
  return ctx.database.getMeta("persistent_jobs_bootstrap_v1") === "complete";
}

export function markPersistentJobBootstrapComplete(ctx: Context) {
  ctx.database.setMeta("persistent_jobs_bootstrap_v1", "complete");
}
