import type { PersistedDownloadApiCooldown } from "../download-api-health.js";
import { type PlaybackAvailability } from "../playback.js";
import type { ExistingArchiveProof } from "../upload-preflight.js";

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

export interface ArchiveOrganization {
  storage: string;
  phase: 'ready' | 'copying' | 'grace' | 'empty' | 'done';
  hashes: string[];
  due: number;
  shortWait?: boolean;
  alternate?: boolean;
  discard?: boolean;
  retained?: string;
}

export interface RemoteConflictCandidateRecord {
  organization?: ArchiveOrganization;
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
  activeBeforeDetach?: boolean;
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
  upSubscriptions?: import('../repositories/up-subscriptions.js').UpSubscriptionSnapshot;
  schemaVersion?: number;
  processedByUser: Record<string, Record<string, ProcessedEntry>>;
  failedByUser?: Record<string, Record<string, FailedEntry>>;
  videos?: Record<string, VideoArchiveEntry>;
  relations?: Record<string, FavoriteRelation>;
  folderScans?: Record<string, FolderScanState>;
  userCooldowns?: Record<string, UserCooldown>;
  downloadApiCooldown?: PersistedDownloadApiCooldown;
}

export function nowIso() {
  return new Date().toISOString();
}

export function relationKey(userId: string, mediaId: number, bvid: string) {
  return `${userId}:${mediaId}:${bvid}`;
}

export function failedKey(mediaId: number, bvid: string) {
  return `${mediaId}:${bvid}`;
}

export function folderKey(userId: string, mediaId: number) {
  return `${userId}:${mediaId}`;
}

export interface DatabaseReplacementHandle {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
