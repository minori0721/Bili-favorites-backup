import { copyRemoteFiles, matchesRemoteCheckEvidence, sharesRemoteUpload, type RemoteCheckEvidence, type RemoteCheckOutcome } from './remote-check.js';
import { projectFolderDetailItem } from './state/folder-projection.js';
import { BACKED_UP_STATUSES, isPlaceholderTitle, isPlaceholderUpperName, hasUsableFavoriteMeta, displayTitle, displayUpperName, displayCover, displayCoverLocalPath, displayDescription, isSourceAvailabilityError, sourceIsConfirmedUnavailable, sourceBlocksBackup, relationTreatsUnavailable, archivedSourceUnavailable } from './state/archive-rules.js';
import { projectRemoteFilePreviews } from './remote-file-preview-projection.js';
import { prepareDatabaseReplacement, recoverDatabaseReplacement } from "./database-replacement.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./paths.js";
import { groupDownloadSessionHistory, readDownloadSession } from "./download-session.js";
import type { PersistedDownloadApiCooldown } from "./download-api-health.js";
import type { PersistedUploadCooldown } from "./upload-health.js";
import { databasePath } from "./paths.js";
import {
  archiveLegacyStateFile,
  StateDatabase,
  type BrowserMediaMetadataInput,
  type StateDirtySet,
  type UnavailablePageCursor,
  type UnavailablePageFilter,
  type UploadFailureRecoveryCursor,
} from "./database.js";
import { playbackAvailability, type PlaybackAvailability } from "./playback.js";
import type { ExistingArchiveProof } from "./upload-preflight.js";
import { decodeDownloadApiCooldown, decodeUploadCooldown, decodeUserCooldown } from "./repositories/domain-decoders.js";

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const then = Reflect.get(value, 'then');
  return typeof then === 'function';
}

// Legacy type kept only for backward-compatible state.json parsing.
export interface ProcessedEntry {
  bvid: string;
  mediaId: number;
  processedAt: string;
}

export interface FailedEntry {
  bvid: string;
  mediaId: number;
  failedAt: string;
  reason: string;
  permanent: boolean;
  userDisposition?: "abandoned";
  abandonedAt?: string;
}

export type BackupStatus =
  | "discovered"
  | "queued"
  | "downloading"
  | "downloaded"
  | "uploading"
  | "upload_failed"
  | "uploaded"
  | "verified"
  | "partial_verified"
  | "charging_restricted"
  | "missing"
  | "lost"
  | "failed";

export type BiliStatus = "available" | "unavailable" | "unknown";

export const MANUAL_ARCHIVE_MEDIA_ID = -1;
export const MANUAL_ARCHIVE_FOLDER_TITLE = "手动归档";

export interface RemoteFileQualityProfile {
  quality: string;
  encoding: string;
  hiRes: boolean;
  dolby: boolean;
}

export interface RemoteFileMediaMetadata {
  width: number;
  height: number;
  duration?: number;
  fps?: number;
  codec?: string;
  source: "ffprobe" | "browser";
  observedAt: string;
}

export interface RemoteFileFilenameMetadata {
  publishDate?: number;
  videoDate?: number;
  cid?: number;
  pageIndex?: number;
  bilibiliQuality?: string;
  dfn?: string;
  videoCodecs?: string;
}

export type UploadFileMetadata = RemoteFileFilenameMetadata & {
  mediaMetadata?: RemoteFileMediaMetadata;
};

export interface RemoteFileRecord {
  name: string;
  path: string;
  size?: number;
  qualityProfile?: RemoteFileQualityProfile;
  mediaMetadata?: RemoteFileMediaMetadata;
  localRelativePath?: string;
  verificationStatus?: "awaiting_verification" | "verified" | "failed";
  putCompletedAt?: string;
  verifyAttempts?: number;
  nextVerifyAt?: string;
  lastError?: string;
  filenameMetadata?: RemoteFileFilenameMetadata;
}

export interface RemoteConflictArchiveRecord {
  archivePath: string;
  archivedAt: string;
  files: Array<{ name: string; oldPath: string; archivedPath: string; size?: number }>;
}

export interface RemoteConflictCandidateRecord {
  id: string;
  createdAt: string;
  resolvedAt?: string;
  resolution?: "kept_existing" | "selected_candidate" | "abandoned";
  originalRemotePath: string;
  candidateRemotePath: string;
  reasonCode: string;
  reasonSummary: string;
  files: RemoteFileRecord[];
  existingArchiveProof?: ExistingArchiveProof;
}

export interface VideoMetadataSnapshot {
  title: string;
  upperName: string;
  cover?: string;
  coverLocalPath?: string;
  description?: string;
  capturedAt: string;
}

export interface ChargingAccessRestriction {
  type: "charging";
  detectedAt: string;
  lastCheckedAt: string;
  nextCheckAt: string;
  previewAvailable?: boolean;
  checkedAccountUids: string[];
  lastError?: string;
}

export type SourceAvailabilityState =
  | "pending_confirmation"
  | "unknown"
  | "confirmed_unavailable"
  | "dormant";

export type SourceAvailabilityReason =
  | "favorite_flag"
  | "api_not_found"
  | "submission_invisible"
  | "under_review"
  | "uploader_only"
  | "temporary_error";

export interface SourceAvailability {
  state: SourceAvailabilityState;
  reason: SourceAvailabilityReason;
  firstSeenAt: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  checkRound: number;
}

export interface DownloadSessionReference {
  id: string;
  localDir: string;
  kind: "backup" | "quality_upgrade";
  status: "prepared" | "downloading" | "complete" | "partial" | "failed";
  completedPages: number;
  totalPages: number;
  updatedAt: string;
}

export type LocalCleanupPlanReason = "upload_verified" | "quality_upgrade" | "recovery_replaced";

export interface LocalCleanupPlanFile {
  relativePath: string;
  expectedSize: number;
  expectedIdentity: { dev: number; ino: number; mtimeMs: number; ctimeMs: number };
  remotePaths: string[];
}

/**
 * A persisted authorization to release local media after a verified remote
 * commit. The manifest session id makes the authorization invalid when a
 * directory has been reused for a different download attempt.
 */
export interface LocalCleanupPlan {
  id: string;
  localDir: string;
  manifestSessionId: string;
  transferSessionId?: string;
  transferGeneration?: number;
  reason: LocalCleanupPlanReason;
  files: LocalCleanupPlanFile[];
  createdAt: string;
  verifiedCandidateId?: string;
  replacementManifestStamp?: string;
  replacementFiles?: RemoteFileRecord[];
}

export interface VideoArchiveEntry {
  bvid: string;
  title: string;
  upperName: string;
  upperMid?: number;
  cover?: string;
  originalMeta?: VideoMetadataSnapshot;
  description?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  biliStatus: BiliStatus;
  backupStatus: BackupStatus;
  statusUpdatedAt?: string;
  remotePath?: string;
  remoteFiles?: RemoteFileRecord[];
  pendingPartialBackup?: boolean;
  localDir?: string;
  downloadSession?: DownloadSessionReference;
  accessRestriction?: ChargingAccessRestriction;
  sourceAvailability?: SourceAvailability;
  accessClassification?: {
    purpose: "legacy_failure_classification";
    classifiedAt?: string;
    result?: "charging" | "available" | "unavailable" | "other_restricted";
    nextCheckAt?: string;
  };
  uploadedAt?: string;
  verifiedAt?: string;
  lastRemoteCheckAt?: string;
  nextRemoteCheckAt?: string;
  remoteMissingCount?: number;
  lastError?: string;
  favoriteUnavailable?: boolean;
  selfVisible?: boolean;
  // Legacy marker kept for one-way migration cleanup.
  legacyProcessed?: boolean;
}

export interface QualityUpgradeOperation {
  artifactKey?: string;
  stageRemotePath: string;
  backupRemotePath: string;
  oldRemotePath: string;
  oldFiles: RemoteFileRecord[];
  backupFiles?: RemoteFileRecord[];
  newFiles?: RemoteFileRecord[];
  finalizedAt?: string;
  startedAt: string;
}

export interface FavoriteRelation {
  userId: string;
  mediaId: number;
  bvid: string;
  sourceKind?: "favorite" | "manual" | "up";
  sourceId?: string;
  folderTitle: string;
  firstSeenAt: string;
  lastSeenAt: string;
  // Order in Bilibili favorite list (based on page + index in API response).
  favOrder?: number;
  favPage?: number;
  favIndexInPage?: number;
  favOrderUpdatedAt?: string;
  activeInFavorite: boolean;
  backupStatus?: BackupStatus;
  statusUpdatedAt?: string;
  remotePath?: string;
  remoteFiles?: RemoteFileRecord[];
  remoteConflictArchives?: RemoteConflictArchiveRecord[];
  remoteConflictCandidates?: RemoteConflictCandidateRecord[];
  pendingPartialBackup?: boolean;
  qualityUpgrade?: QualityUpgradeOperation;
  uploadedAt?: string;
  verifiedAt?: string;
  lastRemoteCheckAt?: string;
  nextRemoteCheckAt?: string;
  remoteMissingCount?: number;
  lastError?: string;
  favoriteUnavailable?: boolean;
  selfVisible?: boolean;
  accountDetachedAt?: string;
}

export interface FolderScanState {
  userId: string;
  mediaId: number;
  folderTitle: string;
  initStatus: "pending" | "initializing" | "complete";
  nextHistoryPage: number;
  catchupPage: number;
  lastHotScanAt?: string;
  lastHistoryScanAt?: string;
  lastScannedAt?: string;
  total?: number;
}

export interface UserCooldown {
  userId: string;
  until: number;
  reason: string;
  setAt: string;
}

export interface ObservedFavoriteItem {
  bvid: string;
  title: string;
  upperName: string;
  upperMid?: number;
  cover?: string;
  description?: string;
  unavailable?: boolean;
  favoriteUnavailable?: boolean;
  selfVisible?: boolean;
}

export type FolderDetailFilter =
  | "all"
  | "uploaded"
  | "pending"
  | "pending_unavailable"
  | "uploaded_unavailable";

export interface FolderDetailItem {
  archivedSourceUnavailable?: boolean;
  bvid: string;
  title: string;
  upperName: string;
  upperMid?: number;
  cover?: string;
  coverLocalPath?: string;
  description?: string;
  favoriteUnavailable?: boolean;
  selfVisible?: boolean;
  favOrder?: number;
  favPage?: number;
  favIndexInPage?: number;
  unavailable: boolean;
  processed: boolean;
  failed: boolean;
  backupStatus: BackupStatus;
  mediaId: number;
  folderTitle: string;
  lastSeenAt: string;
  activeInFavorite: boolean;
  accessRestriction?: ChargingAccessRestriction;
  sourceAvailability?: SourceAvailability;
  playback: PlaybackAvailability;
}

export interface FolderDetailSummary {
  total: number;
  activeTotal: number;
  historicalTotal: number;
  uploaded: number;
  pending: number;
  pendingUnavailable: number;
  uploadedUnavailable: number;
}

export interface FolderIndexSummary extends FolderDetailSummary {
  indexed: number;
  biliTotal?: number;
  complete: boolean;
  scanStatus: FolderScanState["initStatus"];
  scanComplete: boolean;
  scannedTotal: number;
  unreturnedCount: number;
}

export interface RemoteFilePreviewVideoRecord {
  bvid: string;
  title: string;
  upperName: string;
  remotePath?: string;
  remoteFiles: RemoteFileRecord[];
  relations: Array<{
    userId: string;
    mediaId: number;
    folderTitle: string;
    backupStatus?: BackupStatus;
    hasInterruptedQualityUpgrade: boolean;
    remotePath?: string;
    remoteFiles: RemoteFileRecord[];
  }>;
}

export interface StateFile {
  upSubscriptions?: import('./repositories/up-subscriptions.js').UpSubscriptionSnapshot;
  schemaVersion?: number;
  processedByUser: Record<string, Record<string, ProcessedEntry>>;
  failedByUser?: Record<string, Record<string, FailedEntry>>;
  videos?: Record<string, VideoArchiveEntry>;
  relations?: Record<string, FavoriteRelation>;
  folderScans?: Record<string, FolderScanState>;
  userCooldowns?: Record<string, UserCooldown>;
  downloadApiCooldown?: PersistedDownloadApiCooldown;
}

const defaultStatePath = path.join(dataDir, "state.json");
const defaultState: StateFile = {
  schemaVersion: 13,
  processedByUser: {},
  failedByUser: {},
  videos: {},
  relations: {},
  folderScans: {},
  userCooldowns: {},
};


const ACTIVE_BACKUP_STATUSES = new Set<BackupStatus>([
  "queued",
  "downloading",
  "downloaded",
  "uploading",
]);
const RELATION_BACKUP_PRIORITY: BackupStatus[] = [
  "uploading",
  "upload_failed",
  "downloading",
  "downloaded",
  "queued",
  "missing",
  "failed",
  "charging_restricted",
  "discovered",
  "lost",
  "uploaded",
  "partial_verified",
  "verified",
];

