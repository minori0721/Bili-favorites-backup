import { closeSync, openSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { verifyUploadSnapshot } from '../../src/scheduler/partial-upload-resume.js';
import { storageIdentity } from '../../src/failure-diagnosis.js';
import { runRecoveryBatch } from '../../src/scheduler/recovery-batch.js';
import { diagnosedUpload } from '../../src/scheduler/diagnosed-recovery.js';
import { actions as recoveryActions } from '../../src/recovery-policy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PersistentJobRecord } from '../../src/database.js';
import type { ExistingArchiveProof } from '../../src/upload-preflight.js';
import type { RecoveryAssessment } from '../../src/scheduler/recovery-contracts.js';
import { StateManager } from '../../src/state.js';
import { PersistentJobStore } from '../../src/job-store.js';
import { TransferSessionStore } from '../../src/transfer-session.js';
import { BBDOWN_SOURCE_COMMIT, writeDownloadSession, type DownloadSessionManifest } from '../../src/download-session.js';
import { isRecoveryProtected } from '../../src/recovery-file-protection.js';
import { createRecoveryEvidenceRebuild, preserveRecoveryEvidence } from '../../src/scheduler/recovery-evidence-rebuild.js';
import { createRecoveryAssessmentService } from '../../src/scheduler/recovery-assessment.js';
import { createRecoveryFinalization } from '../../src/scheduler/recovery-finalization.js';
import { createBackupEnqueue } from '../../src/scheduler/backup-enqueue.js';
import { createRecoveryWork } from '../../src/scheduler/recovery-work.js';
import { inspectRecoveryLocalFiles } from '../../src/scheduler/recovery-local-files.js';
import { parseExistingArchiveProof, parseRecoveryAssessment, isVerifiedArchiveProofForRecovery, verifiedFilesFromRecovery } from '../../src/scheduler/recovery-projection.js';
import { createTestDir, removeTestDir, testConfig } from '../helpers.js';
import { recoveryFixture } from '../fixtures/recovery.js';

const bvid = 'BVEVIDENCE';
const timestamp = '2026-10-03T00:00:00.000Z';
const invalidProof = { status: 'verified', remotePath: '/archive', files: [null] };
const user = { id: 'u', uid: 1, name: 'Fixture', enabled: true, lastLoginAt: '', favorites: [{ mediaId: 1, title: 'Favorites' }],
  cookie: { SESSDATA: '', bili_jct: '', DedeUserID: '1' } };

async function fixture(options: { proof?: ExistingArchiveProof; preserve?: (job: PersistentJobRecord) => Promise<string> } = {}) {
  const root = await createTestDir('evidence-rebuild');
  const directory = path.join(root, 'local');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'v.mp4'), 'media');
  const state = new StateManager({ statePath: path.join(root, 'state.json'), dbPath: path.join(root, 'state.sqlite') });
  state.recordFavoriteItem('u', 1, 'Favorites', { bvid, title: 'Fixture', upperName: 'UP' });
  const jobs = new PersistentJobStore(state.getDatabase());
  const sessions = new TransferSessionStore(state.getDatabase());
  const work = createRecoveryWork<void>();
  const control = { active: true, epoch: 1, now: 1_000, backups: 0, inspections: 0, dispatches: 0 };
  const rebuild = createRecoveryEvidenceRebuild({ jobs, sessions, atomic: fn => state.runAtomic(fn),
    captureProof: () => options.proof, canRun: () => control.active, generation: () => control.epoch, now: () => control.now,
    preserve: async job => { control.backups++; return options.preserve ? options.preserve(job) : preserveRecoveryEvidence(root, job); },
  });
  const enqueue = (key: string, payload: Record<string, unknown> = {}) => jobs.enqueue({ kind: 'upload', dedupeKey: key,
    bvid, userId: 'u', mediaId: 1, initialStatus: 'manual_wait', payload: {
      awaitingManualRecovery: true, localDir: directory, remotePath: '/archive', files: ['v.mp4'], ...payload,
    } });
  const transfer = (key: string, put = false) => {
    const session = sessions.ensure({ dedupeKey: key, bvid, userId: 'u', mediaId: 1, localDir: directory, remotePath: '/archive' });
    sessions.ensureFile(session.id, { relativePath: 'v.mp4', name: 'v.mp4', expectedSize: 5 }, session.generation);
    if (put) sessions.updateFile(session.id, 'v.mp4', { putAcceptedAt: 100, status: 'awaiting_remote' }, session.generation);
    return session;
  };
  const manifest: DownloadSessionManifest = {
    schemaVersion: 1, sessionId: 'local-download', kind: 'backup', bvid, accountUid: 1,
    bbdownCommit: BBDOWN_SOURCE_COMMIT, configFingerprint: 'fixture',
    configSnapshot: { quality: '', encoding: '', apiMode: 'web', hiRes: false, dolby: false, filenameTemplate: '<videoTitle>-<bvid>' },
    createdAt: timestamp, updatedAt: timestamp, snapshotAt: timestamp, status: 'complete',
    pages: [{ index: 1, cid: 11, title: 'P1', duration: 1 }], history: [],
    outputs: [{ pageIndex: 1, cid: 11, relativePath: 'v.mp4', size: 5, verifiedAt: timestamp,
      duration: 1, width: 64, height: 64, videoCodec: 'h264', quickHash: 'fixture' }],
  };
  const dispatch = () => { control.dispatches++; };
  const backup = createBackupEnqueue({ config: { get: () => testConfig() }, state, jobs, eligible: () => user.enabled, blocked: () => false,
    remotePath: () => '/archive', proof: () => options.proof, uploadJob: () => assert.fail('fresh recovery must enqueue a download'),
    historySegment: value => value, probe: () => assert.fail('no extra access requests'), cycleStartedAt: () => undefined,
    generation: () => control.epoch, now: () => control.now, dispatch });
  const finalization = createRecoveryFinalization({ stateManager: state, jobStore: jobs, transferSessions: sessions,
    resolveRelation: () => user.enabled ? { user, folderTitle: 'Favorites' } : null, prepareDownload: backup.prepareRecoveryDownload,
    verifiedFilesFromRecovery: (job, files) => verifiedFilesFromRecovery(job.payload, files), buildLocalCleanupPlan: () => null,
    cleanup: () => assert.fail('rebuilt evidence must not delete local files'), now: () => control.now, canRun: () => control.active,
    dispatchPersistentJobs: dispatch });
  const assessment = (remoteFileInspector: Parameters<typeof createRecoveryAssessmentService>[0]['remoteFileInspector']) => createRecoveryAssessmentService({
    jobStore: jobs, transferSessions: sessions, configStore: { get: () => testConfig() }, recoveryJobLocks: work.locks,
    atomic: fn => state.runAtomic(fn), now: () => control.now, canRun: () => control.active, generation: () => control.epoch,
    rebuildEvidence: rebuild.rebuild, preserveForReprobe: rebuild.preserveForReprobe, downloadReadiness: finalization.downloadReadiness,
    recoveryAssessment: parseRecoveryAssessment, captureExistingArchiveProof: () => options.proof,
    isVerifiedArchiveProofForRecovery: (job, proof) => isVerifiedArchiveProofForRecovery(job.payload, proof),
    updateRecoveryAssessment: (id, value) => { const job = jobs.findById(id); assert.ok(job);
      return jobs.updatePayload(id, { ...job.payload, recoveryAssessment: value, recoveryEvidenceChecked: true }); },
    inspectRecoveryLocalFiles: job => inspectRecoveryLocalFiles(sessions, job), persistedExistingArchiveProof: parseExistingArchiveProof,
    remoteFileInspector: async (...args) => { control.inspections++; return remoteFileInspector(...args); },
    finalizeRetainedArchiveRecovery: finalization.finalizeRetainedArchiveRecovery, finalizeVerifiedRecovery: finalization.finalizeVerifiedRecovery,
    queueFreshDownloadForRecovery: finalization.queueFreshDownloadForRecovery,
    startConflictCandidate: () => ({ ok: false }),
    resumeUpload: job => { const resumed = jobs.wakeManualJob(job.id, { awaitingManualRecovery: false, resumeOnly: false, allowReupload: false });
      if (resumed) dispatch(); return Boolean(resumed); },
  });
  return { root, directory, state, jobs, sessions, control, rebuild, enqueue, transfer, manifest, finalization, assessment, work,
    writeManifest: () => writeDownloadSession(directory, manifest),
    close: async () => { state.close(); await removeTestDir(root); } };
}

