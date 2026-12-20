import fs from 'node:fs/promises';
import path from 'node:path';
import { createTestDir, removeTestDir } from './helpers.js';
import { TransferSessionStore } from '../src/transfer-session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { StateDatabase } from '../src/database.js';
import { PersistentJobStore } from '../src/job-store.js';
import { providerCode, diagnose, knownCode } from '../src/failure-diagnosis.js';
import { classifyUploadError } from '../src/upload-health.js';
import { diagnosedUpload, quotaIssue } from '../src/scheduler/diagnosed-recovery.js';

test('driver specific codes require context and never echo unknown fields',()=>{
  for (const [message,cause] of [
    ['baidu_netdisk errno: -6','grant'], ['quark_open errno:14001 access_token','grant'],
    ['123pan code:429','rate'], ['OpenList: UserDayFlowOverLimited','quota'],
    ['storageQuotaExceeded','capacity'], ['SlowDown','rate'], ['errno:-6','unknown'],
    ['https://example.invalid/SlowDown?token=123','unknown'], ['/archive/SlowDown.mp4','unknown'],
    ['file name UserDayFlowOverLimited','unknown'], ['405 Method Not Allowed','unknown'], ['quark_open errno:14001','unknown'],
  ]) assert.equal(diagnose({remoteErrorCode:providerCode(message)}),cause,message);
  assert.equal(knownCode('secret'),undefined);
  assert.equal(diagnose({status:413}),'proxy');
});

test('failure history follows transaction outcomes and quota scheduling without saving response text',()=>{
  const db = new StateDatabase(':memory:');
  try {
    const jobs = new PersistentJobStore(db);
    const at = Date.now()+3600000;
    const job = jobs.enqueue({kind:'upload',dedupeKey:'quota',userId:'a',payload:{}});
    assert.ok(jobs.claimByDedupeKey('quota','worker'));
    const fail = ()=>jobs.defer(job.id,'worker','token=secret',at,{dailyQuotaRetryAt:at,
      failureStorage:'store',remotePath:'/folder',remoteErrorCode:'UserDayFlowOverLimited',failureTransport:'openlist'});
    const events = ()=>db.db.prepare('SELECT * FROM failure_events').all();
    assert.throws(db.db.transaction(()=>{ fail(); throw new Error('rollback'); }),/rollback/);
    assert.deepEqual(events(),[]);
    assert.ok(fail());
    assert.equal(events().length,1);
    assert.match(JSON.stringify(events()),/"cause":"quota"/);
    assert.doesNotMatch(JSON.stringify(events()),/secret|folder/);
    const [waiting] = jobs.listQuotaUploads();
    const issue = quotaIssue(waiting,'store');
    assert.ok(issue.groupKey);
    assert.notEqual(quotaIssue({...waiting,userId:'b'},'store').groupKey,issue.groupKey);
    assert.deepEqual(quotaIssue(waiting,'changed').availableActions.map(a=>a.id),['open_settings']);
    assert.ok(jobs.delayQuotaUpload(job.id,at,at+3600000));
    assert.equal(jobs.wakeQuotaUpload(job.id,at),false);
    assert.ok(jobs.wakeQuotaUpload(job.id,at+3600000));
    assert.equal(jobs.listQuotaUploads().length,0);
    jobs.complete(job.id);
    assert.match(JSON.stringify(events()),/"result":"closed"/);
  } finally { db.db.close(); }
});