function nowIso() {
  return new Date().toISOString();
}

export function relationKey(userId: string, mediaId: number, bvid: string) {
  return `${userId}:${mediaId}:${bvid}`;
}

function failedKey(mediaId: number, bvid: string) {
  return `${mediaId}:${bvid}`;
}

function folderKey(userId: string, mediaId: number) {
  return `${userId}:${mediaId}`;
}

export interface DatabaseReplacementHandle {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export class StateManager {
  private state: StateFile;
  private readonly statePath: string;
  private readonly dbPath: string;
  private readonly archiveDir: string;
  private database: StateDatabase;
  private dirtySet: StateDirtySet = this.newDirtySet();
  private batchDepth = 0;
  private dirty = false;
  private suppressFlush = false;
  private lazyState = false;
  private videoCache = new Map<string, VideoArchiveEntry>();
  private relationCache = new Map<string, FavoriteRelation>();
  private videoDeletes = new Set<string>();
  private relationDeletes = new Set<string>();
  private readonly onFlush?: (dirty: StateDirtySet) => void;
  private readonly onFullEnumeration?: (kind: "videos" | "relations") => void;

  constructor(options: {
    statePath?: string;
    dbPath?: string;
    archiveDir?: string;
    onFlush?: (dirty: StateDirtySet) => void;
    onFullEnumeration?: (kind: "videos" | "relations") => void;
  } = {}) {
    this.statePath = options.statePath || defaultStatePath;
    this.dbPath = options.dbPath || (options.statePath ? ":memory:" : databasePath);
    this.archiveDir = options.archiveDir || (this.dbPath === ":memory:" ? path.join(path.dirname(this.statePath), "backups") : path.join(path.dirname(this.dbPath), "backups"));
    this.onFlush = options.onFlush;
    this.onFullEnumeration = options.onFullEnumeration;
    this.database = this.initializeDatabase();
    this.state = this.trackDatabaseState(this.database.loadStateMetadata());
    this.lazyState = true;
    this.resetDirtySet();
  }

  private newDirtySet(): StateDirtySet {
    return {
      videos: new Set(),
      relations: new Set(),
      folderScans: new Set(),
      failures: false,
      cooldowns: false,
      metadata: false,
    };
  }

  private resetDirtySet() {
    this.dirtySet = this.newDirtySet();
    this.dirty = false;
  }

  private normalizeLoadedState(input: StateFile): StateFile {
    input.schemaVersion ||= 13;
    input.processedByUser ||= {};
    input.failedByUser ||= {};
    input.videos ||= {};
    input.relations ||= {};
    input.folderScans ||= {};
    input.userCooldowns ||= {};
    return input;
  }

  private trackValue<T extends object>(value: T, mark: () => void, cache = new WeakMap<object, object>()): T {
    if (!value || typeof value !== "object") return value;
    const cached = cache.get(value);
    if (cached) return cached as T;
    const proxy = new Proxy(value, {
      get: (target, property, receiver) => {
        const child = Reflect.get(target, property, receiver);
        return child && typeof child === "object" ? this.trackValue(child, mark, cache) : child;
      },
      set: (target, property, next, receiver) => {
        const changed = Reflect.get(target, property, receiver) !== next;
        const result = Reflect.set(target, property, next, receiver);
        if (changed) mark();
        return result;
      },
      deleteProperty: (target, property) => {
        const existed = Reflect.has(target, property);
        const result = Reflect.deleteProperty(target, property);
        if (existed) mark();
        return result;
      },
    });
    cache.set(value, proxy);
    return proxy as T;
  }

  private trackRecordMap<T extends object>(
    input: Record<string, T>,
    markKey: (key: string) => void
  ): Record<string, T> {
    const values = new Map<string, T>();
    for (const [key, value] of Object.entries(input || {})) {
      values.set(key, this.trackValue(value, () => markKey(key)));
    }
    return new Proxy(input || {}, {
      get: (target, property, receiver) => {
        if (typeof property === "string" && values.has(property)) return values.get(property);
        return Reflect.get(target, property, receiver);
      },
      set: (target, property, next, receiver) => {
        if (typeof property === "string" && next && typeof next === "object") {
          const tracked = this.trackValue(next, () => markKey(property));
          values.set(property, tracked);
          Reflect.set(target, property, tracked, receiver);
          markKey(property);
          return true;
        }
        const result = Reflect.set(target, property, next, receiver);
        if (typeof property === "string") markKey(property);
        return result;
      },
      deleteProperty: (target, property) => {
        if (typeof property === "string") {
          values.delete(property);
          markKey(property);
        }
        return Reflect.deleteProperty(target, property);
      },
      ownKeys: (target) => Reflect.ownKeys(target),
      getOwnPropertyDescriptor: (target, property) => Reflect.getOwnPropertyDescriptor(target, property),
    });
  }

  private trackLazyRecordMap<T extends object>(
    kind: "videos" | "relations",
    cache: Map<string, T>,
    deletes: Set<string>,
    listKeys: () => string[],
    load: (key: string) => T | undefined,
    markKey: (key: string) => void,
    isDirty: (key: string) => boolean
  ): Record<string, T> {
    const trim = () => {
      while (cache.size > 256) {
        const oldest = cache.keys().next().value as string | undefined;
        if (!oldest) return;
        if (isDirty(oldest)) {
          const value = cache.get(oldest)!;
          cache.delete(oldest);
          cache.set(oldest, value);
          if ([...cache.keys()].every(isDirty)) return;
          continue;
        }
        cache.delete(oldest);
      }
    };
    const tracked = (key: string, value: T) => {
      let proxy: T;
      proxy = this.trackValue(value, () => {
        deletes.delete(key);
        cache.set(key, proxy);
        markKey(key);
      });
      return proxy;
    };
    return new Proxy({} as Record<string, T>, {
      get: (_target, property) => {
        if (typeof property !== "string" || property === "__proto__") return undefined;
        if (deletes.has(property)) return undefined;
        const cached = cache.get(property);
        if (cached) {
          cache.delete(property);
          cache.set(property, cached);
          return cached;
        }
        const value = load(property);
        if (!value) return undefined;
        const valueProxy = tracked(property, value);
        cache.set(property, valueProxy);
        trim();
        return valueProxy;
      },
      set: (_target, property, value) => {
        if (typeof property !== "string" || !value || typeof value !== "object") return false;
        deletes.delete(property);
        cache.set(property, tracked(property, value));
        markKey(property);
        trim();
        return true;
      },
      deleteProperty: (_target, property) => {
        if (typeof property !== "string") return false;
        cache.delete(property);
        deletes.add(property);
        markKey(property);
        return true;
      },
      ownKeys: () => {
        this.onFullEnumeration?.(kind);
        return [...new Set([...listKeys().filter((key) => !deletes.has(key)), ...cache.keys()])];
      },
      getOwnPropertyDescriptor: (_target, property) => {
        if (typeof property !== "string" || deletes.has(property)) return undefined;
        return { enumerable: true, configurable: true };
      },
    });
  }

  private trackDatabaseState(input: StateFile): StateFile {
    const state = this.normalizeLoadedState(input);
    state.videos = this.trackLazyRecordMap(
      "videos",
      this.videoCache,
      this.videoDeletes,
      () => this.database.listVideoKeys(),
      (key) => this.database.getVideo(key),
      (key) => { this.dirtySet.videos.add(key); this.dirty = true; },
      (key) => this.dirtySet.videos.has(key)
    );
    state.relations = this.trackLazyRecordMap(
      "relations",
      this.relationCache,
      this.relationDeletes,
      () => this.database.listRelationKeys(),
      (key) => this.database.getRelation(key),
      (key) => { this.dirtySet.relations.add(key); this.dirty = true; },
      (key) => this.dirtySet.relations.has(key)
    );
    state.folderScans = this.trackRecordMap(state.folderScans || {}, (key) => { this.dirtySet.folderScans.add(key); this.dirty = true; });
    state.failedByUser = this.trackValue(state.failedByUser || {}, () => { this.dirtySet.failures = true; this.dirty = true; });
    state.userCooldowns = this.trackValue(state.userCooldowns || {}, () => { this.dirtySet.cooldowns = true; this.dirty = true; });
    state.processedByUser = {};
    return new Proxy(state, {
      set: (target, property, next, receiver) => {
        const result = Reflect.set(target, property, next, receiver);
        if (property === "downloadApiCooldown") this.dirtySet.cooldowns = true;
        else this.dirtySet.metadata = true;
        this.dirty = true;
        return result;
      },
      deleteProperty: (target, property) => {
        const result = Reflect.deleteProperty(target, property);
        if (property === "downloadApiCooldown") this.dirtySet.cooldowns = true;
        else this.dirtySet.metadata = true;
        this.dirty = true;
        return result;
      },
    });
  }

  private trackState(input: StateFile): StateFile {
    const state = this.normalizeLoadedState(input);
    state.videos = this.trackRecordMap(state.videos || {}, (key) => {
      this.dirtySet.videos.add(key);
      this.dirty = true;
    });
    state.relations = this.trackRecordMap(state.relations || {}, (key) => {
      this.dirtySet.relations.add(key);
      this.dirty = true;
    });
    state.folderScans = this.trackRecordMap(state.folderScans || {}, (key) => {
      this.dirtySet.folderScans.add(key);
      this.dirty = true;
    });
    state.failedByUser = this.trackValue(state.failedByUser || {}, () => {
      this.dirtySet.failures = true;
      this.dirty = true;
    });
    state.userCooldowns = this.trackValue(state.userCooldowns || {}, () => {
      this.dirtySet.cooldowns = true;
      this.dirty = true;
    });
    state.processedByUser = this.trackValue(state.processedByUser || {}, () => {
      this.dirtySet.metadata = true;
      this.dirty = true;
    });
    return new Proxy(state, {
      set: (target, property, next, receiver) => {
        const result = Reflect.set(target, property, next, receiver);
        if (property === "downloadApiCooldown") this.dirtySet.cooldowns = true;
        else this.dirtySet.metadata = true;
        this.dirty = true;
        return result;
      },
      deleteProperty: (target, property) => {
        const result = Reflect.deleteProperty(target, property);
        if (property === "downloadApiCooldown") this.dirtySet.cooldowns = true;
        else this.dirtySet.metadata = true;
        this.dirty = true;
        return result;
      },
    });
  }

  private snapshotState(): StateFile {
    if (this.lazyState) {
      this.flush();
      const snapshot = this.database.loadState();
      this.videoCache.clear();
      this.relationCache.clear();
      return snapshot;
    }
    return JSON.parse(JSON.stringify(this.state)) as StateFile;
  }

  private initializeDatabase() {
    recoverDatabaseReplacement(this.dbPath);
    const readLegacyStateStrict = () => {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Legacy state.json must contain a JSON object");
      }
      return parsed as StateFile;
    };
    if (this.dbPath === ":memory:") {
      const database = new StateDatabase(":memory:");
      if (fs.existsSync(this.statePath)) {
        this.database = database;
        this.state = this.trackState(this.normalizeLoadedState(readLegacyStateStrict()));
        this.suppressFlush = true;
        this.migrateLegacyState();
        this.suppressFlush = false;
        database.replaceState(this.snapshotState());
        this.resetDirtySet();
      }
      return database;
    }

    if (fs.existsSync(this.dbPath)) {
      const database = new StateDatabase(this.dbPath);
      try {
        database.integrityCheck();
        return database;
      } catch (error) {
        database.close();
        throw error;
      }
    }