test('damaged derived proof rebuilds from the current transfer, preserves its payload, and commits without another PUT', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('owned', true);
    const job = f.enqueue('owned', { sessionId: session.id, sessionGeneration: session.generation, existingArchiveProof: invalidProof });
    const service = f.assessment(async () => ({ status: 'verified', remoteSize: 5, parentStatus: 'visible' }));
    const result = await service.assess(job.id, { allowAutomatic: true });
    assert.equal(result.resolved, true); assert.equal(f.jobs.findById(job.id), null);
    assert.equal(f.sessions.get(session.id)?.phase, 'completed');
    assert.equal(f.sessions.getFile(session.id, 'v.mp4')?.putAcceptedAt, 100);
    assert.equal(f.state.getRelationStatus('u', 1, bvid)?.backupStatus, 'verified');
    assert.equal(f.control.backups, 1); assert.equal(f.control.inspections, 1);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
    assert.equal(isRecoveryProtected(f.directory), true);
    const backups = await fs.readdir(path.join(f.root, '_recovery-evidence'));
    const preserved: unknown = JSON.parse(await fs.readFile(path.join(f.root, '_recovery-evidence', backups[0]), 'utf8'));
    assert.deepEqual(preserved, { jobId: job.id, payload: job.payload });
  } finally { await f.close(); }
});

test('independent archive proof replaces only a complete matching file group', async () => {
  const proof: ExistingArchiveProof = { status: 'verified', remotePath: '/archive', verifiedAt: timestamp,
    files: [{ name: 'v.mp4', path: '/archive/v.mp4', size: 5, verificationStatus: 'verified', localRelativePath: 'v.mp4' }] };
  const f = await fixture({ proof });
  try {
    const job = f.enqueue('archive', { existingArchiveProof: invalidProof });
    const result = await f.rebuild.rebuild(job);
    assert.equal(result.kind, 'repaired');
    if (result.kind !== 'repaired') assert.fail();
    assert.deepEqual(result.job.payload.existingArchiveProof, proof);
    assert.equal(result.job.payload.sessionId, undefined); assert.equal(isRecoveryProtected(f.directory), false);
    assert.equal(f.control.backups, 1);
    const other = f.enqueue('other-files', { files: ['other.mp4'], existingArchiveProof: invalidProof });
    assert.equal((await f.rebuild.rebuild(other)).kind, 'blocked');
  } finally { await f.close(); }
});

test('valid local manifest rebuilds missing transfer rows as pending, never as uploaded or verified', async () => {
  const f = await fixture();
  try {
    f.writeManifest(); const job = f.enqueue('missing-transfer');
    const result = await f.rebuild.rebuild(job); assert.equal(result.kind, 'repaired');
    if (result.kind !== 'repaired') assert.fail();
    const id = result.job.payload.sessionId; assert.equal(typeof id, 'string');
    const files = f.sessions.listFiles(String(id)); assert.equal(files.length, 1);
    assert.equal(files[0].status, 'pending'); assert.equal(files[0].putAcceptedAt, undefined); assert.equal(files[0].verifiedAt, undefined);
    assert.equal((await f.rebuild.rebuild(result.job)).kind, 'unchanged'); assert.equal(f.control.backups, 1);
    const service = f.assessment(async () => ({ status: 'missing', parentStatus: 'visible' }));
    assert.equal((await service.assess(job.id, { force: true, allowAutomatic: true })).resumed, true);
    assert.equal(f.jobs.findById(job.id)?.status, 'pending'); assert.equal(f.control.dispatches, 1);
    assert.equal(f.jobs.findById(job.id)?.payload.allowReupload, false);
    assert.equal((await service.assess(job.id, { force: true, allowAutomatic: true })).changed, false);
  } finally { await f.close(); }
});

test('malformed optional metadata is rebuilt from the validated manifest without changing PUT evidence', async () => {
  const f = await fixture();
  try {
    f.writeManifest(); const session = f.transfer('metadata', true);
    const job = f.enqueue('metadata', { sessionId: session.id, sessionGeneration: session.generation,
      filenameMetadataByPath: { 'v.mp4': { mediaMetadata: {} } } });
    const result = await f.rebuild.rebuild(job); assert.equal(result.kind, 'repaired');
    if (result.kind !== 'repaired') assert.fail();
    const files = verifiedFilesFromRecovery(result.job.payload, f.sessions.listFiles(session.id));
    assert.equal(files[0].mediaMetadata?.width, 64); assert.equal(f.sessions.getFile(session.id, 'v.mp4')?.putAcceptedAt, 100);
  } finally { await f.close(); }
});

test('the upload file list is rebuilt from complete current transfer rows rather than resuming an untracked file', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('files');
    const job = f.enqueue('files', { sessionId: session.id, sessionGeneration: session.generation, files: ['untracked.mp4'] });
    const result = await f.rebuild.rebuild(job); assert.equal(result.kind, 'repaired');
    if (result.kind !== 'repaired') assert.fail();
    assert.deepEqual(result.job.payload.files, ['v.mp4']);
    assert.equal(f.sessions.listFiles(session.id).length, 1); assert.equal(f.control.backups, 1);
  } finally { await f.close(); }
});

test('a partial manifest cannot be converted to a full successful upload', async () => {
  const f = await fixture();
  try {
    f.manifest.pages.push({ index: 2, cid: 22, title: 'P2', duration: 1 }); f.manifest.status = 'partial';
    f.writeManifest();
    const result = await f.rebuild.rebuild(f.enqueue('partial'));
    assert.equal(result.kind, 'blocked'); if (result.kind === 'blocked') assert.equal(result.canReprobe, true);
    assert.equal(f.control.backups, 0);
    assert.equal(f.sessions.getByDedupeKey('partial'), null);
  } finally { await f.close(); }
});

test('rebuilding a damaged proof cannot turn a same-size remote file without PUT evidence into this upload', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('unowned');
    const job = f.enqueue('unowned', { sessionId: session.id, sessionGeneration: session.generation, existingArchiveProof: invalidProof });
    const service = f.assessment(async () => ({ status: 'verified', remoteSize: 5, parentStatus: 'visible' }));
    const result = await service.assess(job.id, { allowAutomatic: true });
    assert.equal(result.assessment?.kind, 'unknown_same_size');
    assert.equal(f.jobs.findById(job.id)?.status, 'manual_wait');
    assert.equal(f.sessions.getFile(session.id, 'v.mp4')?.putAcceptedAt, undefined);
    assert.notEqual(f.state.getRelationStatus('u', 1, bvid)?.backupStatus, 'verified');
    assert.equal(isRecoveryProtected(f.directory), true);
  } finally { await f.close(); }
});

