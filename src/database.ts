import { projectRemoteFilePreviews } from './remote-file-preview-projection.js';
import { FAILURE_EVENTS_SCHEMA, trackFailures } from './repositories/failure-events.js';
import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeErrorSummary } from './diagnostics.js';
import { playbackFileFingerprint } from './playback-file-identity.js';
import { SqliteArchiveRepository } from './repositories/archives.js';
import { SqliteRecoveryRepository } from './repositories/recovery.js';
import { SqliteRemoteFileRepository } from './repositories/remote-files.js';
import { isoToMs, optionalIsoToMs } from './repositories/values.js';
import { SqliteVideoRepository, type VideoRow } from './repositories/videos.js';
import { decodeDownloadApiCooldown, decodeFailedEntry, decodeFavoriteRelation, decodeFolderScanState, decodeUserCooldown, decodeVideoPayload } from './repositories/domain-decoders.js';
import { SqliteCleanupPlanRepository } from './repositories/cleanup-plans.js';
import { SqliteUpSubscriptionRepository, UP_SUBSCRIPTION_SCHEMA } from './repositories/up-subscriptions.js';
import type {
  FailedEntry,
  FavoriteRelation,
  FolderScanState,
  LocalCleanupPlan,
  RemoteFileMediaMetadata,
  RemoteFilePreviewVideoRecord,
  RemoteFileRecord,
  StateFile,
  UserCooldown,
  VideoArchiveEntry,
} from "./state.js";

export const DATABASE_SCHEMA_VERSION = 13;
export const LEGACY_QUALITY_DOWNLOAD_JOBS_MARKER = "legacy_quality_download_jobs_v1";
export const LEGACY_TEMP_CACHE_MARKER = "legacy_temp_cache_v1";
export const LEGACY_UNAVAILABLE_COVER_BACKFILL_MARKER = "unavailable_cover_backfill_v1";
export const UNAVAILABLE_COVER_BACKFILL_MARKER = "unavailable_cover_backfill_v2";

export interface StateDirtySet {
  videos: Set<string>;
  relations: Set<string>;
  folderScans: Set<string>;
  failures: boolean;
  cooldowns: boolean;
  metadata: boolean;
}

export interface PersistentJobRecord {
  id: string;
  kind: string;
  dedupeKey: string;
  bvid?: string;
  userId?: string;
  mediaId?: number;
  status: "pending" | "leased" | "running" | "retry_wait" | "failed" | "manual_wait" | "completed";
  priority: number;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  notBefore: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UploadFailureRecoveryCursor {
  updatedAt: number;
  userId: string;
  mediaId: number;
  bvid: string;
}

export interface UploadFailureRecoveryPage {
  items: Array<{ video: VideoArchiveEntry; relation: FavoriteRelation }>;
  nextCursor: UploadFailureRecoveryCursor | null;
}

export interface VerifiedLocalCleanupCursor {
  updatedAt: number;
  bvid: string;
}

export interface VerifiedLocalCleanupPage {
  items: VideoArchiveEntry[];
  nextCursor: VerifiedLocalCleanupCursor | null;
}

export interface PermanentFailureRelationRecord {
  userId: string;
  failure: FailedEntry;
  relation: FavoriteRelation;
}

const SCHEMA_SQL = `
${UP_SUBSCRIPTION_SCHEMA}
${FAILURE_EVENTS_SCHEMA}
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS videos (
  bvid TEXT PRIMARY KEY,
  backup_status TEXT NOT NULL,
  bili_status TEXT NOT NULL,
  local_dir TEXT,
  access_restriction_type TEXT,
  access_last_checked_at INTEGER,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_status ON videos(backup_status);
CREATE INDEX IF NOT EXISTS idx_videos_bili_status ON videos(bili_status, bvid);
CREATE INDEX IF NOT EXISTS idx_videos_local_cleanup ON videos(backup_status, local_dir, updated_at, bvid);

CREATE TABLE IF NOT EXISTS favorite_relations (
  user_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'favorite',
  bvid TEXT NOT NULL REFERENCES videos(bvid) ON DELETE CASCADE,
  backup_status TEXT NOT NULL,
  active_in_favorite INTEGER NOT NULL,
  folder_title TEXT NOT NULL DEFAULT '',
  fav_order INTEGER,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  favorite_unavailable INTEGER NOT NULL DEFAULT 0,
  self_visible INTEGER NOT NULL DEFAULT 0,
  last_remote_check_at INTEGER,
  next_remote_check_at INTEGER,
  account_detached_at INTEGER,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, media_id, bvid)
);
CREATE INDEX IF NOT EXISTS idx_relations_bvid ON favorite_relations(bvid);
CREATE INDEX IF NOT EXISTS idx_relations_status ON favorite_relations(backup_status);

CREATE VIEW IF NOT EXISTS video_backup_summary AS
SELECT v.bvid,
  COALESCE((
    SELECT r.backup_status FROM favorite_relations r
    WHERE r.bvid=v.bvid
    ORDER BY CASE r.backup_status
      WHEN 'uploading' THEN 1 WHEN 'upload_failed' THEN 2 WHEN 'downloading' THEN 3
      WHEN 'downloaded' THEN 4 WHEN 'queued' THEN 5 WHEN 'missing' THEN 6
      WHEN 'failed' THEN 7 WHEN 'charging_restricted' THEN 8 WHEN 'discovered' THEN 9 WHEN 'lost' THEN 10
      WHEN 'uploaded' THEN 11 WHEN 'partial_verified' THEN 12 WHEN 'verified' THEN 13
      ELSE 99 END
    LIMIT 1
  ), v.backup_status) AS backup_status
FROM videos v;

CREATE TABLE IF NOT EXISTS download_sessions (
  bvid TEXT PRIMARY KEY REFERENCES videos(bvid) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  local_dir TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  completed_pages INTEGER NOT NULL,
  total_pages INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bvid TEXT NOT NULL REFERENCES videos(bvid) ON DELETE CASCADE,
  user_id TEXT NOT NULL DEFAULT '',
  media_id INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'main',
  local_relative_path TEXT,
  name TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  expected_size INTEGER,
  status TEXT NOT NULL DEFAULT 'verified',
  quality_json TEXT,
  actual_width INTEGER,
  actual_height INTEGER,
  actual_fps REAL,
  actual_duration REAL,
  actual_codec TEXT,
  actual_metadata_source TEXT,
  actual_metadata_at INTEGER,
  put_completed_at INTEGER,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  next_verify_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, media_id, bvid, remote_path)
);
CREATE INDEX IF NOT EXISTS idx_remote_files_verify ON remote_files(status, next_verify_at);
CREATE INDEX IF NOT EXISTS idx_remote_files_path
  ON remote_files(remote_path, user_id, media_id, bvid, status);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  bvid TEXT,
  user_id TEXT,
  media_id INTEGER,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  not_before INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(status, not_before, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_lease ON jobs(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_jobs_bvid_status ON jobs(bvid, status);

CREATE TABLE IF NOT EXISTS transfer_sessions (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'upload',
  bvid TEXT NOT NULL,
  user_id TEXT,
  media_id INTEGER,
  local_dir TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  staging_path TEXT NOT NULL,
  phase TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  history_only INTEGER NOT NULL DEFAULT 0,
  history_snapshot_at TEXT,
  allow_reupload INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_transfer_sessions_status
  ON transfer_sessions(phase, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfer_sessions_target
  ON transfer_sessions(user_id, media_id, bvid, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfer_sessions_bvid_phase
  ON transfer_sessions(bvid, phase);

CREATE TABLE IF NOT EXISTS transfer_session_files (
  session_id TEXT NOT NULL REFERENCES transfer_sessions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1,
  relative_path TEXT NOT NULL,
  name TEXT NOT NULL,
  staging_path TEXT NOT NULL,
  final_path TEXT NOT NULL,
  expected_size INTEGER NOT NULL,
  status TEXT NOT NULL,
  put_accepted_at INTEGER,
  stage_verified_at INTEGER,
  moved_at INTEGER,
  verified_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, generation, relative_path)
);
CREATE INDEX IF NOT EXISTS idx_transfer_session_files_due
  ON transfer_session_files(status, next_check_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_transfer_session_files_path
  ON transfer_session_files(session_id, staging_path, final_path);

CREATE TABLE IF NOT EXISTS folder_scans (
  user_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, media_id)
);

CREATE TABLE IF NOT EXISTS failures (
  user_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  bvid TEXT NOT NULL,
  failed_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  permanent INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY(user_id, media_id, bvid)
);
CREATE INDEX IF NOT EXISTS idx_failures_folder_time ON failures(user_id, media_id, failed_at DESC);

CREATE TABLE IF NOT EXISTS cooldowns (
  kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  until_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(kind, scope_id)
);

CREATE TABLE IF NOT EXISTS quality_upgrades (
  user_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  bvid TEXT NOT NULL REFERENCES videos(bvid) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, media_id, bvid)
);

CREATE TABLE IF NOT EXISTS path_migrations (
  id TEXT PRIMARY KEY,
  source_root TEXT NOT NULL,
  destination_root TEXT NOT NULL,
  alist_identity_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  source_manifest_hash TEXT,
  entry_count INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  directory_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  reusable_count INTEGER NOT NULL DEFAULT 0,
  copied_count INTEGER NOT NULL DEFAULT 0,
  verified_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  extra_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  switched_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_path_migrations_active
  ON path_migrations((1))
  WHERE status IN ('scanning','ready','copying','verifying','paused','switching','cleanup_pending','cleanup_running');

CREATE TABLE IF NOT EXISTS path_migration_items (
  migration_id TEXT NOT NULL REFERENCES path_migrations(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL,
  item_type TEXT NOT NULL,
  expected_size INTEGER,
  source_path TEXT NOT NULL,
  destination_path TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  verification_started_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(migration_id, relative_path)
);
CREATE INDEX IF NOT EXISTS idx_path_migration_items_status
  ON path_migration_items(migration_id, status, next_attempt_at, relative_path);
CREATE INDEX IF NOT EXISTS idx_path_migration_items_path
  ON path_migration_items(migration_id, relative_path);

CREATE TABLE IF NOT EXISTS archive_accounts (
  user_id TEXT PRIMARY KEY,
  uid INTEGER,
  name TEXT NOT NULL,
  avatar TEXT,
  removed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archive_accounts_removed
  ON archive_accounts(removed_at, user_id);

CREATE TABLE IF NOT EXISTS archive_deletions (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  user_id TEXT NOT NULL,
  media_id INTEGER,
  bvid TEXT,
  status TEXT NOT NULL,
  alist_identity_hash TEXT NOT NULL,
  archive_root TEXT NOT NULL,
  relation_count INTEGER NOT NULL DEFAULT 0,
  source_count INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  shared_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  retained_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_archive_deletions_target
  ON archive_deletions(user_id, media_id, bvid, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_deletions_active
  ON archive_deletions((1))
  WHERE status IN ('preparing','config_removing','pending','running','retry_wait');

CREATE TABLE IF NOT EXISTS archive_deletion_items (
  deletion_id TEXT NOT NULL REFERENCES archive_deletions(id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  expected_size INTEGER,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(deletion_id, remote_path)
);
CREATE INDEX IF NOT EXISTS idx_archive_deletion_items_status
  ON archive_deletion_items(deletion_id, status, next_attempt_at, remote_path);

CREATE TABLE IF NOT EXISTS archive_deleted_sources (
  user_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  bvid TEXT NOT NULL REFERENCES videos(bvid) ON DELETE CASCADE,
  deletion_id TEXT NOT NULL REFERENCES archive_deletions(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  deleted_at INTEGER,
  restored_at INTEGER,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  retained_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(deletion_id, user_id, media_id, bvid)
);
CREATE INDEX IF NOT EXISTS idx_archive_deleted_sources_time
  ON archive_deleted_sources(deleted_at DESC, bvid);
CREATE INDEX IF NOT EXISTS idx_archive_deleted_sources_lookup
  ON archive_deleted_sources(user_id, media_id, bvid, status, deleted_at DESC);

CREATE TABLE IF NOT EXISTS archive_library_projection (
  scope_type TEXT NOT NULL CHECK(scope_type IN ('global','account')),
  scope_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK(visibility IN ('normal','deleted')),
  bvid TEXT NOT NULL REFERENCES videos(bvid) ON DELETE CASCADE,
  recent_key INTEGER NOT NULL,
  title_key TEXT NOT NULL,
  upper_key TEXT NOT NULL,
  status_group TEXT NOT NULL CHECK(status_group IN ('playable','pending','issue')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope_type, scope_id, visibility, bvid)
);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_recent
  ON archive_library_projection(scope_type, scope_id, visibility, recent_key DESC, bvid ASC);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_title_asc
  ON archive_library_projection(scope_type, scope_id, visibility, title_key ASC, bvid ASC);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_title_desc
  ON archive_library_projection(scope_type, scope_id, visibility, title_key DESC, bvid ASC);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_status_recent
  ON archive_library_projection(scope_type, scope_id, visibility, status_group, recent_key DESC, bvid ASC);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_status_title_asc
  ON archive_library_projection(scope_type, scope_id, visibility, status_group, title_key ASC, bvid ASC);
CREATE INDEX IF NOT EXISTS idx_archive_library_projection_status_title_desc
  ON archive_library_projection(scope_type, scope_id, visibility, status_group, title_key DESC, bvid ASC);
`;

function parsePersistedJson(value: unknown, context: string, optional = false): unknown {
  if (value == null) {
    if (optional) return undefined;
    throw new Error(`Missing persisted ${context} payload in state database`);
  }
  if (typeof value !== 'string') throw new Error(`Invalid persisted JSON in state database (${context})`);
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error(`Invalid persisted JSON in state database (${context}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parsePersistedRecord(value: unknown, context: string, optional = false): Record<string, unknown> | undefined {
  const parsed = parsePersistedJson(value, context, optional);
  if (parsed === undefined) return undefined;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid persisted ${context} payload in state database: expected an object`);
  }
  return parsed as Record<string, unknown>;
}

