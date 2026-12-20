import { isRecord } from '../shared/api/value.js';
import { candidateScope } from '../candidate-progress.js';
import type { PersistentJobRecord } from '../database.js';
import { causeAdvice, causeLabel, diagnose, fingerprint, knownCode, readCause, inspectionCause, needsUploadRepair } from '../failure-diagnosis.js';
import { actions, type RecoveryIssueAction } from '../recovery-policy.js';
import type { RecoveryIssue } from './recovery-contracts.js';

const repairable = new Set(['quota','flow','rate','concurrency','capacity','grant','login','permission',
  'local_permission','proxy','path','network','service','session','name','length','disk','unknown']);

export function diagnosedUpload(job: PersistentJobRecord, issue: RecoveryIssue, currentStorage?: string) {
  const p = job.payload;
  const code = knownCode(issue.remoteErrorCode);
  const stored = readCause(p.failureCause);
  const cause = stored && stored !== 'unknown' ? stored : diagnose({remoteErrorCode:code,kind:issue.kind});
  const stage = p.failureStage === 'candidate' || p.conflictCandidateOnly ? 'candidate' : job.kind;
  const transport = p.failureTransport === 'openlist' ? 'OpenList API' : p.failureTransport === 'webdav' ? 'WebDAV' : undefined;
  const revision = fingerprint(job.id, job.status, job.updatedAt, job.notBefore, p.sessionId, p.sessionGeneration,
    p.failureStorage, p.remotePath, p.files, p.localDir, p.userDisposition, p.lifecycleState, p.conflictCandidateOnly, p.conflictCandidateRemotePath, p.candidateProgress, cause, issue.kind, p.recoveryAssessment);
  const base = {...issue, stage, transport, revision, remoteErrorCode:code};
  const review = isRecord(p.recoveryAssessment) ? p.recoveryAssessment : {};
  const candidate = Boolean(p.conflictCandidateOnly && !p.conflictCandidate && !p.encodingRetry);
  const checked = review.kind === 'manual_review' && p.recoveryEvidenceChecked === true;
  const current = inspectionCause({...review,kind:issue.kind},candidate && checked);
  if (current && !issue.busy && (candidate || ((stored || code) && stage === 'upload' && !p.encodingRetry && !p.conflictCandidate))) {
    const recheck = candidate ? {...actions.recheck(),label:'重新检查候选目录'} : actions.recheck();
    const availableActions = ['login','permission','unsupported'].includes(current)
      ? [actions.openSettings(),recheck] : [recheck];
    if (candidate || issue.disposition === 'action_required') availableActions.push(actions.abandonAttempt());
    const previous = cause === 'quota' ? '上次上传因达到每日流量上限暂停。'
      : (stored || code) && cause !== 'unknown' && cause !== current ? '上次上传遇到的问题为“'+causeLabel(cause)+'”。' : '';
    const detail = typeof review.summary === 'string' ? review.summary : issue.summary;
    return {...base,cause:current,remoteErrorCode:undefined,
      title:current === 'unknown' ? '暂时无法确认远端文件' : causeLabel(current),
      summary:detail+previous,availableActions,recommendedAction:availableActions[0],
      fileName:candidate && !review.fileName ? undefined : issue.fileName};
  }
  if (candidate && !issue.busy) {
    const complete = checked && review.remoteStatus === 'verified' && typeof review.candidateReview === 'string';
    const repair = !complete && needsUploadRepair(cause);
    const title = cause === 'quota' ? '上次上传超出每日流量限额'
      : (stored || code) && cause !== 'unknown' ? causeLabel(cause) : '隔离候选上传未完成';
    const availableActions: RecoveryIssueAction[] = [{...actions.recheck(),label:'重新检查候选目录'}];
    if (repair && !['disk','local_permission','flow'].includes(cause)) availableActions.unshift(actions.openSettings());
    if ((complete || !['name','length','size'].includes(cause)) && checked && typeof review.candidateReview === 'string' && currentStorage
      && candidateScope(p,currentStorage) && (!p.failureStorage || currentStorage === p.failureStorage)
      && ['failed','manual_wait'].includes(job.status)) {
      availableActions.splice(repair ? availableActions.length : 0,0,{id:'resume_missing',
        label:complete ? '验证完整候选' : repair ? '处理后继续候选' : '继续现有候选',
        description:(repair ? '请先确认上传限制已解除。' : '') + (review.unprovenPages ? '将沿用候选目录中缺少回执的同名同大小文件，请先确认这些文件属于本次任务。' : '')
          + '仅补传复核后仍缺失的文件。整组验证完成且没有已验证的旧归档时，将自动采用此候选。'});
    }
    availableActions.push(actions.abandonAttempt());
    return {...base, title:complete?'候选文件已全部可见':title, cause, disposition:'action_required' as const,
      totalPages:Array.isArray(p.files)?p.files.length:undefined,
      verifiedPages:checked && typeof review.verifiedPages === 'number' ? review.verifiedPages : undefined,
      summary:(!complete && cause !== 'quota' && stored && cause !== 'unknown' ? causeAdvice(cause) : '')
        + (checked && typeof review.summary === 'string' ? review.summary : '已有隔离候选，请先检查候选目录，确认剩余文件。'),
      fileName:checked && typeof review.fileName === 'string' ? issue.fileName : undefined,
      recommendedAction:availableActions[0],availableActions};
  }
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
    && issue.disposition === 'action_required' && !['name','length'].includes(cause)) {
    available.push({id:'resume_missing',label:needsUploadRepair(cause)?'处理后复核并续传':'复核并续传',description:'仅补传本次任务确认缺失的文件，已收到上传回执的文件不会重传。'});
  }
  if (issue.disposition === 'action_required') available.push(actions.abandonAttempt());
  const groupKey = safeScope && cause !== 'unknown' && issue.disposition === 'action_required'
    ? fingerprint(p.failureStorage, p.remotePath, job.userId, stage, cause, code, issue.kind, available.map(a=>a.id)) : undefined;
  return {...base, cause, groupKey, title:causeLabel(cause),
    summary:(p.quotaReviewDue ? '上次续传遇到限额。复核后仍有缺失时，请确认是否继续。' : causeAdvice(cause)) + (issue.kind === 'partial_remote_state' ? ' 已确认的分 P 将保留。' : ''),
    availableActions: available, recommendedAction:available[0]};
}