    const tempPath = `${this.dbPath}.migrating`;
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${tempPath}${suffix}`, { force: true });
    }
    const database = new StateDatabase(tempPath);
    try {
      const legacyExists = fs.existsSync(this.statePath);
      const rawState = legacyExists
        ? readLegacyStateStrict()
        : this.normalizeLoadedState({ ...defaultState });
      this.database = database;
      this.state = this.trackState(this.normalizeLoadedState(rawState));
      this.suppressFlush = true;
      this.migrateLegacyState();
      this.suppressFlush = false;
      const migrated = this.snapshotState();
      database.replaceState(migrated);
      const dbCounts = database.countCoreRecords();
      if (dbCounts.videos !== Object.keys(migrated.videos || {}).length
        || dbCounts.relations !== Object.keys(migrated.relations || {}).length) {
        throw new Error("SQLite migration count verification failed");
      }
      database.close();
      fs.renameSync(tempPath, this.dbPath);
      if (legacyExists) {
        archiveLegacyStateFile(this.statePath, this.archiveDir, {
          videos: Object.keys(migrated.videos || {}).length,
          relations: Object.keys(migrated.relations || {}).length,
          integrityCheck: "ok",
          foreignKeyErrors: 0,
        });
        fs.rmSync(this.statePath, { force: true });
      }
    } catch (error) {
      database.close();
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${tempPath}${suffix}`, { force: true });
      throw error;
    }
    const reopened = new StateDatabase(this.dbPath);
    try {
      reopened.integrityCheck();
      return reopened;
    } catch (error) {
      reopened.close();
      throw error;
    }
  }

  reload() {
    this.videoCache.clear();
    this.relationCache.clear();
    this.videoDeletes.clear();
    this.relationDeletes.clear();
    this.state = this.trackDatabaseState(this.database.loadStateMetadata());
    this.lazyState = true;
    this.resetDirtySet();
  }

  runBatch<T>(fn: () => T): T {
    this.batchDepth += 1;
    try {
      return fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.dirty) {
        this.flush();
      }
    }
  }

  getStateSnapshot() {
    return this.snapshotState();
  }

  getLazyCacheStats() {
    return { videos: this.videoCache.size, relations: this.relationCache.size, limit: 256 };
  }

  private getRelation(userId: string | undefined, mediaId: number | undefined, bvid: string) {
    if (!userId || !mediaId) return null;
    return this.state.relations?.[relationKey(userId, mediaId, bvid)] || null;
  }

  private getFailedEntry(userId: string, bvid: string, mediaId?: number) {
    if (this.lazyState) return this.database.getFailure(userId, bvid, mediaId);
    const userEntries = this.state.failedByUser?.[userId];
    if (!userEntries) return undefined;
    if (typeof mediaId === "number") {
      return userEntries[failedKey(mediaId, bvid)] || userEntries[bvid];
    }
    if (userEntries[bvid]) {
      return userEntries[bvid];
    }
    return Object.values(userEntries).find((entry) => entry?.bvid === bvid);
  }

  private updateTargetRelations(
    bvid: string,
    targets: Array<{ userId: string; mediaId: number }> | undefined,
    updater: (relation: FavoriteRelation) => void
  ) {
    const relations = targets?.length
      ? targets.map((target) => this.getRelation(target.userId, target.mediaId, bvid)).filter((item): item is FavoriteRelation => Boolean(item))
      : (this.lazyState ? this.database.listRelationsForBvid(bvid) : Object.values(this.state.relations || {}).filter((relation) => relation.bvid === bvid));
    for (const relation of relations) {
      updater(relation);
    }
  }

  private setVideoStatus(entry: VideoArchiveEntry, status: BackupStatus, at = nowIso()) {
    if (entry.backupStatus !== status || !entry.statusUpdatedAt) {
      entry.statusUpdatedAt = at;
    }
    entry.backupStatus = status;
  }

  private setRelationStatus(relation: FavoriteRelation, status: BackupStatus, at = nowIso()) {
    if (relation.backupStatus !== status || !relation.statusUpdatedAt) {
      relation.statusUpdatedAt = at;
    }
    relation.backupStatus = status;
  }

  private isStaleActiveStatus(status: BackupStatus | undefined, statusUpdatedAt: string | undefined, maxAgeMs: number) {
    if (!status || !ACTIVE_BACKUP_STATUSES.has(status)) return false;
    if (!statusUpdatedAt) return true;
    const updatedAt = Date.parse(statusUpdatedAt);
    return !Number.isFinite(updatedAt) || Date.now() - updatedAt >= maxAgeMs;
  }

  private initialRelationStatus(bvid: string, relation?: FavoriteRelation | null): BackupStatus {
    const entry = this.state.videos?.[bvid];
    if (!entry) return "discovered";
    if (relationTreatsUnavailable(relation, entry)) return "lost";
    if (ACTIVE_BACKUP_STATUSES.has(entry.backupStatus)) return entry.backupStatus;
    if (["missing", "failed", "upload_failed", "charging_restricted"].includes(entry.backupStatus)) return entry.backupStatus;
    return "discovered";
  }

  private refreshVideoAggregateStatus(bvid: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const relations = this.lazyState
      ? (() => {
          const rows = new Map(this.database.listRelationsForBvid(bvid).map((relation) => [relationKey(relation.userId, relation.mediaId, relation.bvid), relation]));
          for (const [key, relation] of this.relationCache) {
            if (relation.bvid === bvid) rows.set(key, relation);
          }
          for (const key of this.relationDeletes) rows.delete(key);
          return [...rows.values()];
        })()
      : Object.values(this.state.relations || {}).filter((relation) => relation.bvid === bvid);
    if (relations.length === 0) return;
    const statuses = relations.map((relation) => relation.backupStatus || this.initialRelationStatus(bvid, relation));
    const active = statuses.find((status) => ACTIVE_BACKUP_STATUSES.has(status));
    if (active) {
      this.setVideoStatus(entry, active);
      return;
    }
    for (const status of RELATION_BACKUP_PRIORITY) {
      if (statuses.includes(status)) {
        this.setVideoStatus(entry, status);
        return;
      }
    }
  }

  isProcessed(userId: string, bvid: string, mediaId?: number) {
    const relation = mediaId ? this.state.relations?.[relationKey(userId, mediaId, bvid)] : undefined;
    if (relation?.backupStatus) {
      return BACKED_UP_STATUSES.has(relation.backupStatus);
    }
    const entry = this.state.videos?.[bvid];
    return Boolean(entry && BACKED_UP_STATUSES.has(entry.backupStatus));
  }

  isFailed(userId: string, bvid: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
    const status = relation?.backupStatus || entry?.backupStatus;
    if (status === "failed" || status === "lost") {
      return true;
    }
    return Boolean(this.getFailedEntry(userId, bvid, mediaId));
  }

  recordFavoriteItem(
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
    if (this.database.upSubscriptions.isBlocked(userId, mediaId, item.bvid)) {
      const entry = this.state.videos![item.bvid];
      return { wasKnown: Boolean(entry), entry };
    }
    const restoredArchiveSource = this.database.restoreCompletedArchiveSource(
      userId, mediaId, item.bvid, Date.parse(seenAt) || Date.now(),
    ) > 0;
    // A source deletion owns the relation until its worker finishes. Do not
    // let a concurrently finishing favorite scan recreate or overwrite that
    // source after the deletion worker has claimed it.
    if (this.database.isArchiveSourceDeletionActive(userId, mediaId, item.bvid)) {
      const existing = this.state.videos![item.bvid];
      return { wasKnown: Boolean(existing), entry: existing };
    }
    const existing = this.state.videos![item.bvid];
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
      this.state.videos![item.bvid] = {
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
      if (!isPlaceholderTitle(item.title)) {
        existing.title = item.title || existing.title;
      }
      if (!isPlaceholderUpperName(item.upperName)) {
        existing.upperName = item.upperName || existing.upperName;
      }
      if (Number(item.upperMid || 0) > 0) {
        existing.upperMid = Number(item.upperMid);
      }
      if (item.cover) {
        existing.cover = item.cover;
      }
      if (item.description !== undefined) {
        existing.description = item.description;
      }
      if (hasUsableFavoriteMeta(item)) {
        existing.originalMeta = {
          title: isPlaceholderTitle(item.title) ? existing.originalMeta?.title || existing.title || item.bvid : item.title,
          upperName: isPlaceholderUpperName(item.upperName) ? existing.originalMeta?.upperName || existing.upperName || "Unknown" : item.upperName,
          cover: item.cover || existing.originalMeta?.cover || existing.cover,
          coverLocalPath: existing.originalMeta?.coverLocalPath,
          description: item.description ?? existing.originalMeta?.description ?? existing.description,
          capturedAt: seenAt,
        };
      }
      existing.lastSeenAt = seenAt;
      existing.biliStatus = biliStatus;
      existing.sourceAvailability = sourceAvailability;
      // Keep the legacy video flag for old readers; relation flags below are
      // authoritative for each folder and never inherit another folder's flag.
      existing.favoriteUnavailable ||= favoriteUnavailable || undefined;
      existing.selfVisible = item.selfVisible || existing.selfVisible || undefined;
      if (confirmedUnavailable && !BACKED_UP_STATUSES.has(existing.backupStatus)
        && !ACTIVE_BACKUP_STATUSES.has(existing.backupStatus)) {
        this.setVideoStatus(existing, "lost", seenAt);
        existing.lastError = "Video became unavailable before a verified backup was found.";
      } else if (!sourceAvailability && !favoriteUnavailable && existing.backupStatus === "lost"
        && isSourceAvailabilityError(existing.lastError)) {
        this.setVideoStatus(existing, "discovered", seenAt);
        existing.lastError = undefined;
      }
    }

    const key = relationKey(userId, mediaId, item.bvid);
    const relation = this.state.relations![key];
    if (relation) {
      relation.folderTitle = folderTitle;
      relation.lastSeenAt = seenAt;
      relation.activeInFavorite = true;
      relation.accountDetachedAt = undefined;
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
        this.setRelationStatus(relation, sourceUnavailable && !confirmedUnavailable
          ? "discovered"
          : this.initialRelationStatus(item.bvid, relation), seenAt);
      } else if (confirmedUnavailable && !BACKED_UP_STATUSES.has(relation.backupStatus)
        && !ACTIVE_BACKUP_STATUSES.has(relation.backupStatus)) {
        this.setRelationStatus(relation, "lost", seenAt);
        relation.lastError = "Video became unavailable before a verified backup was found.";
      } else if (!sourceAvailability && (!favoriteUnavailable || item.selfVisible)
        && relation.backupStatus === "lost"
        && (isSourceAvailabilityError(relation.lastError)
          || (restoredArchiveSource && relation.lastError === "归档已由用户手动删除。"))) {
        this.setRelationStatus(relation, "discovered", seenAt);
        relation.lastError = undefined;
      }
    } else {
      this.state.relations![key] = {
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

    this.refreshVideoAggregateStatus(item.bvid);
    this.save();
    return { wasKnown, entry: this.state.videos![item.bvid] };
  }

  recordUpSubscriptionItem(sourceId: string, userId: string, routingKey: number, title: string, item: ObservedFavoriteItem) {
    return this.runAtomic(() => {
      const result = this.recordFavoriteItem(userId, routingKey, title, item);
      const relation = this.getRelation(userId, routingKey, item.bvid);
      if (relation && !this.database.upSubscriptions.isBlocked(userId, routingKey, item.bvid)) {
        relation.sourceKind = 'up';
        relation.sourceId = sourceId;
        this.save();
      }
      return result;
    });
  }

  rebindUpSubscriptionRelations(sourceId: string, oldUserId: string, newUserId: string, routingKey: number) {
    for(const relation of this.listRelationsForUser(oldUserId)) {
      if(relation.mediaId!==routingKey || relation.sourceKind!=='up' || relation.sourceId!==sourceId) continue;
      const next={...relation,userId:newUserId,accountDetachedAt:undefined};
      this.state.relations![relationKey(newUserId,routingKey,relation.bvid)]=next;
      delete this.state.relations![relationKey(oldUserId,routingKey,relation.bvid)];
    }
    this.save();
  }

  recordCoverCache(bvid: string, coverLocalPath: string, capturedAt = nowIso()) {
    const entry = this.state.videos?.[bvid];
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
    this.save();
    return true;
  }

  markMissingFavoritesInactive(userId: string, mediaId: number, seenBvids: Set<string>) {
    let changed = false;
    const relations = this.lazyState ? this.database.listRelationsForFolder(userId, mediaId) : Object.values(this.state.relations || {});
    for (const relation of relations) {
      if (relation.userId !== userId || relation.mediaId !== mediaId || !relation.activeInFavorite || seenBvids.has(relation.bvid)) {
        continue;
      }
      const tracked = this.getRelation(relation.userId, relation.mediaId, relation.bvid);
      if (!tracked) continue;
      tracked.activeInFavorite = false;
      changed = true;
    }
    if (changed) {
      this.save();
    }
  }

  canBootstrapRelationFromGlobalProof(_bvid: string, _userId: string, _mediaId: number) {
    // Disabled to avoid false-positive "uploaded" status caused by cross-folder global proof.
    return false;
  }

  bootstrapRelationFromGlobalProof(_bvid: string, _userId: string, _mediaId: number, _remotePath: string) {
    return false;
  }

  shouldEnqueueBackup(bvid: string, userId?: string, mediaId?: number, cycleStartedAt?: string, accessConfirmed = false) {
    if (userId && mediaId !== undefined && this.database.isArchiveSourceDeletionBlocked(userId, mediaId, bvid)) return false;
    const entry = this.state.videos?.[bvid];
    const relation = userId && mediaId ? this.state.relations?.[relationKey(userId, mediaId, bvid)] : undefined;
    if (!entry || sourceBlocksBackup(relation, entry, accessConfirmed)) {
      return false;
    }
    const failed = userId ? this.getFailedEntry(userId, bvid, mediaId) : undefined;
    if (failed?.permanent) {
      return false;
    }
    if (failed && cycleStartedAt) {
      const failedAt = Date.parse(failed.failedAt);
      const cycleStarted = Date.parse(cycleStartedAt);
      if (Number.isFinite(failedAt) && Number.isFinite(cycleStarted) && failedAt >= cycleStarted) {
        return false;
      }
    }
    const status = relation?.backupStatus || entry.backupStatus;
    if (status === "upload_failed") {
      return false;
    }
    if (BACKED_UP_STATUSES.has(status)) {
      return false;
    }
    if (ACTIVE_BACKUP_STATUSES.has(status)) {
      return false;
    }
    return status === "discovered" || status === "missing" || status === "failed";
  }

  markQueued(bvid: string, remotePath: string, userId?: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "queued", at);
    entry.remotePath = remotePath;
    entry.lastError = undefined;
    const relation = this.getRelation(userId, mediaId, bvid);
    if (relation) {
      this.setRelationStatus(relation, "queued", at);
      relation.remotePath = remotePath;
      relation.lastError = undefined;
    }
    this.save();
  }

  markDownloading(bvid: string, targets?: Array<{ userId: string; mediaId: number }>) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "downloading", at);
    this.updateTargetRelations(bvid, targets, (relation) => {
      this.setRelationStatus(relation, "downloading", at);
    });
    this.save();
  }

  markDownloadPrepared(
    bvid: string,
    localDir: string,
    session: DownloadSessionReference,
    targets?: Array<{ userId: string; mediaId: number }>
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "downloading", at);
    entry.localDir = localDir;
    entry.downloadSession = { ...session, localDir, updatedAt: at };
    this.updateTargetRelations(bvid, targets, (relation) => {
      this.setRelationStatus(relation, "downloading", at);
    });
    this.save();
  }

  markDownloadInterrupted(
    bvid: string,
    localDir: string,
    reason: string,
    targets?: Array<{ userId: string; mediaId: number }>
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "queued", at);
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
    this.updateTargetRelations(bvid, targets, (relation) => {
      this.setRelationStatus(relation, "queued", at);
      relation.lastError = reason;
    });
    this.save();
  }

  markDownloaded(bvid: string, localDir: string, targets?: Array<{ userId: string; mediaId: number }>) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "downloaded", at);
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
    this.updateTargetRelations(bvid, targets, (relation) => {
      this.setRelationStatus(relation, "downloaded", at);
    });
    this.save();
  }

  markUploading(bvid: string, userId?: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    this.setVideoStatus(entry, "uploading", at);
    const relation = this.getRelation(userId, mediaId, bvid);
    if (relation) {
      this.setRelationStatus(relation, "uploading", at);
    }
    this.save();
  }

  markRetryPending(bvid: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    if (sourceIsConfirmedUnavailable(entry)) {
      this.setVideoStatus(entry, "lost");
      entry.lastError ||= "Video unavailable while resuming backup.";
      this.save();
      return;
    }
    this.setVideoStatus(entry, "discovered");
    entry.localDir = undefined;
    entry.downloadSession = undefined;
    this.save();
  }

  markRelationRetryPending(bvid: string, userId?: string, mediaId?: number, reason?: string) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
    if (!relation) {
      this.markRetryPending(bvid);
      return;
    }
    this.setRelationStatus(relation, entry && relationTreatsUnavailable(relation, entry) ? "lost" : "discovered");
    relation.lastError = reason;
    relation.nextRemoteCheckAt = undefined;
    this.refreshVideoAggregateStatus(bvid);
    this.save();
  }

  private applyVerifiedRemoteFiles(
    entry: VideoArchiveEntry,
    relation: FavoriteRelation | null,
    remotePath: string,
    remoteFiles: RemoteFileRecord[],
    at: string,
    partial = false
  ) {
    entry.remotePath = remotePath;
    entry.remoteFiles = remoteFiles;
    entry.uploadedAt = at;
    entry.lastRemoteCheckAt = at;
    entry.nextRemoteCheckAt = undefined;
    entry.remoteMissingCount = 0;
    if (relation) {
      this.setRelationStatus(relation, partial ? "partial_verified" : "verified", at);
      relation.remotePath = remotePath;
      relation.remoteFiles = remoteFiles;
      relation.uploadedAt = at;
      relation.verifiedAt = at;
      relation.lastRemoteCheckAt = at;
      relation.nextRemoteCheckAt = undefined;
      relation.remoteMissingCount = 0;
      relation.pendingPartialBackup = undefined;
      relation.lastError = undefined;
      this.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
      this.refreshVideoAggregateStatus(entry.bvid);
      if (entry.backupStatus === "verified" || entry.backupStatus === "partial_verified") {
        entry.verifiedAt = at;
        entry.lastError = undefined;
      } else {
        entry.verifiedAt = undefined;
        entry.lastError = (this.lazyState ? this.database.listRelationsForBvid(entry.bvid) : Object.values(this.state.relations || {}))
          .find((item) => item.bvid === entry.bvid && Boolean(item.lastError))
          ?.lastError;
      }
    } else {
      this.setVideoStatus(entry, partial ? "partial_verified" : "verified", at);
      entry.verifiedAt = at;
      entry.lastError = undefined;
    }
  }

  markChargingRestricted(
    bvid: string,
    value: {
      checkedAt: string;
      nextCheckAt: string;
      previewAvailable?: boolean;
      checkedAccountUids: string[];
      lastError?: string;
    }
  ) {
    const entry = this.state.videos?.[bvid];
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
    for (const relation of this.listRelationsForBvid(bvid)) {
      if (!relation.activeInFavorite || BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")) continue;
      this.setRelationStatus(relation, "charging_restricted", value.checkedAt);
      relation.lastError = undefined;
      this.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
      this.clearFailedEntry(relation.userId, relation.mediaId, bvid);
    }
    this.refreshVideoAggregateStatus(bvid);
    if (entry.backupStatus !== "verified" && entry.backupStatus !== "partial_verified" && entry.backupStatus !== "uploaded") {
      this.setVideoStatus(entry, "charging_restricted", value.checkedAt);
    }
    this.save();
  }

  clearChargingRestriction(bvid: string, checkedAt = nowIso()) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    delete entry.accessRestriction;
    for (const relation of this.listRelationsForBvid(bvid)) {
      if (relation.backupStatus !== "charging_restricted") continue;
      this.setRelationStatus(relation, relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", checkedAt);
      relation.lastError = undefined;
      this.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
      this.clearFailedEntry(relation.userId, relation.mediaId, bvid);
    }
    if (entry.backupStatus === "charging_restricted") this.setVideoStatus(entry, "discovered", checkedAt);
    entry.lastError = undefined;
    this.refreshVideoAggregateStatus(bvid);
    this.save();
  }

  markUnavailableFromAccessProbe(bvid: string, checkedAt = nowIso()) {
    this.markAvailabilityConfirmedUnavailable(bvid, "api_not_found", checkedAt);
  }

  runAtomic<T>(fn: () => T): T {
    this.flush();
    try {
      return this.database.db.transaction(() => {
        const result = this.runBatch(fn);
        if (isPromiseLike(result)) throw new Error('runAtomic callback must be synchronous; perform I/O before or after the transaction');
        return result;
      })();
    } catch (error) {
      this.reload();
      throw error;
    }
  }

  getSourceAvailability(bvid: string) {
    const value = this.state.videos?.[bvid]?.sourceAvailability;
    return value ? { ...value } : undefined;
  }

  private updateSourceAvailability(
    bvid: string,
    value: {
      state: SourceAvailabilityState;
      reason: SourceAvailabilityReason;
      checkedAt?: string;
      nextCheckAt?: string;
      checkRound?: number;
    }
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return false;
    const checkedAt = value.checkedAt || nowIso();
    const previous = entry.sourceAvailability;
    const next: SourceAvailability = {
      state: value.state,
      reason: value.reason,
      firstSeenAt: previous?.firstSeenAt || checkedAt,
      lastCheckedAt: checkedAt,
      nextCheckAt: value.nextCheckAt,
      checkRound: Math.max(0, Number(value.checkRound ?? previous?.checkRound ?? 0)),
    };
    let changed = JSON.stringify(previous || null) !== JSON.stringify(next)
      || entry.biliStatus !== (value.state === "confirmed_unavailable" || value.state === "dormant" ? "unavailable" : "unknown");
    entry.sourceAvailability = next;
    const unavailable = value.state === "confirmed_unavailable" || value.state === "dormant";
    entry.biliStatus = unavailable ? "unavailable" : "unknown";
    if (unavailable) {
      entry.lastError = "Video is currently unavailable on Bilibili.";
    } else if (isSourceAvailabilityError(entry.lastError)) {
      entry.lastError = undefined;
    }
    for (const relation of this.listRelationsForBvid(bvid)) {
      if (relation.sourceKind === "manual"
        || !relation.activeInFavorite
        || relation.selfVisible
        || BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")) continue;
      const beforeStatus = relation.backupStatus;
      const beforeLastError = relation.lastError;
      if (unavailable) {
        this.setRelationStatus(relation, "lost", checkedAt);
        relation.lastError = entry.lastError;
      } else if (relation.backupStatus === "lost" && isSourceAvailabilityError(relation.lastError)) {
        this.setRelationStatus(relation, "discovered", checkedAt);
        relation.lastError = undefined;
      } else if (isSourceAvailabilityError(relation.lastError)) {
        relation.lastError = undefined;
      }
      this.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
      changed ||= beforeStatus !== relation.backupStatus || beforeLastError !== relation.lastError;
    }
    this.refreshVideoAggregateStatus(bvid);
    if (changed || unavailable) this.save();
    return changed;
  }

  markAvailabilityPending(
    bvid: string,
    reason: SourceAvailabilityReason = "favorite_flag",
    checkedAt = nowIso(),
    nextCheckAt?: string,
  ) {
    const state = this.state.videos?.[bvid]?.sourceAvailability?.state;
    if (state === "confirmed_unavailable" || state === "dormant") return false;
    return this.updateSourceAvailability(bvid, {
      state: "pending_confirmation",
      reason,
      checkedAt,
      nextCheckAt,
    });
  }

  markAvailabilityUnknown(
    bvid: string,
    reason: SourceAvailabilityReason = "temporary_error",
    checkedAt = nowIso(),
    nextCheckAt?: string,
    checkRound?: number,
  ) {
    return this.updateSourceAvailability(bvid, {
      state: "unknown",
      reason,
      checkedAt,
      nextCheckAt,
      checkRound,
    });
  }

  markAvailabilityConfirmedUnavailable(
    bvid: string,
    reason: SourceAvailabilityReason = "api_not_found",
    checkedAt = nowIso(),
    nextCheckAt?: string,
    checkRound?: number,
  ) {
    delete this.state.videos?.[bvid]?.accessRestriction;
    return this.updateSourceAvailability(bvid, {
      state: "confirmed_unavailable",
      reason,
      checkedAt,
      nextCheckAt,
      checkRound,
    });
  }

  markAvailabilityDormant(
    bvid: string,
    reason: SourceAvailabilityReason = "api_not_found",
    checkedAt = nowIso(),
    checkRound?: number,
  ) {
    delete this.state.videos?.[bvid]?.accessRestriction;
    return this.updateSourceAvailability(bvid, {
      state: "dormant",
      reason,
      checkedAt,
      checkRound,
    });
  }

  markAvailabilityRecovered(bvid: string, recoveredAt = nowIso()) {
    const entry = this.state.videos?.[bvid];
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
    for (const relation of this.listRelationsForBvid(bvid)) {
      const sourceFailure = isSourceAvailabilityError(relation.lastError);
      if (relation.selfVisible && !sourceFailure) continue;
      const beforeStatus = relation.backupStatus;
      const beforeLastError = relation.lastError;
      if (relation.activeInFavorite && relation.backupStatus === "lost" && sourceFailure) {
        this.setRelationStatus(relation, "discovered", recoveredAt);
        relation.lastError = undefined;
        this.clearFailedEntry(relation.userId, relation.mediaId, bvid);
      } else if (sourceFailure) {
        relation.lastError = undefined;
      }
      this.state.relations![relationKey(relation.userId, relation.mediaId, bvid)] = relation;
      changed ||= beforeStatus !== relation.backupStatus || beforeLastError !== relation.lastError;
    }
    this.refreshVideoAggregateStatus(bvid);
    if (changed) this.save();
    return changed;
  }

  getChargingRestriction(bvid: string) {
    return this.state.videos?.[bvid]?.accessRestriction;
  }

  listChargingRestrictedVideos() {
    const videos = this.lazyState ? this.database.listChargingRestrictedVideos() : Object.values(this.state.videos || {});
    return videos.filter((video) => video.accessRestriction?.type === "charging" && this.listRelationsForBvid(video.bvid)
      .some((relation) => relation.activeInFavorite && !BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")));
  }

  listAvailabilityCheckVideos(limit = 10_000) {
    const videos = this.lazyState
      ? this.database.listAvailabilityCheckVideos(limit)
      : Object.values(this.state.videos || {}).filter((video) => [
        "pending_confirmation", "unknown", "confirmed_unavailable", "dormant",
      ].includes(video.sourceAvailability?.state || "")
        || (!video.sourceAvailability && video.biliStatus === "unavailable" && video.favoriteUnavailable));
    return videos
      .filter((video) => this.listRelationsForBvid(video.bvid).some((relation) =>
        relation.activeInFavorite
        && relation.sourceKind !== "manual"
        && !relation.selfVisible
        && !BACKED_UP_STATUSES.has(relation.backupStatus || "discovered")))
      .slice(0, Math.max(1, Math.floor(limit)));
  }

  listDormantAvailabilityVideos(limit = 10_000) {
    return this.lazyState
      ? this.database.listDormantAvailabilityVideos(limit)
      : Object.values(this.state.videos || {})
          .filter((video) => video.sourceAvailability?.state === "dormant")
          .slice(0, Math.max(1, Math.floor(limit)));
  }

  getChargingRestrictionSummary() {
    if (this.lazyState) return this.database.getChargingRestrictionSummary();
    const videos = this.listChargingRestrictedVideos();
    return {
      count: videos.length,
      lastCheckedAt: videos.map((video) => video.accessRestriction?.lastCheckedAt).filter(Boolean).sort().pop(),
    };
  }

  listLegacyFailureClassificationCandidates(limit = 10_000) {
    return this.database.listPermanentFailureRelations(limit);
  }

  markLegacyAccessClassification(
    bvid: string,
    value: {
      result?: "available" | "unavailable" | "other_restricted";
      classifiedAt?: string;
      nextCheckAt?: string;
    }
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    entry.accessClassification = {
      purpose: "legacy_failure_classification",
      result: value.result,
      classifiedAt: value.classifiedAt,
      nextCheckAt: value.nextCheckAt,
    };
    if (value.result === "available") {
      const recoveredAt = value.classifiedAt || nowIso();
      this.markAvailabilityRecovered(bvid, recoveredAt);
      for (const relation of this.listRelationsForBvid(bvid)) {
        if (!relation.activeInFavorite
          || ["uploaded", "verified", "partial_verified"].includes(relation.backupStatus || "")) continue;
        const failure = this.getFailedEntry(relation.userId, bvid, relation.mediaId);
        if (!failure?.permanent) continue;
        const tracked = this.getRelation(relation.userId, relation.mediaId, bvid);
        if (!tracked) continue;
        this.clearFailedEntry(relation.userId, relation.mediaId, bvid);
        this.setRelationStatus(tracked, "discovered", recoveredAt);
        tracked.lastError = undefined;
      }
      this.refreshVideoAggregateStatus(bvid);
    }
    this.save();
  }

  detachUserRelations(userId: string, detachedAt = nowIso()) {
    let changed = 0;
    const relations = this.database.listRelationsForUser(userId);
    this.runBatch(() => {
      for (const relation of relations) {
        const tracked = this.getRelation(userId, relation.mediaId, relation.bvid);
        if (!tracked) continue;
        tracked.activeInFavorite = false;
        tracked.accountDetachedAt = detachedAt;
        changed += 1;
      }
    });
    return changed;
  }

  reattachUserRelations(userId: string) {
    let changed = 0;
    const relations = this.database.listRelationsForUser(userId);
    this.runBatch(() => {
      for (const relation of relations) {
        const tracked = this.getRelation(userId, relation.mediaId, relation.bvid);
        if (!tracked || !tracked.accountDetachedAt) continue;
        tracked.accountDetachedAt = undefined;
        tracked.activeInFavorite = true;
        changed += 1;
      }
    });
    return changed;
  }

  markVerifiedUpload(
    bvid: string,
    remotePath: string,
    remoteFiles: RemoteFileRecord[],
    _userId?: string,
    _mediaId?: number,
    partial = false
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    if (remoteFiles.length === 0) {
      this.markUploadFailed(
        bvid,
        entry.localDir || "",
        _userId,
        _mediaId,
        "Upload finished without verified remote file records."
      );
      return;
    }
    this.applyVerifiedRemoteFiles(entry, this.getRelation(_userId, _mediaId, bvid), remotePath, remoteFiles, nowIso(), partial);
    this.save();
  }

  getLocalCleanupPlans(bvid: string, localDir?: string) {
    return this.database.getLocalCleanupPlans(bvid, localDir);
  }

  recordLocalCleanupPlan(bvid: string, plan: LocalCleanupPlan, jobId?: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry || !plan || !plan.localDir || !plan.manifestSessionId || !jobId) return false;
    return this.database.recordLocalCleanupPlan(bvid, plan, jobId, Date.now());
  }

  reconcileLocalCleanupPlans(bvid: string, localDir: string, remainingRelativePaths: Iterable<string>, removedDirectory = false) {
    return this.database.reconcileLocalCleanupPlans(bvid, localDir, remainingRelativePaths, removedDirectory, Date.now());
  }

  /** Commit only the checked directory's plans and references; never promote archive proof or status. */
  finishLocalCleanupDirectory(bvid: string, localDir: string, expectedPlans: readonly LocalCleanupPlan[]) {
    if (!expectedPlans.length || expectedPlans.some(plan => plan.localDir !== localDir)) return false;
    const expected = expectedPlans.map(plan => JSON.stringify(plan)).sort();
    return this.runAtomic(() => {
      const current = this.getLocalCleanupPlans(bvid, localDir).map(plan => JSON.stringify(plan)).sort();
      if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
      const entry = this.state.videos?.[bvid];
      const sessionIds = new Set(expectedPlans.map(plan => plan.manifestSessionId));
      if (entry?.downloadSession?.localDir === localDir && !sessionIds.has(entry.downloadSession.id)) return false;
      this.reconcileLocalCleanupPlans(bvid, localDir, [], true);
      if (entry?.localDir === localDir) entry.localDir = undefined;
      if (entry?.downloadSession?.localDir === localDir) entry.downloadSession = undefined;
      this.save();
      return true;
    });
  }

  recordManualArchiveItem(
    userId: string,
    item: ObservedFavoriteItem,
    seenAt = nowIso(),
  ) {
    if (this.database.isArchiveSourceDeletionActive(userId, MANUAL_ARCHIVE_MEDIA_ID, item.bvid)) {
      return {
        wasKnown: Boolean(this.state.videos?.[item.bvid]),
        entry: this.state.videos?.[item.bvid],
      };
    }
    const result = this.recordFavoriteItem(
      userId,
      MANUAL_ARCHIVE_MEDIA_ID,
      MANUAL_ARCHIVE_FOLDER_TITLE,
      item,
      undefined,
      seenAt,
    );
    const relation = this.state.relations?.[relationKey(userId, MANUAL_ARCHIVE_MEDIA_ID, item.bvid)];
    if (relation) {
      relation.sourceKind = "manual";
      relation.activeInFavorite = true;
      relation.folderTitle = MANUAL_ARCHIVE_FOLDER_TITLE;
      relation.favOrder = undefined;
      relation.favPage = undefined;
      relation.favIndexInPage = undefined;
      relation.favOrderUpdatedAt = undefined;
      this.save();
    }
    return { ...result, relation: relation ? { ...relation } : undefined };
  }

  clearCoverCachePaths() {
    let changed = false;
    const videos = this.lazyState ? this.database.listVideos() : Object.values(this.state.videos || {});
    this.runBatch(() => {
      for (const video of videos) {
        const tracked = this.state.videos?.[video.bvid];
        if (!tracked?.originalMeta?.coverLocalPath) continue;
        tracked.originalMeta = { ...tracked.originalMeta, coverLocalPath: undefined };
        changed = true;
      }
    });
    return changed;
  }

  restoreExistingArchiveProof(
    bvid: string,
    userId: string | undefined,
    mediaId: number | undefined,
    proof: ExistingArchiveProof,
  ) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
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
    this.setRelationStatus(relation, proof.status, checkedAt);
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
    this.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
    this.refreshVideoAggregateStatus(bvid);
    this.save();
    return true;
  }

  recordRemoteConflictCandidate(
    bvid: string,
    userId: string | undefined,
    mediaId: number | undefined,
    candidate: Omit<RemoteConflictCandidateRecord, "createdAt"> & { createdAt?: string },
  ) {
    const relation = this.getRelation(userId, mediaId, bvid);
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
    this.save();
    return true;
  }

  resolveRemoteConflictCandidate(
    bvid: string,
    userId: string | undefined,
    mediaId: number | undefined,
    candidateId: string,
    resolution: "kept_existing" | "selected_candidate" | "abandoned",
  ) {
    const relation = this.getRelation(userId, mediaId, bvid);
    if (!relation?.remoteConflictCandidates?.some((item) => item.id === candidateId)) return false;
    const resolvedAt = nowIso();
    relation.remoteConflictCandidates = relation.remoteConflictCandidates.map((item) => item.id === candidateId
      ? { ...item, resolution, resolvedAt }
      : item);
    this.save();
    return true;
  }

  markUploadedPendingVerification(
    bvid: string,
    remotePath: string,
    remoteFiles: RemoteFileRecord[],
    userId?: string,
    mediaId?: number,
    partial = false
  ) {
    const entry = this.state.videos?.[bvid];
    if (!entry || remoteFiles.length === 0) return;
    const at = nowIso();
    entry.remotePath = remotePath;
    entry.remoteFiles = remoteFiles;
    entry.uploadedAt = at;
    entry.verifiedAt = undefined;
    entry.lastError = undefined;
    const relation = this.getRelation(userId, mediaId, bvid);
    if (relation) {
      this.setRelationStatus(relation, "uploaded", at);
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
      this.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
      this.refreshVideoAggregateStatus(bvid);
    } else {
      this.setVideoStatus(entry, "uploaded", at);
    }
    this.save();
  }

  listPendingUploadVerifications(limit = 100, offset = 0) {
    const rows: Array<{
      bvid: string;
      userId: string;
      mediaId: number;
      remotePath: string;
      localDir?: string;
      partialBackup?: boolean;
      files: RemoteFileRecord[];
    }> = [];
    const pending = this.lazyState
      ? this.database.listPendingUploadVerifications(limit, offset)
      : Object.values(this.state.relations || {}).map((relation) => ({ relation, localDir: this.state.videos?.[relation.bvid]?.localDir }));
    let skipped = 0;
    for (const { relation, localDir } of pending) {
      if (relation.backupStatus !== "uploaded") continue;
      const files = (relation.remoteFiles || []).filter((file) => file.verificationStatus === "awaiting_verification");
      if (files.length === 0) continue;
      if (!this.lazyState && skipped++ < offset) continue;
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

  markUploadFileVerified(bvid: string, userId: string, mediaId: number, remoteFile: string, options?: { partOnly: boolean }) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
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
      this.applyVerifiedRemoteFiles(entry, relation, relation.remotePath || path.posix.dirname(remoteFile), verifiedFiles, nowIso(), partial);
    }
    this.save();
    return allVerified;
  }

  deferUploadFileVerification(
    bvid: string,
    userId: string,
    mediaId: number,
    remoteFile: string,
    nextVerifyAt: number,
    reason: string
  ) {
    const relation = this.getRelation(userId, mediaId, bvid);
    const file = relation?.remoteFiles?.find((candidate) => candidate.path === remoteFile);
    if (!relation || !file) return;
    file.verificationStatus = "awaiting_verification";
    file.verifyAttempts = Number(file.verifyAttempts || 0) + 1;
    file.nextVerifyAt = new Date(nextVerifyAt).toISOString();
    file.lastError = reason;
    relation.nextRemoteCheckAt = file.nextVerifyAt;
    relation.lastError = reason;
    this.save();
  }

  failUploadFileVerification(
    bvid: string,
    userId: string,
    mediaId: number,
    remoteFile: string,
    reason: string
  ) {
    const relation = this.getRelation(userId, mediaId, bvid);
    const file = relation?.remoteFiles?.find((candidate) => candidate.path === remoteFile);
    if (file) {
      file.verificationStatus = "failed";
      file.nextVerifyAt = undefined;
      file.lastError = reason;
    }
    this.markUploadFailed(bvid, this.state.videos?.[bvid]?.localDir || "", userId, mediaId, reason);
  }

  markUploadFailed(bvid: string, localDir: string, userId?: string, mediaId?: number, reason = "Upload failure") {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    if (localDir) {
      entry.localDir = localDir;
    }
    entry.lastError = reason;
    const relation = this.getRelation(userId, mediaId, bvid);
    let failure: FailedEntry | undefined;
    if (relation) {
      this.setRelationStatus(relation, "upload_failed", at);
      relation.lastError = reason;
      relation.nextRemoteCheckAt = undefined;
      failure = {
        bvid,
        mediaId: relation.mediaId,
        failedAt: at,
        reason,
        permanent: false,
      };
      if (!this.lazyState) {
        this.state.failedByUser ||= {};
        this.state.failedByUser[relation.userId] ||= {};
        this.state.failedByUser[relation.userId][failedKey(relation.mediaId, bvid)] = failure;
      }
      this.refreshVideoAggregateStatus(bvid);
    } else {
      this.setVideoStatus(entry, "upload_failed", at);
    }
    this.save();
    if (this.lazyState && relation && failure) this.database.upsertFailure(relation.userId, failure);
  }

  markRemoteConflictArchived(
    bvid: string,
    userId: string | undefined,
    mediaId: number | undefined,
    archive: { archivePath: string; files: Array<{ name: string; oldPath: string; archivedPath: string; size?: number }> }
  ) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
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
    this.save();
    return true;
  }

  markLocalUploadGroupComplete(bvid: string, localDir: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    if (entry.localDir === localDir) {
      entry.localDir = undefined;
      entry.downloadSession = undefined;
    }
    this.refreshVideoAggregateStatus(bvid);
    this.save();
  }

  markProcessed(_userId: string, bvid: string, _mediaId: number) {
    const at = nowIso();
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(_userId, _mediaId, bvid);
    if (entry) {
      this.setVideoStatus(entry, relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", at);
      entry.uploadedAt = undefined;
      entry.verifiedAt = undefined;
      entry.lastRemoteCheckAt = undefined;
      entry.remoteMissingCount = 0;
      entry.lastError = "Upload metadata missing; reset to discovered for retry.";
      entry.lastSeenAt = at;
    }
    this.save();
  }

  markFailed(userId: string, bvid: string, mediaId: number, reason: string, permanent = true) {
    const at = nowIso();
    const failure: FailedEntry = {
      bvid,
      mediaId,
      reason,
      permanent,
      failedAt: at,
    };
    if (!this.lazyState) {
      this.state.failedByUser ||= {};
      if (!this.state.failedByUser[userId]) {
        this.state.failedByUser[userId] = {};
      }
      this.state.failedByUser[userId][failedKey(mediaId, bvid)] = failure;
    }
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
    if (entry) {
      this.setVideoStatus(entry, permanent && relationTreatsUnavailable(relation, entry) ? "lost" : "failed", at);
      entry.lastError = reason;
    }
    if (relation) {
      this.setRelationStatus(relation, permanent && entry && relationTreatsUnavailable(relation, entry) ? "lost" : "failed", at);
      relation.lastError = reason;
    }
    this.save();
    if (this.lazyState) this.database.upsertFailure(userId, failure);
  }

  private clearFailedEntry(userId: string, mediaId: number, bvid: string) {
    if (this.lazyState) return this.database.deleteFailure(userId, mediaId, bvid);
    const entries = this.state.failedByUser?.[userId];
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
      delete this.state.failedByUser?.[userId];
      changed = true;
    }
    return changed;
  }

  clearFailed(userId: string, mediaId: number, bvid: string) {
    const changed = this.clearFailedEntry(userId, mediaId, bvid);
    if (changed && !this.lazyState) {
      this.save();
    }
  }

  commitRemoteCheck(expected: RemoteCheckEvidence, outcome: RemoteCheckOutcome) {
    return this.runAtomic(() => {
      const relation = this.getRelation(expected.userId, expected.mediaId, expected.bvid);
      if (!relation || !matchesRemoteCheckEvidence(expected, relation)) return false;
      if (outcome.kind === 'ok') {
        const files = relation.remoteFiles?.length ? copyRemoteFiles(relation.remoteFiles)! : outcome.files;
        this.markRemoteCheckOk(expected.bvid, outcome.remotePath, files, expected.userId, expected.mediaId);
      } else if (outcome.kind === 'missing') {
        this.markRemoteCheckMissing(expected.bvid, outcome.files, expected.userId, expected.mediaId);
      } else {
        this.markRemoteCheckDeferred(expected.bvid, outcome.delayMs, outcome.reason, expected.userId, expected.mediaId);
      }
      return true;
    });
  }

  markRemoteCheckOk(bvid: string, remotePath?: string, remoteFiles?: RemoteFileRecord[], userId?: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    const relation = this.getRelation(userId, mediaId, bvid);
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
      this.setRelationStatus(relation, partial ? "partial_verified" : "verified", at);
      if (remotePath) relation.remotePath = remotePath;
      if (Array.isArray(remoteFiles) && remoteFiles.length > 0) relation.remoteFiles = remoteFiles;
      relation.verifiedAt = at;
      relation.lastRemoteCheckAt = at;
      relation.nextRemoteCheckAt = undefined;
      relation.remoteMissingCount = 0;
      relation.lastError = undefined;
      this.refreshVideoAggregateStatus(bvid);
    } else {
      this.setVideoStatus(entry, partial ? "partial_verified" : "verified", at);
    }
    if (entry.backupStatus === 'verified' || entry.backupStatus === 'partial_verified') {
      entry.verifiedAt = at;
      entry.lastError = undefined;
    } else {
      entry.verifiedAt = undefined;
      entry.lastError = this.listRelationsForBvid(bvid)
        .find(item => (item.userId !== userId || item.mediaId !== mediaId) && Boolean(item.lastError))?.lastError;
    }
    if (userId && mediaId) {
      this.clearFailed(userId, mediaId, bvid);
    }
    this.save();
  }

  markRemoteCheckMissing(bvid: string, missingFiles: string[], userId?: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    const relation = this.getRelation(userId, mediaId, bvid);
    if (relation) {
      relation.lastRemoteCheckAt = at;
      relation.remoteMissingCount = (relation.remoteMissingCount || 0) + 1;
      relation.lastError = `Remote files missing: ${missingFiles.join(", ")}`;
      if (relation.remoteMissingCount >= 2) {
        this.setRelationStatus(relation, relationTreatsUnavailable(relation, entry) ? "lost" : "missing", at);
      }
      this.refreshVideoAggregateStatus(bvid);
      this.save();
      return;
    }
    entry.lastRemoteCheckAt = at;
    entry.remoteMissingCount = (entry.remoteMissingCount || 0) + 1;
    entry.lastError = `Remote files missing: ${missingFiles.join(", ")}`;
    if (entry.remoteMissingCount >= 2) {
      this.setVideoStatus(entry, entry.biliStatus === "unavailable" ? "lost" : "missing", at);
    }
    this.save();
  }

  markRemoteCheckDeferred(bvid: string, delayMs: number, reason?: string, userId?: string, mediaId?: number) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const at = nowIso();
    const relation = this.getRelation(userId, mediaId, bvid);
    if (relation) {
      relation.lastRemoteCheckAt = at;
      relation.nextRemoteCheckAt = new Date(Date.now() + Math.max(1000, delayMs)).toISOString();
      if (reason) {
        relation.lastError = reason;
      }
      this.save();
      return;
    }
    entry.lastRemoteCheckAt = at;
    entry.nextRemoteCheckAt = new Date(Date.now() + Math.max(1000, delayMs)).toISOString();
    if (reason) {
      entry.lastError = reason;
    }
    this.save();
  }

  getFolderScan(userId: string, mediaId: number, folderTitle: string) {
    const key = folderKey(userId, mediaId);
    if (!this.state.folderScans![key]) {
      this.state.folderScans![key] = {
        userId,
        mediaId,
        folderTitle,
        initStatus: "pending",
        nextHistoryPage: 1,
        catchupPage: 1,
      };
      this.save();
    } else {
      this.state.folderScans![key].folderTitle = folderTitle;
      this.state.folderScans![key].catchupPage ||= 1;
    }
    return { ...this.state.folderScans![key] };
  }

  getExistingFolderScan(userId: string, mediaId: number) {
    const scan = this.state.folderScans?.[folderKey(userId, mediaId)];
    return scan ? { ...scan } : null;
  }

  updateFolderScan(userId: string, mediaId: number, patch: Partial<FolderScanState>) {
    const key = folderKey(userId, mediaId);
    if (!this.state.folderScans![key]) {
      this.state.folderScans![key] = {
        userId,
        mediaId,
        folderTitle: patch.folderTitle || "favorites",
        initStatus: "pending",
        nextHistoryPage: 1,
        catchupPage: 1,
      };
    }
    this.state.folderScans![key] = {
      ...this.state.folderScans![key],
      ...patch,
      lastScannedAt: nowIso(),
    };
    this.save();
  }

  setUserCooldown(userId: string, reason: string, cooldownMs: number) {
    const cooldown: UserCooldown = {
      userId,
      until: Date.now() + cooldownMs,
      reason,
      setAt: nowIso(),
    };
    if (this.lazyState) {
      this.database.setCooldown("user", userId, cooldown.until, reason, {
        userId: cooldown.userId,
        until: cooldown.until,
        reason: cooldown.reason,
        setAt: cooldown.setAt,
      });
      return;
    }
    this.state.userCooldowns![userId] = cooldown;
    this.save();
  }

  getUserCooldown(userId: string) {
    const cooldown = this.lazyState
      ? (() => {
          const payload = this.database.getCooldown("user", userId);
          return payload ? decodeUserCooldown({ ...payload, userId }, `user cooldown ${userId}`) : null;
        })()
      : this.state.userCooldowns?.[userId];
    if (!cooldown) return null;
    if (cooldown.until <= Date.now()) {
      if (this.lazyState) this.database.clearCooldown("user", userId);
      else {
        delete this.state.userCooldowns?.[userId];
        this.save();
      }
      return null;
    }
    return { ...cooldown };
  }

  getAllCooldowns() {
    if (this.lazyState) {
      const active: Record<string, UserCooldown> = {};
      for (const row of this.database.listCooldowns("user", Date.now())) {
        active[row.scopeId] = decodeUserCooldown({ ...row.payload, userId: row.scopeId }, `user cooldown ${row.scopeId}`);
      }
      return active;
    }
    const active: Record<string, UserCooldown> = {};
    for (const [userId, cooldown] of Object.entries(this.state.userCooldowns || {})) {
      if (cooldown.until > Date.now()) {
        active[userId] = { ...cooldown, userId };
      }
    }
    return active;
  }

  setDownloadApiCooldown(value: PersistedDownloadApiCooldown) {
    if (this.lazyState) {
      this.database.setCooldown(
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
    this.state.downloadApiCooldown = { ...value };
    this.save();
  }

  getDownloadApiCooldown() {
    if (this.lazyState) {
      const payload = this.database.getCooldown("download_api", "global");
      return payload ? decodeDownloadApiCooldown(payload) : null;
    }
    return this.state.downloadApiCooldown ? { ...this.state.downloadApiCooldown } : null;
  }

  clearDownloadApiCooldown() {
    if (this.lazyState) {
      this.database.clearCooldown("download_api", "global");
      return;
    }
    if (!this.state.downloadApiCooldown) return;
    this.state.downloadApiCooldown = undefined;
    this.save();
  }

  getUploadCooldown(): PersistedUploadCooldown | null {
    const payload = this.database.getCooldown("upload", "global");
    return payload ? decodeUploadCooldown(payload) : null;
  }

  setUploadCooldown(value: PersistedUploadCooldown) {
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
    this.database.setCooldown(
      "upload",
      "global",
      Number(value.retryAt || 0),
      String(value.reason || ""),
      payload
    );
  }

  clearUploadCooldown() {
    this.database.clearCooldown("upload", "global");
  }

  hasPersistentJobBootstrap() {
    return this.database.getMeta("persistent_jobs_bootstrap_v1") === "complete";
  }

  markPersistentJobBootstrapComplete() {
    this.database.setMeta("persistent_jobs_bootstrap_v1", "complete");
  }

  normalizePersistedWorkForRecovery() {
    const marker = "runtime_recovery_normalization_v2";
    if (this.database.getMeta(marker) === "complete") return false;
    let changed = false;
    const resumableStatuses = new Set<BackupStatus>(["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing", "failed"]);
    const at = nowIso();
    const normalizeBatch = (videos: VideoArchiveEntry[], relationRows: FavoriteRelation[]) => this.runBatch(() => {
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
            this.setVideoStatus(entry, entryTarget, at);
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
              this.setRelationStatus(relation, target, at);
              this.state.relations![relationKey(relation.userId, relation.mediaId, relation.bvid)] = relation;
              batchChanged = true;
              changed = true;
            }
          }
          if (videoChanged) this.state.videos![entry.bvid] = entry;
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
            this.setVideoStatus(entry, target, at);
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
            this.setRelationStatus(relation, target, at);
            this.state.relations![relationKey(relation.userId, relation.mediaId, relation.bvid)] = relation;
            batchChanged = true;
            changed = true;
          }
        }
        if (videoChanged) this.state.videos![entry.bvid] = entry;
      }
      if (batchChanged) this.save();
    });

    if (this.lazyState) {
      let afterBvid = "";
      while (true) {
        const videos = this.database.listRecoveryNormalizationVideos(afterBvid, [...resumableStatuses], 500);
        if (videos.length === 0) break;
        const relations = this.database.listRelationsForBvids(videos.map((entry) => entry.bvid));
        normalizeBatch(videos, relations);
        afterBvid = videos[videos.length - 1].bvid;
      }
    } else {
      normalizeBatch(
        Object.values(this.state.videos || {}).map((entry) => ({ ...entry })),
        Object.values(this.state.relations || {}).map((relation) => ({ ...relation }))
      );
    }

    this.database.setMeta(marker, "complete");

    return changed;
  }

  listBackupsToResume() {
    const resumable = ["queued", "downloading", "downloaded", "uploading", "upload_failed", "missing"];
    const videos = this.lazyState ? this.database.listVideosForResume(resumable) : Object.values(this.state.videos || {});
    const videoByBvid = new Map(videos.map((video) => [video.bvid, video]));
    const relations = this.lazyState ? this.database.listRelationsByStatuses([...resumable, "verified", "partial_verified"]) : Object.values(this.state.relations || {});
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
      .map((video) => ({ video: { ...video }, relation: this.findRelationForBvid(video.bvid) }));
  }

  listVerifiedLocalCleanupPage(
    cursor: import("./database.js").VerifiedLocalCleanupCursor | null,
    limit = 25,
  ) {
    return this.database.listVerifiedLocalCleanupPage(cursor, limit);
  }

  listStaleActiveBackups(maxAgeMs: number) {
    const active = ["queued", "downloading", "downloaded", "uploading"];
    const relationSource = this.lazyState ? this.database.listStaleRelations(active, Date.now() - maxAgeMs) : Object.values(this.state.relations || {});
    const relationItems = relationSource
      .filter((relation) => this.isStaleActiveStatus(relation.backupStatus, relation.statusUpdatedAt, maxAgeMs))
      .flatMap((relation) => {
        const video = this.state.videos?.[relation.bvid];
        return video ? [{ relation: { ...relation }, video }] : [];
      });
    const relationKeys = new Set(relationItems.map((item) => relationKey(item.relation.userId, item.relation.mediaId, item.relation.bvid)));
    const videoSource = this.lazyState ? this.database.listStaleVideos(active, Date.now() - maxAgeMs) : Object.values(this.state.videos || {});
    const videoItems = videoSource
      .filter((entry) => this.isStaleActiveStatus(entry.backupStatus, entry.statusUpdatedAt, maxAgeMs))
      .flatMap((video) => {
        const relation = this.findRelationForBvid(video.bvid);
        if (!relation || relationKeys.has(relationKey(relation.userId, relation.mediaId, relation.bvid))) {
          return [];
        }
        return [{ video: { ...video }, relation }];
      });
    return [...relationItems, ...videoItems];
  }

  resetRelationForRetry(
    bvid: string,
    userId: string,
    mediaId: number,
    reason: string,
    options: { clearFailure?: boolean } = {},
  ) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
    const at = nowIso();
    if (relation) {
      this.setRelationStatus(relation, entry && relationTreatsUnavailable(relation, entry) ? "lost" : "discovered", at);
      relation.lastError = reason;
      relation.nextRemoteCheckAt = undefined;
      relation.qualityUpgrade = undefined;
    }
    if (entry) {
      entry.localDir = undefined;
      entry.lastError = reason;
      this.refreshVideoAggregateStatus(bvid);
      if (!relation) {
        this.setVideoStatus(entry, entry.biliStatus === "unavailable" ? "lost" : "discovered", at);
        entry.lastError = reason;
      }
    }
    if (options.clearFailure) {
      this.clearFailedEntry(userId, mediaId, bvid);
    }
    this.save();
  }

  listVideosForRemoteVerify(limit?: number, includeDeferred = false) {
    const relations = this.lazyState
      ? this.database.listRelationsForRemoteVerify(limit, includeDeferred)
      : Object.values(this.state.relations || {}).filter((relation) =>
        ["verified", "partial_verified"].includes(relation.backupStatus || "")
        && (includeDeferred || !relation.nextRemoteCheckAt || Date.parse(relation.nextRemoteCheckAt) <= Date.now())
      ).slice(0, typeof limit === "number" ? limit : undefined);
    return relations.flatMap((relation) => {
      const video = this.state.videos?.[relation.bvid];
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

  listUploadFailuresForRecoveryPage(cursor: UploadFailureRecoveryCursor | null, limit: number) {
    return this.database.listUploadFailuresForRecoveryPage(cursor, limit);
  }

  countVideosForRemoteVerify(includeDeferred = false) {
    if (this.lazyState) return this.database.countRelationsForRemoteVerify(includeDeferred);
    const now = Date.now();
    return Object.values(this.state.relations || {}).filter((relation) =>
      ["verified", "partial_verified"].includes(relation.backupStatus || "") &&
      (includeDeferred || !relation.nextRemoteCheckAt || Date.parse(relation.nextRemoteCheckAt) <= now)
    ).length;
  }

  findRelationForBvid(bvid: string) {
    const relation = this.lazyState
      ? this.database.listRelationsForBvid(bvid)[0]
      : Object.values(this.state.relations || {}).find((item) => item.bvid === bvid);
    return relation ? { ...relation } : null;
  }

  getRemoteFilePreviewRecords() {
    if (this.lazyState) return this.database.listRemoteFilePreviewRecords();
    return projectRemoteFilePreviews(Object.values(this.state.videos || {}), Object.values(this.state.relations || {}));
  }

  markQualityUpgradeReplacing(
    bvid: string,
    userId: string,
    mediaId: number,
    operation: Omit<QualityUpgradeOperation, "startedAt" | "finalizedAt">
  ) {
    const relation = this.getRelation(userId, mediaId, bvid);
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
    this.save();
    return true;
  }

  getQualityUpgradeOperation(userId: string, mediaId: number, bvid: string) {
    const operation = this.getRelation(userId, mediaId, bvid)?.qualityUpgrade;
    if (!operation) return null;
    return {
      ...operation,
      oldFiles: operation.oldFiles.map((file) => ({ ...file })),
      backupFiles: operation.backupFiles?.map((file) => ({ ...file })),
      newFiles: operation.newFiles?.map((file) => ({ ...file })),
    };
  }

  listInterruptedQualityUpgrades() {
    return (this.lazyState ? this.database.listInterruptedQualityRelations() : Object.values(this.state.relations || {}))
      .filter((relation) => Boolean(relation.qualityUpgrade))
      .map((relation) => ({ ...relation, remoteFiles: [...(relation.remoteFiles || [])], qualityUpgrade: relation.qualityUpgrade! }));
  }

  recordQualityUpgradeBackupFile(bvid: string, userId: string, mediaId: number, backupFile: RemoteFileRecord) {
    const relation = this.getRelation(userId, mediaId, bvid);
    if (!relation?.qualityUpgrade) return false;
    const files = relation.qualityUpgrade.backupFiles || [];
    relation.qualityUpgrade = {
      ...relation.qualityUpgrade,
      backupFiles: [...files.filter((file) => file.path !== backupFile.path), backupFile],
    };
    this.save();
    return true;
  }

  recordQualityUpgradeFinalFile(bvid: string, userId: string, mediaId: number, remoteFile: RemoteFileRecord) {
    const relation = this.getRelation(userId, mediaId, bvid);
    if (!relation?.qualityUpgrade) return false;
    const files = relation.qualityUpgrade.newFiles || [];
    relation.qualityUpgrade = {
      ...relation.qualityUpgrade,
      newFiles: [...files.filter((file) => file.path !== remoteFile.path), remoteFile],
    };
    this.save();
    return true;
  }

  finalizeQualityUpgradeRemoteFiles(bvid: string, userId: string, mediaId: number, remotePath: string, remoteFiles: RemoteFileRecord[]) {
    const relation = this.getRelation(userId, mediaId, bvid);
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
    this.save();
    return true;
  }

  completeQualityUpgrade(bvid: string, userId: string, mediaId: number, remotePath: string, remoteFiles: RemoteFileRecord[]) {
    const entry = this.state.videos?.[bvid];
    const relation = this.getRelation(userId, mediaId, bvid);
    if (!entry || !relation || remoteFiles.length === 0) return false;
    this.applyVerifiedRemoteFiles(entry, relation, remotePath, remoteFiles, nowIso());
    relation.qualityUpgrade = undefined;
    this.clearFailedEntry(userId, mediaId, bvid);
    this.save();
    return true;
  }

  renameRemoteFile(bvid: string, oldPath: string, newPath: string) {
    return this.renameRemoteFilesBatch(bvid, [{ oldPath, newPath }]);
  }

  renameRemoteFilesBatch(bvid: string, renames: Array<{ oldPath: string; newPath: string }>) {
    const entry = this.state.videos?.[bvid];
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
    this.setVideoStatus(entry, "verified", at);
    const entryRename = normalized.find((item) => !entry.remotePath || entry.remotePath === item.oldDir || entry.remotePath === item.newDir);
    if (entryRename) entry.remotePath = entryRename.newDir;
    entry.verifiedAt = at;
    entry.lastRemoteCheckAt = at;
    entry.nextRemoteCheckAt = undefined;
    entry.remoteMissingCount = 0;
    entry.lastError = undefined;
    for (const relationSnapshot of this.listRelationsForBvid(bvid)) {
      const relation = this.getRelation(relationSnapshot.userId, relationSnapshot.mediaId, bvid);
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
        this.setRelationStatus(relation, "verified", at);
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
      this.save();
    }
    return changed;
  }

  listRelationsForBvid(bvid: string) {
    const relations = this.lazyState ? this.database.listRelationsForBvid(bvid) : Object.values(this.state.relations || {});
    return relations
      .filter((item) => item.bvid === bvid)
      .map((item) => ({ ...item }));
  }

  listRelationsForUser(userId: string) {
    const relations = this.lazyState ? this.database.listRelationsForUser(userId) : Object.values(this.state.relations || {});
    return relations
      .filter((item) => item.userId === userId)
      .map((item) => ({ ...item }));
  }

  listRelationsForBvids(bvids: string[]) {
    const unique = [...new Set(bvids.map((bvid) => String(bvid || "").trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const relations = this.lazyState ? this.database.listRelationsForBvids(unique) : Object.values(this.state.relations || {});
    const wanted = new Set(unique);
    return relations
      .filter((item) => wanted.has(item.bvid))
      .map((item) => ({ ...item }));
  }

  listRetryCandidatesForFolder(userId: string, mediaId: number, limit = 500) {
    const normalizedLimit = Math.max(1, Math.floor(limit));
    if (this.lazyState) return this.database.listRetryCandidateBvids(userId, mediaId, normalizedLimit);
    const rows: Array<{ relation: FavoriteRelation; video: VideoArchiveEntry; failed?: FailedEntry }> = [];
    const relations = this.lazyState ? this.database.listRelationsForFolder(userId, mediaId) : Object.values(this.state.relations || {});
    for (const relation of relations) {
      if (relation.userId !== userId || relation.mediaId !== mediaId) continue;
      const video = this.state.videos?.[relation.bvid];
      if (!video) {
        continue;
      }
      const failed = this.getFailedEntry(userId, relation.bvid, mediaId);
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

  listFolderItemsForUser(
    userId: string,
    mediaId: number,
    offset: number,
    limit: number,
    filter: FolderDetailFilter = "all"
  ) {
    const normalizedOffset = Math.max(0, Math.floor(offset));
    const normalizedLimit = Math.max(1, Math.floor(limit));
    if (this.lazyState) {
      const query = this.database.queryFolderPage(userId, mediaId, filter, normalizedOffset, normalizedLimit);
      const items = query.rows.map(({ relation, video }) => this.buildFolderDetailItem(userId, relation, video));
      const nextOffset = normalizedOffset + normalizedLimit < query.totalFiltered ? normalizedOffset + normalizedLimit : null;
      return { items, summary: query.summary, hasMore: nextOffset !== null, nextOffset, totalFiltered: query.totalFiltered };
    }
    const rows = (this.lazyState ? this.database.listRelationsForFolder(userId, mediaId) : Object.values(this.state.relations || {}))
      .filter((relation) => relation.userId === userId && relation.mediaId === mediaId)
      .map((relation) => ({ relation, video: this.state.videos?.[relation.bvid] }))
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

    const allItems = rows.map(({ relation, video }) => this.buildFolderDetailItem(userId, relation, video));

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

  getFolderItemForUser(userId: string, mediaId: number, bvid: string) {
    const relation = this.getRelation(userId, mediaId, bvid);
    const video = this.state.videos?.[bvid];
    if (!relation || !video) return null;
    return this.buildFolderDetailItem(userId, relation, video);
  }

  private buildFolderDetailItem(userId: string, relation: FavoriteRelation, video: VideoArchiveEntry): FolderDetailItem {
    return projectFolderDetailItem(relation, video, this.isFailed(userId, video.bvid, relation.mediaId));
  }

  listUnavailableForUser(
    userId: string,
    options: { filter: UnavailablePageFilter; cursor: UnavailablePageCursor | null; legacyOffset?: number },
    limit: number
  ) {
    if (this.lazyState) {
      const query = this.database.queryUnavailablePage(userId, options.filter, options.cursor, limit, options.legacyOffset);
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
    const relations = (this.lazyState ? this.database.listRelationsForUser(userId) : Object.values(this.state.relations || {}))
      .filter((relation) => relation.userId === userId)
      .map((relation) => ({ relation, video: this.state.videos?.[relation.bvid] }))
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
      const processed = this.isProcessed(userId, video.bvid, relation.mediaId);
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
      processed: this.isProcessed(userId, video.bvid, relation.mediaId),
      failed: this.isFailed(userId, video.bvid, relation.mediaId),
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

  getRelationStatus(userId: string, mediaId: number, bvid: string) {
    const relation = this.state.relations?.[relationKey(userId, mediaId, bvid)];
    return relation ? { ...relation, remoteFiles: [...(relation.remoteFiles || [])] } : null;
  }

  getFolderIndexSummary(userId: string, mediaId: number, biliTotal?: number, pageSummary?: FolderDetailSummary): FolderIndexSummary {
    if (this.lazyState) {
      const summary = pageSummary ?? this.database.queryFolderPage(userId, mediaId, "all", 0, 1).summary;
      const scan = this.state.folderScans?.[folderKey(userId, mediaId)];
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
    const rows = (this.lazyState ? this.database.listRelationsForFolder(userId, mediaId) : Object.values(this.state.relations || {}))
      .filter((relation) => relation.userId === userId && relation.mediaId === mediaId)
      .map((relation) => ({ relation, video: this.state.videos?.[relation.bvid] }))
      .filter((item): item is { relation: FavoriteRelation; video: VideoArchiveEntry } => Boolean(item.video));
    const scan = this.state.folderScans?.[folderKey(userId, mediaId)];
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
      const processed = this.isProcessed(userId, video.bvid, mediaId);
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

  getVideoMeta(bvid: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return null;
    return {
      title: displayTitle(entry),
      upperName: displayUpperName(entry),
      upperMid: entry.upperMid,
      cover: displayCover(entry),
      coverLocalPath: displayCoverLocalPath(entry),
      description: entry.description,
      favoriteUnavailable: entry.favoriteUnavailable,
      selfVisible: entry.selfVisible,
      accessRestriction: entry.accessRestriction,
      sourceAvailability: entry.sourceAvailability,
    };
  }

  getVideoForLocalCleanup(bvid: string) {
    return this.database.getVideo(bvid);
  }

  getLocalCleanupSessionStamp(bvid: string) {
    return this.database.getTransferSessionStamp(bvid);
  }

  getLocalCleanupTrackedDirectories(bvid: string) {
    return this.database.getTrackedDirectories(bvid);
  }

  listUnavailableVideoPayloads() {
    return this.database.listUnavailableVideoPayloads();
  }

  getVideoMetaBatch(bvids: string[]) {
    const unique = [...new Set(bvids.map((bvid) => String(bvid || "").trim()).filter(Boolean))];
    const result = new Map<string, ReturnType<StateManager["getVideoMeta"]>>();
    const videos = this.lazyState
      ? this.database.listVideosByBvids(unique)
      : unique.map((bvid) => this.state.videos?.[bvid]).filter(Boolean);
    for (const entry of videos) {
      if (!entry) continue;
      result.set(entry.bvid, {
        title: displayTitle(entry),
        upperName: displayUpperName(entry),
        upperMid: entry.upperMid,
        cover: displayCover(entry),
        coverLocalPath: displayCoverLocalPath(entry),
        description: entry.description,
        favoriteUnavailable: entry.favoriteUnavailable,
        selfVisible: entry.selfVisible,
        accessRestriction: entry.accessRestriction,
        sourceAvailability: entry.sourceAvailability,
      });
    }
    return result;
  }

  getCompletedLocalDownload(bvid: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry?.localDir || !fs.existsSync(entry.localDir)) return null;
    const session = readDownloadSession(entry.localDir);
    if (session.kind !== 'valid') return null;
    const manifest = session.manifest;
    if (!["complete", "partial"].includes(manifest.status)) return null;
    return {
      localDir: entry.localDir,
      files: manifest.outputs.map((output) => output.relativePath),
      partialBackup: manifest.status === "partial",
    };
  }

  private migrateLegacyState() {
    let changed = false;
    if ((this.state.schemaVersion || 1) < 2) {
      for (const [userId, entries] of Object.entries(this.state.processedByUser || {})) {
        for (const entry of Object.values(entries)) {
          if (!this.state.videos![entry.bvid]) {
            this.state.videos![entry.bvid] = {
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
          if (!this.state.relations![key]) {
            this.state.relations![key] = {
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
      for (const [userId, entries] of Object.entries(this.state.failedByUser || {})) {
        for (const entry of Object.values(entries)) {
          if (!this.state.videos![entry.bvid]) {
            this.state.videos![entry.bvid] = {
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
          if (!this.state.relations![key]) {
            this.state.relations![key] = {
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
      this.state.schemaVersion = 2;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 3) {
      for (const entry of Object.values(this.state.videos || {})) {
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
      this.state.schemaVersion = 3;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 4) {
      for (const entry of Object.values(this.state.videos || {})) {
        if (entry.nextRemoteCheckAt) {
          delete entry.nextRemoteCheckAt;
          changed = true;
        }
      }
      this.state.schemaVersion = 4;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 5) {
      for (const relation of Object.values(this.state.relations || {})) {
        const video = this.state.videos?.[relation.bvid];
        if (!relation.backupStatus) {
          relation.backupStatus = video && relationTreatsUnavailable(relation, video) ? "lost" : "discovered";
        }
      }
      this.state.schemaVersion = 5;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 6) {
      for (const relation of Object.values(this.state.relations || {})) {
        const video = this.state.videos?.[relation.bvid];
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
      this.state.schemaVersion = 6;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 7) {
      for (const [userId, entries] of Object.entries(this.state.failedByUser || {})) {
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
        this.state.failedByUser![userId] = migrated;
      }

      for (const relation of Object.values(this.state.relations || {})) {
        if (relation.lastError !== "Imported legacy global backup state; waiting for AList verification.") {
          continue;
        }
        const video = this.state.videos?.[relation.bvid];
        relation.backupStatus = video && relationTreatsUnavailable(relation, video) ? "lost" : "discovered";
        relation.remoteFiles = undefined;
        relation.uploadedAt = undefined;
        relation.verifiedAt = undefined;
        relation.lastRemoteCheckAt = undefined;
        relation.nextRemoteCheckAt = undefined;
        relation.remoteMissingCount = 0;
        relation.lastError = "Legacy relation status reset; waiting for real remote verification.";
        this.refreshVideoAggregateStatus(relation.bvid);
      }

      this.state.schemaVersion = 7;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 8) {
      for (const relation of Object.values(this.state.relations || {})) {
        const video = this.state.videos?.[relation.bvid];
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
        this.refreshVideoAggregateStatus(relation.bvid);
      }
      this.state.schemaVersion = 8;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 9) {
      const migratedBvids = new Set<string>();
      for (const entry of Object.values(this.state.videos || {})) {
        const hasLocalDir = Boolean(entry.localDir && fs.existsSync(entry.localDir));
        if (!hasLocalDir || entry.backupStatus !== "failed") {
          continue;
        }
        entry.backupStatus = "upload_failed";
        entry.statusUpdatedAt = nowIso();
        migratedBvids.add(entry.bvid);
        changed = true;
      }
      for (const relation of Object.values(this.state.relations || {})) {
        const entry = this.state.videos?.[relation.bvid];
        const hasLocalDir = Boolean(entry?.localDir && fs.existsSync(entry.localDir));
        if (!hasLocalDir || relation.backupStatus !== "failed") continue;
        relation.backupStatus = "upload_failed";
        relation.statusUpdatedAt = nowIso();
        migratedBvids.add(relation.bvid);
        changed = true;
      }
      for (const bvid of migratedBvids) {
        this.refreshVideoAggregateStatus(bvid);
      }
      this.state.schemaVersion = 9;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 10) {
      for (const entry of Object.values(this.state.videos || {})) {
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
      this.state.schemaVersion = 10;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 11) {
      this.state.schemaVersion = 11;
      changed = true;
    }

    if ((this.state.schemaVersion || 1) < 12) {
      this.state.schemaVersion = 12;
      changed = true;
    }
    if ((this.state.schemaVersion || 1) < 13) {
      this.state.schemaVersion = 13;
      changed = true;
    }

    if (Object.keys(this.state.processedByUser || {}).length > 0) {
      this.state.processedByUser = {};
      changed = true;
    }

    if (changed) {
      this.save();
    }
  }

  clear() {
    this.database.clearStateAndJobs();
    this.videoCache.clear();
    this.relationCache.clear();
    this.videoDeletes.clear();
    this.relationDeletes.clear();
    this.state = this.trackDatabaseState({
      schemaVersion: defaultState.schemaVersion,
      processedByUser: {},
      failedByUser: {},
      videos: {},
      relations: {},
      folderScans: {},
      userCooldowns: {},
      downloadApiCooldown: undefined,
    });
    this.lazyState = true;
    this.resetDirtySet();
  }

  close() {
    this.flush();
    this.database.close();
  }

  getDatabase() {
    return this.database;
  }

  updatePlaybackMediaMetadata(userId: string, mediaId: number, fileId: number, input: BrowserMediaMetadataInput) {
    this.flush();
    const result = this.database.updateBrowserMediaMetadata(userId, mediaId, fileId, input);
    if (result) {
      this.videoCache.delete(result.bvid);
      for (const [key, relation] of this.relationCache) {
        if (relation.bvid === result.bvid) this.relationCache.delete(key);
      }
    }
    return result;
  }

  getMigrationPendingUploadCount() {
    return this.database.getMigrationPendingUploadCount();
  }

  async backupDatabase(destination: string) {
    this.flush();
    await this.database.backupTo(destination);
  }

  private reloadDatabaseView() {
    this.videoCache.clear();
    this.relationCache.clear();
    this.videoDeletes.clear();
    this.relationDeletes.clear();
    this.state = this.trackDatabaseState(this.database.loadStateMetadata());
    this.lazyState = true;
    this.resetDirtySet();
  }

  async beginDatabaseReplacement(source: string): Promise<DatabaseReplacementHandle> {
    if (this.dbPath === ":memory:") {
      const imported = new StateDatabase(source);
      const previousState = this.snapshotState();
      try {
        imported.integrityCheck();
        this.replaceStateSnapshot(imported.loadState());
      } catch (error) {
        this.replaceStateSnapshot(previousState);
        throw error;
      } finally {
        imported.close();
      }
      let settled = false;
      return {
        commit: async () => { settled = true; },
        rollback: async () => {
          if (settled) return;
          this.replaceStateSnapshot(previousState);
          settled = true;
        },
      };
    }
    this.flush();
    const replacement = await prepareDatabaseReplacement(this.dbPath, source, (destination) => this.backupDatabase(destination));
    try {
      this.database.close();
      replacement.install();
      this.database = new StateDatabase(this.dbPath);
      this.database.integrityCheck();
      this.reloadDatabaseView();
    } catch (error) {
      try { if (this.database.db.open) this.database.close(); }
      catch (closeError) {
        throw Object.assign(new Error("Database replacement connection could not close; files retained"), { cause: closeError, recoveryRequired: true });
      }
      try {
        replacement.rollback();
        this.database = new StateDatabase(this.dbPath);
        this.reloadDatabaseView();
      } catch (rollbackError) {
        throw Object.assign(new Error("Database replacement recovery failed; files retained"), { cause: rollbackError, recoveryRequired: true });
      }
      throw error;
    }
    let settled = false;
    return {
      commit: async () => {
        if (settled) return;
        replacement.commit();
        settled = true;
      },
      rollback: async () => {
        if (settled) return;
        this.database.close();
        try {
          replacement.rollback();
          this.database = new StateDatabase(this.dbPath);
          this.reloadDatabaseView();
          settled = true;
        } catch (error) {
          throw Object.assign(new Error("Database replacement recovery failed; files retained"), { cause: error, recoveryRequired: true });
        }
      },
    };
  }

  async replaceDatabaseFile(source: string) {
    const replacement = await this.beginDatabaseReplacement(source);
    await replacement.commit();
  }

  replaceStateSnapshot(state: StateFile) {
    try {
      const normalized = this.normalizeLoadedState(state);
      this.lazyState = false;
      this.state = this.trackState(normalized);
      this.suppressFlush = true;
      this.migrateLegacyState();
      this.suppressFlush = false;
      this.database.replaceState(this.snapshotState());
      this.videoCache.clear();
      this.relationCache.clear();
      this.videoDeletes.clear();
      this.relationDeletes.clear();
      this.state = this.trackDatabaseState(this.database.loadStateMetadata());
      this.lazyState = true;
      this.resetDirtySet();
    } catch(error) {
      this.suppressFlush=false;
      this.reload();
      throw error;
    }
  }

  private save() {
    this.dirty = true;
    if (this.batchDepth === 0) {
      this.flush();
    }
  }

  private flush() {
    if (!this.dirty || this.suppressFlush) return;
    this.onFlush?.(this.dirtySet);
    this.database.flushState(this.state, this.dirtySet);
    this.resetDirtySet();
    if (this.lazyState) {
      this.videoCache.clear();
      this.relationCache.clear();
      this.videoDeletes.clear();
      this.relationDeletes.clear();
    }
  }
}