test('saving the damaged payload fails visibly without queuing a new download or changing original media', async () => {
  const f = await fixture({ preserve: async () => { throw new Error('disk full'); } });
  try {
    const session = f.transfer('backup-failed');
    const job = f.enqueue('backup-failed', { sessionId: session.id, sessionGeneration: session.generation, existingArchiveProof: invalidProof });
    const result = await f.assessment(async () => assert.fail('no inspection before preservation')).assess(job.id, { allowAutomatic: true });
    assert.equal(result.assessment?.kind, 'manual_review'); assert.match(result.assessment.summary, /无法保存/);
    assert.deepEqual(f.jobs.findById(job.id)?.payload.existingArchiveProof, invalidProof);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`), null);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
    assert.equal(f.work.busy, false);
  } finally { await f.close(); }
});

test('legacy interrupted conflict is rejected before any evidence reconstruction or external inspection', async () => {
  const f = await fixture();
  try {
    const job = f.enqueue('legacy-conflict', { legacyConflictSideEffectsStarted: true, existingArchiveProof: invalidProof });
    const result = await f.assessment(async () => assert.fail('legacy conflict must remain untouched')).assess(job.id, { allowAutomatic: true });
    assert.equal(result.assessment?.kind, 'legacy_conflict_interrupted'); assert.equal(f.control.backups, 0);
    assert.deepEqual(f.jobs.findById(job.id)?.payload.existingArchiveProof, invalidProof);
  } finally { await f.close(); }
});

for (const mode of ['backup-fails', 'late-generation', 'stopped', 'payload-changed', 'sqlite-fails'] as const) {
  test(`evidence preservation and commit reject unsafe completion: ${mode}`, async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = () => {};
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const f = await fixture(mode === 'sqlite-fails' ? {} : { preserve: async () => {
      entered(); if (mode === 'backup-fails') throw new Error('disk full'); await gate; return 'preserved';
    } });
    try {
      f.writeManifest(); const job = f.enqueue(mode);
      if (mode === 'sqlite-fails') {
        f.state.getDatabase().db.exec("CREATE TRIGGER abort_evidence BEFORE UPDATE OF payload_json ON jobs BEGIN SELECT RAISE(ABORT, 'injected evidence failure'); END");
        await assert.rejects(f.rebuild.rebuild(job), /injected evidence failure/);
        assert.equal(f.sessions.getByDedupeKey(`evidence-rebuild:${job.id}`), null);
      } else if (mode === 'backup-fails') await assert.rejects(f.rebuild.rebuild(job), /无法保存/);
      else {
        const pending = f.rebuild.rebuild(job); await entering;
        if (mode === 'late-generation') f.control.epoch++;
        if (mode === 'stopped') f.control.active = false;
        if (mode === 'payload-changed') f.jobs.updatePayload(job.id, { ...job.payload, userDisposition: 'abandoned' });
        release(); assert.equal((await pending).kind, 'stale');
      }
      assert.equal(f.jobs.findById(job.id)?.payload.sessionId, undefined);
      assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
      assert.equal(isRecoveryProtected(f.directory), false);
      if (mode !== 'payload-changed') assert.deepEqual(f.jobs.findById(job.id)?.payload, job.payload);
    } finally { release(); await f.close(); }
  });
}

test('missing explicit session, stale generation and corrupted candidate identities cannot be reconstructed', async () => {
  const f = await fixture();
  try {
    f.writeManifest(); const session = f.transfer('identity');
    for (const [index, payload] of [
      { sessionId: 'missing' }, { sessionId: session.id, sessionGeneration: session.generation + 1 },
      { sessionId: session.id, sessionGeneration: session.generation, remotePath: '/other' },
      { conflictCandidate: { files: [{ name: 'v', path: '/candidate/v', size: 5 }, null] } },
    ].entries()) {
      const result = await f.rebuild.rebuild(f.enqueue(`invalid-${index}`, payload));
      assert.equal(result.kind, 'blocked'); if (result.kind === 'blocked') assert.equal(result.canReprobe, false);
    }
    assert.equal(f.control.backups, 0);
  } finally { await f.close(); }
});

test('unrebuildable manifest queues one isolated download and keeps the original files and evidence', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('reprobe');
    const job = f.enqueue('reprobe', { sessionId: session.id, sessionGeneration: session.generation, filenameMetadataByPath: [] });
    const service = f.assessment(async () => assert.fail('reprobe does not guess remote identities'));
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).redownloaded, true);
    assert.equal(f.jobs.findById(job.id), null); assert.equal(f.sessions.get(session.id)?.phase, 'superseded');
    const replacement = f.jobs.findByDedupeKey(`download:${bvid}`); assert.ok(replacement);
    assert.equal(replacement.payload.recoveryParentJobId, job.id);
    assert.equal(replacement.payload.recoveryOriginalLocalDir, f.directory);
    assert.equal(replacement.payload.automaticRecoveryAttempts, 1);
    assert.equal(isRecoveryProtected(f.directory), true);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
    assert.equal(f.control.backups, 1); assert.equal(f.control.dispatches, 1);
    assert.equal((await service.assess(job.id, { force: true, allowAutomatic: true })).changed, false);
  } finally { await f.close(); }
});

test('the real recovery workflow and task factory connect reconstruction to stable isolated download directories', async () => {
  const f = await fixture();
  try {
    const production = recoveryFixture(f.state, [user], undefined, { tempDir: f.root });
    const session = f.transfer('production');
    const job = f.enqueue('production', { sessionId: session.id, sessionGeneration: session.generation, filenameMetadataByPath: [] });
    assert.equal((await production.service.assessManualRecoveryJob(job.id, { allowAutomatic: true })).redownloaded, true);
    const next = f.jobs.findByDedupeKey(`download:${bvid}`); assert.ok(next);
    const task = production.downloads.build(next); assert.ok(task?.downloadDirOverride);
    assert.notEqual(task.downloadDirOverride, f.directory);
    assert.equal(task.recoverySourceDir, f.directory);
    assert.equal(production.downloads.build(next)?.downloadDirOverride, task.downloadDirOverride);
    f.jobs.complete(next.id);
    const second = f.jobs.enqueue({ kind: 'download', dedupeKey: `download:${bvid}`, bvid,
      payload: { ...next.payload, recoveryParentJobId: 'second-attempt' } });
    assert.notEqual(production.downloads.build(second)?.downloadDirOverride, task.downloadDirOverride);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
    assert.equal(production.service.busy, false);
  } finally { await f.close(); }
});

test('source unavailable waits in the background without spending a download attempt, then resumes after availability returns', async () => {
  const f = await fixture();
  try {
    f.state.recordFavoriteItem('u', 1, 'Favorites', { bvid, title: 'Fixture', upperName: 'UP', favoriteUnavailable: true });
    const job = f.enqueue('source', { filenameMetadataByPath: [] });
    const service = f.assessment(async () => assert.fail('no remote/Bili polling during source wait'));
    const waiting = await service.assess(job.id, { allowAutomatic: true });
    assert.equal(waiting.assessment?.kind, 'recovery_source_wait'); assert.ok(waiting.assessment.nextCheckAt);
    assert.equal(f.jobs.findById(job.id)?.payload.automaticRecoveryAttempts, undefined);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`), null); assert.equal(f.control.backups, 0);
    const manualCheck = await service.assess(job.id, { force: true, allowAutomatic: false });
    assert.equal(manualCheck.assessment?.kind, 'recovery_source_wait');
    assert.deepEqual(f.jobs.listDueManualRecovery(['upload'], f.control.now), []);
    f.state.recordFavoriteItem('u', 1, 'Favorites', { bvid, title: 'Fixture', upperName: 'UP' });
    f.control.now = waiting.assessment.nextCheckAt;
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).redownloaded, true);
  } finally { await f.close(); }
});

