import type { BackupStatus, FailedEntry } from '../state.js';

export const ACTIVE_BACKUP_STATUSES = new Set<BackupStatus>([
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

export function aggregateBackupStatus(statuses: BackupStatus[]) {
  return statuses.find(status => ACTIVE_BACKUP_STATUSES.has(status))
    ?? RELATION_BACKUP_PRIORITY.find(status => statuses.includes(status));
}

export function canScheduleBackup(status: BackupStatus, failed?: FailedEntry, cycleStartedAt?: string) {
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
  return status === 'discovered' || status === 'missing' || status === 'failed';
}