export function quotaIssue(job: PersistentJobRecord, currentStorage?: string): RecoveryIssue {
  const p = job.payload;
  const stage = p.conflictCandidateOnly || p.failureStage === 'candidate' ? 'candidate' : job.kind;
  const same = currentStorage && p.failureStorage === currentStorage;
  const reviewOnly = p.quotaReviewOnly === true;
  const available: RecoveryIssueAction[] = same ? [
    {id:'quota_retry',label:reviewOnly?'提前复核':'立即重试',description:reviewOnly?'结束等待，只安排远端复核。':'提前结束等待，按原上传进度继续。'},
    {id:'quota_later',label:'延后 1 小时',description:'在原重试时间上再增加 1 小时。'},
  ] : [actions.openSettings()];
  const groupKey = same && stage === 'upload' && !p.encodingRetry && job.userId && typeof p.remotePath === 'string' && p.remotePath.startsWith('/')
    ? fingerprint(currentStorage,p.remotePath,job.userId,stage,'quota','waiting',reviewOnly) : undefined;
  const code = knownCode(p.remoteErrorCode);
  return {id:'upload.'+job.id, kind:'manual_review', cause:'quota', stage, groupKey,
    revision:fingerprint(job.id,job.updatedAt,job.notBefore,p.sessionId,p.sessionGeneration,p.failureStorage,p.remotePath,groupKey),
    transport:p.failureTransport === 'openlist' ? 'OpenList API' : 'WebDAV',
    severity:'info', disposition:'background', title:causeLabel('quota'),
    bvid:job.bvid, videoTitle:typeof p.videoTitle === 'string' ? p.videoTitle : undefined,
    folderTitle:typeof p.folderTitle === 'string' ? p.folderTitle : undefined,
    summary:reviewOnly ? '本次续传授权已使用，等待结束后将先复核远端，不会自动重复写入。'
      : (stage === 'candidate' ? '隔离候选已确认 '+Number(p.verifiedPages || 0)+'/'+(Array.isArray(p.files)?p.files.length:'?')+' 个分 P。' : '') + causeAdvice('quota'), occurredAt:job.updatedAt, nextAutomaticCheckAt:job.notBefore,
    protectedFacts:['等待期间保留本地文件和传输进度'], remoteErrorCode:code,
    recommendedAction:available[0],availableActions:available,
    safeDiagnostic:JSON.stringify({stage,cause:'quota',code,nextCheckAt:job.notBefore},null,2)};
}