test('schema 12 upgrade preserves a queued job and only closes failures for the verified generation',async()=>{
  const root = await createTestDir('failure-events-upgrade');
  const file = path.join(root,'state.sqlite');
  let db = new StateDatabase(file);
  try {
    const job = new PersistentJobStore(db).enqueue({kind:'upload',dedupeKey:'upgrade',payload:{}});
    // Recreate the previous schema without the new event table.
    db.db.exec('DROP TABLE failure_events; PRAGMA user_version=12');
    db.db.close();
    db = new StateDatabase(file);
    const backups = await fs.readdir(path.join(root,'backups'));
    assert.ok(backups.some(name=>name.endsWith('.sqlite.sha256')));
    const jobs = new PersistentJobStore(db);
    const session = new TransferSessionStore(db).ensure({dedupeKey:'upgrade',bvid:'BVTEST',userId:'u',
      mediaId:1,localDir:root,remotePath:'/archive'});
    assert.equal(jobs.claimByDedupeKey('upgrade','worker')?.id,job.id);
    assert.ok(jobs.defer(job.id,'worker','ETIMEDOUT',Date.now()+1000,
      {sessionId:session.id,sessionGeneration:session.generation}));
    const finish = db.db.prepare("UPDATE transfer_sessions SET phase='completed' WHERE id=? AND generation=?");
    const result = ()=>db.db.prepare('SELECT result FROM failure_events WHERE job_id=?').pluck().get(job.id);
    finish.run(session.id,session.generation+1);
    assert.equal(result(),'open');
    finish.run(session.id,session.generation);
    assert.equal(result(),'verified');
    jobs.complete(job.id);
    assert.equal(result(),'verified');
  } finally {
    if (db.db.open) db.db.close();
    await removeTestDir(root);
  }
});

test('nested driver errors keep the specific signal across transport wrappers',()=>{
  const cases = {
    UserDayFlowOverLimited:'quota',UserFlowOverLimited:'flow',RequestTooFrequently:'rate',
    ExceedMaxConcurrency:'concurrency',NoEnoughSpace:'capacity',EntityTooLarge:'size',
    RequestEntityTooLarge:'proxy',InvalidSessionKey:'grant',AccessDenied:'permission',
    InvalidName:'name',PathTooLong:'length',StorageNotFound:'path',ServiceUnavailable:'service',
    NoSuchUpload:'session','baidu_netdisk errno:-6':'grant','quark_open errno:11001':'grant',
    'pikpak ErrorCode: 4126':'grant','123pan code:429':'rate','139yun authorization has expired':'grant',
    '115_open refresh token expired':'grant',rateLimitExceeded:'rate',UploadSingleFileOverLimited:'size',
  };
  for (const [signal,cause] of Object.entries(cases)) {
    for (const prefix of ['', 'InternalError: ', 'failed to upload file: ', 'path: /folder/a.mp4 error: ']) {
      const body=prefix+signal;
      for (const input of [{body},{remoteErrorCode:providerCode(body)},{headers:{'x-error-code':'InternalError'},body}]) {
        const result=classifyUploadError({status:500,...input},'/upload');
        assert.equal(diagnose(result),cause,body);
        assert.equal(result.code==='REMOTE_SINGLE_FILE_SIZE_LIMIT',cause==='size',body);
      }
    }
  }
  assert.equal(providerCode('Too many requests: UserDayFlowOverLimited'),'UserDayFlowOverLimited');
  for (const message of ['filename: UserDayFlowOverLimited.mp4','/files/AccessDenied','https://example.invalid/?k=SlowDown',
    'path: /folder/InvalidName error: unrecognized','{"filename":"SlowDown","code":"unrecognized"}']) {
    assert.equal(providerCode(message),undefined,message);
  }
  for (const code of ['EACCES','EPERM','EROFS']) assert.equal(diagnose(classifyUploadError({code},'/a')),'local_permission');
  assert.equal(diagnose(classifyUploadError({status:403},'/a')),'permission');
});

test('a readable candidate directory does not prove write restrictions have been lifted',()=>{
  const db = new StateDatabase(':memory:');
  try {
    const jobs=new PersistentJobStore(db);
    for (const failureCause of ['size','name','length','disk','local_permission','permission','capacity','grant','quota']) {
      const job=jobs.enqueue({kind:'upload',initialStatus:'manual_wait',dedupeKey:failureCause,userId:'u',
        payload:{failureCause,failureStorage:'storage',remotePath:'/d',conflictCandidateOnly:true,conflictCandidateId:'keep',
          conflictCandidateRemotePath:'/d/_conflicts/keep',recoveryEvidenceChecked:true,
          recoveryAssessment:{kind:'manual_review',remoteStatus:'mixed',candidateReview:'snapshot'}}});
      const issue=diagnosedUpload(job,quotaIssue(job,'storage'),'storage');
      const actions=issue.availableActions.map(a=>a.id);
      assert.equal(actions.includes('resume_missing'),!['size','name','length'].includes(failureCause),failureCause);
      assert.equal(issue.recommendedAction?.id==='resume_missing',failureCause==='quota',failureCause);
    }
  } finally {db.close();}
});