test('a read-only manual check keeps eligible reprobe work scheduled instead of converting it to permanent manual review', async () => {
  const f = await fixture();
  try {
    const job = f.enqueue('read-only-reprobe', { filenameMetadataByPath: [] });
    const service = f.assessment(async () => assert.fail('no external calls for corrupt local metadata'));
    const result = await service.assess(job.id, { force: true, allowAutomatic: false });
    assert.equal(result.assessment?.kind, 'recovery_evidence_wait'); assert.ok(result.assessment.nextCheckAt);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`), null); assert.equal(f.control.backups, 0);
    f.control.now = result.assessment.nextCheckAt;
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).redownloaded, true);
  } finally { await f.close(); }
});

test('the public manual retry authorizes only one extra isolated download after the automatic budget is exhausted', async () => {
  const f = await fixture();
  try {
    const production = recoveryFixture(f.state, [user], undefined, { tempDir: f.root });
    const job = f.enqueue('manual-budget', { automaticRecoveryAttempts: 3, filenameMetadataByPath: [] });
    await production.service.assessManualRecoveryJob(job.id, { allowAutomatic: true });
    const issue = production.service.getRecoveryIssueSnapshot().actionRequiredIssues.find(item => item.id === `upload.${job.id}`);
    assert.ok(issue?.availableActions.some(action => action.id === 'redownload'));
    assert.equal((await production.service.resolveRecoveryIssue(`upload.${job.id}`, 'redownload')).ok, true);
    const download = f.jobs.findByDedupeKey(`download:${bvid}`); assert.ok(download);
    assert.equal(download.payload.automaticRecoveryAttempts, 4);
    assert.equal(isRecoveryProtected(f.directory), true);
    assert.equal((await production.service.resolveRecoveryIssue(`upload.${job.id}`, 'redownload')).ok, true);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`)?.id, download.id);
  } finally { await f.close(); }
});

test('a historical task without a download manifest stays scheduled after a read-only check', async () => {
  const f = await fixture();
  try {
    const job = f.enqueue('historical-no-manifest');
    const service = f.assessment(async () => assert.fail('missing evidence must not cause an external request'));
    const waiting = await service.assess(job.id, { force: true, allowAutomatic: false });
    assert.equal(waiting.assessment?.kind, 'recovery_evidence_wait'); assert.ok(waiting.assessment.nextCheckAt);
    assert.equal(f.control.backups, 0); assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`), null);
    f.control.now = waiting.assessment.nextCheckAt;
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).redownloaded, true);
    assert.equal(isRecoveryProtected(f.directory), true);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
  } finally { await f.close(); }
});

test('a historical task without a download manifest exposes the same explicit retry after budget exhaustion', async () => {
  const f = await fixture();
  try {
    const production = recoveryFixture(f.state, [user], undefined, { tempDir: f.root });
    const job = f.enqueue('historical-budget', { automaticRecoveryAttempts: 3 });
    const waiting = await production.service.assessManualRecoveryJob(job.id, { allowAutomatic: true });
    assert.equal(waiting.assessment?.kind, 'download_retry_exhausted');
    const issue = production.service.getRecoveryIssueSnapshot().actionRequiredIssues.find(item => item.id === `upload.${job.id}`);
    assert.ok(issue?.availableActions.some(action => action.id === 'redownload'));
    assert.equal((await production.service.resolveRecoveryIssue(`upload.${job.id}`, 'redownload')).ok, true);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`)?.payload.automaticRecoveryAttempts, 4);
    assert.equal(await fs.readFile(path.join(f.directory, 'v.mp4'), 'utf8'), 'media');
  } finally { await f.close(); }
});

