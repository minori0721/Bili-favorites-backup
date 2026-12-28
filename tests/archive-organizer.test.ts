import {createServer} from 'node:http';
import {archiveStorage} from '../src/archive-organizer-storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {posix as path} from 'node:path';
import {StateManager} from '../src/state.js';
import {createArchiveOrganizer} from '../src/archive-organizer.js';
import {remoteStorageIdentity} from '../src/remote-storage.js';
import type {ArchiveStorage} from '../src/archive-organizer-storage.js';
import {createTestDir,removeTestDir,testConfig} from './helpers.js';

const root='/backup/folder', dir=root+'/_conflicts/upload-1234', bv='BV17x411w7KC';
const day=86400000, tenMinutes=600000;
const files=Array.from({length:16},(_,i)=>({name:'P'+(i+1)+'.mp4',size:4,path:dir+'/P'+(i+1)+'.mp4',verificationStatus:'verified' as const}));
const formal=files.map(f=>({...f,path:root+'/'+f.name}));
async function fixture(mode:'selected_candidate'|'kept_existing'|'abandoned'='selected_candidate', legacy=false) {
  const tmp=await createTestDir('organizer');
  const paths={dbPath:path.join(tmp,'state.sqlite'),statePath:path.join(tmp,'state.json')};
  let state=new StateManager(paths);
  const config=testConfig({alistDest:'/backup'});
  const remote=new Map<string,string>();
  const selected=mode==='selected_candidate';
  const refresh=()=>state.getRelationStatus('user',1,bv)!;
  const record=(id=1)=>state.recordFavoriteItem('user',id,'folder',{bvid:bv,title:'video',upperName:'up'});
  record();
  state.markVerifiedUpload(bv,selected?dir:root,selected?files:formal,'user',1);
  state.recordRemoteConflictCandidate(bv,'user',1,{id:'upload-1234',originalRemotePath:root,candidateRemotePath:dir,
    reasonCode:'conflict',reasonSummary:'test',files,resolution:mode,
    organization:legacy?undefined:{phase:'ready',storage:remoteStorageIdentity(config),hashes:[],due:0}});
  files.forEach((file,i)=>{
    const data=String(i).padStart(4,'0');
    remote.set(file.path,data);
    if (!selected || i<4) remote.set(formal[i].path,data);
  });
  const f={now:Date.now(),playing:false,copies:0,deletes:0,removed:false,crashCopy:0,crashDelete:0,remote,config,record,refresh,
    state:()=>state,restart(){state.close();state=new StateManager(paths);},async close(){state.close();await removeTestDir(tmp);}};
  const io:ArchiveStorage={
    async list(d){
      const items=new Map<string, number|'directory'>();
      if (d===path.dirname(dir)&&!f.removed) items.set(path.basename(dir),'directory');
      for(const [name,data] of remote) if(path.dirname(name)===d) items.set(path.basename(name),data.length);
      return items;
    },
    async digest(target,size){
      const data=remote.get(target);
      if(!data||data.length!==size) throw Error('missing');
      return createHash('md5').update(data).digest('hex');
    },
    async copy(src,dst){
      assert.ok(!remote.has(dst));remote.set(dst,remote.get(src)!);
      if(++f.copies===f.crashCopy) throw Error('power loss after COPY');
    },
    async remove(file,hash,size,guard){
      guard();assert.equal(await io.digest(file,size),hash);
      assert.equal(path.dirname(file),dir);remote.delete(file);
      if(++f.deletes===f.crashDelete) throw Error('power loss after DELETE');
    },
    async removeEmpty(d,guard){guard();assert.equal(d,dir);assert.equal((await io.list(dir)).size,0); f.removed=true;},
  };
  const service=()=>createArchiveOrganizer({state,storage:()=>io,config:()=>config,locked:work=>work(),playing:()=>f.playing,now:()=>f.now});
  const run=(action:'organize'|'discard'|'alternate'|'cancel'='organize')=>{
    const s=service();
    return s.run(s.list()[0].id,action);
  };
  return Object.assign(f,{io,service,run});
}