interface VideoSqlRow {
  payload_json: string;
  aggregate_status?: VideoArchiveEntry['backupStatus'] | null;
}

interface PathMigrationSqlRow {
  id: string;
  source_root: string;
  destination_root: string;
  alist_identity_hash: string;
  status: string;
  source_manifest_hash: string | null;
  entry_count: number;
  file_count: number;
  directory_count: number;
  total_bytes: number;
  reusable_count: number;
  copied_count: number;
  verified_count: number;
  conflict_count: number;
  extra_count: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  switched_at: number | null;
}

interface PathMigrationItemSqlRow {
  migration_id: string;
  relative_path: string;
  item_type: string;
  expected_size: number | null;
  source_path: string;
  destination_path: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  verification_started_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface TableInfoSqlRow { name: string; }
interface CountSqlRow { count: number; }
interface StatusCountSqlRow { status: string; count: number; bytes: number; }
interface PathHashSqlRow { relative_path: string; item_type: string; expected_size: number; }
interface JobRewriteSqlRow { id: string; kind: string; dedupe_key: string; payload_json: string; bvid: string | null; user_id: string | null; media_id: number | null; }
interface JobPayloadSqlRow { bvid: string; payload_json: string; }
interface ExistsSqlRow { present?: number; blocked?: number; active?: number; }
interface ChargingSummarySqlRow { count: number; last_checked_at: number | null; }
interface LoadStateVideoSqlRow { bvid: string; payload_json: string; aggregate_status: VideoArchiveEntry['backupStatus'] | null; }
interface FolderPageSqlRow { relation_json: string; video_json: string; }
interface FolderSummarySqlRow { total: number; active_total: number; historical_total: number; uploaded: number; pending: number; pending_unavailable: number; uploaded_unavailable: number; total_filtered: number; }
interface UnavailableKeySqlRow { bvid: string; media_id: number; last_seen_at: number; }
interface UnavailableHydratedSqlRow { relation_json: string; video_json: string; processed: number; failed: number; }
interface ExplainPlanSqlRow { id: number; parent: number; notused: number; detail: string; }
interface TransferSessionStampSqlRow { id: string; generation: number; phase: string; }
interface LocalDirectorySqlRow { local_dir: string | null; }
interface JobPayloadDirectorySqlRow { payload_json: string; }
interface UnavailableVideoPayloadSqlRow { bvid: string; payload_json: string; }

function parseVideoRow(row: VideoSqlRow): VideoArchiveEntry {
  const video = decodeVideoPayload(parsePersistedJson(row.payload_json, 'video'), 'video');
  if (typeof row.aggregate_status === "string" && row.aggregate_status) video.backupStatus = row.aggregate_status as VideoArchiveEntry["backupStatus"];
  return video;
}

function parseVideoRepositoryRow(row: VideoRow): VideoArchiveEntry {
  return parseVideoRow(row);
}


function pathMigrationFromRow(row: PathMigrationSqlRow): PathMigrationRecord {
  return {
    id: String(row.id),
    sourceRoot: String(row.source_root),
    destinationRoot: String(row.destination_root),
    alistIdentityHash: String(row.alist_identity_hash),
    status: String(row.status) as PathMigrationStatus,
    sourceManifestHash: row.source_manifest_hash == null ? undefined : String(row.source_manifest_hash),
    entryCount: Number(row.entry_count || 0),
    fileCount: Number(row.file_count || 0),
    directoryCount: Number(row.directory_count || 0),
    totalBytes: Number(row.total_bytes || 0),
    reusableCount: Number(row.reusable_count || 0),
    copiedCount: Number(row.copied_count || 0),
    verifiedCount: Number(row.verified_count || 0),
    conflictCount: Number(row.conflict_count || 0),
    extraCount: Number(row.extra_count || 0),
    lastError: row.last_error == null ? undefined : String(row.last_error),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    switchedAt: row.switched_at == null ? undefined : Number(row.switched_at),
  };
}

function pathMigrationItemFromRow(row: PathMigrationItemSqlRow): PathMigrationItemRecord {
  return {
    migrationId: String(row.migration_id),
    relativePath: String(row.relative_path),
    itemType: String(row.item_type) === "directory" ? "directory" : "file",
    expectedSize: row.expected_size == null ? undefined : Number(row.expected_size),
    sourcePath: String(row.source_path),
    destinationPath: String(row.destination_path),
    status: String(row.status) as PathMigrationItemStatus,
    attempts: Number(row.attempts || 0),
    nextAttemptAt: Number(row.next_attempt_at || 0),
    verificationStartedAt: Number(row.verification_started_at || 0),
    lastError: row.last_error == null ? undefined : String(row.last_error),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

export type PathMigrationStatus =
  | "scanning" | "ready" | "copying" | "verifying" | "paused"
  | "switching" | "cleanup_pending" | "cleanup_running" | "completed" | "cancelled" | "failed";
export type PathMigrationItemStatus =
  | "pending" | "reusable" | "copying" | "awaiting_verification"
  | "verified" | "conflict" | "failed";

export interface PathMigrationRecord {
  id: string;
  sourceRoot: string;
  destinationRoot: string;
  alistIdentityHash: string;
  status: PathMigrationStatus;
  sourceManifestHash?: string;
  entryCount: number;
  fileCount: number;
  directoryCount: number;
  totalBytes: number;
  reusableCount: number;
  copiedCount: number;
  verifiedCount: number;
  conflictCount: number;
  extraCount: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  switchedAt?: number;
}

export interface PathMigrationItemRecord {
  migrationId: string;
  relativePath: string;
  itemType: "file" | "directory";
  expectedSize?: number;
  sourcePath: string;
  destinationPath: string;
  status: PathMigrationItemStatus;
  attempts: number;
  nextAttemptAt: number;
  verificationStartedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export type UnavailablePageFilter = "all" | "missing" | "uploaded";

export interface UnavailablePageCursor {
  lastSeenAt: number;
  bvid: string;
  mediaId: number;
}

export interface BrowserMediaMetadataInput {
  fingerprint: string;
  width: number;
  height: number;
  duration?: number;
}

export interface BrowserMediaMetadataUpdateResult {
  status: "updated" | "unchanged" | "ffprobe_preserved";
  bvid: string;
  mediaMetadata?: RemoteFileMediaMetadata;
}



function hashFileSync(filePath: string) {
  const hash = crypto.createHash("sha256");
  const handle = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let read = 0;
    do {
      read = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (read > 0) hash.update(buffer.subarray(0, read));
    } while (read > 0);
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest("hex");
}

function createSchemaUpgradeBackup(db: Database.Database, filePath: string, currentVersion: number) {
  if (filePath === ":memory:" || currentVersion <= 0 || currentVersion >= DATABASE_SCHEMA_VERSION) return null;
  const backupDir = path.join(path.dirname(filePath), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").replace(/Z$/, "Z");
  const baseName = `bfb-before-schema-${DATABASE_SCHEMA_VERSION}-v${currentVersion}-${stamp}-${crypto.randomUUID().slice(0, 8)}.sqlite`;
  const backupPath = path.join(backupDir, baseName);
  const checksumPath = `${backupPath}.sha256`;
  const checksumTempPath = `${checksumPath}.tmp`;
  try {
    db.prepare("VACUUM INTO ?").run(backupPath);
    const backup = new Database(backupPath, { readonly: true });
    try {
      const integrity = backup.pragma("integrity_check", { simple: true });
      const foreignKeys = backup.pragma("foreign_key_check") as unknown[];
      const version = Number(backup.pragma("user_version", { simple: true }) || 0);
      if (integrity !== "ok" || foreignKeys.length > 0 || version !== currentVersion) {
        throw new Error(`SQLite schema backup verification failed: integrity=${integrity}; foreignKeys=${foreignKeys.length}; version=${version}`);
      }
    } finally {
      backup.close();
    }
    const sha256 = hashFileSync(backupPath);
    fs.writeFileSync(checksumTempPath, `${sha256}  ${baseName}\n`, "utf8");
    fs.renameSync(checksumTempPath, checksumPath);
    return { backupPath, sha256 };
  } catch (error) {
    fs.rmSync(backupPath, { force: true });
    fs.rmSync(checksumPath, { force: true });
    fs.rmSync(checksumTempPath, { force: true });
    throw error;
  }
}

function relationParts(key: string, relation: FavoriteRelation) {
  return {
    userId: String(relation.userId || key.split(":")[0] || ""),
    mediaId: Number(relation.mediaId || key.split(":")[1] || 0),
    bvid: String(relation.bvid || key.split(":").slice(2).join(":") || ""),
  };
}

const ARCHIVE_PROJECTION_CHUNK_SIZE = 400;

function refreshArchiveLibraryProjectionUnsafe(db: Database.Database, bvids?: string[]) {
  const targets = bvids ? [...new Set(bvids.map((value) => String(value || "").trim()).filter(Boolean))] : null;
  if (targets && targets.length === 0) return;
  const placeholders = targets ? targets.map(() => "?").join(",") : "";
  const targetSql = targets ? ` AND r.bvid IN (${placeholders})` : "";
  const projectionTargetSql = targets ? ` AND bvid IN (${placeholders})` : "";
  if (targets) {
    db.prepare(`DELETE FROM archive_library_projection WHERE bvid IN (${placeholders})`).run(...targets);
  } else {
    db.exec("DELETE FROM archive_library_projection");
  }
  const now = Date.now();
  db.prepare(`
    WITH source_rows AS (
      SELECT r.user_id, r.bvid,
        CASE WHEN EXISTS(
          SELECT 1 FROM archive_deleted_sources ads
          WHERE ads.user_id=r.user_id AND ads.media_id=r.media_id AND ads.bvid=r.bvid
             AND ads.status='completed'
        ) THEN 'deleted' ELSE 'normal' END AS visibility,
        r.last_seen_at AS recent_key,
        lower(trim(COALESCE(
          NULLIF(json_extract(v.payload_json, '$.originalMeta.title'), ''),
          NULLIF(json_extract(v.payload_json, '$.title'), ''),
          r.bvid
        ))) AS title_key,
        lower(trim(COALESCE(
          NULLIF(json_extract(v.payload_json, '$.originalMeta.upperName'), ''),
          NULLIF(json_extract(v.payload_json, '$.upperName'), ''),
          ''
        ))) AS upper_key,
        CASE WHEN r.backup_status IN ('verified','partial_verified') AND EXISTS(
          SELECT 1 FROM remote_files rf
          WHERE rf.user_id=r.user_id AND rf.media_id=r.media_id AND rf.bvid=r.bvid
            AND rf.status='verified'
            AND (lower(rf.name) LIKE '%.mp4' OR lower(rf.name) LIKE '%.m4v' OR lower(rf.name) LIKE '%.webm')
        ) THEN 1 ELSE 0 END AS playable,
        CASE WHEN r.backup_status IN ('discovered','queued','downloading','downloaded','uploading','uploaded')
          THEN 1 ELSE 0 END AS pending
      FROM favorite_relations r
      JOIN videos v ON v.bvid=r.bvid
      WHERE 1=1${targetSql}
    )
    INSERT INTO archive_library_projection(
      scope_type, scope_id, visibility, bvid, recent_key, title_key, upper_key, status_group, updated_at
    )
    SELECT 'account', user_id, visibility, bvid, MAX(recent_key), MIN(title_key), MIN(upper_key),
      CASE WHEN MAX(playable)=1 THEN 'playable'
        WHEN MAX(pending)=1 THEN 'pending'
        ELSE 'issue' END,
      ?
    FROM source_rows
    GROUP BY user_id, visibility, bvid
  `).run(...(targets || []), now);
  db.prepare(`
    INSERT INTO archive_library_projection(
      scope_type, scope_id, visibility, bvid, recent_key, title_key, upper_key, status_group, updated_at
    )
    SELECT 'global', '', visibility, bvid, MAX(recent_key), MIN(title_key), MIN(upper_key),
      CASE WHEN MAX(status_group='playable')=1 THEN 'playable'
        WHEN MAX(status_group='pending')=1 THEN 'pending'
        ELSE 'issue' END,
      ?
    FROM archive_library_projection
    WHERE scope_type='account'${projectionTargetSql}
    GROUP BY visibility, bvid
  `).run(now, ...(targets || []));
}

export class StateDatabase {
  readonly upSubscriptions = new SqliteUpSubscriptionRepository(() => this.db);
  private readonly recoveryRepository = new SqliteRecoveryRepository(() => this.db);
  private readonly cleanupPlans = new SqliteCleanupPlanRepository(() => this.db);
  private readonly archives = new SqliteArchiveRepository(() => this.db, json => {
    return decodeFavoriteRelation(parsePersistedJson(json, 'favorite relation'), 'favorite relation');
  });
  private readonly videos = new SqliteVideoRepository(() => this.db, parseVideoRepositoryRow);
  private readonly remoteFiles = new SqliteRemoteFileRepository(() => this.db);
  readonly db: Database.Database;
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (filePath !== ":memory:") fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    let schemaMigrationFrom: number | null = null;
    let schemaMigrationStartedAt = 0;
    try {
      this.db.pragma("foreign_keys = ON");
      this.db.pragma("busy_timeout = 5000");
      this.db.pragma("synchronous = FULL");
      if (filePath !== ":memory:") this.db.pragma("journal_mode = WAL");
      const currentVersion = Number(this.db.pragma("user_version", { simple: true }) || 0);
      if (currentVersion > DATABASE_SCHEMA_VERSION) {
        throw new Error(`SQLite schema ${currentVersion} is newer than supported schema ${DATABASE_SCHEMA_VERSION}`);
      }
      if (currentVersion > 0 && currentVersion < DATABASE_SCHEMA_VERSION) {
        schemaMigrationFrom = currentVersion;
        schemaMigrationStartedAt = Date.now();
        console.log(
          `[Database] Starting SQLite schema migration ${currentVersion} -> ${DATABASE_SCHEMA_VERSION}; `
          + "creating and verifying a backup before changes.",
        );
      }
      createSchemaUpgradeBackup(this.db, this.filePath, currentVersion);
      this.db.transaction(() => {
        if (currentVersion < 2) {
          this.db.exec("DROP VIEW IF EXISTS video_backup_summary");
        }
        this.db.exec(SCHEMA_SQL);
        const pathMigrationItemColumns = new Set((this.db.pragma("table_info(path_migration_items)") as TableInfoSqlRow[]).map((row) => row.name));
        if (!pathMigrationItemColumns.has("verification_started_at")) {
          this.db.exec("ALTER TABLE path_migration_items ADD COLUMN verification_started_at INTEGER NOT NULL DEFAULT 0");
        }
        if (currentVersion > 0 && currentVersion < 3) {
          const columns = new Set((this.db.pragma("table_info(favorite_relations)") as TableInfoSqlRow[]).map((row) => row.name));
          const additions = [
            ["folder_title", "TEXT NOT NULL DEFAULT ''"],
            ["fav_order", "INTEGER"],
            ["last_seen_at", "INTEGER NOT NULL DEFAULT 0"],
            ["favorite_unavailable", "INTEGER NOT NULL DEFAULT 0"],
            ["self_visible", "INTEGER NOT NULL DEFAULT 0"],
            ["next_remote_check_at", "INTEGER"],
            ["account_detached_at", "INTEGER"],
          ] as const;
          for (const [name, definition] of additions) {
            if (!columns.has(name)) this.db.exec(`ALTER TABLE favorite_relations ADD COLUMN ${name} ${definition}`);
          }
          const rows = this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM favorite_relations").all();
          const update = this.db.prepare(`
            UPDATE favorite_relations SET folder_title=?, fav_order=?, last_seen_at=?, favorite_unavailable=?,
              self_visible=?, next_remote_check_at=?, account_detached_at=?
            WHERE user_id=? AND media_id=? AND bvid=?
          `);
          for (const row of rows) {
            const relation = decodeFavoriteRelation(parsePersistedJson(row.payload_json, 'favorite relation'), 'favorite relation');
            update.run(
              relation.folderTitle || "",
              Number.isInteger(relation.favOrder) ? relation.favOrder : null,
              isoToMs(relation.lastSeenAt, 0),
              relation.favoriteUnavailable ? 1 : 0,
              relation.selfVisible ? 1 : 0,
              optionalIsoToMs(relation.nextRemoteCheckAt),
              relation.accountDetachedAt ? isoToMs(relation.accountDetachedAt, 0) : null,
              row.user_id, row.media_id, row.bvid
            );
          }
        }
        if (currentVersion > 0 && currentVersion < 4) {
          const videoColumns = new Set((this.db.pragma("table_info(videos)") as TableInfoSqlRow[]).map((row) => row.name));
          if (!videoColumns.has("access_restriction_type")) this.db.exec("ALTER TABLE videos ADD COLUMN access_restriction_type TEXT");
          if (!videoColumns.has("access_last_checked_at")) this.db.exec("ALTER TABLE videos ADD COLUMN access_last_checked_at INTEGER");
          const relationColumns = new Set((this.db.pragma("table_info(favorite_relations)") as TableInfoSqlRow[]).map((row) => row.name));
          if (!relationColumns.has("last_remote_check_at")) this.db.exec("ALTER TABLE favorite_relations ADD COLUMN last_remote_check_at INTEGER");

          const updateVideo = this.db.prepare(`
            UPDATE videos SET access_restriction_type=?, access_last_checked_at=? WHERE bvid=?
          `);
          for (const row of this.db.prepare<unknown[], { "bvid": string; "payload_json": string }>("SELECT bvid, payload_json FROM videos").all()) {
            const video = decodeVideoPayload(parsePersistedJson(row.payload_json, 'video'), 'video');
            updateVideo.run(
              video.accessRestriction?.type || null,
              optionalIsoToMs(video.accessRestriction?.lastCheckedAt),
              row.bvid
            );
          }

          const updateRelation = this.db.prepare(`
            UPDATE favorite_relations SET last_remote_check_at=? WHERE user_id=? AND media_id=? AND bvid=?
          `);
          for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM favorite_relations").all()) {
            const relation = decodeFavoriteRelation(parsePersistedJson(row.payload_json, 'favorite relation'), 'favorite relation');
            updateRelation.run(optionalIsoToMs(relation.lastRemoteCheckAt), row.user_id, row.media_id, row.bvid);
          }
        }
        if (currentVersion > 0 && currentVersion < 6) {
          const remoteFileColumns = new Set((this.db.pragma("table_info(remote_files)") as TableInfoSqlRow[]).map((row) => row.name));
          const additions = [
            ["actual_width", "INTEGER"],
            ["actual_height", "INTEGER"],
            ["actual_fps", "REAL"],
            ["actual_duration", "REAL"],
            ["actual_codec", "TEXT"],
            ["actual_metadata_source", "TEXT"],
            ["actual_metadata_at", "INTEGER"],
          ] as const;
          for (const [name, definition] of additions) {
            if (!remoteFileColumns.has(name)) this.db.exec(`ALTER TABLE remote_files ADD COLUMN ${name} ${definition}`);
          }
        }
        if (currentVersion < 10) {
          const transferSessionColumns = new Set((this.db.pragma("table_info(transfer_sessions)") as TableInfoSqlRow[]).map((row) => row.name));
          if (!transferSessionColumns.has("generation")) {
            this.db.exec("ALTER TABLE transfer_sessions ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
          }

          const transferFileColumns = new Set((this.db.pragma("table_info(transfer_session_files)") as TableInfoSqlRow[]).map((row) => row.name));
          if (transferFileColumns.size > 0 && !transferFileColumns.has("generation")) {
            this.db.exec("DROP INDEX IF EXISTS idx_transfer_session_files_due");
            this.db.exec("DROP INDEX IF EXISTS idx_transfer_session_files_path");
            this.db.exec("ALTER TABLE transfer_session_files RENAME TO transfer_session_files_v9");
            this.db.exec(`
              CREATE TABLE transfer_session_files (
                session_id TEXT NOT NULL REFERENCES transfer_sessions(id) ON DELETE CASCADE,
                generation INTEGER NOT NULL DEFAULT 1,
                relative_path TEXT NOT NULL,
                name TEXT NOT NULL,
                staging_path TEXT NOT NULL,
                final_path TEXT NOT NULL,
                expected_size INTEGER NOT NULL,
                status TEXT NOT NULL,
                put_accepted_at INTEGER,
                stage_verified_at INTEGER,
                moved_at INTEGER,
                verified_at INTEGER,
                attempts INTEGER NOT NULL DEFAULT 0,
                next_check_at INTEGER,
                last_error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY(session_id, generation, relative_path)
              )
            `);
            this.db.exec(`
              INSERT INTO transfer_session_files(
                session_id, generation, relative_path, name, staging_path, final_path,
                expected_size, status, put_accepted_at, stage_verified_at, moved_at,
                verified_at, attempts, next_check_at, last_error, created_at, updated_at
              )
              SELECT session_id, 1, relative_path, name, staging_path, final_path,
                expected_size, status, put_accepted_at, stage_verified_at, moved_at,
                verified_at, attempts, next_check_at, last_error, created_at, updated_at
              FROM transfer_session_files_v9
            `);
            this.db.exec("DROP TABLE transfer_session_files_v9");
          }
        }
        if (currentVersion < 11) {
          const relationColumns = new Set((this.db.pragma("table_info(favorite_relations)") as TableInfoSqlRow[]).map((row) => row.name));
          if (!relationColumns.has("source_kind")) {
            this.db.exec("ALTER TABLE favorite_relations ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'favorite'");
          }
          this.db.exec(`
            UPDATE favorite_relations
            SET source_kind=CASE
              WHEN json_extract(payload_json, '$.sourceKind')='manual' THEN 'manual'
              ELSE 'favorite'
            END
            WHERE COALESCE(source_kind, '')=''
              OR source_kind NOT IN ('favorite','manual')
          `);
        }
        const remoteScheduleIndex = this.db.prepare<unknown[], { "sql": string }>("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_relations_remote_schedule'").get();
        if (remoteScheduleIndex && !/ON favorite_relations\s*\(backup_status,/i.test(String(remoteScheduleIndex.sql || ""))) {
          this.db.exec("DROP INDEX idx_relations_remote_schedule");
        }
        this.db.exec("DROP INDEX IF EXISTS idx_relations_user_unavailable");
        this.db.exec("DROP INDEX IF EXISTS idx_path_migrations_active");
        this.db.exec("DROP INDEX IF EXISTS idx_archive_deletions_active");
        this.db.exec(`
          CREATE UNIQUE INDEX idx_path_migrations_active
            ON path_migrations((1))
            WHERE status IN ('scanning','ready','copying','verifying','paused','switching','cleanup_pending','cleanup_running');
          CREATE INDEX IF NOT EXISTS idx_relations_folder_status ON favorite_relations(user_id, media_id, backup_status, last_seen_at DESC);
          CREATE INDEX IF NOT EXISTS idx_relations_folder_page ON favorite_relations(user_id, media_id, active_in_favorite, fav_order, last_seen_at DESC);
          CREATE INDEX IF NOT EXISTS idx_relations_library_folder
            ON favorite_relations(user_id, media_id, active_in_favorite DESC, fav_order, last_seen_at DESC, bvid);
          CREATE INDEX IF NOT EXISTS idx_relations_library_recent
            ON favorite_relations(user_id, last_seen_at DESC, bvid, media_id);
          CREATE INDEX IF NOT EXISTS idx_relations_remote_due ON favorite_relations(backup_status, next_remote_check_at);
          CREATE INDEX IF NOT EXISTS idx_relations_user_unavailable_page
            ON favorite_relations(user_id, self_visible, last_seen_at DESC, bvid, media_id);
          CREATE INDEX IF NOT EXISTS idx_relations_user_unavailable_latest
            ON favorite_relations(user_id, bvid, self_visible, last_seen_at DESC, media_id DESC);
          CREATE INDEX IF NOT EXISTS idx_videos_access_restriction ON videos(access_restriction_type, access_last_checked_at DESC, bvid);
          CREATE INDEX IF NOT EXISTS idx_relations_remote_schedule
            ON favorite_relations(backup_status, COALESCE(next_remote_check_at, last_remote_check_at, 0), bvid);
          CREATE INDEX IF NOT EXISTS idx_relations_source ON favorite_relations(source_kind, user_id, media_id, last_seen_at DESC, bvid);
          CREATE UNIQUE INDEX idx_archive_deletions_active
            ON archive_deletions((1))
            WHERE status IN ('preparing','config_removing','pending','running','retry_wait');
        `);
        if (currentVersion < 8) refreshArchiveLibraryProjectionUnsafe(this.db);
        this.db.exec("DROP INDEX IF EXISTS idx_transfer_sessions_status");
        this.db.exec("DROP INDEX IF EXISTS idx_transfer_sessions_target");
        this.db.exec("DROP INDEX IF EXISTS idx_transfer_session_files_due");
        this.db.exec("DROP INDEX IF EXISTS idx_transfer_session_files_path");
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_transfer_sessions_status
            ON transfer_sessions(phase, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_transfer_sessions_target
            ON transfer_sessions(user_id, media_id, bvid, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_transfer_session_files_due
            ON transfer_session_files(status, next_check_at, updated_at, session_id, generation);
          CREATE INDEX IF NOT EXISTS idx_transfer_session_files_path
            ON transfer_session_files(session_id, generation, staging_path, final_path);
        `);
        this.db.pragma(`user_version = ${DATABASE_SCHEMA_VERSION}`);
        this.db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('database_schema', ?)").run(String(DATABASE_SCHEMA_VERSION));
      })();
      trackFailures(this.db);
      if (schemaMigrationFrom !== null) {
        console.log(
          `[Database] Completed SQLite schema migration ${schemaMigrationFrom} -> ${DATABASE_SCHEMA_VERSION} `
          + `in ${Math.max(0, Date.now() - schemaMigrationStartedAt)} ms.`,
        );
      }
    } catch (error) {
      try {
        if (this.db.open) {
          if (this.filePath !== ":memory:") {
            try { this.db.pragma("wal_checkpoint(TRUNCATE)"); }
            catch (cleanupError) { console.warn(`[Database] failed migration checkpoint: ${safeErrorSummary(cleanupError)}`); }
          }
          this.db.close();
        }
      } catch (cleanupError) { console.warn(`[Database] failed migration close: ${safeErrorSummary(cleanupError)}`); }
      if (schemaMigrationFrom !== null) {
        console.error(
          `[Database] SQLite schema migration ${schemaMigrationFrom} -> ${DATABASE_SCHEMA_VERSION} failed `
          + `after ${Math.max(0, Date.now() - schemaMigrationStartedAt)} ms; no database changes were committed.`,
        );
      }
      throw error;
    }
  }

  close() {
    if (!this.db.open) return;
    if (this.filePath !== ":memory:") this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  getLocalCleanupPlans(bvid: string, localDir?: string) {
    return this.cleanupPlans.list(bvid, localDir);
  }

  recordLocalCleanupPlan(bvid: string, plan: LocalCleanupPlan, jobId: string, now = Date.now()) {
    return this.cleanupPlans.record(bvid, plan, jobId, now);
  }

  reconcileLocalCleanupPlans(bvid: string, localDir: string, remainingRelativePaths: Iterable<string>, removedDirectory = false, now = Date.now()) {
    return this.cleanupPlans.reconcile(bvid, localDir, remainingRelativePaths, removedDirectory, now);
  }

  integrityCheck() {
    const integrity = this.db.pragma("integrity_check", { simple: true });
    const foreignKeys = this.db.pragma("foreign_key_check") as unknown[];
    if (integrity !== "ok" || foreignKeys.length > 0) {
      throw new Error(`SQLite integrity check failed: ${integrity}; foreign key errors=${foreignKeys.length}`);
    }
  }

  isEmpty() {
    return Number((this.db.prepare<unknown[], { "count": number }>("SELECT COUNT(*) AS count FROM videos").get())?.count || 0) === 0;
  }

  countCoreRecords() {
    const row = this.db.prepare<[], { videos: number; relations: number }>(
      'SELECT (SELECT COUNT(*) FROM videos) AS videos, (SELECT COUNT(*) FROM favorite_relations) AS relations'
    ).get();
    return { videos: Number(row?.videos || 0), relations: Number(row?.relations || 0) };
  }

  getMigrationPendingUploadCount() {
    const row = this.db.prepare<[], { count: number }>(
      "SELECT COUNT(DISTINCT bvid) AS count FROM favorite_relations WHERE backup_status IN ('downloaded','uploading','upload_failed')"
    ).get();
    return Number(row?.count || 0);
  }

  getMeta(key: string) {
    const row = this.db.prepare<unknown[], { "value": string }>("SELECT value FROM schema_meta WHERE key=?").get(key);
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string) {
    this.db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES(?,?)").run(key, value);
  }

  deleteMeta(key: string) {
    this.db.prepare("DELETE FROM schema_meta WHERE key=?").run(key);
  }

  rebuildArchiveLibraryProjection() {
    return this.db.transaction(() => refreshArchiveLibraryProjectionUnsafe(this.db))();
  }

  refreshArchiveLibraryProjection(bvids: Iterable<string>) {
    const unique = [...new Set([...bvids].map((value) => String(value || "").trim()).filter(Boolean))];
    if (unique.length === 0) return 0;
    return this.db.transaction(() => {
      for (let index = 0; index < unique.length; index += ARCHIVE_PROJECTION_CHUNK_SIZE) {
        refreshArchiveLibraryProjectionUnsafe(this.db, unique.slice(index, index + ARCHIVE_PROJECTION_CHUNK_SIZE));
      }
      return unique.length;
    })();
  }

  hasRemoteArchivePathData() {
    const row = this.db.prepare(`
      SELECT EXISTS(SELECT 1 FROM remote_files LIMIT 1)
        OR EXISTS(SELECT 1 FROM quality_upgrades LIMIT 1)
        OR EXISTS(SELECT 1 FROM jobs WHERE kind IN ('upload','history_upload','verify_upload','quality_upload','quality_replace','quality_cleanup'))
        OR EXISTS(SELECT 1 FROM videos WHERE json_type(payload_json, '$.remotePath') IS NOT NULL)
        OR EXISTS(SELECT 1 FROM favorite_relations WHERE json_type(payload_json, '$.remotePath') IS NOT NULL)
        AS present
    `).get() as ExistsSqlRow | undefined;
    return Boolean(row?.present);
  }

  hasActiveArchiveDeletion() {
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deletions
        WHERE status IN ('preparing','config_removing','pending','running','retry_wait')
      ) AS present
    `).get() as ExistsSqlRow | undefined;
    return Boolean(row?.present);
  }

  hasUnfinishedArchiveDeletion() {
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deletions
        WHERE status IN ('preparing','config_removing','pending','running','retry_wait','failed')
      ) AS present
    `).get() as ExistsSqlRow | undefined;
    return Boolean(row?.present);
  }

  hasUnfinishedArchiveAccountDeletion(userId: string) {
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deletions
        WHERE scope='account' AND user_id=?
          AND status IN ('preparing','config_removing','pending','running','retry_wait','failed')
      ) AS present
    `).get(userId) as ExistsSqlRow | undefined;
    return Boolean(row?.present);
  }

  isArchiveAccount(userId: string) {
    const row = this.db.prepare<unknown[], { "removed_at": number | null }>("SELECT removed_at FROM archive_accounts WHERE user_id=?").get(userId);
    return Number(row?.removed_at || 0) > 0;
  }

  isArchiveSourceDeletionBlocked(userId: string, mediaId: number, bvid: string) {
    if (this.upSubscriptions.isBlocked(userId, mediaId, bvid)) return true;
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deleted_sources
        WHERE user_id=? AND media_id=? AND bvid=?
          AND status IN ('preparing','config_removing','pending','running','retry_wait','failed','completed','stopped')
      ) AS blocked
    `).get(userId, mediaId, bvid) as ExistsSqlRow | undefined;
    return Boolean(row?.blocked);
  }

  isArchiveSourceDeletionActive(userId: string, mediaId: number, bvid: string) {
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deleted_sources
        WHERE user_id=? AND media_id=? AND bvid=?
          AND status IN ('preparing','config_removing','pending','running','retry_wait')
      ) AS active
    `).get(userId, mediaId, bvid) as ExistsSqlRow | undefined;
    return Boolean(row?.active);
  }

  isArchiveFolderDeletionActive(userId: string, mediaId: number) {
    const row = this.db.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM archive_deleted_sources
        WHERE user_id=? AND media_id=?
          AND status IN ('preparing','config_removing','pending','running','retry_wait')
      ) AS active
    `).get(userId, mediaId) as ExistsSqlRow | undefined;
    return Boolean(row?.active);
  }

  restoreCompletedArchiveSource(userId: string, mediaId: number, bvid: string, restoredAt = Date.now()) {
    const candidate = this.db.prepare(`
      SELECT 1 FROM archive_deleted_sources s
      JOIN archive_deletions d ON d.id=s.deletion_id
      WHERE (d.scope='source' OR (d.scope IN ('video','history') AND d.status IN ('completed','stopped'))) AND s.user_id=? AND s.media_id=? AND s.bvid=?
        AND s.status IN ('preparing','config_removing','pending','running','retry_wait','completed','failed','stopped')
      LIMIT 1
    `).get(userId, mediaId, bvid);
    if (!candidate) return 0;
    if(this.upSubscriptions.isBlocked(userId,mediaId,bvid)) return 0;
    return this.db.transaction(() => {
      const restored = this.db.prepare(`
        UPDATE archive_deleted_sources AS s
        SET status='restored', restored_at=?
        WHERE deletion_id IN (SELECT id FROM archive_deletions WHERE scope='source' OR (scope IN ('video','history') AND status IN ('completed','stopped')))
          AND user_id=? AND media_id=? AND bvid=?
          AND s.status IN ('preparing','config_removing','pending','running','retry_wait','completed','failed','stopped')
      `).run(restoredAt, userId, mediaId, bvid).changes;
      if (restored > 0) {
        this.db.prepare(`
          UPDATE archive_deletions
          SET status='superseded', last_error='归档来源已重新加入活动收藏，旧清理任务已结束', updated_at=?
          WHERE scope='source'
            AND status IN ('preparing','config_removing','pending','running','retry_wait','failed')
            AND id IN (
            SELECT s.deletion_id FROM archive_deleted_sources s
            JOIN archive_deletions d ON d.id=s.deletion_id
            WHERE d.scope='source' AND s.user_id=? AND s.media_id=? AND s.bvid=? AND s.status='restored'
          )
        `).run(restoredAt, userId, mediaId, bvid);
        refreshArchiveLibraryProjectionUnsafe(this.db, [bvid]);
      }
      return restored;
    })();
  }

  getActivePathMigration() {
    const row = this.db.prepare<unknown[], { "id": string; "source_root": string; "destination_root": string; "alist_identity_hash": string; "status": string; "source_manifest_hash": string | null; "entry_count": number; "file_count": number; "directory_count": number; "total_bytes": number; "reusable_count": number; "copied_count": number; "verified_count": number; "conflict_count": number; "extra_count": number; "last_error": string | null; "created_at": number; "updated_at": number; "switched_at": number | null }>(`
      SELECT * FROM path_migrations
      WHERE status IN ('scanning','ready','copying','verifying','paused','switching','cleanup_pending','cleanup_running')
      ORDER BY created_at DESC LIMIT 1
    `).get();
    return row ? pathMigrationFromRow(row) : undefined;
  }

  getPathMigration(id: string) {
    const row = this.db.prepare<unknown[], { "id": string; "source_root": string; "destination_root": string; "alist_identity_hash": string; "status": string; "source_manifest_hash": string | null; "entry_count": number; "file_count": number; "directory_count": number; "total_bytes": number; "reusable_count": number; "copied_count": number; "verified_count": number; "conflict_count": number; "extra_count": number; "last_error": string | null; "created_at": number; "updated_at": number; "switched_at": number | null }>("SELECT * FROM path_migrations WHERE id=?").get(id);
    return row ? pathMigrationFromRow(row) : undefined;
  }

  createPathMigration(input: Omit<PathMigrationRecord, "createdAt" | "updatedAt">) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO path_migrations(
        id, source_root, destination_root, alist_identity_hash, status, source_manifest_hash,
        entry_count, file_count, directory_count, total_bytes, reusable_count, copied_count,
        verified_count, conflict_count, extra_count, last_error, created_at, updated_at, switched_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      input.id, input.sourceRoot, input.destinationRoot, input.alistIdentityHash, input.status,
      input.sourceManifestHash || null, input.entryCount, input.fileCount, input.directoryCount,
      input.totalBytes, input.reusableCount, input.copiedCount, input.verifiedCount,
      input.conflictCount, input.extraCount, input.lastError || null, now, now, input.switchedAt || null
    );
    return this.getPathMigration(input.id)!;
  }

  updatePathMigration(id: string, patch: Partial<Omit<PathMigrationRecord, "id" | "createdAt" | "updatedAt">>) {
    const current = this.getPathMigration(id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.db.prepare(`
      UPDATE path_migrations SET source_root=?, destination_root=?, alist_identity_hash=?, status=?,
        source_manifest_hash=?, entry_count=?, file_count=?, directory_count=?, total_bytes=?,
        reusable_count=?, copied_count=?, verified_count=?, conflict_count=?, extra_count=?,
        last_error=?, updated_at=?, switched_at=? WHERE id=?
    `).run(
      next.sourceRoot, next.destinationRoot, next.alistIdentityHash, next.status,
      next.sourceManifestHash || null, next.entryCount, next.fileCount, next.directoryCount,
      next.totalBytes, next.reusableCount, next.copiedCount, next.verifiedCount,
      next.conflictCount, next.extraCount, next.lastError || null, Date.now(), next.switchedAt || null, id
    );
    return this.getPathMigration(id);
  }

  resetPathMigrationPreview(id: string) {
    const transaction = this.db.transaction(() => {
      const changed = this.db.prepare(`
        UPDATE path_migrations SET
          source_manifest_hash=NULL,
          entry_count=0,
          file_count=0,
          directory_count=0,
          total_bytes=0,
          reusable_count=0,
          copied_count=0,
          verified_count=0,
          conflict_count=0,
          extra_count=0,
          last_error=NULL,
          updated_at=?
        WHERE id=? AND status='scanning'
      `).run(Date.now(), id).changes;
      if (changed !== 1) return false;
      this.db.prepare("DELETE FROM path_migration_items WHERE migration_id=?").run(id);
      return true;
    });
    return transaction();
  }

  claimPathMigrationCleanup(id: string) {
    return this.db.prepare(`
      UPDATE path_migrations
      SET status='cleanup_running', last_error=NULL, updated_at=?
      WHERE id=? AND status='cleanup_pending'
    `).run(Date.now(), id).changes === 1;
  }

  insertPathMigrationItems(items: PathMigrationItemRecord[]) {
    if (items.length === 0) return;
    const insert = this.db.prepare(`
      INSERT INTO path_migration_items(
        migration_id, relative_path, item_type, expected_size, source_path, destination_path,
        status, attempts, next_attempt_at, verification_started_at, last_error, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(migration_id, relative_path) DO UPDATE SET
        item_type=excluded.item_type, expected_size=excluded.expected_size,
        source_path=excluded.source_path, destination_path=excluded.destination_path,
        status=excluded.status, attempts=excluded.attempts, next_attempt_at=excluded.next_attempt_at,
        verification_started_at=excluded.verification_started_at,
        last_error=excluded.last_error, updated_at=excluded.updated_at
    `);
    const transaction = this.db.transaction(() => {
      for (const item of items) {
        const now = item.updatedAt || Date.now();
        insert.run(
          item.migrationId, item.relativePath, item.itemType, item.expectedSize ?? null,
          item.sourcePath, item.destinationPath, item.status, item.attempts || 0,
          item.nextAttemptAt || 0, item.verificationStartedAt || 0,
          item.lastError || null, item.createdAt || now, now
        );
      }
    });
    transaction();
  }

  getPathMigrationItem(migrationId: string, relativePath: string) {
    const row = this.db.prepare<unknown[], { "migration_id": string; "relative_path": string; "item_type": string; "expected_size": number | null; "source_path": string; "destination_path": string; "status": string; "attempts": number; "next_attempt_at": number; "verification_started_at": number; "last_error": string | null; "created_at": number; "updated_at": number }>("SELECT * FROM path_migration_items WHERE migration_id=? AND relative_path=?")
      .get(migrationId, relativePath);
    return row ? pathMigrationItemFromRow(row) : undefined;
  }

  listPathMigrationItems(migrationId: string, statuses: PathMigrationItemStatus[] = [], offset = 0, limit = 100) {
    const params: unknown[] = [migrationId];
    const statusSql = statuses.length > 0
      ? ` AND status IN (${statuses.map(() => "?").join(",")})`
      : "";
    params.push(...statuses, Math.max(1, Math.min(1000, Math.floor(limit))), Math.max(0, Math.floor(offset)));
    return (this.db.prepare<unknown[], PathMigrationItemSqlRow>(`
      SELECT * FROM path_migration_items WHERE migration_id=?${statusSql}
      ORDER BY relative_path ASC LIMIT ? OFFSET ?
    `).all(...params)).map(pathMigrationItemFromRow);
  }

  nextPathMigrationItem(migrationId: string, now = Date.now()) {
    const row = this.db.prepare<unknown[], { "migration_id": string; "relative_path": string; "item_type": string; "expected_size": number | null; "source_path": string; "destination_path": string; "status": string; "attempts": number; "next_attempt_at": number; "verification_started_at": number; "last_error": string | null; "created_at": number; "updated_at": number }>(`
      SELECT * FROM path_migration_items
      WHERE migration_id=? AND status IN ('pending','reusable','copying','awaiting_verification','failed')
        AND next_attempt_at<=?
      ORDER BY relative_path ASC LIMIT 1
    `).get(migrationId, now);
    return row ? pathMigrationItemFromRow(row) : undefined;
  }

  nextPathMigrationAttemptAt(migrationId: string, now = Date.now()) {
    const row = this.db.prepare<unknown[], { next_attempt_at: number | null }>(`
      SELECT MIN(next_attempt_at) AS next_attempt_at
      FROM path_migration_items
      WHERE migration_id=?
        AND status IN ('copying','awaiting_verification','failed')
        AND next_attempt_at>?
    `).get(migrationId, now);
    if (row?.next_attempt_at == null) return undefined;
    const next = Number(row.next_attempt_at);
    return Number.isFinite(next) ? next : undefined;
  }

  updatePathMigrationItem(migrationId: string, relativePath: string, patch: Partial<Omit<PathMigrationItemRecord, "migrationId" | "relativePath" | "createdAt" | "updatedAt">>) {
    const current = this.getPathMigrationItem(migrationId, relativePath);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.db.prepare(`
      UPDATE path_migration_items SET item_type=?, expected_size=?, source_path=?, destination_path=?,
        status=?, attempts=?, next_attempt_at=?, verification_started_at=?, last_error=?, updated_at=?
      WHERE migration_id=? AND relative_path=?
    `).run(
      next.itemType, next.expectedSize ?? null, next.sourcePath, next.destinationPath,
      next.status, next.attempts, next.nextAttemptAt, next.verificationStartedAt || 0,
      next.lastError || null, Date.now(), migrationId, relativePath
    );
    return this.getPathMigrationItem(migrationId, relativePath);
  }

  countPathMigrationItems(migrationId: string) {
    const rows = this.db.prepare<unknown[], StatusCountSqlRow>(`
      SELECT status, COUNT(*) AS count, COALESCE(SUM(expected_size), 0) AS bytes
      FROM path_migration_items WHERE migration_id=? GROUP BY status
    `).all(migrationId);
    const result: Record<string, { count: number; bytes: number }> = {};
    for (const row of rows) result[String(row.status)] = { count: Number(row.count || 0), bytes: Number(row.bytes || 0) };
    return result;
  }

  hashPathMigrationItems(migrationId: string) {
    const hash = crypto.createHash("sha256");
    for (const row of this.db.prepare<unknown[], PathHashSqlRow>(`
      SELECT relative_path, item_type, COALESCE(expected_size, -1) AS expected_size
      FROM path_migration_items WHERE migration_id=? ORDER BY relative_path ASC
    `).iterate(migrationId)) {
      hash.update(`${row.relative_path}\0${row.item_type}\0${row.expected_size}\n`);
    }
    return hash.digest("hex");
  }

  deletePathMigration(id: string) {
    return this.db.prepare("DELETE FROM path_migrations WHERE id=?").run(id).changes > 0;
  }

  rewriteArchiveRoot(migrationId: string, sourceRoot: string, destinationRoot: string) {
    const rewriteValue = (value: unknown) => {
      if (typeof value !== "string") return value;
      if (value === sourceRoot) return destinationRoot;
      return value.startsWith(`${sourceRoot}/`) ? `${destinationRoot}${value.slice(sourceRoot.length)}` : value;
    };
    const pathKeys = new Set([
      "remotePath", "path", "remoteFile", "oldRemotePath", "stageRemotePath", "backupRemotePath",
      "archivePath", "archivedPath", "oldPath", "newPath", "tempPath", "sourcePath", "destinationPath",
    ]);
    const rewritePayload = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(rewritePayload);
      if (!value || typeof value !== "object") return value;
      const output: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value)) {
        output[key] = pathKeys.has(key) ? rewriteValue(child) : rewritePayload(child);
      }
      return output;
    };
    const rewriteDedupeKey = (row: JobRewriteSqlRow, payload: Record<string, unknown>) => {
      const kind = String(row.kind);
      if (kind === "verify_upload") {
        const historySegment = payload.historyOnly ? `history:${payload.historySnapshotAt || "unknown"}` : "main";
        return `verify:${payload.userId || row.user_id || "video"}:${payload.mediaId || row.media_id || 0}:${payload.bvid || row.bvid}:${historySegment}:${String(payload.remoteFile || "")}`;
      }
      if (kind === "upload" || kind === "history_upload") {
        const userId = payload.userId || row.user_id || "video";
        const mediaId = payload.mediaId || row.media_id || 0;
        const bvid = payload.bvid || row.bvid || "";
        const remotePath = String(payload.remotePath || "");
        const historySnapshotAt = payload.historySnapshotAt || "main";
        return `upload:${userId}:${mediaId}:${bvid}:${remotePath}:${historySnapshotAt}`;
      }
      return row.dedupe_key;
    };
    return this.db.transaction(() => {
      for (const row of this.db.prepare<unknown[], JobPayloadSqlRow>("SELECT bvid, payload_json FROM videos").all()) {
        const payload = rewritePayload(parsePersistedRecord(row.payload_json, 'video') || {});
        this.db.prepare("UPDATE videos SET local_dir=local_dir, payload_json=?, updated_at=? WHERE bvid=?")
          .run(JSON.stringify(payload), Date.now(), row.bvid);
      }
      for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM favorite_relations").all()) {
        const payload = rewritePayload(parsePersistedRecord(row.payload_json, 'favorite relation') || {});
        this.db.prepare("UPDATE favorite_relations SET payload_json=?, updated_at=? WHERE user_id=? AND media_id=? AND bvid=?")
          .run(JSON.stringify(payload), Date.now(), row.user_id, row.media_id, row.bvid);
      }
      this.db.prepare("UPDATE remote_files SET remote_path=CASE WHEN remote_path=? THEN ? WHEN substr(remote_path,1,?)=? THEN ? || substr(remote_path, ?) ELSE remote_path END, updated_at=?")
        .run(
          sourceRoot,
          destinationRoot,
          sourceRoot.length + 1,
          `${sourceRoot}/`,
          destinationRoot,
          sourceRoot.length + 1,
          Date.now()
        );
      for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM quality_upgrades").all()) {
        const payload = rewritePayload(parsePersistedRecord(row.payload_json, 'quality upgrade') || {});
        this.db.prepare("UPDATE quality_upgrades SET payload_json=?, updated_at=? WHERE user_id=? AND media_id=? AND bvid=?")
          .run(JSON.stringify(payload), Date.now(), row.user_id, row.media_id, row.bvid);
      }
      for (const row of this.db.prepare<unknown[], JobRewriteSqlRow>("SELECT id, kind, dedupe_key, payload_json, bvid, user_id, media_id FROM jobs WHERE kind IN ('upload','history_upload','verify_upload','quality_upload','quality_replace','quality_cleanup')").all()) {
        const payload = rewritePayload(parsePersistedRecord(String(row.payload_json || ""), 'job') || {});
        const payloadRecord = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
        const dedupeKey = rewriteDedupeKey(row, payloadRecord);
        const collision = this.db.prepare<unknown[], { "id": string }>("SELECT id FROM jobs WHERE dedupe_key=? AND id<>?").get(dedupeKey, row.id);
        if (collision) throw new Error(`迁移后任务去重键冲突: ${row.kind}`);
        this.db.prepare("UPDATE jobs SET dedupe_key=?, payload_json=?, updated_at=? WHERE id=?")
          .run(dedupeKey, JSON.stringify(payload), Date.now(), row.id);
      }
      return true;
    })();
  }

  loadState(): StateFile {
    const state: StateFile = {
      schemaVersion: 13,
      processedByUser: {},
      failedByUser: {},
      videos: {},
      relations: {},
      folderScans: {},
      userCooldowns: {},
    };
    for (const row of this.db.prepare(`
      SELECT v.bvid, v.payload_json, summary.backup_status AS aggregate_status
      FROM videos v LEFT JOIN video_backup_summary summary ON summary.bvid=v.bvid
    `).all() as LoadStateVideoSqlRow[]) {
      const bvid = String(row.bvid || "");
      if (bvid) state.videos![bvid] = parseVideoRow(row);
    }
    for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM favorite_relations").all()) {
      state.relations![`${String(row.user_id)}:${String(row.media_id)}:${String(row.bvid)}`] = decodeFavoriteRelation(parsePersistedJson(row.payload_json, 'favorite relation'), 'favorite relation');
    }
    for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "payload_json": string }>("SELECT user_id, media_id, payload_json FROM folder_scans").all()) {
      state.folderScans![`${String(row.user_id)}:${String(row.media_id)}`] = decodeFolderScanState(parsePersistedJson(row.payload_json, 'folder scan'), 'folder scan');
    }
    for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string; "payload_json": string }>("SELECT user_id, media_id, bvid, payload_json FROM failures").all()) {
      const userId = String(row.user_id);
      state.failedByUser![userId] ||= {};
      state.failedByUser![userId][`${String(row.media_id)}:${String(row.bvid)}`] = decodeFailedEntry(parsePersistedJson(row.payload_json, 'failure'), 'failure');
    }
    for (const row of this.db.prepare<unknown[], { "scope_id": string; "payload_json": string }>("SELECT scope_id, payload_json FROM cooldowns WHERE kind='user'").all()) {
      state.userCooldowns![String(row.scope_id)] = decodeUserCooldown(parsePersistedJson(row.payload_json, 'user cooldown'), 'user cooldown');
    }
    const apiCooldown = this.db.prepare<unknown[], { "payload_json": string }>("SELECT payload_json FROM cooldowns WHERE kind='download_api' AND scope_id='global'").get();
    if (apiCooldown) state.downloadApiCooldown = decodeDownloadApiCooldown(parsePersistedJson(apiCooldown.payload_json, 'download API cooldown', true));
    const subscriptions=this.upSubscriptions.snapshot();
    if(subscriptions)state.upSubscriptions=subscriptions;
    return state;
  }

  loadStateMetadata(): StateFile {
    const state: StateFile = {
      schemaVersion: 13,
      processedByUser: {},
      failedByUser: {},
      videos: {},
      relations: {},
      folderScans: {},
      userCooldowns: {},
    };
    for (const row of this.db.prepare<unknown[], { "user_id": string; "media_id": number; "payload_json": string }>("SELECT user_id, media_id, payload_json FROM folder_scans").all()) {
      state.folderScans![`${row.user_id}:${row.media_id}`] = decodeFolderScanState(parsePersistedJson(row.payload_json, 'folder scan'), 'folder scan');
    }
    return state;
  }

  getVideo(bvid: string) { return this.videos.get(bvid); }

  getTransferSessionStamp(bvid: string) {
    const rows = this.db.prepare<unknown[], TransferSessionStampSqlRow>(
      'SELECT id, generation, phase FROM transfer_sessions WHERE bvid=? ORDER BY id',
    ).all(bvid);
    return JSON.stringify(rows);
  }

  getTrackedDirectories(bvid: string) {
    const directories = new Set<string>([this.getVideo(bvid)?.localDir || '']);
    for (const row of this.db.prepare<unknown[], LocalDirectorySqlRow>(
      'SELECT local_dir FROM transfer_sessions WHERE bvid=?',
    ).all(bvid)) {
      if (typeof row.local_dir === 'string') directories.add(row.local_dir);
    }
    for (const row of this.db.prepare<unknown[], JobPayloadDirectorySqlRow>(
      'SELECT payload_json FROM jobs WHERE bvid=?',
    ).all(bvid)) {
      const payload = parsePersistedRecord(row.payload_json, `job payload for ${bvid}`);
      if (!payload) continue;
      const retry = parsePersistedRecord(payload.encodingRetry, `job encodingRetry for ${bvid}`, true) || {};
      for (const directory of [payload.localDir, payload.downloadDir, retry.candidateLocalDir, retry.originalLocalDir]) {
        if (typeof directory === 'string') directories.add(directory);
      }
    }
    return [...directories];
  }

  listUnavailableVideoPayloads() {
    return this.db.prepare<unknown[], UnavailableVideoPayloadSqlRow>(`
      SELECT bvid, payload_json FROM videos
      WHERE bili_status='unavailable'
      ORDER BY bvid ASC
    `).all();
  }

  listVideosByBvids(bvids: string[]) { return this.videos.listByIds(bvids); }

  getRelation(key: string) { return this.archives.getRelation(key); }

  listVideoKeys() {
    return (this.db.prepare<unknown[], { "bvid": string }>("SELECT bvid FROM videos").all()).map((row) => String(row.bvid));
  }

  listRelationKeys() {
    return (this.db.prepare<unknown[], { "user_id": string; "media_id": number; "bvid": string }>("SELECT user_id, media_id, bvid FROM favorite_relations").all())
      .map((row) => `${row.user_id}:${row.media_id}:${row.bvid}`);
  }

  listVideos() { return this.videos.list(); }

  listRecoveryNormalizationVideos(afterBvid: string, statuses: string[], limit = 500) { return this.videos.listRecoveryNormalizationVideos(afterBvid, statuses, limit); }

  listChargingRestrictedVideos() { return this.videos.listChargingRestrictedVideos(); }

  listAvailabilityCheckVideos(limit = 10_000) { return this.videos.listAvailabilityCheckVideos(limit); }

  listDormantAvailabilityVideos(limit = 10_000) { return this.videos.listDormantAvailabilityVideos(limit); }

  updateBrowserMediaMetadata(
    userId: string,
    mediaId: number,
    fileId: number,
    input: BrowserMediaMetadataInput
  ): BrowserMediaMetadataUpdateResult | null {
    const transaction = this.db.transaction((): BrowserMediaMetadataUpdateResult | null => {
      const row = this.db.prepare<[number, string, number], {
        id: number; bvid: string; remote_path: string; expected_size: number | null;
        status: string; put_completed_at: number | null; updated_at: number;
        actual_width: number | null; actual_height: number | null; actual_duration: number | null;
        actual_fps: number | null; actual_codec: string | null; actual_metadata_source: string | null;
        actual_metadata_at: number | null; relation_json: string; video_json: string;
      }>(`
        SELECT rf.id, rf.bvid, rf.remote_path, rf.expected_size, rf.status, rf.put_completed_at, rf.updated_at,
          rf.actual_width, rf.actual_height, rf.actual_duration, rf.actual_fps, rf.actual_codec,
          rf.actual_metadata_source, rf.actual_metadata_at,
          r.payload_json AS relation_json, v.payload_json AS video_json
        FROM remote_files rf
        JOIN favorite_relations r
          ON r.user_id=rf.user_id AND r.media_id=rf.media_id AND r.bvid=rf.bvid
        JOIN videos v ON v.bvid=rf.bvid
        WHERE rf.id=? AND rf.user_id=? AND rf.media_id=? AND rf.status='verified'
          AND r.backup_status IN ('verified','partial_verified')
      `).get(fileId, userId, mediaId);
      if (!row) return null;

      const fingerprint = playbackFileFingerprint({ id: Number(row.id), bvid: String(row.bvid),
        remotePath: String(row.remote_path), size: row.expected_size, putCompletedAt: row.put_completed_at });
      if (!crypto.timingSafeEqual(
        Buffer.from(crypto.createHash("sha256").update(fingerprint).digest()),
        Buffer.from(crypto.createHash("sha256").update(String(input.fingerprint || "")).digest())
      )) return null;

      const existingMetadata = row.actual_width && row.actual_height ? {
        width: Number(row.actual_width),
        height: Number(row.actual_height),
        duration: row.actual_duration == null ? undefined : Number(row.actual_duration),
        fps: row.actual_fps == null ? undefined : Number(row.actual_fps),
        codec: row.actual_codec || undefined,
        source: row.actual_metadata_source === "ffprobe" ? "ffprobe" : "browser",
        observedAt: row.actual_metadata_at
          ? new Date(Number(row.actual_metadata_at)).toISOString()
          : new Date(Number(row.updated_at || Date.now())).toISOString(),
      } satisfies RemoteFileMediaMetadata : undefined;
      const status: BrowserMediaMetadataUpdateResult["status"] = row.actual_metadata_source === "ffprobe"
        ? "ffprobe_preserved"
        : existingMetadata ? "unchanged" : "updated";
      const observedAtMs = existingMetadata?.observedAt
        ? isoToMs(existingMetadata.observedAt, Date.now())
        : Date.now();
      const mediaMetadata: RemoteFileMediaMetadata = existingMetadata || {
        width: input.width,
        height: input.height,
        duration: input.duration,
        source: "browser",
        observedAt: new Date(observedAtMs).toISOString(),
      };
      this.db.prepare(`
        UPDATE remote_files SET actual_width=?, actual_height=?,
          actual_duration=COALESCE(?, actual_duration), actual_fps=COALESCE(?, actual_fps),
          actual_codec=COALESCE(?, actual_codec), actual_metadata_source=?, actual_metadata_at=?
        WHERE bvid=? AND remote_path=?
          AND COALESCE(expected_size,-1)=COALESCE(?,-1) AND status='verified'
          AND COALESCE(actual_metadata_source,'')<>'ffprobe'
      `).run(
        mediaMetadata.width, mediaMetadata.height, mediaMetadata.duration ?? null,
        mediaMetadata.fps ?? null, mediaMetadata.codec ?? null, mediaMetadata.source,
        observedAtMs, row.bvid, row.remote_path, row.expected_size ?? null
      );

      const equivalentRelations = this.db.prepare<unknown[], { "user_id": string; "media_id": number; "payload_json": string }>(`
        SELECT DISTINCT r.user_id, r.media_id, r.payload_json
        FROM favorite_relations r
        JOIN remote_files rf
          ON rf.user_id=r.user_id AND rf.media_id=r.media_id AND rf.bvid=r.bvid
        WHERE r.bvid=? AND rf.remote_path=?
          AND COALESCE(rf.expected_size,-1)=COALESCE(?,-1) AND rf.status='verified'
      `).all(row.bvid, row.remote_path, row.expected_size ?? null);

      const updatePayload = <T extends VideoArchiveEntry | FavoriteRelation>(payload: T) => {
        let changed = false;
        payload.remoteFiles = (payload.remoteFiles || []).map((file) => {
          if (String(file.path || "") !== String(row.remote_path)) return file;
          if (row.expected_size != null && Number(file.size) !== Number(row.expected_size)) return file;
          if (file.mediaMetadata?.source === "ffprobe") return file;
          changed = true;
          return { ...file, mediaMetadata };
        });
        return changed ? JSON.stringify(payload) : null;
      };
      const updateRelation = this.db.prepare(`
        UPDATE favorite_relations SET payload_json=?
        WHERE user_id=? AND media_id=? AND bvid=?
      `);
      for (const equivalent of equivalentRelations) {
        const relation = decodeFavoriteRelation(parsePersistedJson(equivalent.payload_json, 'favorite relation'), 'favorite relation');
        const relationPayload = updatePayload(relation);
        if (relationPayload) {
          updateRelation.run(relationPayload, equivalent.user_id, equivalent.media_id, row.bvid);
        }
      }
      const video = decodeVideoPayload(parsePersistedJson(row.video_json, 'video'), 'video');
      const videoPayload = updatePayload(video);
      if (videoPayload) this.db.prepare("UPDATE videos SET payload_json=? WHERE bvid=?").run(videoPayload, row.bvid);

      return { status, bvid: String(row.bvid), mediaMetadata };
    });
    return transaction();
  }

  getChargingRestrictionSummary() {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count,
        MAX(v.access_last_checked_at) AS last_checked_at
      FROM videos v
      WHERE v.access_restriction_type='charging'
        AND EXISTS (
          SELECT 1 FROM favorite_relations r
          WHERE r.bvid=v.bvid AND r.active_in_favorite=1
            AND r.backup_status NOT IN ('uploaded','verified','partial_verified')
        )
    `).get() as ChargingSummarySqlRow | undefined;
    return {
      count: Number(row?.count || 0),
      lastCheckedAt: Number.isFinite(Number(row?.last_checked_at)) && Number(row?.last_checked_at) > 0
        ? new Date(Number(row?.last_checked_at)).toISOString()
        : undefined,
    };
  }

  listRelations() { return this.archives.listRelations(); }

  listRelationsForBvid(bvid: string) { return this.archives.listRelationsForBvid(bvid); }

  listRelationsForBvids(bvids: string[]) { return this.archives.listRelationsForBvids(bvids); }

  listRemoteFilePreviewRecords(): RemoteFilePreviewVideoRecord[] {
    return projectRemoteFilePreviews(this.videos.list(), this.archives.listActiveRelations());
  }

  listVideosByStatuses(statuses: string[]) { return this.videos.listVideosByStatuses(statuses); }

  listVideosForResume(statuses: string[]) { return this.videos.listVideosForResume(statuses); }

  listVerifiedLocalCleanupPage(
    cursor: VerifiedLocalCleanupCursor | null,
    limit = 25,
  ): VerifiedLocalCleanupPage {
    const after = cursor || { updatedAt: -1, bvid: "" };
    const normalizedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db.prepare<unknown[], { "payload_json": string; "local_dir": string | null; "updated_at": number; "bvid": string }>(`
      SELECT v.payload_json, v.local_dir, v.updated_at, v.bvid
      FROM videos v
      WHERE EXISTS (
          SELECT 1 FROM jobs cleanup WHERE cleanup.bvid=v.bvid AND cleanup.status='completed'
            AND json_array_length(cleanup.payload_json, '$.localCleanupPlans')>0
        )
        AND v.backup_status IN ('verified','partial_verified')
        AND EXISTS (
          SELECT 1 FROM favorite_relations r WHERE r.bvid=v.bvid
        )
        AND NOT EXISTS (
          SELECT 1 FROM favorite_relations r
          WHERE r.bvid=v.bvid AND r.backup_status NOT IN ('verified','partial_verified')
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.bvid=v.bvid
            AND j.status IN ('pending','retry_wait','leased','running','manual_wait')
        )
        AND NOT EXISTS (
          SELECT 1 FROM transfer_sessions s
          WHERE s.bvid=v.bvid AND s.phase NOT IN ('completed','superseded')
        )
        AND (
          v.updated_at>@updatedAt
          OR (v.updated_at=@updatedAt AND v.bvid>@bvid)
        )
      ORDER BY v.updated_at ASC, v.bvid ASC
      LIMIT @limit
    `).all({ ...after, limit: normalizedLimit });
    const items = rows.flatMap((row) => {
      const video = decodeVideoPayload(parsePersistedJson(row.payload_json, 'video'), 'video');
      if (!video) return [];
      video.localDir = row.local_dir ? String(row.local_dir) : undefined;
      return [video];
    });
    const last = rows[rows.length - 1];
    return {
      items,
      nextCursor: rows.length === normalizedLimit && last
        ? { updatedAt: Number(last.updated_at || 0), bvid: String(last.bvid || "") }
        : null,
    };
  }

  listRelationsByStatuses(statuses: string[]) { return this.archives.listRelationsByStatuses(statuses); }

  listUploadFailuresForRecoveryPage(cursor: UploadFailureRecoveryCursor | null, limit: number): UploadFailureRecoveryPage {
    const after = cursor || { updatedAt: -1, userId: "", mediaId: -1, bvid: "" };
    const normalizedLimit = Math.max(1, Math.floor(limit));
    const rows = this.db.prepare<unknown[], { "video_payload": string; "local_dir": string | null; "relation_payload": string; "updated_at": number; "user_id": string; "media_id": number; "bvid": string }>(`
      SELECT v.payload_json AS video_payload, v.local_dir, r.payload_json AS relation_payload,
        r.updated_at, r.user_id, r.media_id, r.bvid
      FROM favorite_relations r
      JOIN videos v ON v.bvid=r.bvid
      WHERE r.backup_status='upload_failed'
        AND v.local_dir IS NOT NULL AND v.local_dir<>''
        AND (
          r.updated_at>@updatedAt
          OR (r.updated_at=@updatedAt AND r.user_id>@userId)
          OR (r.updated_at=@updatedAt AND r.user_id=@userId AND r.media_id>@mediaId)
          OR (r.updated_at=@updatedAt AND r.user_id=@userId AND r.media_id=@mediaId AND r.bvid>@bvid)
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.kind='upload' AND j.bvid=r.bvid AND j.user_id=r.user_id AND j.media_id=r.media_id
            AND j.status IN ('pending','retry_wait','leased','running')
        )
      ORDER BY r.updated_at ASC, r.user_id ASC, r.media_id ASC, r.bvid ASC
      LIMIT @limit
    `).all({ ...after, limit: normalizedLimit });
    const last = rows[rows.length - 1];
    const items = rows.flatMap((row) => {
      const video = decodeVideoPayload(parsePersistedJson(row.video_payload, 'video'), 'video');
      const relation = decodeFavoriteRelation(parsePersistedJson(row.relation_payload, 'favorite relation'), 'favorite relation');
      if (video && row.local_dir) video.localDir = String(row.local_dir);
      return video && relation ? [{ video, relation }] : [];
    });
    return {
      items,
      nextCursor: rows.length === normalizedLimit && last ? {
        updatedAt: Number(last.updated_at || 0),
        userId: String(last.user_id || ""),
        mediaId: Number(last.media_id || 0),
        bvid: String(last.bvid || ""),
      } : null,
    };
  }

  listStaleRelations(statuses: string[], before: number) { return this.archives.listStaleRelations(statuses, before); }

  listStaleVideos(statuses: string[], before: number) { return this.videos.listStaleVideos(statuses, before); }

  listInterruptedQualityRelations() { return this.archives.listInterruptedQualityRelations(); }

  listRelationsForFolder(userId: string, mediaId: number) { return this.archives.listRelationsForFolder(userId, mediaId); }

  queryFolderPage(userId: string, mediaId: number, filter: string, offset: number, limit: number) {
    const processed = "r.backup_status IN ('uploaded','verified','partial_verified')";
    const unavailable = "v.bili_status='unavailable' AND r.self_visible=0";
    const archivedUnavailable = `(${processed}) AND r.self_visible=0 AND r.source_kind!='manual' AND (r.favorite_unavailable=1 OR v.bili_status='unavailable')`;
    const filterSql = filter === "uploaded" ? processed
      : filter === "pending" ? `NOT (${processed}) AND NOT (${unavailable})`
      : filter === "pending_unavailable" ? `NOT (${processed}) AND (${unavailable})`
      : filter === "uploaded_unavailable" ? archivedUnavailable
      : "1=1";
    const base = "FROM favorite_relations r JOIN videos v ON v.bvid=r.bvid WHERE r.user_id=? AND r.media_id=?";
    const rows = this.db.prepare(`
      SELECT r.payload_json AS relation_json, v.payload_json AS video_json
      ${base} AND (${filterSql})
      ORDER BY r.active_in_favorite DESC,
        CASE WHEN r.active_in_favorite=1 AND r.fav_order IS NULL THEN 1 ELSE 0 END,
        CASE WHEN r.active_in_favorite=1 THEN r.fav_order END ASC,
        r.last_seen_at DESC,
        r.bvid ASC
      LIMIT ? OFFSET ?
    `).all(userId, mediaId, Math.max(1, limit), Math.max(0, offset)) as FolderPageSqlRow[];
    const summary = this.db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN r.active_in_favorite=1 THEN 1 ELSE 0 END) AS active_total,
        SUM(CASE WHEN r.active_in_favorite=0 THEN 1 ELSE 0 END) AS historical_total,
        SUM(CASE WHEN ${processed} THEN 1 ELSE 0 END) AS uploaded,
        SUM(CASE WHEN NOT (${processed}) AND NOT (${unavailable}) THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN NOT (${processed}) AND (${unavailable}) THEN 1 ELSE 0 END) AS pending_unavailable,
        SUM(CASE WHEN ${archivedUnavailable} THEN 1 ELSE 0 END) AS uploaded_unavailable,
        SUM(CASE WHEN (${filterSql}) THEN 1 ELSE 0 END) AS total_filtered
      ${base}
    `).get(userId, mediaId) as FolderSummarySqlRow | undefined;
    const summaryRow: FolderSummarySqlRow = summary || {
      total: 0, active_total: 0, historical_total: 0, uploaded: 0, pending: 0,
      pending_unavailable: 0, uploaded_unavailable: 0, total_filtered: 0,
    };
    const totalFiltered = Number(summaryRow.total_filtered || 0);
    return {
      rows: rows.map((row) => ({
        relation: decodeFavoriteRelation(parsePersistedJson(row.relation_json, 'favorite relation'), 'favorite relation'),
        video: decodeVideoPayload(parsePersistedJson(row.video_json, 'video'), 'video'),
      })),
      summary: {
        total: Number(summaryRow.total || 0), activeTotal: Number(summaryRow.active_total || 0),
        historicalTotal: Number(summaryRow.historical_total || 0), uploaded: Number(summaryRow.uploaded || 0), pending: Number(summaryRow.pending || 0),
        pendingUnavailable: Number(summaryRow.pending_unavailable || 0), uploadedUnavailable: Number(summaryRow.uploaded_unavailable || 0),
      },
      totalFiltered,
    };
  }

  queryUnavailablePage(
    userId: string,
    filter: UnavailablePageFilter,
    cursor: UnavailablePageCursor | null,
    limit: number,
    legacyOffset = 0
  ) {
    const normalizedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const keySql = this.unavailablePageKeySql(filter, Boolean(cursor));
    const keyRows = this.db.prepare(keySql).all({
      userId,
      lastSeenAt: cursor?.lastSeenAt || 0,
      cursorBvid: cursor?.bvid || "",
      cursorMediaId: cursor?.mediaId || 0,
      limit: normalizedLimit + 1,
      offset: cursor ? 0 : Math.max(0, legacyOffset),
    }) as UnavailableKeySqlRow[];
    const hasMore = keyRows.length > normalizedLimit;
    const pageRows = keyRows.slice(0, normalizedLimit);
    if (pageRows.length === 0) return { rows: [], hasMore: false, nextCursor: null };

    const values = pageRows.map(() => "(?,?,?)").join(",");
    const params: Array<string | number> = [];
    pageRows.forEach((row, index) => params.push(index, Number(row.media_id), String(row.bvid)));
    params.push(userId);
    const hydratedRows = this.db.prepare(`
      WITH page(ord, media_id, bvid) AS (VALUES ${values})
      SELECT page.ord, r.payload_json AS relation_json, v.payload_json AS video_json,
        CASE WHEN r.backup_status IN ('uploaded','verified','partial_verified') THEN 1 ELSE 0 END AS processed,
        CASE WHEN r.backup_status IN ('failed','lost') OR EXISTS (
          SELECT 1 FROM failures f
          WHERE f.user_id=r.user_id AND f.bvid=r.bvid AND f.media_id IN (r.media_id,0)
        ) THEN 1 ELSE 0 END AS failed
      FROM page
      JOIN favorite_relations r ON r.user_id=? AND r.media_id=page.media_id AND r.bvid=page.bvid
      JOIN videos v ON v.bvid=page.bvid
      ORDER BY page.ord
    `).all(...params) as UnavailableHydratedSqlRow[];
    const last = pageRows[pageRows.length - 1];
    return {
      rows: hydratedRows.map((row) => ({
        relation: decodeFavoriteRelation(parsePersistedJson(row.relation_json, 'favorite relation'), 'favorite relation'),
        video: decodeVideoPayload(parsePersistedJson(row.video_json, 'video'), 'video'),
        processed: Boolean(row.processed),
        failed: Boolean(row.failed),
      })),
      hasMore,
      nextCursor: hasMore && last ? {
        lastSeenAt: Number(last.last_seen_at || 0),
        bvid: String(last.bvid || ""),
        mediaId: Number(last.media_id || 0),
      } satisfies UnavailablePageCursor : null,
    };
  }

  private unavailablePageKeySql(filter: UnavailablePageFilter, hasCursor: boolean) {
    const filterSql = filter === "uploaded"
      ? "AND r.backup_status IN ('uploaded','verified','partial_verified')"
      : filter === "missing"
        ? "AND r.backup_status NOT IN ('uploaded','verified','partial_verified')"
        : "";
    const cursorSql = hasCursor ? `
      AND (r.last_seen_at<@lastSeenAt
        OR (r.last_seen_at=@lastSeenAt AND r.bvid>@cursorBvid)
        OR (r.last_seen_at=@lastSeenAt AND r.bvid=@cursorBvid AND r.media_id>@cursorMediaId))
    ` : "";
    return `
      SELECT r.bvid, r.media_id, r.last_seen_at
      FROM favorite_relations AS r INDEXED BY idx_relations_user_unavailable_page
      JOIN videos v ON v.bvid=r.bvid
      WHERE r.user_id=@userId AND r.self_visible=0 AND v.bili_status='unavailable'
        ${filterSql}
        AND NOT EXISTS (
          SELECT 1
          FROM favorite_relations AS newer INDEXED BY idx_relations_user_unavailable_latest
          WHERE newer.user_id=r.user_id AND newer.bvid=r.bvid AND newer.self_visible=0
            AND (newer.last_seen_at>r.last_seen_at
              OR (newer.last_seen_at=r.last_seen_at AND newer.media_id>r.media_id))
        )
        ${cursorSql}
      ORDER BY r.last_seen_at DESC, r.bvid ASC, r.media_id ASC
      LIMIT @limit OFFSET @offset
    `;
  }

  explainUnavailablePageQuery(filter: UnavailablePageFilter, cursor: UnavailablePageCursor | null = null) {
    return this.db.prepare(`EXPLAIN QUERY PLAN ${this.unavailablePageKeySql(filter, Boolean(cursor))}`).all({
      userId: "explain",
      lastSeenAt: cursor?.lastSeenAt || 0,
      cursorBvid: cursor?.bvid || "",
      cursorMediaId: cursor?.mediaId || 0,
      limit: 51,
      offset: 0,
    }) as ExplainPlanSqlRow[];
  }

  listRelationsForUser(userId: string, unavailableOnly = false) { return this.archives.listRelationsForUser(userId, unavailableOnly); }

  listRelationsForRemoteVerify(limit?: number, includeDeferred = false, now = Date.now()) { return this.archives.listRelationsForRemoteVerify(limit, includeDeferred, now); }

  countRelationsForRemoteVerify(includeDeferred = false, now = Date.now()) {
    const row = includeDeferred
      ? this.db.prepare<unknown[], { "count": number }>("SELECT COUNT(*) AS count FROM favorite_relations WHERE backup_status IN ('verified','partial_verified')").get()
      : this.db.prepare<unknown[], { "count": number }>("SELECT COUNT(*) AS count FROM favorite_relations WHERE backup_status IN ('verified','partial_verified') AND COALESCE(next_remote_check_at, last_remote_check_at, 0) <= ?").get(now);
    return Number(row?.count || 0);
  }

  listPendingUploadVerifications(limit = 100, offset = 0) {
    return (this.db.prepare<unknown[], { "relation_json": string; "local_dir": string | null }>(`
      WITH due AS (
        SELECT rf.user_id, rf.media_id, rf.bvid,
          MIN(COALESCE(rf.next_verify_at, 0)) AS next_at,
          MIN(rf.updated_at) AS first_updated_at
        FROM remote_files rf
        JOIN favorite_relations r
          ON r.user_id=rf.user_id AND r.media_id=rf.media_id AND r.bvid=rf.bvid
        WHERE rf.status='awaiting_verification' AND r.backup_status='uploaded'
        GROUP BY rf.user_id, rf.media_id, rf.bvid
        ORDER BY next_at, first_updated_at, rf.user_id, rf.media_id, rf.bvid
        LIMIT ? OFFSET ?
      )
      SELECT r.payload_json AS relation_json, v.local_dir
      FROM due
      JOIN favorite_relations r
        ON r.user_id=due.user_id AND r.media_id=due.media_id AND r.bvid=due.bvid
      JOIN videos v ON v.bvid=due.bvid
      WHERE r.backup_status='uploaded'
      ORDER BY due.next_at, due.first_updated_at, due.user_id, due.media_id, due.bvid
    `).all(Math.max(1, Math.floor(limit)), Math.max(0, Math.floor(offset)))).map((row) => ({
      relation: decodeFavoriteRelation(parsePersistedJson(row.relation_json, 'favorite relation'), 'favorite relation'),
      localDir: row.local_dir ? String(row.local_dir) : undefined,
    }));
  }

  listRetryCandidateBvids(userId: string, mediaId: number, limit = 500) {
    return (this.db.prepare<unknown[], { "bvid": string }>(`
      SELECT r.bvid
      FROM favorite_relations r
      JOIN videos v ON v.bvid=r.bvid
      LEFT JOIN failures f ON f.user_id=r.user_id AND f.media_id=r.media_id AND f.bvid=r.bvid
      WHERE r.user_id=? AND r.media_id=?
        AND NOT ((r.favorite_unavailable=1 OR v.bili_status='unavailable') AND r.self_visible=0)
        AND r.backup_status NOT IN ('uploaded','verified','partial_verified','queued','downloading','downloaded','uploading')
        AND (
          r.backup_status IN ('failed','missing')
          OR (r.backup_status='discovered' AND (f.bvid IS NOT NULL OR json_extract(r.payload_json, '$.lastError') IS NOT NULL))
        )
      ORDER BY COALESCE(f.failed_at, r.last_seen_at, r.updated_at) DESC
      LIMIT ?
    `).all(userId, mediaId, Math.max(1, Math.floor(limit)))).map((row) => String(row.bvid));
  }

  listPermanentFailureRelations(limit = 10_000) {
    return (this.db.prepare<unknown[], { "relation_json": string; "video_json": string; "failure_json": string }>(`
      SELECT r.payload_json AS relation_json, v.payload_json AS video_json, f.payload_json AS failure_json
      FROM favorite_relations r
      JOIN videos v ON v.bvid=r.bvid
      JOIN failures f ON f.user_id=r.user_id AND f.media_id=r.media_id AND f.bvid=r.bvid
      WHERE r.active_in_favorite=1 AND f.permanent=1
        AND r.backup_status NOT IN ('uploaded','verified','partial_verified')
        AND json_extract(v.payload_json, '$.accessClassification') IS NULL
      ORDER BY f.failed_at ASC LIMIT ?
    `).all(Math.max(1, Math.floor(limit)))).map((row) => ({
      relation: decodeFavoriteRelation(parsePersistedJson(row.relation_json, 'favorite relation'), 'favorite relation'),
      video: decodeVideoPayload(parsePersistedJson(row.video_json, 'video'), 'video'),
      failure: decodeFailedEntry(parsePersistedJson(row.failure_json, 'failure'), 'failure'),
    }));
  }

  replaceState(state: StateFile) {
    const transaction = this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM failure_events;
        DELETE FROM jobs;
        DELETE FROM transfer_session_files;
        DELETE FROM transfer_sessions;
        DELETE FROM archive_deletion_items;
        DELETE FROM archive_deleted_sources;
        DELETE FROM archive_deletions;
        DELETE FROM archive_accounts;
        DELETE FROM path_migration_items;
        DELETE FROM path_migrations;
        DELETE FROM quality_upgrades;
        DELETE FROM remote_files;
        DELETE FROM download_sessions;
        DELETE FROM failures;
        DELETE FROM cooldowns;
        DELETE FROM folder_scans;
        DELETE FROM favorite_relations;
        DELETE FROM videos;
      `);
      this.deleteMeta("persistent_jobs_bootstrap_v1");
      this.deleteMeta("legacy_failure_classification_v1");
      this.deleteMeta("runtime_recovery_normalization_v2");
      this.deleteMeta(LEGACY_QUALITY_DOWNLOAD_JOBS_MARKER);
      this.deleteMeta(UNAVAILABLE_COVER_BACKFILL_MARKER);
      this.deleteMeta("path_migration_active");
      this.upSubscriptions.restoreSnapshot(state.upSubscriptions);
      for(const relation of Object.values(state.relations??{})) {
        if(relation.sourceKind!=='up')continue;
        const source=this.upSubscriptions.getByRoute(relation.mediaId);
        if(!source || source.id!==relation.sourceId || source.userId!==relation.userId || !this.upSubscriptions.item(source.id,relation.bvid))throw new Error('UP 归档来源恢复证据缺失或不匹配');
      }
      const dirty: StateDirtySet = {
        videos: new Set(Object.keys(state.videos || {})),
        relations: new Set(Object.keys(state.relations || {})),
        folderScans: new Set(Object.keys(state.folderScans || {})),
        failures: true,
        cooldowns: true,
        metadata: true,
      };
      this.flushState(state, dirty);
    });
    transaction();
    this.integrityCheck();
  }

