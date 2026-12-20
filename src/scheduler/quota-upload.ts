import { UploadTask, type QualityUpgradeUploadReplaceTask } from '../tasks.js';
import type { UploadFailureInfo } from '../upload-health.js';
import type { JobRepository } from '../repositories/jobs.js';
import { storageIdentity } from '../failure-diagnosis.js';
import { dailyUploadDelay } from './retry-policy.js';
import { logManager } from '../logger.js';

interface Dependencies {
  jobStore: Pick<JobRepository, 'findById' | 'defer'>;
  leaseOwner: string;
  now(): number;
  random(): number;
}

// Defer the current phase without consuming an attempt or creating a replacement job.
export function deferQuotaUpload(deps: Dependencies, task: UploadTask | QualityUpgradeUploadReplaceTask,
  failure: UploadFailureInfo, checkpoint: Record<string, unknown> = {}) {
  const live = task.persistentJobId && deps.jobStore.findById(task.persistentJobId);
  if (!live || live.leaseOwner !== deps.leaseOwner) return;
  const round = Math.min(4, (Number(live.payload.dailyQuotaRound) || 0) + 1);
  const retryAt = deps.now() + dailyUploadDelay(round, deps.random);
  const upload = task instanceof UploadTask ? task : undefined;
  const config = task instanceof UploadTask ? task.config : task.control.config;
  const candidate = upload?.conflictCandidateAttempted;
  const files = upload?.sessionId && !candidate
    ? upload.transferSessionStore?.listFiles(upload.sessionId, upload.sessionGeneration) : undefined;
  const progress = candidate && upload.files?.length
    ? ' · 候选已确认 '+Number(live.payload.verifiedPages || 0)+'/'+upload.files.length+' 个分 P'
    : files && files.length > 1
      ? ' · 已确认 '+files.filter(file => file.status === 'verified').length+'/'+files.length+' 个分 P' : '';
  const reviewOnly = upload?.reuploadPermissionUsed && !candidate && !upload.encodingRetry;
  const summary = '网盘每日流量已达上限，等待额度恢复' + progress + (reviewOnly ? '，届时先复核远端' : '');
  if (!deps.jobStore.defer(live.id, deps.leaseOwner, summary, retryAt, {
    ...live.payload, ...checkpoint, failureCause:'quota', failureStatus:failure.status,
    failureStorage:storageIdentity(config), failureTransport:config.uploadTransport || 'webdav',
    failureStage:candidate ? 'candidate' : live.kind,
    ...(reviewOnly ? {quotaReviewOnly:true,allowReupload:false,reuploadAuthorizedFiles:[],resumeOnly:true} : {}),
    dailyQuotaRound:round, dailyQuotaRetryAt:retryAt, remoteErrorCode:failure.remoteErrorCode,
  })) return;
  logManager.push({timestamp:new Date().toISOString(),type:'upload',level:'warn',bvid:task.bvid,
    summary:task.bvid+' '+summary,raw:failure.remoteErrorCode+' next='+new Date(retryAt).toISOString(),simpleVisible:true});
  return retryAt;
}
