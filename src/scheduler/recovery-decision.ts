import type { RemoteFailureCategory, RemoteFailureInfo } from '../remote-file-resolver.js';
import type { RecoveryAssessment } from './recovery-contracts.js';

interface Observation {
  status: 'verified' | 'missing' | 'mismatch' | 'unknown';
  parentStatus?: 'visible' | 'missing' | 'unknown';
  failure?: RemoteFailureInfo;
}

const priority: Record<RemoteFailureCategory, number> = {
  permission: 6, unsupported: 5, transient: 4, conflict: 3, not_found: 2, unknown: 1,
};

export const inspectionKind: Record<RemoteFailureCategory, RecoveryAssessment['kind']> = {
  transient: 'remote_connection', permission: 'remote_permission', unsupported: 'remote_unsupported',
  conflict: 'remote_unknown', not_found: 'remote_unknown', unknown: 'remote_unknown',
};

// A secondary failure can veto a write even when another error owns the message.
export function assessRemoteGroup<T extends Observation>(rows: readonly T[]) {
  let primary: T | undefined;
  let mismatch: T | undefined;
  let verified = 0, missing = 0;
  let candidateSafe = rows.length > 0;
  for (const row of rows) {
    if (row.parentStatus !== 'visible') candidateSafe = false;
    if (row.status === 'verified') verified++;
    if (row.status === 'missing') missing++;
    if (row.status === 'mismatch') {
      mismatch ??= row;
      candidateSafe = false;
    }
    if (row.status !== 'unknown') continue;
    const category = row.failure?.category ?? 'unknown';
    if (!primary || priority[category] > priority[primary.failure?.category ?? 'unknown']) primary = row;
    if (category === 'permission' || category === 'transient') candidateSafe = false;
  }
  const category = primary?.failure?.category ?? 'unknown';
  return {
    primary, mismatch, candidateSafe, kind: inspectionKind[category],
    retry: !!primary && category === 'transient',
    complete: rows.length > 0 && verified === rows.length,
    partial: verified > 0 && missing > 0,
    allMissing: rows.length > 0 && missing === rows.length,
  };
}

export function missingUploadReview(quota: boolean, needsRepair: boolean, files: readonly {
  putAcceptedAt?: number; status: string;
}[]) {
  if (!files.length || files.some(f => f.putAcceptedAt || f.status === 'verified' || f.status === 'awaiting_remote')) return;
  if (quota) return 'quota';
  if (needsRepair) return 'repair';
}