  flushState(state: StateFile, dirty: StateDirtySet) {
    const now = Date.now();
    const projectionBvids = new Set<string>(dirty.videos);
    for (const key of dirty.relations) {
      const relation = state.relations?.[key];
      projectionBvids.add(relation?.bvid || key.split(":").slice(2).join(":"));
    }
    const projectionTargets = [...projectionBvids].filter(Boolean);




    const videos = this.videos.createWriter();
    const archives = this.archives.createWriter();
    const upsertFolder = this.db.prepare(`
      INSERT INTO folder_scans(user_id, media_id, payload_json, updated_at) VALUES(?,?,?,?)
      ON CONFLICT(user_id, media_id) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `);
    const deleteFolder = this.db.prepare("DELETE FROM folder_scans WHERE user_id=? AND media_id=?");

    const transaction = this.db.transaction(() => {
      for (const bvid of dirty.videos) {
        const video = state.videos?.[bvid];
        if (!video) {
          videos.remove(bvid);
          continue;
        }
        videos.upsert(video, now, bvid);
        this.syncVideoAuxiliary(video, now);
      }

      for (const key of dirty.relations) {
        const relation = state.relations?.[key];
        const parts = relation ? relationParts(key, relation) : {
          userId: key.split(":")[0] || "",
          mediaId: Number(key.split(":")[1] || 0),
          bvid: key.split(":").slice(2).join(":"),
        };
        if (!relation) {
          archives.remove(parts.userId, parts.mediaId, parts.bvid);
          continue;
        }
        archives.upsert(relation, now, parts);
        this.syncRelationAuxiliary(relation, now);
      }

      for (const key of dirty.folderScans) {
        const folder = state.folderScans?.[key];
        const userId = folder?.userId || key.split(":")[0] || "";
        const mediaId = Number(folder?.mediaId || key.split(":")[1] || 0);
        if (!folder) deleteFolder.run(userId, mediaId);
        else upsertFolder.run(userId, mediaId, JSON.stringify(folder), now);
      }

      if (dirty.failures) this.replaceFailures(state.failedByUser || {});
      if (dirty.cooldowns) this.replaceCooldowns(state);
      if (dirty.metadata) {
        this.db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('legacy_state_schema', ?)")
          .run(String(state.schemaVersion || 13));
      }
      for (let index = 0; index < projectionTargets.length; index += ARCHIVE_PROJECTION_CHUNK_SIZE) {
        refreshArchiveLibraryProjectionUnsafe(this.db, projectionTargets.slice(index, index + ARCHIVE_PROJECTION_CHUNK_SIZE));
      }
    });
    transaction();
  }

