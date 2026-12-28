import type { AppConfig } from './config.js';
import { buildDavClient } from './remote-storage.js';
import { createStorageInspection } from './remote-content-inspection.js';
import { remoteBasename, remoteDirname } from './remote-path.js';
import { isRecord } from './shared/api/value.js';

export class MissingFileDigest extends Error {
  constructor() { super('缺少完整指纹'); }
}

export interface ArchiveStorage {
  list(dir: string): Promise<Map<string, number | 'directory'>>;
  digest(path: string, size: number): Promise<string>;
  copy(source: string, target: string): Promise<void>;
  remove(source: string, hash: string, size: number, guard: () => void): Promise<void>;
  removeEmpty(dir: string, guard: () => void, eligible?: ReadonlySet<string>): Promise<void>;
}

export function archiveStorage(config: AppConfig): ArchiveStorage {
  const dav = buildDavClient(config);
  const api = createStorageInspection(config);
  async function list(dir: string) {
    const data = await api.authenticated('fs/list',{path:dir,refresh:true,page:1,per_page:0},()=>{});
    if (!isRecord(data)) throw new Error('目录不可读');
    const rows = data.content === null && data.total === 0 ? [] : data.content;
    if (!Array.isArray(rows) || rows.length !== data.total) throw new Error('目录清单不完整');
    const files = new Map<string, number | 'directory'>();
    const keys = new Set<string>();
    for (const item of rows) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name || typeof item.is_dir !== 'boolean'
        || typeof item.size !== 'number' || !Number.isSafeInteger(item.size)) throw new Error('文件信息不完整');
      const key = item.name.normalize().toLowerCase();
      if (keys.has(key)) throw new Error('目录存在歧义');
      keys.add(key);
      files.set(item.name,item.is_dir ? 'directory' : item.size);
    }
    return files;
  }
  async function digest(path: string, size: number) {
    const content = await api.read(path);
    if (!content || size !== content.size) throw new MissingFileDigest();
    return content.md5;
  }
  return {
    list, digest,
    async copy(source, target) {
      await dav.copyFile(source, target, {overwrite:false,signal:AbortSignal.timeout(60_000)});
    },
    async remove(source, hash, size, guard) {
      const stat = await dav.stat(source,{signal:AbortSignal.timeout(15_000)});
      if (!('type' in stat) || stat.type !== 'file' || stat.size !== size || !stat.etag
        || !/^[a-zA-Z0-9._:-]+$/.test(stat.etag.replace(/^"|"$/g,''))) throw new Error('缺少文件版本');
      if (await digest(source,size) !== hash) throw new Error('文件已变更');
      const latest = await dav.stat(source,{signal:AbortSignal.timeout(15_000)});
      if (!('type' in latest) || latest.type !== 'file' || latest.size !== size || latest.etag !== stat.etag)
        throw new Error('删除前文件发生变化');
      guard();
      await dav.deleteFile(source,{signal:AbortSignal.timeout(15_000),headers:{'If-Match':'"'+stat.etag.replace(/^"|"$/g,'')+'"'}});
    },
    async removeEmpty(dir, guard, eligible = new Set([remoteBasename(dir)])) {
      // OpenList only accepts a parent. Never pass a user's archive folder or unrelated siblings.
      const parent = remoteDirname(dir);
      const siblings = await list(parent);
      if (!siblings.has(remoteBasename(dir))) throw new Error('目录已变化');
      for (const [name,type] of siblings) {
        if (type !== 'directory' || !eligible.has(name) || (await list(parent+'/'+name)).size)
          throw new Error('存在其他目录或文件');
      }
      await api.authenticated('fs/remove_empty_directory',{src_dir:parent},guard);
    },
  };
}
