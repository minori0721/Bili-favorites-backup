import { inspectCandidate } from './candidate-review.js';
import path from 'node:path';
import { isRecord } from '../shared/api/value.js';
import { storageIdentity } from '../failure-diagnosis.js';
import type { AppConfig } from '../config.js';
import type { PersistentJobRecord } from '../database.js';
import type { JobRepository } from '../repositories/jobs.js';
import type { TransferSessionRepository } from '../repositories/transfer-sessions.js';
import type { inspectRemoteFileSize } from '../uploader.js';
import type { RecoveryIssueActionId } from '../recovery-policy.js';
import type { RecoveryIssue } from './recovery-contracts.js';
import type { RecoveryActionResult } from './recovery-action-contracts.js';
import type { RecoveryLockAccess } from './recovery-work.js';
import { unchangedUploadSnapshot } from './partial-upload-resume.js';
import { inspectRecoveryLocalFiles } from './recovery-local-files.js';

interface Dependencies {
  jobs: Pick<JobRepository,'findById'|'wakeManualJob'|'wakeQuotaUpload'|'delayQuotaUpload'>;
  sessions: Pick<TransferSessionRepository,'get'|'listFiles'>;
  locks: RecoveryLockAccess;
  config(): AppConfig;
  inspect: typeof inspectRemoteFileSize;
  current(): boolean;
  eligible(job: PersistentJobRecord): boolean;
  issues(): RecoveryIssue[];
  recheck(id:string): Promise<unknown>;
  dispatch(): void;
}

async function resumeMissing(deps: Dependencies, job: PersistentJobRecord) {
  try {
    return await inspectAndResume(deps, job);
  } catch (error) {
    // Treat unavailable files and interrupted remote reads as skipped. A
    // database or programming error must still reach the request boundary.
    if (error instanceof Error && 'code' in error &&
      ['ENOENT','EACCES','EPERM','ELOOP','ENOTDIR','ETIMEDOUT','ECONNRESET','ECONNREFUSED'].includes(String(error.code))) return false;
    throw error;
  }
}

async function inspectAndResume(deps: Dependencies, job: PersistentJobRecord) {
  const p = job.payload;
  if (p.conflictCandidateOnly && !p.conflictCandidate && p.awaitingManualRecovery && deps.eligible(job)
    && ['failed','manual_wait'].includes(job.status) && isRecord(p.recoveryAssessment)) {
    const config = deps.config();
    const current = () => deps.current() && storageIdentity(deps.config()) === storageIdentity(config)
      && JSON.stringify(deps.jobs.findById(job.id)) === JSON.stringify(job);
    const {assessment,progress} = await inspectCandidate(job,deps.sessions,config,deps.inspect,Date.now(),current);
    if (!progress || !current() || !deps.eligible(job) || assessment.candidateReview !== p.recoveryAssessment.candidateReview) return false;
    const session = deps.sessions.get(String(p.sessionId));
    if (!session || session.generation !== p.sessionGeneration || ['completed','superseded'].includes(session.phase)
      || !unchangedUploadSnapshot(session,deps.sessions.listFiles(session.id,session.generation))) return false;
    return !!deps.jobs.wakeManualJob(job.id,{candidateProgress:progress, quotaReviewDue:undefined, awaitingManualRecovery:false,
      failureStorage:storageIdentity(config), resumeOnly:false,allowReupload:false,reuploadAuthorizedFiles:[],
      recoveryAssessment:undefined,recoveryEvidenceChecked:false,verifiedPages:progress.files.length,
      lifecycleState:'conflict_candidate'});
  }
  if (job.kind !== 'upload' || !p.awaitingManualRecovery || !['failed','manual_wait'].includes(job.status)
    || p.conflictCandidateOnly || p.conflictCandidate || p.historyOnly || p.encodingRetry || p.legacyConflictSideEffectsStarted
    || p.userDisposition === 'abandoned' || p.lifecycleState === 'abandoned' || !deps.eligible(job)) return false;
  const local = inspectRecoveryLocalFiles(deps.sessions,job);
  const {session,files} = local;
  if (local.status !== 'available' || !session || session.historyOnly || ['completed','superseded'].includes(session.phase)
    || session.generation !== p.sessionGeneration || session.bvid !== job.bvid || session.userId !== job.userId
    || session.mediaId !== job.mediaId || session.remotePath !== p.remotePath || session.localDir !== p.localDir
    || !Array.isArray(p.files) || p.files.length !== files.length || !unchangedUploadSnapshot(session,files)) return false;
  const selected = new Set(p.files);
  const missing: string[] = [];
  for (const file of files) {
    if (!selected.has(file.relativePath) || path.posix.dirname(file.finalPath) !== session.remotePath
      || !deps.current() || p.failureStorage !== storageIdentity(deps.config())) return false;
    const remote = await deps.inspect(deps.config(),file.finalPath,file.expectedSize);
    if (remote.status === 'verified' && file.putAcceptedAt) continue;
    if (remote.status !== 'missing' || remote.parentStatus !== 'visible' || file.putAcceptedAt
      || file.status === 'verified' || file.status === 'awaiting_remote') return false;
    missing.push(file.relativePath);
  }
  const live = deps.jobs.findById(job.id);
  if (!missing.length || !deps.current() || !live || JSON.stringify(live) !== JSON.stringify(job)
    || !deps.eligible(live) || storageIdentity(deps.config()) !== p.failureStorage
    || deps.sessions.get(session.id)?.generation !== session.generation
    || deps.sessions.get(session.id)?.phase !== session.phase
    || JSON.stringify(deps.sessions.listFiles(session.id,session.generation)) !== JSON.stringify(files)
    || !unchangedUploadSnapshot(session,files)) return false;
  return !!deps.jobs.wakeManualJob(job.id,{awaitingManualRecovery:false, quotaReviewDue:undefined, exhaustedNormalUpload:undefined,
    recoveryAssessment:undefined, resumeOnly:true, allowReupload:false, reuploadAuthorizedFiles:missing});
}

