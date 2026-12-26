import path from 'node:path';
import type { PersistentJobRecord } from '../database.js';
import { candidateScope, readCandidateProgress, type CandidateProgress } from '../candidate-progress.js';
import { fingerprint, storageIdentity } from '../failure-diagnosis.js';
import type { AppConfig } from '../config.js';
import type { inspectRemoteFileSize } from '../uploader.js';
import type { TransferSessionRepository } from '../repositories/transfer-sessions.js';
import { inspectRecoveryLocalFiles } from './recovery-local-files.js';
import { sameTransfer, verifyUploadSnapshot } from './partial-upload-resume.js';
import type { RecoveryAssessment } from './recovery-contracts.js';

interface Review {
  assessment: RecoveryAssessment;
  progress?: CandidateProgress;
  stillValid?: () => boolean;
}

export async function inspectCandidate(job: PersistentJobRecord, sessions: Pick<TransferSessionRepository,'get'|'listFiles'>,
  config: AppConfig, inspect: typeof inspectRemoteFileSize, now: number, current: ()=>boolean): Promise<Review> {
  const p = job.payload;
  const storage = storageIdentity(config);
  const scope = candidateScope(p,storage);
  const base: RecoveryAssessment = {kind:'manual_review', checkedAt:now, candidateEligible:false,
    localStatus:'unknown',remoteStatus:'unknown',summary:'候选目录或传输记录不完整，已保留现有文件。'};
  const blocked = (summary: string, extra: Partial<RecoveryAssessment> = {}): Review =>
    ({assessment:{...base,summary,...extra}});
  if (!scope || !p.conflictCandidateOnly || p.conflictCandidate || p.encodingRetry || p.historyOnly
    || p.legacyConflictSideEffectsStarted || p.userDisposition === 'abandoned' || p.lifecycleState === 'abandoned'
    || job.kind !== 'upload' || !Array.isArray(p.files) || !p.files.length) return {assessment:base};
  if (p.failureStorage && p.failureStorage !== storage) return blocked('存储配置已变化，请检查原候选所在的存储。');
  const local = inspectRecoveryLocalFiles(sessions,job);
  const {session,files} = local;
  base.localStatus = local.status;
  const selected = new Set(p.files);
  if (!session || session.generation !== p.sessionGeneration || session.remotePath !== p.remotePath
    || session.localDir !== p.localDir || session.bvid !== job.bvid || session.userId !== job.userId
    || session.mediaId !== job.mediaId || session.historyOnly || ['completed','superseded'].includes(session.phase)
    || files.length !== p.files.length || selected.size !== files.length
    || files.some(f=>!selected.has(f.relativePath))) return {assessment:base};
  let progress: CandidateProgress;
  try {
    progress = readCandidateProgress(p.candidateProgress,scope);
  } catch {
    return blocked('候选记录与当前传输批次不符，请检查原目录。');
  }
  const receipts = new Map(progress.files.map(f=>[f.relativePath,f]));
  const names = new Set<string>();
  const visible: CandidateProgress = {scope,files:[]};
  let missing: string | undefined;
  let unproven = 0;
  for (const file of files) {
    const receipt = receipts.get(file.relativePath);
    const name = receipt?.name || path.basename(file.relativePath);
    if (!name || names.has(name) || /[\\/]/.test(name) || ['.','..'].includes(name)
      || (receipt && receipt.size !== file.expectedSize) || !current()) return {assessment:base};
    names.add(name);
    const remote = await inspect(config,path.posix.join(String(p.conflictCandidateRemotePath),name),file.expectedSize);
    if (remote.status === 'verified') {
      if (!receipt) unproven++;
      visible.files.push({relativePath:file.relativePath,name,size:file.expectedSize,state:receipt?.state === 'confirmed' || !receipt ? 'confirmed' : 'verified'});
    } else if (remote.status === 'mismatch') {
      return blocked('候选目录中存在同名但大小不符的文件，请先核对。',{fileName:name,remoteStatus:'mismatch'});
    } else if (remote.status === 'unknown') {
      const category = remote.failure?.category || 'unknown';
      const summary = category === 'permission' ? '读取候选目录被拒绝，请检查登录状态和目录权限。'
        : category === 'unsupported' ? '存储不支持当前复核方式，请检查接口和挂载配置。'
        : '暂时无法确认候选文件状态，稍后自动复核。';
      return blocked(summary,{fileName:name,operation:'inspect',failureCategory:category,
        inspectionStatus:remote.failure?.status,
        nextCheckAt:['permission','unsupported'].includes(category) ? undefined : now+30*60_000});
    } else if (remote.status !== 'missing' || remote.parentStatus !== 'visible' || receipt) {
      return blocked(receipt ? '已记录的候选文件暂时不可见，等待复核，不会重复上传。' : '暂时无法确认候选目录中的文件，请检查存储连接。',
        {fileName:name,remoteStatus:receipt?'missing':'unknown',operation:'inspect',
          failureCategory:receipt?undefined:'unknown',nextCheckAt:now+30*60_000});
    } else missing ??= name;
  }
  const count = visible.files.length;
  const summary = '候选目录中有 '+count+'/'+files.length+' 个同名且大小一致的文件，'+
    (missing ? '还缺 '+(files.length-count)+' 个。' : '可以继续完成整组验证。');
  const snapshot = local.status === 'available' && await verifyUploadSnapshot(job, session, files, current);
  if (!snapshot || !sameTransfer(sessions, session, files)) {
    return blocked(summary+' 无法确认本地文件与下载清单一致，未授权续传。',{verifiedPages:count});
  }
  return {assessment:{...base,remoteStatus:missing ? count?'mixed':'missing' : 'verified',verifiedPages:count,
    fileName:missing,candidateReview:fingerprint(visible, snapshot.manifestId, snapshot.outputs),unprovenPages:unproven,
    summary:summary+(unproven ? ' 其中 '+unproven+' 个缺少上传回执，请确认来源后再继续。':'')},progress:visible,
    stillValid: () => snapshot.current() && sameTransfer(sessions, session, files)};
}
