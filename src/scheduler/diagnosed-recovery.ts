import type { PersistentJobRecord } from '../database.js';
import { causeAdvice, causeLabel, diagnose, fingerprint, knownCode, readCause } from '../failure-diagnosis.js';
import { actions, type RecoveryIssueAction } from '../recovery-policy.js';
import type { RecoveryIssue } from './recovery-contracts.js';

const repairable = new Set(['quota','flow','rate','concurrency','capacity','grant','login','permission',
  'proxy','path','network','service','session','name','length','disk','unknown']);

export function diagnosedUpload(job: PersistentJobRecord, issue: RecoveryIssue, currentStorage?: string) {
  const p = job.payload;
  const code = knownCode(issue.remoteErrorCode);
  const stored = readCause(p.failureCause);
  const cause = stored && stored !== 'unknown' ? stored : diagnose({remoteErrorCode:code,kind:issue.kind});
  const stage = p.failureStage === 'candidate' || p.conflictCandidateOnly ? 'candidate' : job.kind;
  const transport = p.failureTransport === 'openlist' ? 'OpenList API' : p.failureTransport === 'webdav' ? 'WebDAV' : undefined;
  const revision = fingerprint(job.id, job.status, job.updatedAt, job.notBefore, p.sessionId, p.sessionGeneration,
    p.failureStorage, p.remotePath, p.files, p.localDir, p.userDisposition, p.lifecycleState, cause, issue.kind, p.recoveryAssessment);
  const base = {...issue, stage, transport, revision, remoteErrorCode:code};
  // A known file conflict, local change or incomplete proof always takes priority
  // over the original network error. Preserve actions for legacy recovery jobs.
  if ((!stored && !code) || issue.busy || stage !== 'upload' || p.encodingRetry || p.conflictCandidate ||
    !repairable.has(cause) || !['manual_review','remote_write_rejected','partial_remote_state','remote_unknown',
      'remote_permission','remote_unsupported','remote_connection'].includes(issue.kind)
    || !issue.availableActions.some(action => action.id === 'abandon_attempt' || action.id === 'recheck')) return base;
  const safeScope = ['manual_wait','failed'].includes(job.status) && !!currentStorage && p.failureStorage === currentStorage && !!job.userId
    && typeof p.remotePath === 'string' && p.remotePath.startsWith('/') && !p.legacyConflictSideEffectsStarted;
  const settings = ['capacity','grant','permission','proxy','login','path','disk','name','length','concurrency'].includes(cause);
  const available: RecoveryIssueAction[] = settings ? [actions.openSettings(), actions.recheck()] : [actions.recheck()];
  if (safeScope && p.sessionId && p.sessionGeneration && !p.recoveryProjection && !p.historyOnly
    && issue.disposition === 'action_required' && !['name','length','disk'].includes(cause)) {
    available.push({id:'resume_missing',label:'复核并续传',description:'仅补传本次任务确认缺失的文件，已收到上传回执的文件不会重传。'});
  }
  if (issue.disposition === 'action_required') available.push(actions.abandonAttempt());
  const groupKey = safeScope && cause !== 'unknown' && issue.disposition === 'action_required'
    ? fingerprint(p.failureStorage, p.remotePath, job.userId, stage, cause, code, issue.kind, available.map(a=>a.id)) : undefined;
  return {...base, cause, groupKey, title:causeLabel(cause),
    summary:causeAdvice(cause) + (issue.kind === 'partial_remote_state' ? ' 已确认的分 P 将保留。' : ''),
    availableActions: available, recommendedAction:available[0]};
}

export function quotaIssue(job: PersistentJobRecord, currentStorage?: string): RecoveryIssue {
  const p = job.payload;
  const stage = p.conflictCandidateOnly || p.failureStage === 'candidate' ? 'candidate' : job.kind;
  const same = currentStorage && p.failureStorage === currentStorage;
  const available: RecoveryIssueAction[] = same ? [
    {id:'quota_retry',label:'立即重试',description:'提前结束等待，按原上传进度继续。'},
    {id:'quota_later',label:'延后 1 小时',description:'在原重试时间上再增加 1 小时。'},
  ] : [actions.openSettings()];
  const groupKey = same && stage === 'upload' && job.userId && typeof p.remotePath === 'string' && p.remotePath.startsWith('/')
    ? fingerprint(currentStorage,p.remotePath,job.userId,stage,'quota','waiting') : undefined;
  const code = knownCode(p.remoteErrorCode);
  return {id:'upload.'+job.id, kind:'manual_review', cause:'quota', stage, groupKey,
    revision:fingerprint(job.id,job.updatedAt,job.notBefore,p.sessionId,p.sessionGeneration,p.failureStorage,p.remotePath,groupKey),
    transport:p.failureTransport === 'openlist' ? 'OpenList API' : 'WebDAV',
    severity:'info', disposition:'background', title:causeLabel('quota'),
    bvid:job.bvid, videoTitle:typeof p.videoTitle === 'string' ? p.videoTitle : undefined,
    folderTitle:typeof p.folderTitle === 'string' ? p.folderTitle : undefined,
    summary:causeAdvice('quota'), occurredAt:job.updatedAt, nextAutomaticCheckAt:job.notBefore,
    protectedFacts:['等待期间保留本地文件和传输进度'], remoteErrorCode:code,
    recommendedAction:available[0],availableActions:available,
    safeDiagnostic:JSON.stringify({stage,cause:'quota',code,nextCheckAt:job.notBefore},null,2)};
}