// A batch is a fixed selection of revisions. Never act on items added by polling.
export async function runRecoveryBatch(deps:Dependencies, anchor:string, action:RecoveryIssueActionId, targets:unknown):Promise<RecoveryActionResult> {
  const invalid = {ok:false as const,status:409,message:'任务或可用操作已变化，请刷新后重试'};
  if (!Array.isArray(targets) || !targets.length || targets.length > 100
    || !['recheck','resume_missing','quota_retry','quota_later'].includes(action)) return invalid;
  const issues = new Map(deps.issues().map(issue => [issue.id,issue]));
  const first = issues.get(anchor);
  if (!first || (targets.length > 1 && !first.groupKey)) return invalid;
  const selected = new Map<string,PersistentJobRecord>();
  for (const target of targets) {
    if (!isRecord(target) || typeof target.id !== 'string' || !target.id.startsWith('upload.')) return invalid;
    const item = issues.get(target.id);
    if (!item?.revision || item.revision !== target.revision || item.groupKey !== first.groupKey
      || item.busy || !item.availableActions.some(a=>a.id===action)) return invalid;
    const id = target.id.slice(7);
    const job = deps.jobs.findById(id);
    if (!job || selected.has(id)) return invalid;
    selected.set(id, job);
  }
  if (!selected.has(anchor.slice(7)) || !deps.current()) return invalid;
  let processed = 0;
  for (const [id,job] of selected) {
    if (!deps.current()) break;
    if (deps.locks.has(id) || JSON.stringify(job) !== JSON.stringify(deps.jobs.findById(id))) continue;
    if (!(action === 'resume_missing' && job.payload.conflictCandidateOnly && !job.payload.failureStorage)
      && job.payload.failureStorage !== storageIdentity(deps.config())) continue;
    if (action === 'recheck') {
      const result = await deps.recheck(id);
      if (isRecord(result) && result.changed === true) processed++;
      continue;
    }
    deps.locks.add(id);
    try {
      const changed = action === 'quota_later' ? deps.jobs.delayQuotaUpload(id,job.notBefore,job.notBefore+3600000)
        : action === 'quota_retry' ? deps.jobs.wakeQuotaUpload(id,job.notBefore) : await resumeMissing(deps,job);
      if (changed) processed++;
      else if (action === 'resume_missing' && selected.size === 1 && job.payload.conflictCandidateOnly) {
        return {...invalid,message:'候选文件或任务状态已变化，请重新检查候选目录'};
      }
    } finally { deps.locks.delete(id); }
  }
  if (processed && deps.current() && (action === 'resume_missing' || action === 'quota_retry')) deps.dispatch();
  return {ok:true,processed,skipped:selected.size-processed,issues:deps.issues()};
}
