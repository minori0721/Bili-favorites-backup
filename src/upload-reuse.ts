import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { AppConfig } from './config.js';
import { createRemoteContentReader, type RemoteContentReader } from './remote-content-inspection.js';

export function sameLocalFile(a: fs.Stats, b: fs.Stats) {
  return a.mode === b.mode && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export async function fileDigest(handle: fs.promises.FileHandle, size: number, active: () => boolean) {
  const hash = createHash('md5');
  const chunk = Buffer.allocUnsafe(512 * 1024);
  let offset = 0;
  while (offset < size) {
    if (offset % (16 * 1024 * 1024) === 0 && !active()) return;
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!bytesRead) return;
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
}

// Only called for same-size, unowned collisions. Never infer a PUT receipt.
export function createUploadReuse(config: AppConfig, current?: () => void, reader?: RemoteContentReader) {
  const reused = new Map<string, { local: string; stat: fs.Stats; md5: string }>();
  async function match(local: string, stat: fs.Stats, target: string) {
    reader ??= createRemoteContentReader(config);
    const remote = await reader(target);
    current?.();
    if (!stat.isFile() || !remote || remote.size !== stat.size) return false;
    const handle = await fs.promises.open(local, 'r');
    try {
      if (!sameLocalFile(stat, await handle.stat())) return false;
      const digest = await fileDigest(handle, stat.size, () => { current?.(); return true; });
      if (digest !== remote.md5 || !sameLocalFile(stat, await handle.stat())) return false;
      reused.set(target, {local, stat, md5: digest});
      return true;
    } finally { await handle.close(); }
  }
  async function verify() {
    for (const [target, proof] of reused) {
      current?.();
      const remote = await reader!(target);
      if (!remote || remote.size !== proof.stat.size || remote.md5 !== proof.md5)
        throw Object.assign(new Error('复用的远端文件发生变化，等待重新核对'), {status:503});
    }
    for (const {local, stat} of reused.values()) {
      if (!sameLocalFile(stat, await fs.promises.lstat(local))) throw new Error('复用的本地文件发生变化');
    }
    current?.();
  }
  return {match, verify};
}