for (const n of [1,6,12]) test('restart after COPY '+n+' and interrupted cleanup',async()=>{
  const f=await fixture();
  try {
    f.crashCopy=n;
    await assert.rejects(f.run(),/power loss/);
    f.restart();
    assert.equal(f.refresh().remotePath,dir);
    assert.equal(f.service().list()[0].phase,'copying');
    await f.run();
    f.restart();
    assert.equal(f.refresh().remotePath,root);
    assert.equal(f.copies,12);
    assert.equal(f.remote.size,32);
    assert.equal(f.service().list()[0].phase,'grace');
    await assert.rejects(f.run(),/保留期/);
    f.now+=tenMinutes;
    f.crashDelete=n;
    await assert.rejects(f.run(),/power loss/);
    f.restart();
    await f.run();
    assert.equal(f.deletes,16);
    assert.equal(f.remote.size,16);
    assert.ok(!f.removed);
    f.now+=tenMinutes;
    await f.service().sweep();
    assert.ok(f.removed);
    assert.equal(f.service().list().length,0);
    assert.ok(formal.every(x=>f.remote.has(x.path)));
  } finally {await f.close();}
});

for(const failure of ['changed source','changed destination','missing destination','unknown file','storage change','playing','shared','expired revision','cancel']) {
  test('never delete on '+failure,async()=>{
    const f=await fixture();
    try {
      const old=f.service().list()[0].id;
      await f.run();
      if(failure==='changed source')f.remote.set(files[0].path,'diff');
      if(failure==='changed destination')f.remote.set(formal[15].path,'diff');
      if(failure==='missing destination')f.remote.delete(formal[0].path);
      if(failure==='unknown file')f.remote.set(dir+'/user.txt','real');
      if(failure==='storage change')f.config.alistDest='/other';
      if(failure==='playing')f.playing=true;
      if(failure==='shared'){f.record(2);f.state().markVerifiedUpload(bv,dir,files,'user',2);}
      if(failure==='cancel')await f.run('cancel');
      f.now+=8*day;
      if(failure==='expired revision')await assert.rejects(f.service().run(old));
      else if(failure==='cancel') await f.service().sweep();
      else await assert.rejects(f.run());
      assert.equal(f.deletes,0);
      assert.ok(files.every(x=>f.remote.has(x.path)));
    } finally {await f.close();}
  });
}

test('legacy records require explicit review; different targets never overwritten',async()=>{
  const f=await fixture('selected_candidate',true);
  try {
    f.remote.set(formal[2].path,'diff');
    await f.service().sweep();
    assert.equal(f.copies,0);
    await assert.rejects(f.run());
    assert.equal(f.copies,0);
    await f.run('alternate');
    assert.equal(f.copies,16);
    assert.equal(f.remote.get(formal[2].path),'diff');
  } finally {await f.close();}
});
for (const mode of ['abandoned','kept_existing'] as const) test(mode+' protects distinct content until explicit discard',async()=>{
  const f=await fixture(mode);
  try {
    f.remote.set(files[0].path,'diff');
    await assert.rejects(f.run());
    assert.equal(f.deletes,0);
    await f.run('discard');
    f.restart();
    assert.equal(f.service().list()[0].due,f.now+7*day);
    f.now+=7*day-1;
    await f.service().sweep();
    assert.equal(f.deletes,0);
    f.now++;
    await f.run();
    assert.equal(f.deletes,16);
    assert.ok(formal.every(x=>f.remote.has(x.path)));
  } finally {await f.close();}
});

