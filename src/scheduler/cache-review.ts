import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {StateManager,LocalCleanupPlan} from '../state.js';
import type {AppConfig} from '../config.js';
import {cacheOwner,reviewReceipt} from '../repositories/cache-review.js';
import {archiveStorage,type ArchiveStorage} from '../archive-organizer-storage.js';
import {remoteStorageIdentity} from '../remote-storage.js';
import {isRemotePathWithin,joinRemotePath,remoteBasename} from '../remote-path.js';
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
  storage?(config:AppConfig):Pick<ArchiveStorage,'list'|'digest'>;
}
const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const stat=(p:string)=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
function equal(a:fs.BigIntStats,b:fs.BigIntStats|undefined){
  return !!b && a.dev===b.dev && a.ino===b.ino && a.mode===b.mode && a.size===b.size
    && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
}

// A receipt is only evidence of an interrupted, fully verified group. It never
// authorizes unlink by itself. Every surviving file must pass the checks again.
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
      ||!Number.isSafeInteger(f.size)||f.size<=0||!/^[a-f0-9]{64}$/i.test(f.quickHash)))return 'protected';
  const onlyKnown=()=>fs.readdirSync(dir).every(n=>n===DOWNLOAD_SESSION_FILE||names.has(n));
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
  const local=m.outputs.map(o=>({output:o,target:path.join(dir,o.relativePath),before:stat(path.join(dir,o.relativePath))}));
  for(const {output:o,before:s} of local){
    if(!s){if(!previous)return 'protected';continue;}
    const verified=Date.parse(o.verifiedAt);
    if(!s.isFile()||s.nlink!==1n||s.size!==BigInt(o.size)||!Number.isFinite(verified)
      ||Number(s.mtimeNs)/1e6>verified+1)return 'changed';
    for(const plan of plans){
      const old=plan.files.find(f=>f.relativePath===o.relativePath)!.expectedIdentity;
      if(Number(s.dev)!==old.dev||Number(s.ino)!==old.ino||Math.abs(Number(s.mtimeNs)/1e6-old.mtimeMs)>0.001)return 'changed';
    }
  }
  const current=()=>{
    if(!deps.current()||storage!==remoteStorageIdentity(deps.config())||cacheOwner(state,bvid,dir)!=='ready'
      ||snapshot()!==stamp)return false;
    const inspection=inspectLocalCleanupDirectory(root,dir);
    const now=stat(dir);
    return inspection.kind==='present'&&sameCleanupRoot(directory.root,inspection.root)
      &&now?.dev===folder.dev&&now.ino===folder.ino&&equal(manifestStat,stat(meta))&&onlyKnown();
  }
  const io=(deps.storage||archiveStorage)(cfg);
  async function proofs(){
    const listing=await io.list(parent);
    const values:string[]=[];
    for(const file of files){
      if(!deps.current()||listing.get(file.name)!==file.size)return;
      const digest=await io.digest(file.path,file.size!);
      if(!/^[a-f0-9]{32}$/.test(digest))return;
      values.push(digest);
    }
    return values;
  }
  let first;
  try{first=await proofs();}catch{return 'remote';}
  if(!first)return 'remote';
  const receipt=hash([stamp,storage,m,first,folderId]);
  if(previous&&previous!==receipt&&!(previous===completion+folderId&&local.every(f=>!f.before)))return 'changed';
  for(const [i,{before,target,output}] of local.entries()){
    if(!before)continue;
    if(!current())return 'busy';
    const handle=await fs.promises.open(target,'r');
    try{
      if(!equal(before,await handle.stat({bigint:true}))
        ||await sampleMediaHash(handle,output.size)!==output.quickHash
        ||await fileDigest(handle,output.size,deps.current)!==first[i]
        ||!equal(before,await handle.stat({bigint:true})))return 'changed';
    }finally{await handle.close();}
  }
  if(!current())return 'busy';
  try{if(JSON.stringify(await proofs())!==JSON.stringify(first))return 'remote';}catch{return 'remote';}
  if(!current()||!equal(folder,stat(dir)))return 'busy';
  if(local.some(({before,target})=>before?!equal(before,stat(target)):!!stat(target)))return 'changed';
  journal.save(receipt);
  // No await between final identity checks and unlink. Keep the original
  // manifest intact until the entire group is gone, including on power loss.
  for(const {before,target} of local){
    if(!before)continue;
    if(!current()||journal.read()!==receipt||!equal(before,stat(target)))return 'changed';
    fs.unlinkSync(target);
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
