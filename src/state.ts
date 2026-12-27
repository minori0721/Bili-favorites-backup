import { trackValue, trackRecordMap, trackLazyRecordMap } from './state/tracking.js';
import * as favoriteObservations from './state/favorite-observations.js';
import * as backupTransitions from './state/backup-transitions.js';
import * as sourceAccess from './state/source-access.js';
import * as archiveTransfer from './state/archive-transfer.js';
import * as archiveMaintenance from './state/archive-maintenance.js';
import * as syncCheckpoints from './state/sync-checkpoints.js';
import * as workRecovery from './state/work-recovery.js';
import * as folderQueries from './state/folder-queries.js';
import * as legacyMigration from './state/legacy-migration.js';
import {
  type BackupStatus, type RemoteFileRecord, type VideoArchiveEntry, type FavoriteRelation,
  type StateFile, nowIso, relationKey, failedKey,
  type DatabaseReplacementHandle,
} from './state/model.js';
import { overlayRelations } from './state/favorite-relations.js';
import { ACTIVE_BACKUP_STATUSES, aggregateBackupStatus, canScheduleBackup } from './state/backup-policy.js';
import { applyTransferProof } from './state/transfer-proof.js';
import {
  BACKED_UP_STATUSES, displayTitle, displayUpperName, displayCover, displayCoverLocalPath,
  sourceBlocksBackup, relationTreatsUnavailable,
} from './state/archive-rules.js';
import { projectRemoteFilePreviews } from './remote-file-preview-projection.js';
import { prepareDatabaseReplacement, recoverDatabaseReplacement } from "./database-replacement.js";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./paths.js";
import { readDownloadSession } from "./download-session.js";
import { databasePath } from "./paths.js";
import {
  archiveLegacyStateFile, StateDatabase, type BrowserMediaMetadataInput, type StateDirtySet,
} from "./database.js";
export * from './state/model.js';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const then = Reflect.get(value, 'then');
  return typeof then === 'function';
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

type Inputs<F> = F extends (context: infer _Context, ...args: infer Args) => unknown ? Args : never;

export interface StateAccess {
  readonly applyVerifiedRemoteFiles: StateManager['applyVerifiedRemoteFiles'];
  readonly batchDepth: StateManager['batchDepth'];
  readonly clearFailed: StateManager['clearFailed'];
  readonly clearFailedEntry: StateManager['clearFailedEntry'];
  readonly database: StateManager['database'];
  readonly findRelationForBvid: StateManager['findRelationForBvid'];
  readonly getFailedEntry: StateManager['getFailedEntry'];
  readonly getLocalCleanupPlans: StateManager['getLocalCleanupPlans'];
  readonly getRelation: StateManager['getRelation'];
  readonly initialRelationStatus: StateManager['initialRelationStatus'];
  readonly isFailed: StateManager['isFailed'];
  readonly isProcessed: StateManager['isProcessed'];
  readonly isStaleActiveStatus: StateManager['isStaleActiveStatus'];
  readonly lazyState: StateManager['lazyState'];
  readonly listChargingRestrictedVideos: StateManager['listChargingRestrictedVideos'];
  readonly listRelationsForBvid: StateManager['listRelationsForBvid'];
  readonly listRelationsForUser: StateManager['listRelationsForUser'];
  readonly markAvailabilityConfirmedUnavailable: StateManager['markAvailabilityConfirmedUnavailable'];
  readonly markAvailabilityRecovered: StateManager['markAvailabilityRecovered'];
  readonly markRemoteCheckDeferred: StateManager['markRemoteCheckDeferred'];
  readonly markRemoteCheckMissing: StateManager['markRemoteCheckMissing'];
  readonly markRemoteCheckOk: StateManager['markRemoteCheckOk'];
  readonly markRetryPending: StateManager['markRetryPending'];
  readonly markUploadFailed: StateManager['markUploadFailed'];
  readonly observedRelations: StateManager['observedRelations'];
  readonly reconcileLocalCleanupPlans: StateManager['reconcileLocalCleanupPlans'];
  readonly recordFavoriteItem: StateManager['recordFavoriteItem'];
  readonly refreshVideoAggregateStatus: StateManager['refreshVideoAggregateStatus'];
  readonly renameRemoteFilesBatch: StateManager['renameRemoteFilesBatch'];
  readonly runAtomic: StateManager['runAtomic'];
  readonly runBatch: StateManager['runBatch'];
  readonly save: StateManager['save'];
  readonly setRelationStatus: StateManager['setRelationStatus'];
  readonly setVideoStatus: StateManager['setVideoStatus'];
  readonly state: StateManager['state'];
  readonly updateTargetRelations: StateManager['updateTargetRelations'];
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