for (const scenario of ['last file replaced','retained replaced','unsupported COPY','new target','post-copy mutation','unknown in empty directory','failed commit']) {
  test('organization stops safely on '+scenario,async()=>{
    const f=await fixture(scenario==='retained replaced'?'kept_existing':'selected_candidate');
    try {
      const copy=f.io.copy;
      if (scenario==='unsupported COPY') f.io.copy=async()=>{throw Error('405');};
      if (scenario==='new target') f.io.copy=async(a,b)=>{
        await copy(a,b);
        if(f.copies===1) f.remote.set(formal[5].path,'user');
      };
      if (scenario==='post-copy mutation') f.io.copy=async(a,b)=>{
        await copy(a,b);
        if(f.copies===12) f.remote.set(files[0].path,'late');
      };
      if (scenario==='failed commit') {
        f.io.copy=async(a,b)=>{
          await copy(a,b);
          if(f.copies===12) f.state().getDatabase().db.exec("CREATE TRIGGER stop_switch BEFORE UPDATE ON favorite_relations BEGIN SELECT RAISE(ABORT,'disk full'); END");
        };
      }
      if (scenario==='retained replaced') {
        f.remote.set(files[5].path,'diff');
        await f.run('discard');
        f.remote.set(formal[15].path,'user');
      } else if (scenario==='last file replaced' || scenario==='unknown in empty directory') {
        await f.run();
        if(scenario==='last file replaced') f.remote.set(files[15].path,'user');
        else {
          f.now+=7*day;
          await f.run();
          f.remote.set(dir+'/foreign.mp4','user');
        }
      } else {
        await assert.rejects(f.run());
        f.restart();
        assert.equal(f.refresh().remotePath,dir);
        assert.equal(f.deletes,0);
        if (scenario==='failed commit') {
          f.state().getDatabase().db.exec('DROP TRIGGER stop_switch');
          await f.run();
          assert.equal(f.refresh().remotePath,root);
          assert.equal(f.copies,12);
        }
        if(scenario==='new target') assert.equal(f.remote.get(formal[5].path),'user');
        return;
      }
      f.restart();
      f.now+=8*day;
      await assert.rejects(f.run());
      assert.equal(f.removed,false);
      assert.equal(f.deletes,scenario==='unknown in empty directory'?16:0);
      assert.ok([...f.remote.values()].includes('user'));
    } finally {await f.close();}
  });
}

