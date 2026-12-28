import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AppConfig } from './config.js';
import type { StateManager } from './state.js';
import type { ArchiveOrganization, FavoriteRelation, RemoteConflictCandidateRecord, RemoteFileRecord } from './state/model.js';
import { isRemotePathWithin, joinRemotePath, remoteBasename } from './remote-path.js';
import { remoteStorageIdentity } from './remote-storage.js';
import { candidateBusy, candidateOwners, createReferenceCheck, directoryReferenced } from './repositories/archive-organization.js';
import { archiveStorage, type ArchiveStorage } from './archive-organizer-storage.js';

class OrganizationError extends Error {}
const day = 86400000;
const shortWaitMs = 10 * 60_000;

// Legacy plans stored only the deadline. Count elapsed time once, including
// downtime, without rewriting records or shortening an explicit discard.
function dueAt(plan: ArchiveOrganization) {
  if (plan.shortWait || plan.due <= 0) return plan.due;
  if (plan.phase === 'empty') return plan.due - day + shortWaitMs;
  if (plan.phase === 'grace' && !plan.discard) return plan.due - 7 * day + shortWaitMs;
  return plan.due;
}
type Candidate = RemoteConflictCandidateRecord;
type Action = 'organize' | 'alternate' | 'discard' | 'cancel';
interface Dependencies {
  state: StateManager;
  config(): AppConfig;
  now(): number;
  playing(): boolean;
  locked<T>(run: () => Promise<T>): Promise<T>;
  storage?(config: AppConfig): ArchiveStorage;
}
function revision(r: FavoriteRelation, c: Candidate) {
  const files = (items?: RemoteFileRecord[]) => items?.map(f=>[f.name,f.path,f.size,f.verificationStatus]);
  const plan = c.organization;
  return createHash('sha256').update(JSON.stringify([r.userId,r.mediaId,r.bvid,r.remotePath,
    r.backupStatus,files(r.remoteFiles),c.id,c.createdAt,c.resolution,c.resolvedAt,
    c.originalRemotePath,c.candidateRemotePath,files(c.files),plan?.storage,plan?.phase,
    plan?.due,plan?.shortWait,plan?.hashes,plan?.alternate,plan?.discard,plan?.retained])).digest('hex');
}

function retainedProof(files: RemoteFileRecord[], hashes: string[]) {
  return createHash('sha256').update(JSON.stringify(files.map((file,i)=>
    [file.path,file.size,hashes[i]]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))))).digest('hex');
}

function sameGroup(files: RemoteFileRecord[], expected: RemoteFileRecord[]) {
  return files.length > 0 && files.length === expected.length && expected.every(y =>
    files.some(x => x.path === y.path && x.size === y.size && x.verificationStatus === 'verified'));
}

