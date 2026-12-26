import { inspectionKind } from './recovery-decision.js';
import { classifyRemoteFailure, type RemoteFailureCategory } from '../remote-file-resolver.js';
import { sanitizeUploadText } from '../upload-health.js';
import { recordRemoteVisibilityObservation } from '../recovery-policy.js';
import { AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT } from './retry-policy.js';
import { RECOVERY_AUTOMATION_INTERVAL_MS } from './recovery-automation.js';
import { readTaskFailure } from './task-failure.js';
import type { RecoveryAssessment } from './recovery-contracts.js';
export function describeInspectionFailure(now: number,
  localStatus: RecoveryAssessment["localStatus"],
  error: unknown,
  subject: string,
): RecoveryAssessment {
  const failure = classifyRemoteFailure(error);
  const statusByCategory: Record<RemoteFailureCategory, RecoveryAssessment["remoteStatus"]> = {
    transient: "transient",
    permission: "permission",
    unsupported: "unsupported",
    not_found: "unknown",
    conflict: "unknown",
    unknown: "unknown",
  };
  const detail = sanitizeUploadText(readTaskFailure(error).message || error, 180);
  const summary = failure.category === "transient"
    ? `暂时无法连接 AList / OpenList 复核${subject}；系统会在后台自动重试，不会重复上传或删除文件。${detail ? `（${detail}）` : ""}`
    : failure.category === "permission"
      ? `AList / OpenList 拒绝了${subject}的只读复核，请检查存储认证；系统不会继续上传或删除文件。${detail ? `（${detail}）` : ""}`
      : failure.category === "unsupported"
        ? `AList / OpenList 不支持当前${subject}复核方法，需要人工确认后再处理。${detail ? `（${detail}）` : ""}`
        : `AList / OpenList 返回了无法安全分类的${subject}错误，需要人工复核；系统不会猜测远端状态。${detail ? `（${detail}）` : ""}`;
  return {
    kind: inspectionKind[failure.category],
    checkedAt: now,
    nextCheckAt: failure.category === "transient" ? now + RECOVERY_AUTOMATION_INTERVAL_MS : undefined,
    localStatus,
    remoteStatus: statusByCategory[failure.category],
    failureCategory: failure.category, inspectionStatus: failure.status,
    operation: "inspect",
    summary,
  };
}

export type DownloadReadiness = 'eligible' | 'source_wait' | 'account_required' | 'stopped' | 'exhausted';

export function recoveryDownloadPlan(readiness: DownloadReadiness, allow: boolean, localStatus: RecoveryAssessment['localStatus'],
  previous: RecoveryAssessment | null, now: number, remoteMissing: boolean):
  {action: 'preserve' | 'queue' | 'review'} | {action: 'wait'; assessment: RecoveryAssessment} {
  const base = { checkedAt: now, localStatus, remoteStatus: remoteMissing ? 'missing' as const : 'unknown' as const };
  // A confirmed remote absence plus a lost local file has a dedicated repair
  // action. Exhaustion changes the message, not that action or its evidence.
  if (remoteMissing && readiness !== 'eligible' && readiness !== 'source_wait') return {action: 'review'};
  switch (readiness) {
    case 'eligible':
      if (allow) return {action: remoteMissing ? 'queue' : 'preserve'};
      if (remoteMissing) return {action: 'review'};
      return {action: 'wait', assessment: {...base, kind: 'recovery_evidence_wait',
        nextCheckAt: now + RECOVERY_AUTOMATION_INTERVAL_MS,
        summary: '旧任务缺少完整传输记录，原文件已保留，等待后台复核。'}};
    case 'source_wait':
      return {action: 'wait', assessment: {...base, kind: 'recovery_source_wait',
        ...recordRemoteVisibilityObservation(previous, now),
        summary: '当前来源暂不可用，已有文件保留，等待访问探测恢复后再继续独立下载。'}};
    case 'exhausted':
      return {action: 'wait', assessment: {...base, kind: 'download_retry_exhausted',
        summary: `自动下载恢复额度已用完（上限 ${AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT} 次），请检查失败原因后再重试。`}};
    case 'account_required':
      return {action: 'wait', assessment: {...base, kind: 'download_account_required',
        summary: '当前没有可用的下载账号，任务与文件保留，需恢复账号授权后再继续。'}};
    case 'stopped':
      return {action: 'wait', assessment: {...base, kind: 'manual_review',
        summary: '收藏来源已停止或解除关联，未自动重建任务，已有文件保留。'}};
  }
}
