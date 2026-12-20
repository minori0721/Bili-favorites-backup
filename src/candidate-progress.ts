import path from 'node:path';
import { fingerprint } from './failure-diagnosis.js';
import { isRecord } from './shared/api/value.js';

export interface CandidateFile {
  relativePath: string;
  name: string;
  size: number;
  state: 'accepted' | 'verified' | 'confirmed';
}
export interface CandidateProgress {
  scope: string;
  files: CandidateFile[];
}

export function candidateScope(p: Record<string,unknown>, storage: string) {
  const id = p.conflictCandidateId;
  const dir = p.conflictCandidateRemotePath;
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || typeof p.remotePath !== 'string'
    || !p.remotePath.startsWith('/') || p.remotePath.split('/').includes('..')
    || dir !== path.posix.join(p.remotePath,'_conflicts',id)) return;
  return fingerprint(storage, dir, p.sessionId, p.sessionGeneration, p.localDir, p.files);
}

export function readCandidateProgress(value: unknown, scope: string): CandidateProgress {
  if (value == null) return {scope,files:[]};
  if (!isRecord(value) || value.scope !== scope || !Array.isArray(value.files)) {
    throw new Error('候选目录、存储或传输批次已变化，请重新检查');
  }
  const files: CandidateFile[] = [];
  const paths = new Set<string>();
  const names = new Set<string>();
  for (const f of value.files) {
    if (!isRecord(f) || typeof f.relativePath !== 'string' || typeof f.name !== 'string'
      || !f.name || /[\\/]/.test(f.name) || ['.','..'].includes(f.name)
      || typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size <= 0
      || paths.has(f.relativePath) || names.has(f.name)
      || (f.state !== 'verified' && f.state !== 'accepted' && f.state !== 'confirmed')) {
      throw new Error('候选文件记录无效，请检查现有文件');
    }
    paths.add(f.relativePath);
    names.add(f.name);
    files.push({relativePath:f.relativePath,name:f.name,size:f.size,state:f.state});
  }
  return {scope,files};
}
