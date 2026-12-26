import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteVerificationIO } from '../../src/scheduler/remote-verification-io.js';
import { matchesTransferProof } from '../../src/scheduler/transfer/proof-set.js';
import { sameJobSnapshot } from '../../src/scheduler/core/job-snapshot.js';
import { PersistentJobStore } from '../../src/job-store.js';
import { StateDatabase } from '../../src/database.js';

test('source isolation, changed owner, retry and payload invalidate stale commits', () => {
  const db = new StateDatabase(':memory:');
  try {
    const jobs = new PersistentJobStore(db);
    const job = jobs.enqueue({kind:'upload', bvid:'BV1', mediaId:1, userId:'u', priority:1, dedupeKey:'upload:1'});
    assert.ok(!jobs.sourceTransferRunning(['upload'],'u',1));
    jobs.claimByDedupeKey(job.dedupeKey,'owner');
    assert.ok(jobs.sourceTransferRunning(['upload'],'u',1));
    assert.ok(jobs.sourceTransferRunning(['upload'],'u',1,'BV1'));
    assert.ok(!jobs.sourceTransferRunning(['upload'],'u',2));
    assert.ok(!jobs.sourceTransferRunning(['upload'],'other',1,'BV1'));
    assert.ok(!jobs.sourceTransferRunning(['verify_upload'],'u',1));
    assert.ok(!jobs.sourceTransferRunning(['upload'],'u',1,'BV2'));
    assert.equal(jobs.listForSource(['upload'],{bvid:'BV2'}).length,0);
    for (const [i, payload] of [{targets:[{userId:'other',mediaId:1}]},
      {detachedTargets:[{userId:'other',mediaId:2}]}, {target:{userId:'other',mediaId:1}}, {pausedForUserId:'other'}, {}].entries()) {
      jobs.enqueue({kind:'download', bvid:'BVD'+i,mediaId:1,userId:'u',priority:1,dedupeKey:'d:'+i,payload});
    }
    assert.equal(jobs.listSourceDownloads('other').length,4);
    jobs.enqueue({kind:'download', bvid:'BVLEGACY',priority:2,dedupeKey:'legacy',payload:{legacyFailureKey:'old'}});
    jobs.enqueue({kind:'access_probe',bvid:'BVPROBE',priority:1,dedupeKey:'probe',payload:{purpose:'legacy_failure_classification'}});
    const blocked = jobs.legacyDownloadBlockers();
    assert.ok(blocked.has('BVPROBE') && blocked.has('BVD0') && !blocked.has('BVLEGACY'));
    assert.equal(jobs.listSourceDownloads('u').length,5);
    assert.equal(jobs.listSourceDownloads('other','BVD4').length,1);
    assert.ok(sameJobSnapshot(job,structuredClone(job)));
    for (const patch of [{attempts:99},{leaseOwner:'other'},{userId:'other'},{mediaId:2},{payload:{abandoned:true}}]) {
      assert.ok(!sameJobSnapshot({...job,...patch},job));
    }
  } finally { db.close(); }
});

test('two readers share one listing, reset fences late results and failures can retry', async () => {
  let calls = 0;
  const release: Array<(value: string[])=>void> = [];
  const io = createRemoteVerificationIO({now:()=>0, sleep:async()=>{},list:async () => {
    if (++calls === 3) throw new Error('offline');
    return new Promise<string[]>(done => release.push(done));
  }});
  const a = io.list('p'), b = io.list('p');
  assert.equal(calls,1);
  io.reset();
  const c = io.list('p');
  release[0](['old']);
  await Promise.all([a,b]);
  const d = io.list('p');
  assert.equal(calls,2);
  release[1](['new']);
  assert.deepEqual(await Promise.all([c,d]),[['new'],['new']]);
  assert.deepEqual(await io.list('p'),['new']);
  io.clearListings();
  await assert.rejects(io.list('p'), /offline/);
  const e = io.list('p');
  release[2](['again']);
  assert.deepEqual(await e,['again']);
});

test('proof paths are one-to-one, independent of part order and equal sizes', () => {
  const files = ['a','b'].map(finalPath => ({finalPath,expectedSize:10}));
  const proof = ['b','a'].map(path => ({path,size:10}));
  assert.ok(matchesTransferProof(files,proof));
  assert.ok(!matchesTransferProof([files[0],files[0]],proof));
  assert.ok(!matchesTransferProof(files,[proof[0],proof[0]]));
  assert.ok(!matchesTransferProof(files,[proof[0],{path:'a',size:9}]));
});
