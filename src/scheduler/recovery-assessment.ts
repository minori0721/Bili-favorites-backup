import { causeLabel, readCause, storageIdentity, needsUploadRepair } from '../failure-diagnosis.js';
import { inspectCandidate } from './candidate-review.js';
import path from 'node:path';
import type { PersistentJobRecord } from '../database.js';
import type { JobRepository } from '../repositories/jobs.js';
import type { TransferSessionRepository } from '../repositories/transfer-sessions.js';
import type { ConfigStore } from '../config.js';
import type { ExistingArchiveProof } from '../upload-preflight.js';
import type { inspectRemoteFileSize } from '../uploader.js';
import { classifyRemoteFailure, type RemoteFailureCategory, type RemoteFailureInfo } from '../remote-file-resolver.js';
import { sanitizeUploadText } from '../upload-health.js';
import { recordRemoteVisibilityObservation } from '../recovery-policy.js';
import { AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT, isDailyUploadQuota } from './retry-policy.js';
import { RECOVERY_AUTOMATION_INTERVAL_MS } from './recovery-automation.js';
import { readTaskFailure } from './task-failure.js';
import type { RecoveryAssessment } from './recovery-contracts.js';
import type { RecoveryLockAccess } from './recovery-work.js';
import { PersistedDomainDecodeError } from '../repositories/domain-decoders.js';
import { decodeRecoveryFiles } from './recovery-projection.js';
import { RecoveryEvidencePreservationError, type RecoveryEvidenceResult } from './recovery-evidence-rebuild.js';
import { canResumePartialUpload } from './partial-upload-resume.js';
import { contentProofForFile, decodeUploadContentProof, type UploadFileContent } from '../upload-content-proof.js';
import { createRemoteContentReader, type RemoteContentReader } from '../remote-content-inspection.js';
type Session = NonNullable<ReturnType<TransferSessionRepository['get']>>;
type Files = ReturnType<TransferSessionRepository['listFiles']>;
interface Dependencies {
  jobStore: Pick<JobRepository, 'findById' | 'complete'>;
  transferSessions: Pick<TransferSessionRepository, 'get' | 'listFiles' | 'supersede'>;
  configStore: Pick<ConfigStore, 'get'>;
  recoveryJobLocks: RecoveryLockAccess;
  remoteFileInspector: typeof inspectRemoteFileSize;
  remoteContentReader?: RemoteContentReader;
  now(): number;
  atomic<T>(work: () => T): T;
  canRun(): boolean;
  generation(): number;
  rebuildEvidence(job: PersistentJobRecord): Promise<RecoveryEvidenceResult>;
  preserveForReprobe(job: PersistentJobRecord): Promise<RecoveryEvidenceResult>;
  downloadReadiness(job: PersistentJobRecord, userInitiated?: boolean): 'eligible' | 'source_wait' | 'account_required' | 'stopped' | 'exhausted';
  resumeUpload(job: PersistentJobRecord): boolean;
  recoveryAssessment(payload: unknown): RecoveryAssessment | null;
  captureExistingArchiveProof(userId: string, mediaId: number, bvid: string): ExistingArchiveProof | undefined;
  isVerifiedArchiveProofForRecovery(job: Pick<PersistentJobRecord, 'payload'>, proof: ExistingArchiveProof): boolean;
  updateRecoveryAssessment(jobId: string, assessment: RecoveryAssessment): boolean;
  inspectRecoveryLocalFiles(job: PersistentJobRecord): { status: RecoveryAssessment['localStatus']; session: Session | null; files: Files };
  persistedExistingArchiveProof(payload: unknown): ExistingArchiveProof | null;
  finalizeRetainedArchiveRecovery(job: PersistentJobRecord, proof: ExistingArchiveProof): boolean;
  finalizeVerifiedRecovery(job: PersistentJobRecord, session: Session, files: Files, confirmedContent?: readonly UploadFileContent[]): boolean;
  startConflictCandidate(jobId: string, automatic: boolean): { ok: boolean };
  queueFreshDownloadForRecovery(job: PersistentJobRecord, status: RecoveryAssessment['localStatus'], initiated: boolean): boolean;
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {};
}
/** Evaluates evidence without issuing uploads; actions go through explicit recovery admission. */
export function createRecoveryAssessmentService(deps: Dependencies) {
  function buildRemoteRecoveryAssessment(
    localStatus: RecoveryAssessment["localStatus"],
    error: unknown,
    subject: string,
  ): RecoveryAssessment {
    const failure = classifyRemoteFailure(error);
    const kindByCategory: Record<RemoteFailureCategory, RecoveryAssessment["kind"]> = {
      transient: "remote_connection",
      permission: "remote_permission",
      unsupported: "remote_unsupported",
      not_found: "remote_unknown",
      conflict: "remote_unknown",
      unknown: "remote_unknown",
    };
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
      kind: kindByCategory[failure.category],
      checkedAt: deps.now(),
      nextCheckAt: failure.category === "transient" ? deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS : undefined,
      localStatus,
      remoteStatus: statusByCategory[failure.category],
      failureCategory: failure.category, inspectionStatus: failure.status,
      operation: "inspect",
      summary,
    };
  }

  function sourceWaitAssessment(localStatus: RecoveryAssessment['localStatus'], previous: RecoveryAssessment | null): RecoveryAssessment {
    const observation = recordRemoteVisibilityObservation(previous, deps.now());
    return { kind: 'recovery_source_wait', checkedAt: deps.now(), ...observation, localStatus, remoteStatus: 'unknown',
      summary: '当前来源暂不可用；已有文件保留，等待访问探测恢复后再继续独立下载。' };
  }

  async function assess(jobId: string, options: { force?: boolean; allowAutomatic?: boolean; userInitiatedDownload?: boolean } = {}) {
    if (deps.recoveryJobLocks.has(jobId)) return { changed: false, busy: true };
    deps.recoveryJobLocks.add(jobId);
    const epoch = deps.generation();
    let job: PersistentJobRecord | null = null;
    const storage = storageIdentity(deps.configStore.get());
    const active = () => deps.canRun() && epoch === deps.generation()
      && storageIdentity(deps.configStore.get()) === storage;
    const current = () => {
      const live = deps.jobStore.findById(jobId);
      return active() && job && live && live.status === job.status && live.attempts === job.attempts
        && live.leaseOwner === job.leaseOwner && JSON.stringify(live.payload) === JSON.stringify(job.payload);
    };
    const update = (assessment: RecoveryAssessment) => {
      if (!current()) return false;
      if (!deps.updateRecoveryAssessment(jobId, assessment)) return false;
      job = deps.jobStore.findById(jobId);
      return true;
    };
    const inspect = async (remotePath: string, expectedSize: number) => {
      const result = await deps.remoteFileInspector(deps.configStore.get(), remotePath, expectedSize);
      if (!current()) throw new Error('Recovery operation became stale');
      return result;
    };
    try {
      if (!active()) return { changed: false, stale: true };
      job = deps.jobStore.findById(jobId);
      if (!job || !job.payload.awaitingManualRecovery) return { changed: false, stale: true };
      const previous = deps.recoveryAssessment(job.payload);
      const retryState = record(job.payload.encodingRetry);
      if (retryState && ["running", "uploading", "verifying"].includes(String(retryState.state || ""))) {
        return { changed: false, busy: true };
      }
      const legacyQuota = !job.payload.failureStorage && !job.payload.quotaReviewed
        && isDailyUploadQuota(String(job.payload.remoteErrorCode)) && !job.payload.conflictCandidate && !job.payload.encodingRetry;
      if (!options.userInitiatedDownload && (legacyQuota || job.payload.quotaReviewDue || needsUploadRepair(readCause(job.payload.failureCause) || 'unknown'))) options = {...options, allowAutomatic:false};
      if (!options.force && previous && !legacyQuota && !(job.payload.conflictCandidateOnly && !job.payload.conflictCandidate && previous.kind === 'partial_remote_state')) {
        if (previous.nextCheckAt ? previous.nextCheckAt > deps.now()
          : (previous.kind !== 'manual_review' || job.payload.recoveryEvidenceChecked === true)) return { changed: false };
      }
      if (job.payload.userDisposition === 'abandoned' || job.payload.lifecycleState === 'abandoned') return { changed: false, stale: true };
      if (job.payload.legacyConflictSideEffectsStarted || (Array.isArray(job.payload.conflictArchiveVerifiedPaths) && job.payload.conflictArchiveVerifiedPaths.length > 0)) {
        const assessment: RecoveryAssessment = {
          kind: 'legacy_conflict_interrupted', checkedAt: deps.now(), localStatus: 'unknown', remoteStatus: 'unknown',
          summary: '旧式冲突归档已经移动或复制过远端文件，需要人工核对；系统不会继续覆盖、回移或删除。',
        };
        return { changed: update(assessment), assessment };
      }
      if (job.payload.conflictCandidateOnly && !job.payload.conflictCandidate && !job.payload.encodingRetry) {
        const config = deps.configStore.get();
        try {
          const {assessment} = await inspectCandidate(job,deps.transferSessions,config,deps.remoteFileInspector,deps.now(),()=>!!current());
          return {changed:update(assessment),assessment};
        } catch (error) {
          if (!current()) return {changed:false,stale:true};
          if (error instanceof Error && 'code' in error && String(error.code).startsWith('SQLITE_')) throw error;
          const assessment = buildRemoteRecoveryAssessment('unknown',error,'隔离候选');
          return {changed:update({...assessment,kind:'manual_review'}),assessment};
        }
      }
      const rebuilt = await deps.rebuildEvidence(job);
      if (rebuilt.kind === 'stale') return { changed: false, stale: true };
      if (rebuilt.kind !== 'blocked') job = rebuilt.job;
      if (!current()) return { changed: false, stale: true };
      if (rebuilt.kind === 'blocked') {
        if (rebuilt.canReprobe) {
          const readiness = deps.downloadReadiness(job, options.userInitiatedDownload);
          if (readiness === 'eligible' && options.allowAutomatic) {
            const protectedEvidence = await deps.preserveForReprobe(job);
            if (protectedEvidence.kind === 'stale' || protectedEvidence.kind === 'blocked') return { changed: false, stale: true };
            job = protectedEvidence.job;
            if (!current()) return { changed: false, stale: true };
            if (deps.queueFreshDownloadForRecovery(job, 'unknown', options.userInitiatedDownload === true)) return { changed: true, resolved: true, redownloaded: true };
          }
          if (readiness === 'eligible' && !options.allowAutomatic) {
            const assessment: RecoveryAssessment = { kind: 'recovery_evidence_wait', checkedAt: deps.now(),
              nextCheckAt: deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS, localStatus: 'unknown', remoteStatus: 'unknown',
              summary: '当前复核没有上传或删除文件；后台将尝试独立下载恢复，原记录与文件继续保留。' };
            return { changed: update(assessment), assessment };
          }
          if (readiness === 'source_wait') {
            const assessment = sourceWaitAssessment('unknown', previous);
            return { changed: update(assessment), assessment };
          }
          if (readiness === 'exhausted' || readiness === 'account_required' || readiness === 'stopped') {
            const assessment: RecoveryAssessment = { kind: readiness === 'exhausted' ? 'download_retry_exhausted'
              : readiness === 'account_required' ? 'download_account_required' : 'manual_review',
              checkedAt: deps.now(), localStatus: 'unknown', remoteStatus: 'unknown',
              summary: readiness === 'exhausted' ? `系统已安排 ${AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT} 次独立下载恢复，请检查失败原因后再重试。`
                : readiness === 'account_required' ? '当前没有可用的下载账号，任务与文件保留，需恢复账号授权后再继续。'
                  : '收藏来源已停止或解除关联，未自动重建任务，已有文件保留。' };
            return { changed: update(assessment), assessment };
          }
        }
        const assessment: RecoveryAssessment = { kind: 'manual_review', checkedAt: deps.now(), localStatus: 'unknown', remoteStatus: 'unknown',
          summary: `恢复证据无法自动重建，文件已保留：${rebuilt.reason}` };
        return { changed: update(assessment), assessment };
      }
      job = rebuilt.job;
      const payload = job.payload;
      if (payload.userDisposition === "abandoned" || payload.lifecycleState === "abandoned") return { changed: false, stale: true };
      if (payload.emptyAttempt) {
        const session = deps.transferSessions.get(String(payload.sessionId || ""));
        if (!session || session.generation !== payload.sessionGeneration || deps.transferSessions.listFiles(session.id, session.generation).length > 0) {
          return { changed: false, stale: true };
        }
        let proof: ExistingArchiveProof | undefined;
        if (session.userId && Number.isInteger(session.mediaId) && !session.historyOnly) {
          proof = deps.captureExistingArchiveProof(session.userId, session.mediaId!, session.bvid);
        }
        const priorFiles = session.generation > 1 ? deps.transferSessions.listFiles(session.id, session.generation - 1) : [];
        const matching = proof && priorFiles.length > 0 && priorFiles.every((file) => file.status === "verified" && (file.putAcceptedAt || file.verifiedAt))
          && priorFiles.length === proof.files.length
          && priorFiles.every((file) => proof!.files.some((item) => item.path === file.finalPath && item.size === file.expectedSize))
          && deps.isVerifiedArchiveProofForRecovery({ payload: { ...payload, files: priorFiles.map((file) => file.relativePath) } }, proof);
        let confirmed = false;
        try {
          if (matching && proof) {
            const observations = [];
            for (const file of proof.files) observations.push(await inspect(file.path, Number(file.size)));
            confirmed = observations.every((result) => result.status === "verified");
          }
        } catch (error) {
          if (!current()) return { changed: false, stale: true };
          const assessment = buildRemoteRecoveryAssessment("unknown", error, "历史传输");
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
        if (confirmed && current()) {
          const assessed = job;
          const changed = deps.atomic(() => {
            if (!current()) return false;
            const latest = deps.jobStore.findById(assessed.id);
            if (!latest || latest.payload.userDisposition === "abandoned") return false;
            const active = deps.transferSessions.get(session.id);
            if (!active || active.generation !== session.generation || deps.transferSessions.listFiles(active.id, active.generation).length > 0) return false;
            if (!deps.transferSessions.supersede(active.id, active.generation)) return false;
            if (!deps.jobStore.complete(assessed.id)) throw new Error('Empty recovery job completion failed');
            return true;
          });
          return { changed, resolved: changed };
        }
        const assessment: RecoveryAssessment = {
          kind: "manual_review", checkedAt: deps.now(), localStatus: "unknown", remoteStatus: "unknown",
          summary: "当前传输代次缺少分P清单，已有归档证据尚不能确认；文件不会被上传或清理。",
        };
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }
      const candidate = record(payload.conflictCandidate);
      if (payload.conflictCandidate != null) {
        const candidateFiles = decodeRecoveryFiles(candidate.files, 'recovery.conflictCandidate.files');
        const candidateResults = [];
        try {
          for (const file of candidateFiles) {
            candidateResults.push(await inspect(file.path, file.size));
          }
        } catch (error) {
          if (!current()) return { changed: false, stale: true };
          const assessment = buildRemoteRecoveryAssessment("unknown", error, "冲突候选");
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
        const ready = candidateResults.length === candidateFiles.length
          && candidateResults.every((result) => result.status === "verified");
        const candidateHasUnknown = candidateResults.some((result) => result.status === "unknown");
        const candidateFailure = candidateResults.find(result => result.status === 'unknown' && result.failure)?.failure;
        const retryCandidate = candidateHasUnknown && candidateFailure?.category === 'transient';
        const assessment: RecoveryAssessment = ready
          ? {
            kind: "conflict_candidate_ready",
            checkedAt: deps.now(),
            localStatus: deps.inspectRecoveryLocalFiles(job).status,
            remoteStatus: "verified",
            summary: "正式旧路径保持不变，新文件候选已完整验证；请选择保留现有归档或采用候选。",
          }
          : {
            kind: candidateHasUnknown ? (candidateFailure?.category === 'permission' ? 'remote_permission'
              : candidateFailure?.category === 'unsupported' ? 'remote_unsupported' : retryCandidate ? 'remote_connection' : 'remote_unknown') : "manual_review",
            checkedAt: deps.now(),
            nextCheckAt: retryCandidate ? deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS : undefined,
            failureCategory: candidateFailure?.category,
            localStatus: deps.inspectRecoveryLocalFiles(job).status,
            remoteStatus: candidateHasUnknown
              ? "unknown"
              : (candidateResults.some((result) => result.status === "mismatch") ? "mismatch" : "missing"),
            summary: candidateHasUnknown
              ? retryCandidate ? "暂时无法连接存储复核候选；稍后会自动重试，当前归档保持不变。" : "无法确认冲突候选的远端状态；当前归档保持不变，请检查存储后端后复核。"
              : "冲突候选的远端状态已经变化，系统没有切换当前归档，请重新检查存储后端。",
          };
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }
      const existingProof = deps.persistedExistingArchiveProof(payload);
      if (existingProof?.status === "verified") {
        const oldResults = [];
        try {
          for (const file of existingProof.files) {
            oldResults.push(await inspect(file.path, file.size!));
          }
        } catch (error) {
          if (!current()) return { changed: false, stale: true };
          const assessment = buildRemoteRecoveryAssessment("unknown", error, "旧归档");
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
        if (oldResults.length === existingProof.files.length && oldResults.every((result) => result.status === "verified")) {
          const changed = deps.finalizeRetainedArchiveRecovery(job, existingProof);
          return { changed, resolved: changed };
        }
        if (oldResults.some((result) => result.status === "unknown")) {
          const failure = oldResults.find(result => result.status === 'unknown' && result.failure)?.failure;
          const retry = failure?.category === 'transient';
          const assessment: RecoveryAssessment = {
            kind: failure?.category === 'permission' ? 'remote_permission' : failure?.category === 'unsupported' ? 'remote_unsupported' : retry ? 'remote_connection' : 'remote_unknown',
            checkedAt: deps.now(), nextCheckAt: retry ? deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS : undefined,
            failureCategory: failure?.category,
            localStatus: deps.inspectRecoveryLocalFiles(job).status,
            remoteStatus: "unknown",
            summary: "暂时无法确认现有归档的远端状态，系统没有恢复证明或重新上传。",
          };
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
      }
      const local = deps.inspectRecoveryLocalFiles(job);
      if (!local.session || local.files.length === 0) {
        if (!payload.historyOnly) {
          const readiness = deps.downloadReadiness(job, options.userInitiatedDownload);
          if (readiness === 'source_wait') {
            const assessment = sourceWaitAssessment(local.status, previous);
            return { changed: update(assessment), assessment };
          }
          if (readiness === 'eligible' && !options.allowAutomatic) {
            const assessment: RecoveryAssessment = { kind: 'recovery_evidence_wait', checkedAt: deps.now(),
              nextCheckAt: deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS, localStatus: local.status, remoteStatus: 'unknown',
              summary: '旧任务缺少完整传输记录；后台将尝试独立下载恢复，原文件继续保留。' };
            return { changed: update(assessment), assessment };
          }
          if (readiness === 'exhausted' || readiness === 'account_required') {
            const assessment: RecoveryAssessment = { kind: readiness === 'exhausted' ? 'download_retry_exhausted' : 'download_account_required',
              checkedAt: deps.now(), localStatus: local.status, remoteStatus: 'unknown',
              summary: readiness === 'exhausted' ? `自动下载恢复额度已用完（上限 ${AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT} 次），请检查失败原因后再重试。`
                : '当前没有可用的下载账号，任务与文件保留，需恢复账号授权后再继续。' };
            return { changed: update(assessment), assessment };
          }
          if (readiness === 'eligible' && options.allowAutomatic) {
            const protectedEvidence = await deps.preserveForReprobe(job);
            if (protectedEvidence.kind === 'stale' || protectedEvidence.kind === 'blocked') return { changed: false, stale: true };
            job = protectedEvidence.job;
            if (!current()) return { changed: false, stale: true };
            if (deps.queueFreshDownloadForRecovery(job, local.status, options.userInitiatedDownload === true)) return { changed: true, resolved: true, redownloaded: true };
          }
        }
        const kind = local.status === "missing" ? "local_file_missing" : (local.status === "changed" ? "local_file_changed" : "manual_review");
        const assessment: RecoveryAssessment = {
          kind,
          checkedAt: deps.now(),
          localStatus: local.status,
          remoteStatus: "unknown",
          summary: local.status === "available"
            ? "旧任务缺少可安全复核的远端文件证明，需要人工确认。"
            : "本地补传文件已失效，且旧任务缺少可安全复核的远端文件证明。",
        };
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }

      const results: Array<{
        file: typeof local.files[number];
        status: "verified" | "missing" | "mismatch" | "unknown";
        remoteSize?: number;
        parentStatus?: "visible" | "missing" | "unknown";
        failure?: RemoteFailureInfo;
      }> = [];
      try {
        for (const file of local.files) {
          const result = await inspect(file.finalPath, file.expectedSize);
          results.push({ file, ...result });
        }
      } catch (error) {
        if (!current()) return { changed: false, stale: true };
        // boundary-critical: convert an inspection failure into an explicit manual-review assessment.
        const assessment = buildRemoteRecoveryAssessment(local.status, error, "远端文件");
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }

      if (results.every((item) => item.status === "verified")) {
        const confirmed: UploadFileContent[] = [];
        let contentMismatch = false;
        try {
          const proof = decodeUploadContentProof(payload.uploadContentProof);
          const readContent = deps.remoteContentReader || createRemoteContentReader(deps.configStore.get());
          for (const file of local.files) {
            if (file.putAcceptedAt) continue;
            const expected = contentProofForFile(proof, local.session, file);
            if (!expected) continue;
            const remote = await readContent(file.finalPath);
            if (!current()) return { changed: false, stale: true };
            if (remote && remote.size === expected.size && remote.md5 === expected.md5) confirmed.push(expected);
            else if (remote) contentMismatch = true;
          }
        } catch (error) {
          if (!current()) return { changed: false, stale: true };
          if (error instanceof PersistedDomainDecodeError) throw error;
          const assessment = buildRemoteRecoveryAssessment(local.status, error, '远端文件内容');
          return { changed: update(assessment), assessment };
        }
        if (local.files.every(file => Boolean(file.putAcceptedAt) || confirmed.some(item => item.relativePath === file.relativePath))) {
          const changed = deps.finalizeVerifiedRecovery(job, local.session, local.files, confirmed);
          return { changed, resolved: changed };
        }
        const assessment: RecoveryAssessment = {
          kind: "unknown_same_size",
          checkedAt: deps.now(),
          localStatus: local.status,
          remoteStatus: contentMismatch ? "mismatch" : "verified",
          summary: contentMismatch ? '远端文件内容与本次上传不一致，尚未确认本次归档。'
            : '远端文件大小一致，但缺少上传回执或匹配的内容指纹，尚未确认本次归档。',
        };
        if (!update(assessment)) return { changed: false, stale: true };
        if (options.allowAutomatic && payload.conflictCandidateOnly !== true && assessment.candidateEligible !== false) {
          const candidate = deps.startConflictCandidate(job.id, true);
          if (candidate.ok) return { changed: true, candidateStarted: true };
        }
        return { changed: true, assessment };
      }

      const unknownCount = results.filter((item) => item.status === "unknown").length;
      if (unknownCount > 0) {
        const unknown = results.filter(item => item.status === 'unknown');
        const primary = unknown.find(item => item.failure?.category === 'permission')
          ?? unknown.find(item => item.failure?.category === 'unsupported')
          ?? unknown.find(item => item.failure) ?? unknown[0];
        const firstFailure = primary.failure;
        const failureCategory = firstFailure?.category || "unknown";
        const kindByFailure: Partial<Record<RemoteFailureCategory, RecoveryAssessment["kind"]>> = {
          transient: "remote_connection",
          permission: "remote_permission",
          unsupported: "remote_unsupported",
          conflict: "remote_unknown",
          not_found: "remote_unknown",
          unknown: "remote_unknown",
        };
        const candidateSafe = local.status === "available"
          && results.every((item) => item.parentStatus === "visible")
          && !["transient", "permission"].includes(failureCategory);
        const assessment: RecoveryAssessment = {
          kind: kindByFailure[failureCategory] || "remote_unknown",
          checkedAt: deps.now(),
          nextCheckAt: failureCategory === "transient" ? deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS : undefined,
          localStatus: local.status,
          remoteStatus: "unknown",
          fileName: path.basename(primary.file.name),
          inspectionStatus:firstFailure?.status,
          candidateSafe,
          failureCategory,
          operation: "inspect",
          summary: failureCategory === 'transient' ? '暂时无法连接存储，稍后自动复核。'
            : failureCategory === 'permission' ? '读取目录被拒绝，请检查登录状态和目录权限。'
            : failureCategory === 'unsupported' ? '存储不支持当前复核方式，请检查接口和挂载配置。'
            : '暂时无法确认部分远端文件状态，请检查存储后重新复核。',
        };
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }

      const mismatch = results.find((item) => item.status === "mismatch");
      const verifiedCount = results.filter((item) => item.status === "verified").length;
      const missingCount = results.filter((item) => item.status === "missing").length;
      if (mismatch || (verifiedCount > 0 && missingCount > 0)) {
        const ownedPartial = !mismatch && results.every(item => item.status === 'missing' || Boolean(item.file.putAcceptedAt));
        const attempted = results.find(item => item.status === 'missing' && item.file.attempts > 0);
        const acceptedButMissing = results.some(item => item.status === 'missing' && item.file.putAcceptedAt);
        const fileName = path.basename((mismatch || attempted || results.find(item => item.status === 'missing'))?.file.name || '');
        // A lost response can precede delayed visibility. Only count repeated
        // observations of the same failed page, never a different attempt.
        const parentVisible = results.every(item => item.status !== 'missing' || item.parentStatus === 'visible');
        const prior = parentVisible && previous?.kind === 'partial_remote_state' && previous.fileName === fileName
          && previous.uploadAttempts === attempted?.file.attempts ? previous : null;
        const observation = ownedPartial && parentVisible ? recordRemoteVisibilityObservation(prior, deps.now()) : undefined;
        if (ownedPartial && !acceptedButMissing && (!attempted || observation?.actionRequired)
          && local.status === 'available' && options.allowAutomatic
          && canResumePartialUpload(job, local.session, results) && deps.resumeUpload(job)) {
          return { changed: true, resumed: true };
        }
        const assessment: RecoveryAssessment = {
          kind: mismatch ? "remote_size_conflict" : "partial_remote_state",
          checkedAt: deps.now(),
          ...(observation ? { nextCheckAt: observation.nextCheckAt, firstObservedAt: observation.firstObservedAt,
            lastObservedAt: observation.lastObservedAt, consecutiveObservations: observation.consecutiveObservations } : {}),
          ...(ownedPartial && !parentVisible ? { nextCheckAt: deps.now() + RECOVERY_AUTOMATION_INTERVAL_MS } : {}),
          localStatus: local.status,
          remoteStatus: mismatch ? "mismatch" : "mixed",
          fileName, uploadAttempts: attempted?.file.attempts,
          expectedSize: mismatch?.file.expectedSize,
          observedSize: mismatch?.remoteSize,
          summary: mismatch
            ? "远端存在同名但大小不同的文件，系统没有覆盖或删除它。"
            : ownedPartial && !acceptedButMissing ? "部分分 P 未上传完成，正在复核缺失文件，已确认的分 P 将保留。"
            : ownedPartial ? "本次上传的部分分P暂不可见，继续低频只读复核，已成功分P不会重复上传。"
              : "多分P远端状态不一致，系统没有重复上传或删除任何文件。",
        };
        if (!update(assessment)) return { changed: false, stale: true };
        if (!ownedPartial && options.allowAutomatic && payload.conflictCandidateOnly !== true && assessment.candidateEligible !== false) {
          const candidate = deps.startConflictCandidate(job.id, true);
          if (candidate.ok) return { changed: true, candidateStarted: true };
        }
        return { changed: true, assessment };
      }

      if (results.every((item) => item.status === "missing")) {
        if (["missing", "changed"].includes(local.status)) {
          if (deps.downloadReadiness(job, options.userInitiatedDownload) === 'source_wait') {
            const assessment = sourceWaitAssessment(local.status, previous);
            return { changed: update(assessment), assessment };
          }
          if (options.allowAutomatic && deps.queueFreshDownloadForRecovery(job, local.status, options.userInitiatedDownload === true)) {
            return { changed: true, resolved: true, redownloaded: true };
          }
          const assessment: RecoveryAssessment = {
            kind: local.status === "missing" ? "local_file_missing" : "local_file_changed",
            checkedAt: deps.now(),
            localStatus: local.status,
            remoteStatus: "missing",
            summary: Number(job.payload.automaticRecoveryAttempts || 0) >= AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT
              ? `系统已自动重新下载 ${AUTOMATIC_RECOVERY_REDOWNLOAD_LIMIT} 次，但补传文件再次失效，需要确认后再重试。`
              : "远端文件不存在，本地补传文件也已失效；可重新下载，不会删除远端内容。",
          };
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
        const parentVisible = results.length > 0
          && results.every((item) => item.status === "missing" && item.parentStatus === "visible");
        const uploadAttempts = Math.max(...local.files.map((file) => Number(file.attempts || 0)), 0);
        const cause = readCause(payload.failureCause);
        if ((legacyQuota || payload.quotaReviewDue) && parentVisible && local.status === 'available'
          && local.files.every(f=>!f.putAcceptedAt && !['verified','awaiting_remote'].includes(f.status))) {
          const assessment: RecoveryAssessment = {kind:'manual_review',checkedAt:deps.now(),localStatus:'available',
            remoteStatus:'missing',summary:'上次上传触发了每日限额，远端文件仍缺失，请确认后续传。'};
          return {changed:update(assessment),assessment};
        }
        if (cause && needsUploadRepair(cause) && cause !== 'size'
          && local.status === 'available' && parentVisible && local.files.every(file => !file.putAcceptedAt && file.status !== 'verified' && file.status !== 'awaiting_remote')) {
          // A readable directory cannot establish that writes are working again.
          const assessment: RecoveryAssessment = {
            kind:'manual_review', checkedAt:deps.now(), localStatus:local.status,
            remoteStatus:'missing', uploadAttempts, summary:causeLabel(cause),
          };
          return {changed:update(assessment), assessment};
        }
        const priorWriteEvidence = previous?.writeEvidence === "target_missing_parent_visible"
          || (payload.remoteWriteEvidence === "target_missing_parent_visible");
        if (local.status === "available" && parentVisible && (priorWriteEvidence || uploadAttempts >= 2)) {
          const writeEvidence = priorWriteEvidence
            ? "target_missing_parent_visible" as const
            : "repeated_missing_parent_visible" as const;
          const assessment: RecoveryAssessment = {
            kind: "remote_write_rejected",
            checkedAt: deps.now(),
            ...recordRemoteVisibilityObservation(previous, deps.now()),
            localStatus: local.status,
            remoteStatus: "missing",
            writeStatus: Number(payload.remoteWriteStatus) || previous?.writeStatus,
            writeEvidence,
            uploadAttempts,
            summary: priorWriteEvidence
              ? "远端拒绝了写入，当前暂停上传并继续低频只读复核；父目录可见不能证明写入已恢复。也可以检查存储或尝试一次换编码。"
              : "多次上传后目标仍不可见，当前暂停上传并继续低频只读复核；文件出现后会自动确认，系统不会盲目重复写入。",
          };
          if (!update(assessment)) return { changed: false, stale: true };
          return { changed: true, assessment };
        }
        if (options.allowAutomatic && local.status === "available" && parentVisible
          && local.files.every(file => !file.putAcceptedAt && file.attempts === 0)
          && deps.resumeUpload(job)) return { changed: true, resumed: true };
        const observation = recordRemoteVisibilityObservation(previous, deps.now());
        const assessment: RecoveryAssessment = {
          kind: observation.actionRequired ? "remote_visibility_stalled" : "remote_visibility_timeout",
          checkedAt: deps.now(),
          nextCheckAt: observation.nextCheckAt,
          localStatus: local.status,
          remoteStatus: "missing",
          firstObservedAt: observation.firstObservedAt,
          lastObservedAt: observation.lastObservedAt,
          consecutiveObservations: observation.consecutiveObservations,
          candidateSafe: parentVisible,
          operation: "inspect",
          summary: observation.actionRequired
            ? `远端文件已连续 ${observation.consecutiveObservations} 次不可见；系统仍会低频只读复核，也可以把完整本地文件组生成隔离候选。`
            : "远端文件暂不可见，系统会继续只读复核，不会自动重复上传。",
        };
        if (!update(assessment)) return { changed: false, stale: true };
        return { changed: true, assessment };
      }

      return { changed: false };
    } catch (error) {
      if (!job) throw error;
      if (!current()) return { changed: false, stale: true };
      if (!(error instanceof PersistedDomainDecodeError) && !(error instanceof RecoveryEvidencePreservationError)) throw error;
      const assessment: RecoveryAssessment = {
        kind: 'manual_review', checkedAt: deps.now(), localStatus: 'unknown', remoteStatus: 'unknown',
        summary: `恢复证据无法自动重建，文件已保留，当前操作未完成：${sanitizeUploadText(error.message, 180)}`,
      };
      return { changed: update(assessment), assessment };
    } finally {
      deps.recoveryJobLocks.delete(jobId);
    }
  }
  return { assess };
}
