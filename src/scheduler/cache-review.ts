import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {StateManager,LocalCleanupPlan,RemoteFileRecord} from '../state.js';
import type {AppConfig} from '../config.js';
import {cacheOwner,reviewReceipt} from '../repositories/cache-review.js';
import {archiveStorage,MissingFileDigest,type ArchiveStorage} from '../archive-organizer-storage.js';
import {remoteStorageIdentity} from '../remote-storage.js';
import {isRemotePathWithin,joinRemotePath,remoteBasename} from '../remote-path.js';
import {RECOVERY_PROTECTION_FILE,isProgramRecoveryMarker} from '../recovery-file-protection.js';
import {fileDigest} from '../upload-reuse.js';
import {syncDirectory} from '../durability.js';
import {DOWNLOAD_SESSION_FILE,readDownloadSession,sampleMediaHash} from '../download-session.js';
import {inspectLocalCleanupDirectory,sameCleanupRoot} from './local-cleanup-directory.js';

type Outcome='upload'|'busy'|'protected'|'changed'|'remote'|'error'|'cleaned';
interface Review {
  state:StateManager;
  root:string;
  config():AppConfig;
  current():boolean;
  inspectPlan?(file:RemoteFileRecord):Promise<boolean>;
  released?():void;
  storage?(config:AppConfig):Pick<ArchiveStorage,'list'|'digest'>;
}
const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const stat=(p:string)=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
export function onlyCacheControls(dir:string){
  return fs.readdirSync(dir).every(name=>name===DOWNLOAD_SESSION_FILE||name===RECOVERY_PROTECTION_FILE);
}

function equal(a:fs.BigIntStats,b:fs.BigIntStats|undefined){
  return !!b && a.dev===b.dev && a.ino===b.ino && a.mode===b.mode && a.size===b.size
    && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
}