test('WebDAV adapter refuses stale versions, unsafe listings and sibling directory cleanup',async()=>{
  let changed=true,stats=0,deleted=0,overwrite='',condition='',incomplete=true,emptyCalls=0;
  const server=createServer(async(req,res)=>{
    const hash='a'.repeat(32);
    if(req.method==='POST'){
      let raw='';
      for await(const chunk of req) raw+=chunk;
      const data=JSON.parse(raw);
      const respond=(value:unknown)=>res.end(JSON.stringify({code:200,data:value}));
      if(req.url==='/api/auth/login')return respond({token:'fixture'});
      if(req.url==='/api/fs/list')return respond({total:incomplete?3:2,content:['upload-1234','user'].map(name=>({name,is_dir:true,size:0}))});
      if(req.url==='/api/fs/get')return respond({name:path.basename(data.path),size:4,is_dir:false,hashinfo:{md5:hash}});
      emptyCalls++;return respond(null);
    }
    if(req.method==='COPY')overwrite=String(req.headers.overwrite);
    if(req.method==='DELETE'){deleted++;condition=String(req.headers['if-match']);}
    if(req.method==='PROPFIND'){
      stats++;
      res.writeHead(207,{'Content-Type':'application/xml'});
      return res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>'+req.url+'</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>"'+(changed&&stats>1?'new':'old')+'"</D:getetag><D:getcontentlength>4</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>');
    }
    res.writeHead(204);res.end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const address=server.address();
    assert.ok(address&&typeof address==='object');
    const io=archiveStorage(testConfig({alistUrl:'http://127.0.0.1:'+address.port}));
    await assert.rejects(io.list(dir),/清单/);
    incomplete=false;
    await assert.rejects(io.removeEmpty(dir,()=>{}));
    assert.equal(emptyCalls,0);
    await io.copy(files[0].path,formal[0].path);
    assert.equal(overwrite,'F');
    const remove=()=>io.remove(files[0].path,'a'.repeat(32),4,()=>{});
    await assert.rejects(remove(),/发生变化/);
    assert.equal(deleted,0);
    changed=false;
    await remove();
    assert.equal(deleted,1);
    assert.equal(condition,'"old"');
  } finally {server.close();server.closeAllConnections();}
});

test('cleanup cancellation needs no storage access after a configuration change',async()=>{
  const f=await fixture();
  try {
    await f.run();
    f.config.alistDest='/another';
    f.io.list=async()=>{throw Error('unexpected network request');};
    await f.run('cancel');
    f.restart();
    assert.equal(f.service().list().length,0);
    assert.equal(f.remote.size,32);
  } finally {await f.close();}
});

test('lost empty-directory acknowledgement never retries against a different directory',async()=>{
  const f=await fixture();
  try {
    await f.run();
    f.now+=7*day;
    await f.run();
    f.now+=day;
    let attempts=0;
    f.io.removeEmpty=async(d,guard,eligible)=>{
      guard();
      assert.deepEqual([...eligible!],['upload-1234']);
      attempts++;
      f.removed=true;
      throw Error('lost response');
    };
    await assert.rejects(f.run(),/lost response/);
    f.restart();
    await f.run();
    assert.equal(attempts,1);
    assert.equal(f.service().list().length,0);
  } finally {await f.close();}
});

test('new reference between deletions invalidates the cached absence check',async()=>{
  const f=await fixture();
  try {
    await f.run();
    f.now+=7*day;
    const remove=f.io.remove;
    f.io.remove=async(...args)=>{
      await remove(...args);
      f.record(2);
      f.state().markVerifiedUpload(bv,dir,files.slice(1),'user',2);
    };
    await assert.rejects(f.run());
    assert.equal(f.deletes,1);
    assert.ok(files.slice(1).every(x=>f.remote.has(x.path)));
  } finally {await f.close();}
});
test('explicit discard stops when retained content changes during cleanup',async()=>{
  const f=await fixture('kept_existing');
  try {
    f.remote.set(files[0].path,'diff');
    await f.run('discard');
    f.now+=7*day;
    const remove=f.io.remove;
    f.io.remove=async(...args)=>{
      await remove(...args);
      f.remote.set(formal[1].path,'oops');
    };
    await assert.rejects(f.run());
    assert.equal(f.deletes,1);
    assert.ok(f.remote.has(files[1].path));
  } finally {await f.close();}
});

for (const mode of ['selected_candidate','kept_existing'] as const) {
  for (const legacy of [false,true]) test(mode+' duplicate and empty deadlines, legacy='+legacy,async()=>{
    const f=await fixture(mode);
    try {
      await f.run();
      for (const phase of ['grace','empty']) {
        if (legacy) {
          const candidate=f.refresh().remoteConflictCandidates![0];
          const plan={...candidate.organization!,due:f.now+(phase==='grace'?7:1)*day};
          delete plan.shortWait;
          f.state().recordRemoteConflictCandidate(bv,'user',1,{...candidate,organization:plan});
        }
        f.restart();
        const service=f.service();
        assert.equal(service.list()[0].phase,phase);
        assert.equal(service.list()[0].due,f.now+tenMinutes);
        f.now+=tenMinutes-1;
        await service.sweep();
        await assert.rejects(f.run(),/保留期/);
        assert.equal(f.deletes,phase==='grace'?0:16);
        assert.equal(f.removed,false);
        f.now++;
        await service.sweep();
        assert.equal(f.deletes,16);
        assert.equal(f.removed,phase==='empty');
        assert.ok(formal.every(x=>f.remote.has(x.path)));
      }
    } finally {await f.close();}
  });
}

test('automatic review backs off after changed content and rechecks before removal',async()=>{
  const f=await fixture();
  try {
    const service=f.service();
    await f.run();
    f.now+=tenMinutes;
    f.remote.set(formal[15].path,'diff');
    await service.sweep();
    assert.equal(f.deletes,0);
    f.remote.set(formal[15].path,'0015');
    f.now+=3600000-1;
    await service.sweep();
    assert.equal(f.deletes,0);
    f.now++;
    await service.sweep();
    assert.equal(f.deletes,16);
  } finally {await f.close();}
});