function validate(root: string, c: Candidate) {
  if (!/^upload-[a-zA-Z0-9_-]+$/.test(c.id) || !isRemotePathWithin(root,c.originalRemotePath)
      || c.originalRemotePath.split('/').includes('_conflicts')
      || c.candidateRemotePath !== joinRemotePath(c.originalRemotePath,'_conflicts',c.id)
      || !c.files.length || new Set(c.files.map(f=>f.name.normalize().toLowerCase())).size !== c.files.length
      || c.files.some(f=>!f.name || f.name !== remoteBasename(f.path)
        || f.path !== joinRemotePath(c.candidateRemotePath,f.name) || /[%\\?#\x00-\x1f]/.test(f.path)
        || f.verificationStatus !== 'verified' || !Number.isSafeInteger(f.size) || !f.size || f.size < 0))
    throw new OrganizationError('候选范围或文件证明无效');
}

function targets(c: Candidate, alternate: boolean) {
  return c.files.map(file=>{
    const ext = path.posix.extname(file.name);
    const name = alternate ? path.posix.basename(file.name,ext)+' ['+c.id.slice(-10)+']'+ext : file.name;
    return {...file,name,path:joinRemotePath(c.originalRemotePath,name)};
  });
}

export function createArchiveOrganizer(deps: Dependencies) {
  const {state} = deps;
  const messages = new Map<string,string>();
  const retryAfter = new Map<string,number>();
  let busy = false;
  let cursor = 0;
  let stopped = false;
  function records() {
    return candidateOwners(state.getDatabase()).flatMap(owner=>{
      const relation = state.getRelationStatus(owner.userId,owner.mediaId,owner.bvid);
      if (!relation) return [];
      return (relation.remoteConflictCandidates || []).filter(c=>c.resolution && c.organization?.phase !== 'done')
        .map(candidate=>({relation,candidate,id:revision(relation,candidate)}));
    });
  }
  function list() {
    return records().map(({candidate:c,relation:r,id})=>{
      const phase = c.organization?.phase || 'ready';
      return {id,bvid:r.bvid,folder:r.folderTitle,phase,selected:c.resolution === 'selected_candidate',
        due:c.organization ? dueAt(c.organization) : 0,files:c.files.length,bytes:c.files.reduce((n,f)=>n+(f.size || 0),0),
        note:messages.get(c.id) || (!c.organization?'旧版记录，请确认当前存储与原存储一致':'')};
    });
  }

  async function execute(id:string, action:Action, automatic:boolean) {
    const item = records().find(x=>x.id === id);
    if (!item) throw new OrganizationError('记录已更新，请重新检查');
    const {relation:r,candidate:c} = item;
    if (action === 'cancel') {
      if (c.organization?.phase !== 'grace') throw new OrganizationError('不在宽限期');
      // Cancelling deletion never needs access to the original storage.
      state.runAtomic(()=>{
        if (!state.recordRemoteConflictCandidate(r.bvid,r.userId,r.mediaId,
          {...c,organization:{...c.organization!,phase:'done'}})) throw new OrganizationError('取消清理失败');
      });
      return;
    }
    const config = deps.config();
    const storage = remoteStorageIdentity(config);
    validate(config.alistDest,c);
    if (c.organization && c.organization.storage !== storage) throw new OrganizationError('存储已变化，保留原文件');
    if (!c.organization && automatic) return;
    const {userId,mediaId,bvid} = r;
    const dir = c.candidateRemotePath;
    const selected = c.resolution === 'selected_candidate';
    const io = (deps.storage || archiveStorage)(config);
    const active = r.remoteFiles || [];
    let plan: ArchiveOrganization = c.organization || {storage,phase:'ready',due:0,hashes:[]};
    let stamp = id;
    function current() {
      if (stopped) throw new OrganizationError('正在停止整理');
      const live = state.getRelationStatus(userId,mediaId,bvid);
      const row = live?.remoteConflictCandidates?.find(x=>x.id===c.id);
      if (!live || !row || revision(live,row) !== stamp || remoteStorageIdentity(deps.config()) !== storage
        || live.qualityUpgrade || live.backupStatus !== 'verified' || live.pendingPartialBackup
        || candidateBusy(state.getDatabase(),bvid,dir) || state.getDatabase().hasActiveArchiveDeletion()
        || state.getDatabase().getActivePathMigration()) throw new OrganizationError('归档状态变化或存在关联任务，稍后复核');
    }
    const referenced = createReferenceCheck(state.getDatabase(),dir);
    function unused() {
      current();
      if (deps.playing() || referenced()) throw new OrganizationError('目录仍被引用或正在播放');
    }
    function save(next: ArchiveOrganization, files?: RemoteFileRecord[]) {
      current();
      state.runAtomic(()=>{
        if (files && !state.relocateCandidate(bvid,userId,mediaId,dir,c.originalRemotePath,c.files,files)) throw new OrganizationError('切换归档失败');
        if (!state.recordRemoteConflictCandidate(bvid,userId,mediaId,{...c,organization:next}))
          throw new OrganizationError('保存整理进度失败');
      });
      plan = next;
      stamp = revision(r,{...c,organization:next});
    }
    current();
    if (dueAt(plan) > deps.now()) throw new OrganizationError('仍在保留期');
    if (plan.phase === 'empty') {
      if (plan.due <= 0) throw new OrganizationError('缺少空目录复核时间');
      unused();
      const parent = joinRemotePath(c.originalRemotePath,'_conflicts');
      if ((await io.list(parent)).has(c.id)) {
        if ((await io.list(dir)).size) throw new OrganizationError('目录中有其他文件');
        const siblings = records().filter(({candidate:x})=>x.originalRemotePath===c.originalRemotePath
          && x.organization?.phase==='empty' && x.organization.storage===storage && x.organization.due>0 && dueAt(x.organization)<=deps.now());
        const guard = ()=>{
          unused();
          for (const {candidate:x,relation:owner,id:expected} of siblings) {
            validate(config.alistDest,x);
            const live=state.getRelationStatus(owner.userId,owner.mediaId,owner.bvid);
            const row=live?.remoteConflictCandidates?.find(a=>a.id===x.id);
            if (!live || !row || revision(live,row)!==expected
              || candidateBusy(state.getDatabase(),owner.bvid,x.candidateRemotePath)
              || directoryReferenced(state.getDatabase(),x.candidateRemotePath))
              throw new OrganizationError('同级目录仍有引用，保留空目录');
          }
        };
        await io.removeEmpty(dir,guard,new Set(siblings.map(s=>s.candidate.id)));
        if ((await io.list(parent)).has(c.id)) throw new OrganizationError('目录移除结果待确认');
      }
      save({...plan,phase:'done'});
      return;
    }
    const source = await io.list(dir);
    const count = c.files.length;
    if (source.size > count || [...source].some(([name,size])=>!c.files.some(f=>f.name===name && f.size===size)))
      throw new OrganizationError('目录包含未登记文件，未处理');
    async function hashes(files: RemoteFileRecord[]) {
      const result: string[] = [];
      for (const file of files) {
        if (!file.size || !isRemotePathWithin(config.alistDest,file.path,false)) throw new OrganizationError('缺少文件证明');
        const hash = await io.digest(file.path,file.size);
        if (!/^[0-9a-f]{32}$/.test(hash)) throw new OrganizationError('指纹无效');
        result.push(hash);
      }
      return result;
    }
    const dest = targets(c,!!plan.alternate);
    if (plan.phase === 'grace') {
      unused();
      if (plan.due <= 0 || plan.hashes.length !== count || !active.length || active.some(x=>x.verificationStatus !== 'verified')
        || (selected && (!sameGroup(active,dest) || r.remotePath !== c.originalRemotePath)))
        throw new OrganizationError('当前归档证明已改变');
      // OpenList may cache fs/get. Refresh all retained parent directories first.
      for (const parent of new Set(active.map(file=>path.posix.dirname(file.path)))) {
        if (!isRemotePathWithin(config.alistDest,parent)) throw new OrganizationError('正式路径超出范围');
        const entries = await io.list(parent);
        if (active.some(file=>path.posix.dirname(file.path)===parent && entries.get(file.name)!==file.size))
          throw new OrganizationError('正式目录缺少文件');
      }
      const retained = await hashes(active);
      if (retainedProof(active,retained) !== plan.retained) throw new OrganizationError('保留的归档已变化');
      for (const [i,file] of c.files.entries()) {
        if (source.has(file.name) && await io.digest(file.path,file.size!) !== plan.hashes[i])
          throw new OrganizationError('候选文件已改变');
      }
      if (!plan.discard && !plan.hashes.every((hash,i)=>active.some((f,j)=>
        f.name===dest[i].name && f.size===dest[i].size && retained[j]===hash)))
        throw new OrganizationError('正式文件内容已改变');
      for (const [index,file] of c.files.entries()) {
        if (!source.has(file.name)) continue;
        const proof = plan.hashes[index];
        if (await io.digest(file.path,file.size!) !== proof) throw new OrganizationError('候选文件已改变');
        const j = active.findIndex(x=>x.name===dest[index].name);
        if (j >= 0) {
          if (await io.digest(active[j].path,active[j].size!) !== retained[j])
            throw new OrganizationError('正式文件已改变');
        } else if (!plan.discard || retainedProof(active,await hashes(active)) !== plan.retained) {
          throw new OrganizationError('保留的归档已变化');
        }
        unused();
        await io.remove(file.path,proof,file.size!,unused);
      }
      if ((await io.list(dir)).size) throw new OrganizationError('仍有文件，保留目录');
      save({...plan,phase:'empty',shortWait:true,due:deps.now()+shortWaitMs});
      return;
    }
    if (source.size !== count) throw new OrganizationError('候选文件不完整');
    const proofs = await hashes(c.files);
    if (plan.phase === 'copying' && JSON.stringify(proofs)!==JSON.stringify(plan.hashes))
      throw new OrganizationError('候选在整理中发生变化');
    if (!selected) {
      unused();
      if (!active.length || active.some(f=>f.verificationStatus!=='verified')) throw new OrganizationError('没有完整旧档');
      const retained = await hashes(active);
      const duplicate = proofs.every((hash,i)=>active.some((f,j)=>f.name===c.files[i].name
        && f.size===c.files[i].size && retained[j]===hash));
      if (!duplicate && action !== 'discard') throw new OrganizationError('候选内容与现有归档不同，需手动确认');
      save({...plan,phase:'grace',hashes:proofs,discard:!duplicate,retained:retainedProof(active,retained),
        shortWait:duplicate,due:deps.now()+(duplicate ? shortWaitMs : 7*day)});
      return;
    }
    if (action === 'discard' || r.remotePath !== dir || !sameGroup(active,c.files))
      throw new OrganizationError('候选不是当前完整归档');
    const alternate = plan.phase === 'copying' ? !!plan.alternate : action === 'alternate';
    const output = targets(c,alternate);
    const existing = await io.list(c.originalRemotePath);
    const missing:number[] = [];
    for (const [i,file] of output.entries()) {
      if (!existing.has(file.name)) {
        if ([...existing.keys()].some(name=>name.normalize().toLowerCase()===file.name.normalize().toLowerCase()))
          throw new OrganizationError('目标文件名有歧义');
        missing.push(i);
      } else if (existing.get(file.name)!==file.size || await io.digest(file.path,file.size!)!==proofs[i])
        throw new OrganizationError('正式目录有不同内容，请保留原文件并另存');
    }
    // Persist the complete plan before the first side effect. On restart the
    // destination itself proves completed copies, even if a response was lost.
    if (plan.phase === 'ready') save({storage,phase:'copying',due:0,hashes:proofs,alternate});
    for (const i of missing) {
      current();
      await io.copy(c.files[i].path,output[i].path);
      if (await io.digest(output[i].path,output[i].size!)!==proofs[i]) throw new OrganizationError('复制等待确认');
    }
    if (JSON.stringify(await hashes(output))!==JSON.stringify(proofs)
      || JSON.stringify(await hashes(c.files))!==JSON.stringify(proofs)) throw new OrganizationError('切换前文件发生变化');
    if (deps.playing()) throw new OrganizationError('正在播放，稍后切换');
    save({...plan,phase:'grace',retained:retainedProof(output,proofs),shortWait:true,due:deps.now()+shortWaitMs},output);
  }
  async function run(id:string,action:Action='organize',automatic=false) {
    if (stopped || busy) throw new OrganizationError('已有整理任务');
    const row=records().find(x=>x.id===id);
    busy=true;
    try {
      if (action==='cancel') await execute(id,action,automatic);
      else await deps.locked(()=>execute(id,action,automatic));
      if (row) { messages.delete(row.candidate.id); retryAfter.delete(id); }
    } catch(error) {
      if (row) messages.set(row.candidate.id, error instanceof OrganizationError ? error.message
        : '整理未完成，请检查存储权限、指纹支持或关联任务后重试');
      throw error;
    } finally { busy=false; }
  }
  return {list,run,stop(){stopped=true;},async sweep(){
    if (busy) return;
    const now=deps.now();
    for (const [id,until] of retryAfter) if (until<=now) retryAfter.delete(id);
    const pending=records().filter(({candidate,id})=>candidate.organization
      && dueAt(candidate.organization)<=now && !retryAfter.has(id));
    if (!pending.length) return;
    cursor %= pending.length;
    const batch = pending.slice(cursor).concat(pending.slice(0,cursor)).slice(0,3);
    cursor += batch.length;
    for (const item of batch) {
      if (stopped) break;
      try { await run(item.id,'organize',true); }
      catch {
        retryAfter.set(item.id,deps.now()+60*60_000);
        console.warn('[Archive] Deferred candidate organization',item.relation.bvid);
      }
    }
  }};
}