  private readonly access = this.createAccess();

  private createAccess(): StateAccess {
    const owner = this;
    return {
      applyVerifiedRemoteFiles: (...args) => owner.applyVerifiedRemoteFiles(...args),
      get batchDepth() { return owner.batchDepth; },
      clearFailed: (...args) => owner.clearFailed(...args),
      clearFailedEntry: (...args) => owner.clearFailedEntry(...args),
      get database() { return owner.database; },
      findRelationForBvid: (...args) => owner.findRelationForBvid(...args),
      getFailedEntry: (...args) => owner.getFailedEntry(...args),
      getLocalCleanupPlans: (...args) => owner.getLocalCleanupPlans(...args),
      getRelation: (...args) => owner.getRelation(...args),
      initialRelationStatus: (...args) => owner.initialRelationStatus(...args),
      isFailed: (...args) => owner.isFailed(...args),
      isProcessed: (...args) => owner.isProcessed(...args),
      isStaleActiveStatus: (...args) => owner.isStaleActiveStatus(...args),
      get lazyState() { return owner.lazyState; },
      listChargingRestrictedVideos: (...args) => owner.listChargingRestrictedVideos(...args),
      listRelationsForBvid: (...args) => owner.listRelationsForBvid(...args),
      listRelationsForUser: (...args) => owner.listRelationsForUser(...args),
      markAvailabilityConfirmedUnavailable: (...args) => owner.markAvailabilityConfirmedUnavailable(...args),
      markAvailabilityRecovered: (...args) => owner.markAvailabilityRecovered(...args),
      markRemoteCheckDeferred: (...args) => owner.markRemoteCheckDeferred(...args),
      markRemoteCheckMissing: (...args) => owner.markRemoteCheckMissing(...args),
      markRemoteCheckOk: (...args) => owner.markRemoteCheckOk(...args),
      markRetryPending: (...args) => owner.markRetryPending(...args),
      markUploadFailed: (...args) => owner.markUploadFailed(...args),
      observedRelations: (...args) => owner.observedRelations(...args),
      reconcileLocalCleanupPlans: (...args) => owner.reconcileLocalCleanupPlans(...args),
      recordFavoriteItem: (...args) => owner.recordFavoriteItem(...args),
      refreshVideoAggregateStatus: (...args) => owner.refreshVideoAggregateStatus(...args),
      renameRemoteFilesBatch: (...args) => owner.renameRemoteFilesBatch(...args),
      runAtomic: (...args) => owner.runAtomic(...args),
      runBatch: (...args) => owner.runBatch(...args),
      save: (...args) => owner.save(...args),
      setRelationStatus: (...args) => owner.setRelationStatus(...args),
      setVideoStatus: (...args) => owner.setVideoStatus(...args),
      get state() { return owner.state; },
      updateTargetRelations: (...args) => owner.updateTargetRelations(...args),
    };
  }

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