  private syncVideoAuxiliary(video: VideoArchiveEntry, now: number) {
    this.db.prepare("DELETE FROM download_sessions WHERE bvid=?").run(video.bvid);
    if (video.downloadSession && video.localDir) {
      this.db.prepare(`
        INSERT INTO download_sessions(bvid, session_id, local_dir, kind, status, completed_pages, total_pages, updated_at, payload_json)
        VALUES(?,?,?,?,?,?,?,?,?)
      `).run(
        video.bvid,
        video.downloadSession.id,
        video.localDir,
        video.downloadSession.kind,
        video.downloadSession.status,
        video.downloadSession.completedPages,
        video.downloadSession.totalPages,
        isoToMs(video.downloadSession.updatedAt, now),
        JSON.stringify(video.downloadSession)
      );
    }
    this.replaceRemoteFiles(video.bvid, "", 0, video.remoteFiles || [], now);
  }

  private syncRelationAuxiliary(relation: FavoriteRelation, now: number) {
    this.replaceRemoteFiles(relation.bvid, relation.userId, relation.mediaId, relation.remoteFiles || [], now);
    this.db.prepare("DELETE FROM quality_upgrades WHERE user_id=? AND media_id=? AND bvid=?")
      .run(relation.userId, relation.mediaId, relation.bvid);
    if (relation.qualityUpgrade) {
      this.db.prepare(`
        INSERT INTO quality_upgrades(user_id, media_id, bvid, stage, status, payload_json, updated_at)
        VALUES(?,?,?,?,?,?,?)
      `).run(
        relation.userId,
        relation.mediaId,
        relation.bvid,
        relation.qualityUpgrade.finalizedAt ? "finalized" : "replacing",
        relation.qualityUpgrade.finalizedAt ? "completed" : "active",
        JSON.stringify(relation.qualityUpgrade),
        now
      );
    }
  }