test('automatic download budget stops at three and explicit manual retry remains possible', async () => {
  const f = await fixture();
  try {
    const job = f.enqueue('exhausted', { automaticRecoveryAttempts: 3, filenameMetadataByPath: [] });
    const service = f.assessment(async () => assert.fail('exhausted job must not issue a request'));
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).assessment?.kind, 'download_retry_exhausted');
    assert.equal(f.control.backups, 0); assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`), null);
    const live = f.jobs.findById(job.id); assert.ok(live);
    assert.equal(f.finalization.queueFreshDownloadForRecovery(live, 'unknown', true), true);
    assert.equal(f.jobs.findByDedupeKey(`download:${bvid}`)?.payload.automaticRecoveryAttempts, 4);
  } finally { await f.close(); }
});

test('a delayed inspection cannot finalize after maintenance, and duplicate assessment shares the job lock', async () => {
  const f = await fixture();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = () => {};
  const entering = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = f.transfer('late', true);
    const job = f.enqueue('late', { sessionId: session.id, sessionGeneration: session.generation });
    const service = f.assessment(async () => { entered(); await gate; return { status: 'verified' }; });
    const pending = service.assess(job.id, { force: true }); await entering;
    assert.equal((await service.assess(job.id, { force: true })).busy, true);
    f.control.active = false; f.control.epoch++; release();
    assert.equal((await pending).changed, false);
    assert.equal(f.jobs.findById(job.id)?.status, 'manual_wait'); assert.notEqual(f.sessions.get(session.id)?.phase, 'completed');
    assert.equal(f.control.inspections, 1); assert.equal(f.work.busy, false);
  } finally { release(); await f.close(); }
});

test('legacy manual jobs get one automatic assessment; stopped tasks and future checks are not selected', async () => {
  const f = await fixture();
  try {
    const assessment: RecoveryAssessment = { kind: 'manual_review', checkedAt: 100, localStatus: 'unknown', remoteStatus: 'unknown', summary: 'legacy' };
    const unchecked = f.enqueue('unchecked', { recoveryAssessment: assessment });
    const checked = f.enqueue('checked', { recoveryAssessment: assessment, recoveryEvidenceChecked: true });
    f.enqueue('abandoned', { userDisposition: 'abandoned', recoveryAssessment: assessment });
    f.enqueue('future', { recoveryAssessment: { ...assessment, kind: 'recovery_source_wait', nextCheckAt: 10_000 } });
    assert.deepEqual(f.jobs.listDueManualRecovery(['upload'], 1000).map(job => job.id), [unchecked.id]);
    f.jobs.updatePayload(unchecked.id, { ...unchecked.payload, recoveryEvidenceChecked: true });
    assert.deepEqual(f.jobs.listDueManualRecovery(['upload'], 1000), []);
    assert.equal(f.jobs.findById(checked.id)?.status, 'manual_wait');
    assert.equal(f.jobs.listDueManualRecovery(['upload'], 10_000).length, 1);
  } finally { await f.close(); }
});

test('damaged descriptions can be removed without a manifest when owned PUT evidence is complete', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('optional-only', true);
    const job = f.enqueue('optional-only', { sessionId: session.id, sessionGeneration: session.generation,
      filenameMetadataByPath: { 'v.mp4': { cid: 11, pageIndex: 1, publishDate: 'broken', mediaMetadata: {} } } });
    const result = await f.rebuild.rebuild(job); assert.equal(result.kind, 'repaired');
    if (result.kind !== 'repaired') assert.fail();
    const files = verifiedFilesFromRecovery(result.job.payload, f.sessions.listFiles(session.id));
    assert.equal(files[0].filenameMetadata?.cid, 11); assert.equal(files[0].filenameMetadata?.publishDate, undefined);
    assert.equal(files[0].mediaMetadata, undefined); assert.equal(f.control.backups, 1);
    assert.equal(f.sessions.getFile(session.id, 'v.mp4')?.putAcceptedAt, 100);
    assert.ok(await fs.readFile(path.join(f.directory, 'v.mp4')));
  } finally { await f.close(); }
});

test('page identity, strict target evidence and unacknowledged uploads cannot use descriptive repair', async () => {
  const f = await fixture();
  try {
    for (const [key, metadata, strict] of [
      ['cid', { cid: 'broken', publishDate: 'broken' }, undefined],
      ['page', { pageIndex: 'broken', publishDate: 'broken' }, undefined],
      ['strict', { cid: 11, mediaMetadata: {} }, { encoding: 'AVC' }],
    ] as const) {
      const session = f.transfer(key, true);
      const result = await f.rebuild.rebuild(f.enqueue(key, { sessionId: session.id, sessionGeneration: session.generation,
        filenameMetadataByPath: { 'v.mp4': metadata }, strictMediaTarget: strict }));
      assert.equal(result.kind, 'blocked'); assert.notEqual(f.sessions.get(session.id)?.phase, 'completed');
    }
    const session = f.transfer('no-put');
    assert.equal((await f.rebuild.rebuild(f.enqueue('no-put', { sessionId: session.id, sessionGeneration: session.generation,
      filenameMetadataByPath: { 'v.mp4': { publishDate: 'broken' } } }))).kind, 'blocked');
    assert.equal(f.control.backups, 0);
  } finally { await f.close(); }
});

test('repeated missing files never invent HTTP evidence or replace a recorded status', async () => {
  const f = await fixture();
  try {
    for (const status of [undefined, 500, 405]) {
      const id = 'absent-' + status;
      const session = f.transfer(id, true);
      f.sessions.updateFile(session.id, 'v.mp4', { attempts: 2 }, session.generation);
      const job = f.enqueue(id, {sessionId: session.id, sessionGeneration: session.generation, remoteWriteStatus: status});
      const service = f.assessment(async () => ({status:'missing', parentStatus:'visible'}));
      for (let attempt = 0; attempt < 3; attempt++) {
        const {assessment} = await service.assess(job.id, {allowAutomatic: true});
        assert.equal(assessment?.writeStatus, status);
        assert.equal(assessment?.writeEvidence, 'repeated_missing_parent_visible');
        assert.ok(assessment.nextCheckAt);
        f.control.now = assessment.nextCheckAt;
      }
    }
    assert.equal(f.control.dispatches, 0);
  } finally { await f.close(); }
});

test('remote write rejection keeps scheduled read-only checks and finalizes when files become visible', async () => {
  const f = await fixture();
  try {
    const session = f.transfer('visibility', true);
    f.sessions.updateFile(session.id, 'v.mp4', { attempts: 2 }, session.generation);
    const job = f.enqueue('visibility', { sessionId: session.id, sessionGeneration: session.generation,
      remoteWriteEvidence: 'target_missing_parent_visible', remoteWriteStatus: 405 });
    let visible = false;
    const service = f.assessment(async () => visible ? { status: 'verified' } : { status: 'missing', parentStatus: 'visible' });
    const first = await service.assess(job.id, { allowAutomatic: true });
    assert.equal(first.assessment?.kind, 'remote_write_rejected'); assert.ok(first.assessment.nextCheckAt);
    assert.equal(f.control.dispatches, 0); assert.equal(f.jobs.listDueManualRecovery(['upload'], f.control.now).length, 0);
    f.control.now = first.assessment.nextCheckAt; visible = true;
    assert.equal(f.jobs.listDueManualRecovery(['upload'], f.control.now).length, 1);
    assert.equal((await service.assess(job.id, { allowAutomatic: true })).resolved, true);
    assert.equal(f.sessions.get(session.id)?.phase, 'completed'); assert.equal(f.jobs.findById(job.id), null);
  } finally { await f.close(); }
});

for (const scenario of ['new', 'failed', 'exhausted', 'manual', 'changed', 'parent', 'permission', 'attributes', 'same-size-edit'] as const)
test(`owned partial upload checks missing page: ${scenario}`, async t => {
  const attempts = scenario === 'new' ? 0 : scenario === 'exhausted' ? 6 : 3;
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.directory, 'p2.mp4'), 'second');
    const stats = await Promise.all(['v.mp4', 'p2.mp4'].map(file => fs.stat(path.join(f.directory, file))));
    // Windows filesystem timestamps can lead Date.now() slightly. Model the
    // actual sequence: file probe first, transfer session creation afterward.
    const observedAt = Math.ceil(Math.max(Date.now(), ...stats.flatMap(stat => [stat.mtimeMs, stat.ctimeMs])));
    const observed = new Date(observedAt).toISOString();
    t.mock.method(Date, 'now', () => observedAt + 1);
    f.manifest.outputs[0].verifiedAt = observed;
    f.manifest.pages.push({ index: 2, cid: 22, title: 'P2', duration: 1 });
    f.manifest.outputs.push({ ...f.manifest.outputs[0], cid: 22, pageIndex: 2, relativePath: 'p2.mp4', size: 6,
      quickHash: sample(Buffer.from('second')) });
    f.writeManifest();
    const session = f.transfer('partial-resume', true);
    f.sessions.ensureFile(session.id, { relativePath: 'p2.mp4', name: 'p2.mp4', expectedSize: 6 }, session.generation);
    const job = f.enqueue('partial-resume', { sessionId: session.id, sessionGeneration: session.generation, files: ['v.mp4', 'p2.mp4'] });
    const service = f.assessment(async (_config, remote) => remote.endsWith('v.mp4') ? { status: 'verified' }
      : { status: 'missing', parentStatus: scenario === 'parent' && f.control.now === 301000 ? 'unknown' : 'visible' });
    if (attempts) {
      f.sessions.updateFile(session.id, 'p2.mp4', { status: 'failed', attempts }, session.generation);
      f.jobs.wakeManualJob(job.id, {awaitingManualRecovery: false, resumeOnly: scenario === 'manual',
        remoteErrorCode: scenario === 'permission' ? 'InvalidSessionKey' : undefined});
      for (let i = 0; i < job.maxAttempts; i++) {
        assert.ok(f.jobs.claimByDedupeKey(job.dedupeKey, 'worker'));
        f.jobs.retry(job.id, 'worker', 'Internal Server Error', Date.now(), true);
      }
      assert.equal(f.jobs.findById(job.id)?.payload.resumeOnly, true);
      for (const elapsed of [0, 5, 15]) {
        f.control.now = 1000 + elapsed * 60_000;
        const waiting = await service.assess(job.id, { allowAutomatic: true });
        assert.equal(waiting.assessment?.kind, 'partial_remote_state');
        assert.equal(waiting.candidateStarted, undefined);
        assert.equal(f.control.dispatches, 0);
      }
      if (scenario === 'changed') await fs.writeFile(path.join(f.directory, 'p2.mp4'), 'longer replacement');
      if (scenario === 'attributes' || scenario === 'same-size-edit') {
        const file = path.join(f.directory, 'p2.mp4');
        if (scenario === 'same-size-edit') await fs.writeFile(file, 'secOnd');
        await fs.utimes(file, stats[1].atime, stats[1].mtime);
        assert.ok((await fs.stat(file)).ctimeMs > observedAt);
      }
      f.control.now = 1000 + 31 * 60_000;
    }
    const result = await service.assess(job.id, { allowAutomatic: true });
    if (scenario !== 'new' && scenario !== 'failed' && scenario !== 'attributes') {
      assert.equal(result.resumed, undefined);
      assert.equal(f.control.dispatches, 0);
      return;
    }
    assert.equal(result.resumed, true, JSON.stringify(result));
    assert.equal(f.jobs.findById(job.id)?.payload.allowReupload, false);
    assert.equal(f.sessions.getFile(session.id, 'v.mp4')?.putAcceptedAt, 100);
    assert.equal(f.sessions.getFile(session.id, 'p2.mp4')?.attempts, attempts);
  } finally { await f.close(); }
});

test('partially visible owned PUTs keep read-only review and never create another complete upload candidate', async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.directory, 'p2.mp4'), 'second');
    const session = f.transfer('partial-visibility', true);
    f.sessions.ensureFile(session.id, { relativePath: 'p2.mp4', name: 'p2.mp4', expectedSize: 6 }, session.generation);
    f.sessions.updateFile(session.id, 'p2.mp4', { putAcceptedAt: 100, attempts: 1, status: 'awaiting_remote' }, session.generation);
    const job = f.enqueue('partial-visibility', { sessionId: session.id, sessionGeneration: session.generation, files: ['v.mp4', 'p2.mp4'] });
    const service = f.assessment(async (_config, remote) => remote.endsWith('v.mp4') ? { status: 'verified' } : { status: 'missing', parentStatus: 'visible' });
    const result = await service.assess(job.id, { allowAutomatic: true });
    assert.equal(result.assessment?.kind, 'partial_remote_state'); assert.ok(result.assessment.nextCheckAt);
    assert.equal(result.candidateStarted, undefined); assert.equal(result.resumed, undefined); assert.equal(f.control.dispatches, 0);
  } finally { await f.close(); }
});

test('batch resume binds task revisions, directories and receipts before authorizing missing files', async t=>{
  const f = await fixture();
  try {
    const stat = await fs.stat(path.join(f.directory,'v.mp4'));
    const at = Math.ceil(Math.max(Date.now(),stat.mtimeMs,stat.ctimeMs));
    t.mock.method(Date,'now',()=>at+1);
    f.manifest.outputs[0].verifiedAt = new Date(at).toISOString();
    f.writeManifest();
    const scope = storageIdentity(testConfig());
    const jobs = ['missing','accepted','different'].map(key=>{
      const session = f.transfer(key,key==='accepted');
      return f.enqueue(key,{sessionId:session.id, sessionGeneration:session.generation,
        remotePath:key==='different'?'/elsewhere':'/archive', failureStorage:scope, failureCause:'capacity'});
    });
    const issues = ()=>jobs.map(job=>diagnosedUpload(job,{
      id:'upload.'+job.id,kind:'manual_review',severity:'warning',title:'',summary:'',occurredAt:at,
      protectedFacts:[],disposition:'action_required',availableActions:[recoveryActions.recheck()],safeDiagnostic:'{}',
    },scope));
    const [a,b,c] = issues();
    assert.ok(a.groupKey);
    assert.equal(a.groupKey,b.groupKey);
    assert.notEqual(a.groupKey,c.groupKey);
    const run = (targets:unknown)=>runRecoveryBatch({
      jobs:f.jobs, sessions:f.sessions, locks:f.work.locks, config:()=>testConfig(), issues,
      current:()=>true, eligible:()=>true, dispatch:()=>{ f.control.dispatches++; },
      inspect:async()=>{f.control.inspections++; return {status:'missing',parentStatus:'visible'};},
      recheck:async()=>assert.fail('unexpected recheck'),
    },a.id,'resume_missing',targets);
    for (const invalid of [[a,c],[a,a],[{...a,revision:'stale'}],[],[b]]) assert.equal((await run(invalid)).ok,false);
    assert.equal(f.control.inspections,0);
    const result = await run([a,b]);
    assert.ok(result.ok);
    assert.equal(result.processed,1);
    assert.equal(result.skipped,1);
    assert.equal(f.control.dispatches,1);
    assert.deepEqual(f.jobs.findById(jobs[0].id)?.payload.reuploadAuthorizedFiles,['v.mp4']);
    assert.equal(f.jobs.findById(jobs[1].id)?.status,'manual_wait');
    assert.equal(f.jobs.findById(jobs[2].id)?.status,'manual_wait');
  } finally { await f.close(); }
});

test('checking a capacity failure preserves manual resume unless a PUT was accepted', async ()=>{
  const f = await fixture();
  try {
    for (const accepted of [false,true]) {
      const key = 'capacity-'+accepted;
      const session = f.transfer(key,accepted);
      const job = f.enqueue(key,{sessionId:session.id,sessionGeneration:session.generation,failureCause:'capacity'});
      const service = f.assessment(async()=>({status:'missing',parentStatus:'visible'}));
      const result = await service.assess(job.id,{force:true,allowAutomatic:false});
      assert.equal(result.assessment?.kind,accepted?'remote_visibility_timeout':'manual_review');
      assert.equal(f.control.dispatches,0);
    }
  } finally { await f.close(); }
});

test('legacy 4/12/16 quota failure only reviews candidate path and binds confirmation to the reviewed set',async t=>{
  const f = await fixture();
  try {
    const names = ['v.mp4', ...Array.from({length:15},(_,i)=>'P'+String(i+2).padStart(2,'0')+'.mp4')];
    for (const [i,name] of names.entries()) if (i) {
      await fs.writeFile(path.join(f.directory,name),'media');
      f.manifest.pages.push({index:i+1,cid:11+i,title:name,duration:1});
      f.manifest.outputs.push({...f.manifest.outputs[0],relativePath:name,cid:11+i,pageIndex:i+1});
    }
    const stats = await Promise.all(names.map(n=>fs.stat(path.join(f.directory,n))));
    const at = Math.ceil(Math.max(Date.now(),...stats.flatMap(s=>[s.mtimeMs,s.ctimeMs])));
    t.mock.method(Date,'now',()=>at+1);
    for (const output of f.manifest.outputs) {
      output.verifiedAt=new Date(at).toISOString();
      output.quickHash=sample(Buffer.from('media'));
    }
    f.writeManifest();
    const session = f.transfer('legacy-candidate',true);
    for (const [i,name] of names.entries()) if (i) {
      f.sessions.ensureFile(session.id,{relativePath:name,name,expectedSize:5},session.generation);
      if(i<4) f.sessions.updateFile(session.id,name,{putAcceptedAt:100,status:'verified'},session.generation);
    }
    const dir = '/archive/_conflicts/upload-legacy';
    const known=f.sessions.listFiles(session.id,session.generation).filter(x=>names.slice(0,5).includes(x.relativePath));
    const job = f.enqueue('legacy-candidate',{sessionId:session.id,sessionGeneration:session.generation,files:names,
      uploadContentProof:{sessionId:session.id,generation:session.generation,files:known.map(file=>({
        relativePath:file.relativePath,finalPath:file.finalPath,size:5,md5:createHash('md5').update('media').digest('hex'),
      }))},
      conflictCandidateOnly:true,conflictCandidateId:'upload-legacy',conflictCandidateRemotePath:dir,
      resumeOnly:true,remoteErrorCode:'UserDayFlowOverLimited',recoveryEvidenceChecked:true,
      recoveryAssessment:{kind:'partial_remote_state',checkedAt:100,remoteStatus:'mixed',localStatus:'available',candidateEligible:true}});
    assert.ok(f.jobs.listDueManualRecovery(['upload']).some(j=>j.id===job.id));
    let count=12;
    const inspect:Parameters<typeof runRecoveryBatch>[0]['inspect']=async(_,remote)=>{
      assert.equal(path.posix.dirname(remote),dir);
      return names.slice(0,count).includes(path.posix.basename(remote)) ? {status:'verified'} : {status:'missing',parentStatus:'visible'};
    };
    const issues=()=>[diagnosedUpload(f.jobs.findById(job.id)!,{
      id:'upload.'+job.id,kind:'partial_remote_state',severity:'warning',title:'',summary:'',occurredAt:at,
      protectedFacts:[],disposition:'action_required',availableActions:[recoveryActions.createCandidate()],
      remoteErrorCode:'UserDayFlowOverLimited',safeDiagnostic:'{}',
    },storageIdentity(testConfig()))];
    assert.deepEqual(issues()[0].availableActions.map(a=>a.id),['recheck','abandon_attempt']);
    const result=await f.assessment(inspect).assess(job.id,{allowAutomatic:true});
    assert.equal(f.control.inspections,16);
    assert.equal(f.control.dispatches,0);
    assert.equal(result.assessment?.verifiedPages,12);
    assert.equal(result.assessment?.unprovenPages,12);
    assert.equal(result.assessment?.fileName,'P13.mp4');
    const [issue]=issues();
    assert.match(issue.summary,/12\/16/);
    const live=f.jobs.findById(job.id)!;
    const complete=diagnosedUpload({...live,payload:{...live.payload,recoveryAssessment:{
      ...result.assessment,verifiedPages:16,fileName:undefined,remoteStatus:'verified',
    }}},{...issue,fileName:'P05.mp4'},storageIdentity(testConfig()));
    assert.equal(complete.fileName,undefined);
    assert.match(issue.recommendedAction!.description,/缺少回执/);
    const run=()=>runRecoveryBatch({jobs:f.jobs,sessions:f.sessions,locks:f.work.locks,config:()=>testConfig(),
      issues,current:()=>true,eligible:()=>true,inspect,dispatch:()=>{f.control.dispatches++;},
      recheck:async()=>assert.fail()},issue.id,'resume_missing',[issue]);
    // The next review sees new ctimes for all 16 files, as after a permission change.
    assert.equal(live.payload.resumeBaseline, undefined);
    await new Promise(resolve=>setTimeout(resolve,20));
    const originalTime=new Date(at-10_000);
    for (const name of names) await fs.utimes(path.join(f.directory,name),originalTime,originalTime);
    const last=path.join(f.directory,names[15]);
    assert.ok((await fs.stat(last)).ctimeMs>at);
    count=13;
    const changed=await run();
    assert.ok(!changed.ok && changed.status===409 && changed.message.includes("重新检查候选目录"));
    assert.equal(f.jobs.findById(job.id)?.status,'manual_wait');
    count=12;
    // P16 was never uploaded. A same-length edit must block the entire group.
    await fs.writeFile(last,'medXa');
    await fs.utimes(last,originalTime,originalTime);
    const modified=await run();
    assert.ok(!modified.ok && modified.status===409);
    assert.equal(f.control.dispatches,0);
    assert.equal(f.jobs.findById(job.id)?.status,'manual_wait');
    await fs.writeFile(last,'media');
    await fs.utimes(last,originalTime,originalTime);
    const ok=await run();
    assert.ok(ok.ok && ok.processed===1);
    const queued=f.jobs.findById(job.id)!;
    assert.equal(queued.status,'pending');
    assert.equal(queued.payload.conflictCandidateOnly,true);
    assert.equal(queued.payload.conflictCandidateRemotePath,dir);
    assert.equal(queued.payload.verifiedPages,12);
    assert.equal(f.control.dispatches,1);
  } finally {await f.close();}
});

for (const reason of ['wrong-path','stale','unknown','mismatch','unreadable-parent','abandoned'] as const)
test('candidate review stops on '+reason,async()=>{
  const f=await fixture();
  try {
    const session=f.transfer('blocked',true);
    const job=f.enqueue('blocked',{conflictCandidateOnly:true,conflictCandidateId:'keep',
      conflictCandidateRemotePath:reason==='wrong-path'?'/archive':'/archive/_conflicts/keep',
      sessionId:session.id,sessionGeneration:session.generation,
      ...(reason==='abandoned'?{userDisposition:'abandoned'}:{})});
    const result=await f.assessment(async(_,remote)=>{
      assert.equal(remote,'/archive/_conflicts/keep/v.mp4');
      if(reason==='stale') f.control.epoch++;
      return reason==='mismatch'?{status:'mismatch'}:reason==='unknown'?{status:'unknown'}:{status:'missing',parentStatus:'unknown'};
    }).assess(job.id,{force:true,allowAutomatic:true});
    assert.equal(result.assessment?.candidateReview,undefined);
    if (['wrong-path','abandoned'].includes(reason)) assert.equal(f.control.inspections,0);
    if (reason==='stale') assert.equal(result.changed,false);
    assert.equal(f.control.dispatches,0);
    assert.equal(f.jobs.findById(job.id)?.status,'manual_wait');
  } finally {await f.close();}
});
for (const candidate of [false,true]) {
  for (const [status,category,cause] of [[401,'permission','login'],[403,'permission','permission'],
    [405,'unsupported','unsupported'],[504,'transient','network']] as const) {
    test('quota followed by '+status+' selects current inspection actions, candidate='+candidate,async()=>{
      const f=await fixture();
      try {
        f.writeManifest();
        const session=f.transfer('inspect',true);
        const job=f.enqueue('inspect',{sessionId:session.id,sessionGeneration:session.generation,
          failureCause:'quota',remoteErrorCode:'UserDayFlowOverLimited',failureStorage:storageIdentity(testConfig()),
          ...(candidate?{conflictCandidateOnly:true,conflictCandidateId:'keep',conflictCandidateRemotePath:'/archive/_conflicts/keep'}:{})});
        const result=await f.assessment(async()=>({status:'unknown',failure:{category,status}})).assess(job.id,{force:true,allowAutomatic:true});
        const current=f.jobs.findById(job.id)!;
        const assessment=parseRecoveryAssessment(current.payload);
        assert.equal(assessment?.inspectionStatus,status);
        assert.equal(result.assessment?.candidateReview,undefined);
        const issue=diagnosedUpload(current,{id:'upload.'+job.id,kind:assessment!.kind,severity:'warning',title:'',summary:'',
          occurredAt:1,protectedFacts:[],disposition:'action_required',availableActions:[recoveryActions.recheck()],
          remoteErrorCode:'UserDayFlowOverLimited',safeDiagnostic:'{}'},storageIdentity(testConfig()));
        assert.equal(issue.cause,cause);
        assert.equal(issue.remoteErrorCode,undefined);
        assert.match(issue.summary,/上次上传/);
        assert.equal(issue.recommendedAction?.id,status===504?'recheck':'open_settings');
        assert.ok(!issue.availableActions.some(a=>a.id==='resume_missing'||a.id==='create_candidate'));
        assert.equal(f.control.dispatches,0);
      } finally {await f.close();}
    });
  }
}

const MiB = 1024 * 1024;
function sample(bytes: Buffer) {
  return createHash('sha256').update(String(bytes.length)).update(bytes.subarray(0,MiB))
    .update(bytes.subarray(Math.max(0,bytes.length-MiB))).digest('hex');
}

for (const mode of ['unchanged','same-size-middle','missing-proof','wrong-generation','wrong-path','mtime',
  'truncated','cancelled','modified-during-read','small','small-modified','boundary','over-boundary','different-session','head','tail','no-sample','bad-sample','edited-mtime','bad-md5','shortened','sample-cancel']) {
  test('ctime fallback checks historical evidence: '+mode,async () => {
    const f=await fixture();
    try {
      const bytes=Buffer.alloc(mode.startsWith('small') ? 73 : mode==='boundary' ? 2*MiB
        : mode==='over-boundary' ? 2*MiB+1 : 3*MiB, 0x46);
      const target=path.join(f.directory,'v.mp4');
      const verified=Date.now()-60_000;
      const output=f.manifest.outputs[0];
      output.size=bytes.length;
      output.quickHash=mode==='no-sample'?'':mode==='bad-sample'?'x'.repeat(64):sample(bytes);
      output.verifiedAt=new Date(verified).toISOString();
      f.writeManifest();
      const session=f.sessions.ensure({dedupeKey:mode,bvid,userId:'u',mediaId:1,localDir:f.directory,remotePath:'/archive'});
      f.sessions.ensureFile(session.id,{relativePath:'v.mp4',name:'v.mp4',expectedSize:bytes.length},session.generation);
      const files=f.sessions.listFiles(session.id,session.generation);
      const proof={sessionId:session.id,generation:session.generation+Number(mode==='wrong-generation'),
        files:[{relativePath:'v.mp4',finalPath:mode==='wrong-path'?'/other/v.mp4':files[0].finalPath,
          size:bytes.length,md5:createHash('md5').update(bytes).digest('hex')}]};
      if (mode==='bad-md5') proof.files[0].md5='0'.repeat(32);
      const noProof=['missing-proof','head','tail','no-sample','bad-sample','edited-mtime','shortened','sample-cancel'].includes(mode);
      const job=f.enqueue(mode,{sessionId:session.id,sessionGeneration:session.generation,
        uploadContentProof:noProof||bytes.length<=2*MiB+1?undefined:proof});
      if(mode==='head') bytes[0]^=1;
      if(mode==='tail') bytes[bytes.length-1]^=1;
      if(mode==='edited-mtime') bytes[MiB+1]^=1;
      if(mode==='same-size-middle'||mode==='small-modified'||mode==='over-boundary') {
        bytes[Math.floor(bytes.length/2)] ^= 1;
        if(!mode.startsWith('small')) assert.equal(sample(bytes),output.quickHash);
      }
      await fs.writeFile(target,mode==='truncated'||mode==='shortened'?bytes.subarray(1):bytes);
      const date=new Date(mode==='mtime'||mode==='edited-mtime'?verified+5000:verified-5000);
      await fs.utimes(target,date,date);
      assert.ok((await fs.stat(target)).ctimeMs>verified);
      if(mode==='different-session') job.payload.sessionId='other';
      let calls=0;
      const result=await verifyUploadSnapshot(job,session,files,()=>{
        calls++;
        if(mode==='modified-during-read' && calls===2) {
          const fd=openSync(target,'r+');
          try { writeSync(fd,Buffer.from([0]),0,1,bytes.length-1); } finally { closeSync(fd); }
        }
        return !['cancelled','sample-cancel'].includes(mode)||calls<2;
      });
      // At 2 MiB + 1 the single middle byte is outside both samples.
      // With a restored mtime and no full digest, that edit is undetectable.
      assert.equal(!!result,['unchanged','small','boundary','missing-proof','over-boundary'].includes(mode));
      if(result) {
        await fs.writeFile(target,'other');
        assert.equal(result.current(),false);
      }
    } finally { await f.close(); }
  });
}

for (const mode of ['metadata','middle','manifest','stale','already-changed']) {
  test('candidate recovery checks local evidence and review revisions: '+mode,async t=>{
    const f=await fixture();
    try {
      const name='v.mp4';
      const target=path.join(f.directory,name);
      const bytes=Buffer.alloc(3*MiB,0x61);
      await fs.writeFile(target,bytes);
      const past=new Date(Date.now()-120_000);
      await fs.utimes(target,past,past);
      const stat=await fs.stat(target);
      const at=Math.ceil(stat.ctimeMs)-(mode==='already-changed'?5000:0);
      t.mock.method(Date,'now',()=>at+10);
      const output=f.manifest.outputs[0];
      output.size=bytes.length;
      output.quickHash=sample(bytes);
      output.verifiedAt=new Date(at).toISOString();
      f.writeManifest();
      const session=f.sessions.ensure({dedupeKey:mode,bvid,userId:'u',mediaId:1,localDir:f.directory,remotePath:'/archive'});
      f.sessions.ensureFile(session.id,{relativePath:name,name,expectedSize:bytes.length},session.generation);
      const job=f.enqueue(mode,{sessionId:session.id,sessionGeneration:session.generation,files:[name],
        uploadContentProof:mode==='middle'?{sessionId:session.id,generation:session.generation,
          files:[{relativePath:name,finalPath:f.sessions.listFiles(session.id,session.generation)[0].finalPath,
            size:bytes.length,md5:createHash('md5').update(bytes).digest('hex')}]}:undefined,
        conflictCandidateOnly:true,conflictCandidateId:'upload-legacy',conflictCandidateRemotePath:'/archive/_conflicts/upload-legacy',
        remoteErrorCode:'UserDayFlowOverLimited',resumeOnly:true});
      const inspect=async()=>({status:'missing' as const,parentStatus:'visible' as const});
      const service=f.assessment(inspect);
      const first=await service.assess(job.id,{force:true});
      assert.ok(first.assessment?.candidateReview);
      assert.equal(f.jobs.findById(job.id)!.payload.resumeBaseline,undefined);
      if(mode==='middle'){
        bytes[MiB+100]^=1;
        assert.equal(sample(bytes),output.quickHash);
        await fs.writeFile(target,bytes);
      }
      // A metadata-only update leaves the original file contents and mtime intact.
      await new Promise(resolve=>setTimeout(resolve,20));
      await fs.utimes(target,past,past);
      assert.ok((await fs.stat(target)).ctimeMs>at);
      const second=await service.assess(job.id,{force:true});
      assert.equal(!!second.assessment?.candidateReview,mode!=='middle');
      if(mode==='manifest'){
        f.manifest.sessionId='other';
        f.writeManifest();
      }
      if(!second.assessment?.candidateReview) return;
      const issues=()=>[diagnosedUpload(f.jobs.findById(job.id)!,{
        id:'upload.'+job.id,kind:'partial_remote_state',severity:'warning',title:'',summary:'',occurredAt:at,
        protectedFacts:[],disposition:'action_required',availableActions:[recoveryActions.recheck()],
        remoteErrorCode:'UserDayFlowOverLimited',safeDiagnostic:'{}',
      },storageIdentity(testConfig()))];
      const issue=issues()[0];
      const result=await runRecoveryBatch({jobs:f.jobs,sessions:f.sessions,locks:f.work.locks,
        config:()=>testConfig(),issues,current:()=>true,eligible:()=>true,dispatch:()=>{f.control.dispatches++;},
        inspect:async()=>{
          if(mode==='stale') f.sessions.updateFile(session.id,name,{attempts:3},session.generation);
          return inspect();
        },recheck:async()=>assert.fail()},issue.id,'resume_missing',[issue]);
      const resumed=mode==='metadata'||mode==='already-changed';
      assert.equal(result.ok,resumed);
      assert.equal(f.control.dispatches,Number(resumed));
      assert.equal(f.jobs.findById(job.id)?.status,resumed?'pending':'manual_wait');
    } finally { await f.close(); }
  });
}

for (const fault of ['metadata','changed-after-read','same-size-replacement','late-job','no-receipt']) {
  test('ordinary resume rechecks the complete snapshot before waking a job: '+fault,async()=>{
    const f=await fixture();
    try {
      const target=path.join(f.directory,'v.mp4');
      const past=new Date(Date.now()-120_000);
      await fs.utimes(target,past,past);
      f.manifest.outputs[0].verifiedAt=new Date(Date.now()-60_000).toISOString();
      f.writeManifest();
      const session=f.transfer('ordinary');
      const file=f.sessions.listFiles(session.id,session.generation)[0];
      const scope=storageIdentity(testConfig());
      const job=f.enqueue('ordinary',{sessionId:session.id,sessionGeneration:session.generation,
        failureStorage:scope,failureCause:'capacity',uploadContentProof:fault==='no-receipt'?undefined:{
          sessionId:session.id,generation:session.generation,files:[{relativePath:file.relativePath,
            finalPath:file.finalPath,size:5,md5:createHash('md5').update('media').digest('hex')}] }});
      const issues=()=>[diagnosedUpload(job,{
        id:'upload.'+job.id,kind:'manual_review',severity:'warning',title:'',summary:'',occurredAt:100,
        protectedFacts:[],disposition:'action_required',availableActions:[recoveryActions.recheck()],safeDiagnostic:'{}',
      },scope)];
      const issue=issues()[0];
      const result=await runRecoveryBatch({jobs:f.jobs,sessions:f.sessions,locks:f.work.locks,
        config:()=>testConfig(),issues,current:()=>true,eligible:()=>true,dispatch:()=>{f.control.dispatches++;},
        inspect:async()=>{
          if(fault==='changed-after-read'||fault==='same-size-replacement'){
            if(fault==='same-size-replacement') await fs.rename(target,path.join(f.directory,'old.mp4'));
            await fs.writeFile(target,'other');
            await fs.utimes(target,past,past);
          }
          if(fault==='late-job') f.jobs.updatePayload(job.id,{...job.payload,userDisposition:'abandoned'});
          return {status:'missing',parentStatus:'visible'};
        },recheck:async()=>assert.fail()},issue.id,'resume_missing',[issue]);
      assert.ok(result.ok);
      assert.equal(result.processed,Number(fault==='metadata'));
      assert.equal(f.control.dispatches,Number(fault==='metadata'));
      const live=f.jobs.findById(job.id)!;
      assert.equal(live.status,fault==='metadata'?'pending':'manual_wait');
      if(fault==='metadata') assert.deepEqual(live.payload.reuploadAuthorizedFiles,['v.mp4']);
    } finally { await f.close(); }
  });
}