  private trackDatabaseState(input: StateFile): StateFile {
    const state = this.normalizeLoadedState(input);
    state.videos = trackLazyRecordMap(
      "videos",
      this.videoCache,
      this.videoDeletes,
      () => this.database.listVideoKeys(),
      (key) => this.database.getVideo(key),
      (key) => { this.dirtySet.videos.add(key); this.dirty = true; },
      () => this.dirtySet.videos,
      this.onFullEnumeration
    );
    state.relations = trackLazyRecordMap(
      "relations",
      this.relationCache,
      this.relationDeletes,
      () => this.database.listRelationKeys(),
      (key) => this.database.getRelation(key),
      (key) => { this.dirtySet.relations.add(key); this.dirty = true; },
      () => this.dirtySet.relations,
      this.onFullEnumeration
    );
    state.folderScans = trackRecordMap(state.folderScans || {}, (key) => { this.dirtySet.folderScans.add(key); this.dirty = true; });
    state.failedByUser = trackValue(state.failedByUser || {}, () => { this.dirtySet.failures = true; this.dirty = true; });
    state.userCooldowns = trackValue(state.userCooldowns || {}, () => { this.dirtySet.cooldowns = true; this.dirty = true; });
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
    state.videos = trackRecordMap(state.videos || {}, (key) => {
      this.dirtySet.videos.add(key);
      this.dirty = true;
    });
    state.relations = trackRecordMap(state.relations || {}, (key) => {
      this.dirtySet.relations.add(key);
      this.dirty = true;
    });
    state.folderScans = trackRecordMap(state.folderScans || {}, (key) => {
      this.dirtySet.folderScans.add(key);
      this.dirty = true;
    });
    state.failedByUser = trackValue(state.failedByUser || {}, () => {
      this.dirtySet.failures = true;
      this.dirty = true;
    });
    state.userCooldowns = trackValue(state.userCooldowns || {}, () => {
      this.dirtySet.cooldowns = true;
      this.dirty = true;
    });
    state.processedByUser = trackValue(state.processedByUser || {}, () => {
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
      : this.currentRelationsForBvid(bvid);
    for (const relation of relations) {
      const tracked = this.getRelation(relation.userId, relation.mediaId, relation.bvid);
      if (tracked) updater(tracked);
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

  // Include uncommitted observations when evaluating a page inside runAtomic.
  private observedRelations(read: () => FavoriteRelation[], matches: (row: FavoriteRelation) => boolean) {
    if (!this.lazyState) return Object.values(this.state.relations || {}).filter(matches);
    return overlayRelations(read(), this.dirtySet.relations, this.relationCache, matches, relationKey);
  }

  private currentRelationsForBvid(bvid: string) {
    return this.observedRelations(() => this.database.listRelationsForBvid(bvid), row => row.bvid === bvid);
  }

  private refreshVideoAggregateStatus(bvid: string) {
    const entry = this.state.videos?.[bvid];
    if (!entry) return;
    const relations = this.currentRelationsForBvid(bvid);
    if (relations.length === 0) return;
    const statuses = relations.map((relation) => relation.backupStatus || this.initialRelationStatus(bvid, relation));
    const status = aggregateBackupStatus(statuses);
    if (status) this.setVideoStatus(entry, status);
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

  // An observation during a scan vetoes retirement even if its timestamp
  // is identical to the stored one. No persisted revision or clock assumptions.
  private readonly favoriteObservers = new Set<(user: string, folder: number, id: string) => void>();

  onFavoriteObserved(observer: (user: string, folder: number, id: string) => void) {
    this.favoriteObservers.add(observer);
    return () => this.favoriteObservers.delete(observer);
  }

  recordFavoriteItem(...args: Inputs<typeof favoriteObservations.recordFavoriteItem>) {
    const result = favoriteObservations.recordFavoriteItem(this.access, ...args);
    for (const observe of this.favoriteObservers) observe(args[0], args[1], args[3].bvid);
    return result;
  }

  recordUpSubscriptionItem(...args: Inputs<typeof favoriteObservations.recordUpSubscriptionItem>) {
    return favoriteObservations.recordUpSubscriptionItem(this.access, ...args);
  }

  rebindUpSubscriptionRelations(...args: Inputs<typeof favoriteObservations.rebindUpSubscriptionRelations>) {
    return favoriteObservations.rebindUpSubscriptionRelations(this.access, ...args);
  }

  recordCoverCache(...args: Inputs<typeof favoriteObservations.recordCoverCache>) {
    return favoriteObservations.recordCoverCache(this.access, ...args);
  }

  favoriteIndex(userId: string, mediaId: number) {
    return this.database.favoriteIndex(userId, mediaId);
  }

  updateFavoriteOrder(userId: string, mediaId: number, changes: readonly {bvid: string; order: number; seen: number}[], at: string) {
    if (!changes.length) return;
    // Only position metadata changes. Do not rewrite video state, remote proofs
    // or archived library projections for every item shifted by one insertion.
    const clean = changes.filter(row => !this.dirtySet.relations.has(relationKey(userId, mediaId, row.bvid)));
    this.database.updateFavoriteOrder(userId, mediaId, clean, at);
    for (const {bvid} of clean) this.relationCache.delete(relationKey(userId, mediaId, bvid));
  }

  missingFavoriteBvids(...args: Inputs<typeof favoriteObservations.missingFavoriteBvids>) {
    return favoriteObservations.missingFavoriteBvids(this.access, ...args);
  }

  markMissingFavoritesInactive(...args: Inputs<typeof favoriteObservations.markMissingFavoritesInactive>) {
    return favoriteObservations.markMissingFavoritesInactive(this.access, ...args);
  }

  shouldEnqueueBackup(bvid: string, userId?: string, mediaId?: number, cycleStartedAt?: string, accessConfirmed = false) {
    if (userId && mediaId !== undefined && this.database.isArchiveSourceDeletionBlocked(userId, mediaId, bvid)) return false;
    const entry = this.state.videos?.[bvid];
    const relation = userId && mediaId ? this.state.relations?.[relationKey(userId, mediaId, bvid)] : undefined;
    if (!entry || sourceBlocksBackup(relation, entry, accessConfirmed)) {
      return false;
    }
    const failed = userId ? this.getFailedEntry(userId, bvid, mediaId) : undefined;
    return canScheduleBackup(relation?.backupStatus || entry.backupStatus, failed, cycleStartedAt);
  }

  markQueued(...args: Inputs<typeof backupTransitions.markQueued>) {
    return backupTransitions.markQueued(this.access, ...args);
  }

  markDownloading(...args: Inputs<typeof backupTransitions.markDownloading>) {
    return backupTransitions.markDownloading(this.access, ...args);
  }

  markDownloadPrepared(...args: Inputs<typeof backupTransitions.markDownloadPrepared>) {
    return backupTransitions.markDownloadPrepared(this.access, ...args);
  }

  markDownloadInterrupted(...args: Inputs<typeof backupTransitions.markDownloadInterrupted>) {
    return backupTransitions.markDownloadInterrupted(this.access, ...args);
  }

  markDownloaded(...args: Inputs<typeof backupTransitions.markDownloaded>) {
    return backupTransitions.markDownloaded(this.access, ...args);
  }

  markUploading(...args: Inputs<typeof backupTransitions.markUploading>) {
    return backupTransitions.markUploading(this.access, ...args);
  }

  markRetryPending(...args: Inputs<typeof backupTransitions.markRetryPending>) {
    return backupTransitions.markRetryPending(this.access, ...args);
  }

  markRelationRetryPending(...args: Inputs<typeof backupTransitions.markRelationRetryPending>) {
    return backupTransitions.markRelationRetryPending(this.access, ...args);
  }

  private applyVerifiedRemoteFiles(
    entry: VideoArchiveEntry,
    relation: FavoriteRelation | null,
    remotePath: string,
    remoteFiles: RemoteFileRecord[],
    at: string,
    partial = false
  ) {
    applyTransferProof(entry, remotePath, remoteFiles, at);
    if (relation) {
      this.setRelationStatus(relation, partial ? "partial_verified" : "verified", at);
      applyTransferProof(relation, remotePath, remoteFiles, at);
      relation.verifiedAt = at;
      relation.pendingPartialBackup = undefined;
      relation.lastError = undefined;
      this.clearFailedEntry(relation.userId, relation.mediaId, relation.bvid);
      this.refreshVideoAggregateStatus(entry.bvid);
      if (entry.backupStatus === "verified" || entry.backupStatus === "partial_verified") {
        entry.verifiedAt = at;
        entry.lastError = undefined;
      } else {
        entry.verifiedAt = undefined;
        entry.lastError = this.currentRelationsForBvid(entry.bvid)
          .find((item) => item.bvid === entry.bvid && Boolean(item.lastError))
          ?.lastError;
      }
    } else {
      this.setVideoStatus(entry, partial ? "partial_verified" : "verified", at);
      entry.verifiedAt = at;
      entry.lastError = undefined;
    }
  }

  markChargingRestricted(...args: Inputs<typeof sourceAccess.markChargingRestricted>) {
    return sourceAccess.markChargingRestricted(this.access, ...args);
  }

  clearChargingRestriction(...args: Inputs<typeof sourceAccess.clearChargingRestriction>) {
    return sourceAccess.clearChargingRestriction(this.access, ...args);
  }

  markUnavailableFromAccessProbe(...args: Inputs<typeof sourceAccess.markUnavailableFromAccessProbe>) {
    return sourceAccess.markUnavailableFromAccessProbe(this.access, ...args);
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

  getSourceAvailability(...args: Inputs<typeof sourceAccess.getSourceAvailability>) {
    return sourceAccess.getSourceAvailability(this.access, ...args);
  }

  markAvailabilityPending(...args: Inputs<typeof sourceAccess.markAvailabilityPending>) {
    return sourceAccess.markAvailabilityPending(this.access, ...args);
  }

  markAvailabilityUnknown(...args: Inputs<typeof sourceAccess.markAvailabilityUnknown>) {
    return sourceAccess.markAvailabilityUnknown(this.access, ...args);
  }

  markAvailabilityConfirmedUnavailable(...args: Inputs<typeof sourceAccess.markAvailabilityConfirmedUnavailable>) {
    return sourceAccess.markAvailabilityConfirmedUnavailable(this.access, ...args);
  }

  markAvailabilityDormant(...args: Inputs<typeof sourceAccess.markAvailabilityDormant>) {
    return sourceAccess.markAvailabilityDormant(this.access, ...args);
  }

  markAvailabilityRecovered(...args: Inputs<typeof sourceAccess.markAvailabilityRecovered>) {
    return sourceAccess.markAvailabilityRecovered(this.access, ...args);
  }

  getChargingRestriction(...args: Inputs<typeof sourceAccess.getChargingRestriction>) {
    return sourceAccess.getChargingRestriction(this.access, ...args);
  }

  listChargingRestrictedVideos(...args: Inputs<typeof sourceAccess.listChargingRestrictedVideos>) {
    return sourceAccess.listChargingRestrictedVideos(this.access, ...args);
  }

  listAvailabilityCheckVideos(...args: Inputs<typeof sourceAccess.listAvailabilityCheckVideos>) {
    return sourceAccess.listAvailabilityCheckVideos(this.access, ...args);
  }

  listDormantAvailabilityVideos(...args: Inputs<typeof sourceAccess.listDormantAvailabilityVideos>) {
    return sourceAccess.listDormantAvailabilityVideos(this.access, ...args);
  }

  getChargingRestrictionSummary(...args: Inputs<typeof sourceAccess.getChargingRestrictionSummary>) {
    return sourceAccess.getChargingRestrictionSummary(this.access, ...args);
  }

  listLegacyFailureClassificationCandidates(...args: Inputs<typeof sourceAccess.listLegacyFailureClassificationCandidates>) {
    return sourceAccess.listLegacyFailureClassificationCandidates(this.access, ...args);
  }

  markLegacyAccessClassification(...args: Inputs<typeof sourceAccess.markLegacyAccessClassification>) {
    return sourceAccess.markLegacyAccessClassification(this.access, ...args);
  }

  detachUserRelations(...args: Inputs<typeof favoriteObservations.detachUserRelations>) {
    return favoriteObservations.detachUserRelations(this.access, ...args);
  }

  reattachUserRelations(...args: Inputs<typeof favoriteObservations.reattachUserRelations>) {
    return favoriteObservations.reattachUserRelations(this.access, ...args);
  }

  markVerifiedUpload(...args: Inputs<typeof archiveTransfer.markVerifiedUpload>) {
    return archiveTransfer.markVerifiedUpload(this.access, ...args);
  }

  getLocalCleanupPlans(...args: Inputs<typeof archiveMaintenance.getLocalCleanupPlans>) {
    return archiveMaintenance.getLocalCleanupPlans(this.access, ...args);
  }

  recordLocalCleanupPlan(...args: Inputs<typeof archiveMaintenance.recordLocalCleanupPlan>) {
    return archiveMaintenance.recordLocalCleanupPlan(this.access, ...args);
  }

  reconcileLocalCleanupPlans(...args: Inputs<typeof archiveMaintenance.reconcileLocalCleanupPlans>) {
    return archiveMaintenance.reconcileLocalCleanupPlans(this.access, ...args);
  }

  /** Commit only the checked directory's plans and references; never promote archive proof or status. */
  finishLocalCleanupDirectory(...args: Inputs<typeof archiveMaintenance.finishLocalCleanupDirectory>) {
    return archiveMaintenance.finishLocalCleanupDirectory(this.access, ...args);
  }

  recordManualArchiveItem(...args: Inputs<typeof archiveMaintenance.recordManualArchiveItem>) {
    return archiveMaintenance.recordManualArchiveItem(this.access, ...args);
  }

  clearCoverCachePaths(...args: Inputs<typeof archiveMaintenance.clearCoverCachePaths>) {
    return archiveMaintenance.clearCoverCachePaths(this.access, ...args);
  }

  restoreExistingArchiveProof(...args: Inputs<typeof archiveTransfer.restoreExistingArchiveProof>) {
    return archiveTransfer.restoreExistingArchiveProof(this.access, ...args);
  }

  relocateCandidate(...args: Inputs<typeof archiveTransfer.relocateCandidate>) {
    return archiveTransfer.relocateCandidate(this.access, ...args);
  }

  recordRemoteConflictCandidate(...args: Inputs<typeof archiveTransfer.recordRemoteConflictCandidate>) {
    return archiveTransfer.recordRemoteConflictCandidate(this.access, ...args);
  }

  resolveRemoteConflictCandidate(...args: Inputs<typeof archiveTransfer.resolveRemoteConflictCandidate>) {
    return archiveTransfer.resolveRemoteConflictCandidate(this.access, ...args);
  }

  markUploadedPendingVerification(...args: Inputs<typeof archiveTransfer.markUploadedPendingVerification>) {
    return archiveTransfer.markUploadedPendingVerification(this.access, ...args);
  }

  listPendingUploadVerifications(...args: Inputs<typeof archiveTransfer.listPendingUploadVerifications>) {
    return archiveTransfer.listPendingUploadVerifications(this.access, ...args);
  }

  markUploadFileVerified(...args: Inputs<typeof archiveTransfer.markUploadFileVerified>) {
    return archiveTransfer.markUploadFileVerified(this.access, ...args);
  }

  deferUploadFileVerification(...args: Inputs<typeof archiveTransfer.deferUploadFileVerification>) {
    return archiveTransfer.deferUploadFileVerification(this.access, ...args);
  }

  failUploadFileVerification(...args: Inputs<typeof archiveTransfer.failUploadFileVerification>) {
    return archiveTransfer.failUploadFileVerification(this.access, ...args);
  }

  markUploadFailed(...args: Inputs<typeof archiveTransfer.markUploadFailed>) {
    return archiveTransfer.markUploadFailed(this.access, ...args);
  }

  markRemoteConflictArchived(...args: Inputs<typeof archiveTransfer.markRemoteConflictArchived>) {
    return archiveTransfer.markRemoteConflictArchived(this.access, ...args);
  }

  markLocalUploadGroupComplete(...args: Inputs<typeof archiveTransfer.markLocalUploadGroupComplete>) {
    return archiveTransfer.markLocalUploadGroupComplete(this.access, ...args);
  }

  markProcessed(...args: Inputs<typeof backupTransitions.markProcessed>) {
    return backupTransitions.markProcessed(this.access, ...args);
  }

  markFailed(...args: Inputs<typeof backupTransitions.markFailed>) {
    return backupTransitions.markFailed(this.access, ...args);
  }

  private clearFailedEntry(...args: Inputs<typeof backupTransitions.clearFailedEntry>) {
    return backupTransitions.clearFailedEntry(this.access, ...args);
  }

  clearFailed(...args: Inputs<typeof backupTransitions.clearFailed>) {
    return backupTransitions.clearFailed(this.access, ...args);
  }

  commitRemoteCheck(...args: Inputs<typeof archiveMaintenance.commitRemoteCheck>) {
    return archiveMaintenance.commitRemoteCheck(this.access, ...args);
  }

  markRemoteCheckOk(...args: Inputs<typeof archiveMaintenance.markRemoteCheckOk>) {
    return archiveMaintenance.markRemoteCheckOk(this.access, ...args);
  }

  markRemoteCheckMissing(...args: Inputs<typeof archiveMaintenance.markRemoteCheckMissing>) {
    return archiveMaintenance.markRemoteCheckMissing(this.access, ...args);
  }

  markRemoteCheckDeferred(...args: Inputs<typeof archiveMaintenance.markRemoteCheckDeferred>) {
    return archiveMaintenance.markRemoteCheckDeferred(this.access, ...args);
  }

  getFolderScan(...args: Inputs<typeof syncCheckpoints.getFolderScan>) {
    return syncCheckpoints.getFolderScan(this.access, ...args);
  }

  getExistingFolderScan(...args: Inputs<typeof syncCheckpoints.getExistingFolderScan>) {
    return syncCheckpoints.getExistingFolderScan(this.access, ...args);
  }

  updateFolderScan(...args: Inputs<typeof syncCheckpoints.updateFolderScan>) {
    return syncCheckpoints.updateFolderScan(this.access, ...args);
  }

  setUserCooldown(...args: Inputs<typeof syncCheckpoints.setUserCooldown>) {
    return syncCheckpoints.setUserCooldown(this.access, ...args);
  }

  getUserCooldown(...args: Inputs<typeof syncCheckpoints.getUserCooldown>) {
    return syncCheckpoints.getUserCooldown(this.access, ...args);
  }

  getAllCooldowns(...args: Inputs<typeof syncCheckpoints.getAllCooldowns>) {
    return syncCheckpoints.getAllCooldowns(this.access, ...args);
  }

  setDownloadApiCooldown(...args: Inputs<typeof syncCheckpoints.setDownloadApiCooldown>) {
    return syncCheckpoints.setDownloadApiCooldown(this.access, ...args);
  }

  getDownloadApiCooldown(...args: Inputs<typeof syncCheckpoints.getDownloadApiCooldown>) {
    return syncCheckpoints.getDownloadApiCooldown(this.access, ...args);
  }

  clearDownloadApiCooldown(...args: Inputs<typeof syncCheckpoints.clearDownloadApiCooldown>) {
    return syncCheckpoints.clearDownloadApiCooldown(this.access, ...args);
  }

  getUploadCooldown(...args: Inputs<typeof syncCheckpoints.getUploadCooldown>) {
    return syncCheckpoints.getUploadCooldown(this.access, ...args);
  }

  setUploadCooldown(...args: Inputs<typeof syncCheckpoints.setUploadCooldown>) {
    return syncCheckpoints.setUploadCooldown(this.access, ...args);
  }

  clearUploadCooldown(...args: Inputs<typeof syncCheckpoints.clearUploadCooldown>) {
    return syncCheckpoints.clearUploadCooldown(this.access, ...args);
  }

  hasPersistentJobBootstrap(...args: Inputs<typeof syncCheckpoints.hasPersistentJobBootstrap>) {
    return syncCheckpoints.hasPersistentJobBootstrap(this.access, ...args);
  }

  markPersistentJobBootstrapComplete(...args: Inputs<typeof syncCheckpoints.markPersistentJobBootstrapComplete>) {
    return syncCheckpoints.markPersistentJobBootstrapComplete(this.access, ...args);
  }

  normalizePersistedWorkForRecovery(...args: Inputs<typeof workRecovery.normalizePersistedWorkForRecovery>) {
    return workRecovery.normalizePersistedWorkForRecovery(this.access, ...args);
  }

  listBackupsToResume(...args: Inputs<typeof workRecovery.listBackupsToResume>) {
    return workRecovery.listBackupsToResume(this.access, ...args);
  }

  listVerifiedLocalCleanupPage(...args: Inputs<typeof workRecovery.listVerifiedLocalCleanupPage>) {
    return workRecovery.listVerifiedLocalCleanupPage(this.access, ...args);
  }

  listStaleActiveBackups(...args: Inputs<typeof workRecovery.listStaleActiveBackups>) {
    return workRecovery.listStaleActiveBackups(this.access, ...args);
  }

  resetRelationForRetry(...args: Inputs<typeof workRecovery.resetRelationForRetry>) {
    return workRecovery.resetRelationForRetry(this.access, ...args);
  }

  listVideosForRemoteVerify(...args: Inputs<typeof workRecovery.listVideosForRemoteVerify>) {
    return workRecovery.listVideosForRemoteVerify(this.access, ...args);
  }

  listUploadFailuresForRecoveryPage(...args: Inputs<typeof workRecovery.listUploadFailuresForRecoveryPage>) {
    return workRecovery.listUploadFailuresForRecoveryPage(this.access, ...args);
  }

  countVideosForRemoteVerify(...args: Inputs<typeof workRecovery.countVideosForRemoteVerify>) {
    return workRecovery.countVideosForRemoteVerify(this.access, ...args);
  }

  findRelationForBvid(bvid: string) {
    const relation = this.currentRelationsForBvid(bvid)[0];
    return relation ? { ...relation } : null;
  }

  getRemoteFilePreviewRecords() {
    if (this.lazyState) return this.database.listRemoteFilePreviewRecords();
    return projectRemoteFilePreviews(Object.values(this.state.videos || {}), Object.values(this.state.relations || {}));
  }

  markQualityUpgradeReplacing(...args: Inputs<typeof archiveMaintenance.markQualityUpgradeReplacing>) {
    return archiveMaintenance.markQualityUpgradeReplacing(this.access, ...args);
  }

  getQualityUpgradeOperation(...args: Inputs<typeof archiveMaintenance.getQualityUpgradeOperation>) {
    return archiveMaintenance.getQualityUpgradeOperation(this.access, ...args);
  }

  listInterruptedQualityUpgrades(...args: Inputs<typeof archiveMaintenance.listInterruptedQualityUpgrades>) {
    return archiveMaintenance.listInterruptedQualityUpgrades(this.access, ...args);
  }

  recordQualityUpgradeBackupFile(...args: Inputs<typeof archiveMaintenance.recordQualityUpgradeBackupFile>) {
    return archiveMaintenance.recordQualityUpgradeBackupFile(this.access, ...args);
  }

  recordQualityUpgradeFinalFile(...args: Inputs<typeof archiveMaintenance.recordQualityUpgradeFinalFile>) {
    return archiveMaintenance.recordQualityUpgradeFinalFile(this.access, ...args);
  }

  finalizeQualityUpgradeRemoteFiles(...args: Inputs<typeof archiveMaintenance.finalizeQualityUpgradeRemoteFiles>) {
    return archiveMaintenance.finalizeQualityUpgradeRemoteFiles(this.access, ...args);
  }

  completeQualityUpgrade(...args: Inputs<typeof archiveMaintenance.completeQualityUpgrade>) {
    return archiveMaintenance.completeQualityUpgrade(this.access, ...args);
  }

  renameRemoteFile(...args: Inputs<typeof archiveMaintenance.renameRemoteFile>) {
    return archiveMaintenance.renameRemoteFile(this.access, ...args);
  }

  renameRemoteFilesBatch(...args: Inputs<typeof archiveMaintenance.renameRemoteFilesBatch>) {
    return archiveMaintenance.renameRemoteFilesBatch(this.access, ...args);
  }

  listRelationsForBvid(bvid: string) {
    return this.currentRelationsForBvid(bvid).map(item => ({ ...item }));
  }

  activeSourceIds(userId: string) {
    if (this.lazyState && !this.batchDepth) return this.database.activeSourceIds(userId);
    return new Set(this.listRelationsForUser(userId).filter(r => r.activeInFavorite && r.sourceKind !== 'manual').map(r => r.bvid));
  }

  listRelationsForUser(userId: string) {
    return this.observedRelations(() => this.database.listRelationsForUser(userId), r => r.userId === userId)
      .map(item => ({ ...item }));
  }

  listRelationsForBvids(bvids: string[]) {
    const wanted = new Set(bvids.map(id => id.trim()).filter(Boolean));
    if (!wanted.size) return [];
    return this.observedRelations(() => this.database.listRelationsForBvids([...wanted]), r => wanted.has(r.bvid))
      .map(item => ({ ...item }));
  }

  listRetryCandidatesForFolder(...args: Inputs<typeof folderQueries.listRetryCandidatesForFolder>) {
    return folderQueries.listRetryCandidatesForFolder(this.access, ...args);
  }

  listFolderItemsForUser(...args: Inputs<typeof folderQueries.listFolderItemsForUser>) {
    return folderQueries.listFolderItemsForUser(this.access, ...args);
  }

  getFolderItemForUser(...args: Inputs<typeof folderQueries.getFolderItemForUser>) {
    return folderQueries.getFolderItemForUser(this.access, ...args);
  }

  listUnavailableForUser(...args: Inputs<typeof folderQueries.listUnavailableForUser>) {
    return folderQueries.listUnavailableForUser(this.access, ...args);
  }

  getRelationStatus(...args: Inputs<typeof folderQueries.getRelationStatus>) {
    return folderQueries.getRelationStatus(this.access, ...args);
  }

  getFolderIndexSummary(...args: Inputs<typeof folderQueries.getFolderIndexSummary>) {
    return folderQueries.getFolderIndexSummary(this.access, ...args);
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

  private migrateLegacyState(...args: Inputs<typeof legacyMigration.migrateLegacyState>) {
    return legacyMigration.migrateLegacyState(this.access, ...args);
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