// Receipts explain missing pages after a partial release or crash. They never
// authorize deletion: each surviving file needs a fresh decision.
type PageResult='changed'|'remote'|'verified';
type Proof='size'|'plan'|'digest';
function pageProof(before:fs.BigIntStats|undefined,output:{size:number;verifiedAt:string;relativePath:string},
  plans:LocalCleanupPlan[],fast:boolean):Proof|'changed' {
  if(!before)return 'size';
  if(!before.isFile()||before.nlink!==1n)return 'changed';
  if(before.size===0n)return 'size';
  if(before.size!==BigInt(output.size))return 'changed';
  const mtime=Number(before.mtimeNs)/1e6;
  let unchanged=fast&&plans.length>0;
  for(const plan of plans){
    const old=plan.files.find(f=>f.relativePath===output.relativePath)!.expectedIdentity;
    if(Number(before.dev)!==old.dev||Number(before.ino)!==old.ino||Math.abs(mtime-old.mtimeMs)>0.001)return 'changed';
    if(Math.abs(Number(before.ctimeNs)/1e6-old.ctimeMs)>0.001)unchanged=false;
  }
  if(unchanged)return 'plan';
  const verified=Date.parse(output.verifiedAt);
  return Number.isFinite(verified)&&mtime<=verified+1?'digest':'changed';
}
export async function reviewCache(deps:Review,bvid:string,plans:LocalCleanupPlan[]=[]):Promise<Outcome>{
  const {state,root}=deps;
  if(!/^BV[A-Za-z0-9]{10}$/.test(bvid)||!deps.current()) return 'protected';
  const dir=path.join(root,bvid);
  const owner=cacheOwner(state,bvid,dir);
  if(owner!=='ready') return owner;
  const directory=inspectLocalCleanupDirectory(root,dir);
  if(directory.kind==='unsafe')return 'protected';
  const folder=stat(dir);
  const meta=path.join(dir,DOWNLOAD_SESSION_FILE);
  const manifestStat=stat(meta);
  const journal=reviewReceipt(state,bvid);
  const previous=journal.read();
  const binding=()=>hash([dir,String(directory.root.dev),String(directory.root.ino),
    state.getLocalCleanupSessionStamp(bvid),state.getVideoForLocalCleanup(bvid)?.downloadSession,
    state.getLocalCleanupPlans(bvid,dir)]);
  const completion='empty:'+binding()+':';
  const folderId=hash([String(folder?.dev),String(folder?.ino),String(folder?.birthtimeNs)]);
  function finish(){
    state.runAtomic(()=>{
      if(plans.length){
        if(!state.finishLocalCleanupDirectory(bvid,dir,plans))throw new Error('清理任务已变化');
      }else state.markLocalUploadGroupComplete(bvid,dir);
      journal.clear();
    });
    return 'cleaned' as const;
  }
  // Power loss after removing the manifest or directory: only finish the
  // recorded empty directory. Never use this marker to remove a file.
  if(!manifestStat&&previous?.startsWith(completion)&&deps.current()){
    if(directory.kind==='present'){
      if(previous!==completion+folderId||fs.readdirSync(dir).length)return 'protected';
      fs.rmdirSync(dir);
    }
    syncDirectory(root);
    return finish();
  }
  if(directory.kind!=='present')return 'protected';
  if(!folder?.isDirectory()||!manifestStat?.isFile()||manifestStat.nlink!==1n)return 'protected';
  const read=readDownloadSession(dir);
  if(read.kind!=='valid')return 'protected';
  const m=read.manifest;
  if(m.bvid!==bvid||!m.sessionId||m.kind!=='backup'||m.status!=='complete'||m.history.length
    ||!m.outputs.length||m.outputs.length!==m.pages.length||m.qualityUpgrade)return 'protected';
  const names=new Set(m.outputs.map(f=>f.relativePath));
  if(names.size!==m.outputs.length||new Set(m.outputs.map(f=>f.pageIndex)).size!==names.size
    ||m.outputs.some(f=>!m.pages.some(p=>p.index===f.pageIndex&&p.cid===f.cid)
      ||!f.relativePath||/[/\\:\x00-\x1f]/.test(f.relativePath)||f.relativePath.startsWith('.')
      ||!Number.isSafeInteger(f.size)||f.size<=0))return 'protected';
  const local=m.outputs.map(o=>({output:o,target:path.join(dir,o.relativePath),before:stat(path.join(dir,o.relativePath))}));
  const marker=path.join(dir,RECOVERY_PROTECTION_FILE);
  const hold=stat(marker);
  const finishing=previous===completion+folderId&&local.every(f=>!f.before)&&!hold;
  if(hold&&!isProgramRecoveryMarker(marker,hold))return 'protected';
  const onlyKnown=()=>fs.readdirSync(dir).every(n=>n===DOWNLOAD_SESSION_FILE||names.has(n)
    ||(hold&&n===RECOVERY_PROTECTION_FILE));
  if(!onlyKnown())return 'protected';
  const cfg=deps.config(),storage=remoteStorageIdentity(cfg);
  function snapshot(){
    const video=state.getVideoForLocalCleanup(bvid);
    const relations=state.listRelationsForBvid(bvid);
    if(video?.backupStatus!=='verified'||!relations.length||relations.some(r=>r.backupStatus!=='verified'
      ||r.pendingPartialBackup||r.qualityUpgrade||r.remoteConflictCandidates?.some(c=>!c.resolution))
      ||(video.localDir&&video.localDir!==dir)
      ||(video.downloadSession&&(video.downloadSession.id!==m.sessionId||video.downloadSession.localDir!==dir)))return;
    const paths=(files:typeof video.remoteFiles)=>files?.map(f=>[f.localRelativePath,f.path,f.size,f.verificationStatus]);
    return hash([video.remotePath,paths(video.remoteFiles),relations.map(r=>[r.userId,r.mediaId,r.remotePath,paths(r.remoteFiles)]),
      state.getLocalCleanupSessionStamp(bvid),state.getLocalCleanupPlans(bvid,dir)]);
  }
  const stamp=snapshot();
  if(!stamp||hash(state.getLocalCleanupPlans(bvid,dir))!==hash(plans))return 'protected';
  const relation=state.listRelationsForBvid(bvid).find(r=>r.remotePath&&isRemotePathWithin(cfg.alistDest,r.remotePath)
    &&!r.remotePath.split('/').includes('_conflicts')&&r.remoteFiles?.length===names.size
    &&m.outputs.every(o=>r.remoteFiles?.some(f=>f.localRelativePath===o.relativePath&&f.size===o.size
      &&f.verificationStatus==='verified'&&f.name===remoteBasename(f.path)&&f.path===joinRemotePath(r.remotePath!,f.name))));
  if(!relation?.remotePath||!relation.remoteFiles)return 'protected';
  const parent=relation.remotePath;
  const files=m.outputs.map(o=>relation.remoteFiles!.find(f=>f.localRelativePath===o.relativePath)!);
  if(new Set(files.map(f=>f.path.normalize().toLowerCase())).size!==names.size)return 'protected';
  if(plans.some(p=>p.reason!=='upload_verified'||p.manifestSessionId!==m.sessionId
    ||p.files.length!==names.size||!files.every(f=>p.files.some(x=>x.relativePath===f.localRelativePath
      &&x.expectedSize===f.size&&x.remotePaths.includes(f.path)))))return 'protected';
  const prefix='pages:'+hash([stamp,storage,m,folderId])+':';
  const saved=previous?.startsWith(prefix)?previous.slice(prefix.length).split(','):undefined;
  // A receipt from a different session cannot authorize this directory.
  // Only the old whole-group hash format needs backward compatibility.
  const legacy=previous&&!saved&&!finishing;
  if(legacy&&!/^(placeholders:)?[a-f0-9]{64}$/.test(previous))return 'changed';
  if(saved&&(saved.length!==local.length||saved.some(x=>!/^(-|size|plan|[a-f0-9]{32})$/.test(x))))return 'protected';
  const modes=local.map(({before,output},i)=>{
    const mode=pageProof(before,output,plans,!!deps.inspectPlan&&!hold&&!legacy);
    const prior=saved?.[i];
    if(prior&&prior!=='-'&&prior!=='size'&&before?.size===0n)return 'changed';
    if(!before&&prior&&prior.length===32)return 'digest';
    if(legacy&&!previous.startsWith('placeholders:')&&!before)return 'digest';
    return mode;
  });
  // A previously empty file gaining data is a new writer, not a stale placeholder.
  if(saved?.some((proof,i)=>proof==='size'&&local[i].before?.size))return 'protected';
  const current=()=>{
    if(!deps.current()||storage!==remoteStorageIdentity(deps.config())||cacheOwner(state,bvid,dir)!=='ready'
      ||snapshot()!==stamp)return false;
    const inspection=inspectLocalCleanupDirectory(root,dir);
    const now=stat(dir);
    return inspection.kind==='present'&&sameCleanupRoot(directory.root,inspection.root)
      &&now?.dev===folder.dev&&now.ino===folder.ino&&equal(manifestStat,stat(meta))&&onlyKnown();
  }
  const io=modes.some(mode=>mode==='size'||mode==='digest')?(deps.storage||archiveStorage)(cfg):undefined;
  const results:PageResult[]=modes.map(mode=>mode==='changed'?'changed':'remote');
  const proofs=files.map(()=>'-');
  const strong=modes.includes('digest');
  async function inspectPages(second:boolean){
    if(!io)return;
    const listing=await io.list(parent);
    for(const [i,file] of files.entries()){
      if(!deps.current())return;
      const mode=modes[i];
      if(mode==='changed'||mode==='plan'||(second&&results[i]!=='verified'))continue;
      if(listing.get(file.name)!==file.size){results[i]='remote';continue;}
      if(mode==='size'){proofs[i]='size';results[i]='verified';continue;}
      let digest:string;
      try { digest=await io.digest(file.path,file.size!); }
      catch(error){
        if(!(error instanceof MissingFileDigest))throw error;
        results[i]='remote';
        continue;
      }
      if(!/^[a-f0-9]{32}$/.test(digest)||(second&&proofs[i]!==digest)
        ||(saved?.[i]?.length===32&&saved[i]!==digest)){results[i]='remote';continue;}
      proofs[i]=digest;
      results[i]='verified';
    }
  }
  try{
    if(strong||modes.includes('size'))await inspectPages(false);
    for(const [i,mode] of modes.entries()){
      if(mode!=='plan')continue;
      if(!deps.current())return 'busy';
      if(await deps.inspectPlan!(files[i])){proofs[i]='plan';results[i]='verified';}
    }
  }catch{return 'remote';}
  if(legacy){
    const oldEmpty=previous.startsWith('placeholders:');
    const expected=(oldEmpty?'placeholders:':'')+hash([stamp,storage,m,oldEmpty?[]:proofs,folderId]);
    if(previous!==expected||oldEmpty&&modes.some(mode=>mode!=='size'))return 'changed';
  }
  for(const [i,{before,target,output}] of local.entries()){
    if(!before||modes[i]!=='digest'||results[i]!=='verified')continue;
    if(!current())return 'busy';
    const handle=await fs.promises.open(target,'r');
    try{
      if(!equal(before,await handle.stat({bigint:true}))
        ||await sampleMediaHash(handle,output.size)!==output.quickHash
        ||await fileDigest(handle,output.size,deps.current)!==proofs[i]
        ||!equal(before,await handle.stat({bigint:true})))results[i]='changed';
    }finally{await handle.close();}
  }
  if(!current())return 'busy';
  if(modes.some((mode,i)=>mode==='digest'&&results[i]==='verified')){
    try{await inspectPages(true);}catch{return 'remote';}
  }
  if(!current()||!equal(folder,stat(dir)))return 'busy';
  if(hold&&!equal(hold,stat(marker)))return 'protected';
  for(const [i,{before,target}] of local.entries()){
    if(before?!equal(before,stat(target)):!!stat(target)){
      if(!before||before.size===0n)return 'changed';
      results[i]='changed';
    }
  }
  // Keep the original manifest and plan until every page is settled. This
  // preserves the mapping for the remaining pages across a process restart.
  const pending=results.includes('changed')?'changed':results.includes('remote')?'remote':undefined;
  const release=local.filter(({before},i)=>before&&results[i]==='verified');
  if(!release.length&&pending)return pending;
  const receipt=prefix+proofs.map((proof,i)=>results[i]==='verified'?proof:(saved?.[i]??'-')).join(',');
  journal.save(receipt);
  for(const {before,target} of release){
    if(!current()||journal.read()!==receipt||!equal(before!,stat(target))
      ||(hold&&!equal(hold,stat(marker))))return 'changed';
    fs.unlinkSync(target);
  }
  if(pending){syncDirectory(dir);deps.released?.();return pending;}
  if(hold){
    if(!current()||!equal(hold,stat(marker))||fs.readdirSync(dir).length!==2)return 'changed';
    fs.unlinkSync(marker);
  }
  syncDirectory(dir);
  if(!current()||fs.readdirSync(dir).length!==1)return 'protected';
  journal.save(completion+folderId);
  if(!current()||fs.readdirSync(dir).length!==1)return 'protected';
  fs.unlinkSync(meta);
  fs.rmdirSync(dir);
  syncDirectory(root);
  return finish();
}