  private replaceRemoteFiles(bvid: string, userId: string, mediaId: number, files: RemoteFileRecord[], now: number) {
    this.remoteFiles.replaceSource(bvid, userId, mediaId, files, now);
  }

  private replaceFailures(failedByUser: Record<string, Record<string, FailedEntry>>) { return this.recoveryRepository.replaceFailures(failedByUser); }

  getFailure(userId: string, bvid: string, mediaId?: number) { return this.recoveryRepository.getFailure(userId, bvid, mediaId); }

  listPermanentFailureRecoveryRelations(limit = 1_000): PermanentFailureRelationRecord[] {
    const rows = this.db.prepare<unknown[], { "user_id": string; "failure_json": string; "relation_json": string }>(`
      SELECT f.user_id, f.payload_json AS failure_json, r.payload_json AS relation_json
      FROM failures f
      JOIN favorite_relations r
        ON r.user_id=f.user_id
       AND r.bvid=f.bvid
       AND (f.media_id=r.media_id OR f.media_id=0)
      WHERE f.permanent=1
        AND r.active_in_favorite=1
      ORDER BY f.failed_at DESC, f.user_id ASC, f.media_id ASC, f.bvid ASC
      LIMIT ?
    `).all(Math.max(1, Math.floor(limit)));
    return rows.flatMap((row) => {
      const failure = decodeFailedEntry(parsePersistedJson(row.failure_json, 'failure'), 'failure');
      const relation = decodeFavoriteRelation(parsePersistedJson(row.relation_json, 'favorite relation'), 'favorite relation');
      if (!failure?.bvid || !relation?.bvid || !relation.userId || !Number.isInteger(Number(relation.mediaId))) return [];
      return [{
        userId: String(row.user_id || relation.userId),
        failure: {
          ...failure,
          bvid: String(failure.bvid),
          mediaId: Number(failure.mediaId || 0),
        },
        relation,
      }];
    });
  }

