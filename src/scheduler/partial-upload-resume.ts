import { createHash } from 'node:crypto';
import { contentProofForFile, decodeUploadContentProof } from '../upload-content-proof.js';
import fs from 'node:fs';
import path from 'node:path';
import type { PersistentJobRecord } from '../database.js';
import type { TransferSessionRepository } from '../repositories/transfer-sessions.js';
import { downloadSessionPath, readDownloadSession, sampleMediaHash } from '../download-session.js';

/** A visible owned PUT is retained; previously attempted files need independent absence checks. */
export function canResumePartialUpload(job: PersistentJobRecord,
  observations: Array<{ file: ReturnType<TransferSessionRepository['listFiles']>[number]; status: string; parentStatus?: string }>) {
  if (job.payload.historyOnly || job.payload.conflictCandidateOnly || job.payload.encodingRetry) return false;
  const attempted = observations.filter(item => item.status === 'missing' && item.file.attempts > 0);
  if (attempted.length > 1) return false;
  for (const { file, status, parentStatus } of observations) {
    if (status === 'verified' && file.putAcceptedAt) continue;
    if (status !== 'missing' || parentStatus !== 'visible' || file.putAcceptedAt) return false;
    if (!file.attempts) continue;
    if (file.status !== 'failed' || file.attempts > job.maxAttempts || !job.payload.exhaustedNormalUpload
      || job.payload.remoteWriteEvidence || job.payload.remoteErrorCode) return false;
  }
  return true;
}

type Session = NonNullable<ReturnType<TransferSessionRepository['get']>>;
type Files = ReturnType<TransferSessionRepository['listFiles']>;

function identical(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

async function matchesFile(target: string, stat: fs.Stats, expected: string, full: boolean, active: () => boolean) {
  const handle = await fs.promises.open(target, 'r');
  try {
    if (!identical(stat, await handle.stat())) return false;
    let actual: string;
    if (full) {
      const hash = createHash('md5');
      const chunk = Buffer.allocUnsafe(512 * 1024);
      let offset = 0;
      let nextCheck = 0;
      while (offset < stat.size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
        if (!bytesRead) return false;
        if (offset >= nextCheck) {
          if (!active()) return false;
          nextCheck = offset + 16 * 1024 * 1024;
        }
        hash.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      actual = hash.digest('hex');
    } else {
      actual = await sampleMediaHash(handle, stat.size);
    }
    return actual === expected && identical(stat, await handle.stat());
  } finally {
    await handle.close();
  }
}

// This evidence is for resuming missing files only. Never use a sample to
// confirm an existing remote upload, replace an archive or authorize cleanup.
export async function verifyUploadSnapshot(job: PersistentJobRecord, session: Session, files: Files,
    active: () => boolean) {
  try {
    const p = job.payload;
    if (session.id !== p.sessionId || session.generation !== p.sessionGeneration
        || session.localDir !== p.localDir || session.bvid !== job.bvid || !files.length) return;
    const root = fs.realpathSync(session.localDir);
    const stats = new Map<string, fs.Stats>();
    function remember(target: string) {
      const stat = fs.lstatSync(target);
      stats.set(target, stat);
      return stat;
    }
    if (!remember(session.localDir).isDirectory() || !remember(downloadSessionPath(session.localDir)).isFile()) return;
    const read = readDownloadSession(session.localDir);
    if (read.kind !== 'valid' || read.manifest.bvid !== session.bvid
        || !['complete', 'partial'].includes(read.manifest.status)) return;
    const manifest = read.manifest;
    const outputs = new Map(manifest.outputs.map(o => [o.relativePath, o]));
    if (outputs.size !== files.length || manifest.outputs.length !== files.length) return;
    const proof = decodeUploadContentProof(p.uploadContentProof);
    if (proof && (proof.sessionId !== session.id || proof.generation !== session.generation)) return;
    const proofs = new Set(proof?.files.map(f => f.relativePath));
    const checks: Array<() => Promise<boolean>> = [];
    for (const file of files) {
      const output = outputs.get(file.relativePath);
      if (!output || file.generation !== session.generation || file.sessionId !== session.id
          || output.size !== file.expectedSize || !manifest.pages.some(page => page.cid === output.cid && page.index === output.pageIndex)) return;
      outputs.delete(file.relativePath);
      const verified = Date.parse(output.verifiedAt);
      if (!Number.isFinite(verified) || verified > session.createdAt) return;
      const target = path.resolve(session.localDir, file.relativePath);
      const stat = remember(target);
      if (!stat.isFile() || stat.size !== output.size || stat.mtimeMs > verified + 1
          || fs.realpathSync(target) !== path.resolve(root, file.relativePath)
          || !path.resolve(root, file.relativePath).startsWith(root + path.sep)) return;

      const md5 = contentProofForFile(proof, session, file)?.md5;
      // A conflicting receipt is not a missing receipt. No fallback on mismatch.
      if (proofs.has(file.relativePath) && !md5) return;
      const sample = /^[a-f0-9]{64}$/.test(output.quickHash) ? output.quickHash : undefined;
      const expected = md5 ?? sample;
      if (!expected) {
        // Old manifests without a usable fingerprint keep the strict time check.
        if (stat.ctimeMs > verified) return;
        continue;
      }
      checks.push(() => matchesFile(target, stat, expected, !!md5, active));
    }
    for (const check of checks) if (!active() || !await check()) return;
    // Repeat the entire group check after I/O, including previously hashed parts.
    const current = () => {
      for (const [target, before] of stats) {
        const now = fs.lstatSync(target, {throwIfNoEntry:false});
        if (!now || !identical(before, now)) return false;
      }
      return true;
    };
    if (active() && current()) return {current, manifestId: manifest.sessionId, outputs: manifest.outputs};
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT','EACCES','EPERM','ELOOP','ENOTDIR'].includes(String(error.code))) return;
    throw error;
  }
}

export function sameTransfer(sessions: Pick<TransferSessionRepository, 'get' | 'listFiles'>, session: Session, files: Files) {
  return JSON.stringify(sessions.get(session.id)) === JSON.stringify(session)
    && JSON.stringify(sessions.listFiles(session.id, session.generation)) === JSON.stringify(files);
}