  upsertFailure(userId: string, entry: FailedEntry) { return this.recoveryRepository.upsertFailure(userId, entry); }

  deleteFailure(userId: string, mediaId: number, bvid: string) { return this.recoveryRepository.deleteFailure(userId, mediaId, bvid); }

  private replaceCooldowns(state: StateFile) { return this.recoveryRepository.replaceCooldowns(state); }

  getCooldown(kind: string, scopeId = "global") { return this.recoveryRepository.getCooldown(kind, scopeId); }

  listCooldowns(kind: string, activeAfter?: number) { return this.recoveryRepository.listCooldowns(kind, activeAfter); }

  setCooldown(kind: string, scopeId: string, untilAt: number, reason: string, payload: Record<string, unknown>) { return this.recoveryRepository.setCooldown(kind, scopeId, untilAt, reason, payload); }

  clearCooldown(kind: string, scopeId = "global") { return this.recoveryRepository.clearCooldown(kind, scopeId); }

  async backupTo(destination: string) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await this.db.backup(destination);
    const backup = new Database(destination, { readonly: true });
    try {
      const result = backup.pragma("integrity_check", { simple: true });
      if (result !== "ok") throw new Error(`SQLite backup integrity check failed: ${result}`);
    } finally {
      backup.close();
    }
    fs.rmSync(`${destination}-wal`, { force: true });
    fs.rmSync(`${destination}-shm`, { force: true });
  }

  clearStateAndJobs() {
    const transaction = this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM up_catalog;
        DELETE FROM archive_video_decisions;
        DELETE FROM archive_global_exclusions;
        DELETE FROM up_subscriptions;
        DELETE FROM failure_events;
        DELETE FROM jobs;
        DELETE FROM transfer_session_files;
        DELETE FROM transfer_sessions;
        DELETE FROM archive_deletion_items;
        DELETE FROM archive_deleted_sources;
        DELETE FROM archive_deletions;
        DELETE FROM archive_accounts;
        DELETE FROM path_migration_items;
        DELETE FROM path_migrations;
        DELETE FROM quality_upgrades;
        DELETE FROM remote_files;
        DELETE FROM download_sessions;
        DELETE FROM failures;
        DELETE FROM cooldowns;
        DELETE FROM folder_scans;
        DELETE FROM favorite_relations;
        DELETE FROM videos;
      `);
      this.deleteMeta("persistent_jobs_bootstrap_v1");
      this.deleteMeta("legacy_failure_classification_v1");
      this.deleteMeta("runtime_recovery_normalization_v2");
      this.deleteMeta(LEGACY_QUALITY_DOWNLOAD_JOBS_MARKER);
      this.deleteMeta(LEGACY_TEMP_CACHE_MARKER);
      this.deleteMeta(UNAVAILABLE_COVER_BACKFILL_MARKER);
      this.deleteMeta("path_migration_active");
    });
    transaction();
  }
}

export function archiveLegacyStateFile(statePath: string, archiveDir: string, summary?: Record<string, unknown>) {
  const raw = fs.readFileSync(statePath);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.mkdirSync(archiveDir, { recursive: true });
  const archivedPath = path.join(archiveDir, `state-json-${stamp}.json`);
  fs.writeFileSync(archivedPath, raw);
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
  fs.writeFileSync(`${archivedPath}.sha256`, `${sha256}  ${path.basename(archivedPath)}\n`, "utf8");
  fs.writeFileSync(`${archivedPath}.migration.json`, JSON.stringify({
    migratedAt: new Date().toISOString(),
    source: statePath,
    destination: "bfb.sqlite",
    sha256,
    summary,
  }, null, 2), "utf8");
  return { archivedPath, sha256 };
}

export function sqlitePaths(databasePath: string) {
  return [databasePath, `${databasePath}-wal`, `${databasePath}-shm`];
}
