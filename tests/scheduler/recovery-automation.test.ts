import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecoveryAutomation } from '../../src/scheduler/recovery-automation.js';
import type { PersistentJobRecord } from '../../src/database.js';

function job(id: string): PersistentJobRecord {
  return { id, kind: 'upload' as const, dedupeKey: id, status: 'manual_wait' as const, priority: 0, payload: {},
    attempts: 0, maxAttempts: 3, notBefore: 0, createdAt: 1, updatedAt: 1 };
}

test('recovery batch shares work and stops before another job after maintenance begins', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let allowed = true;
  const seen: string[] = [];
  const service = createRecoveryAutomation({
    resumeDownload: () => false,
    jobs: { listDueManualRecovery: () => [job('first'), job('second')] },
    now: () => 1, canRun: () => allowed, generation: () => 0, refreshProjection: () => {},
    assess: async id => { seen.push(id); await gate; }, reportError: assert.fail,
  });
  const first = service.run();
  assert.equal(service.run(), first);
  await Promise.resolve();
  assert.deepEqual(seen, ['first']);
  allowed = false;
  assert.equal(service.busy, true);
  release();
  await first;
  assert.equal(service.busy, false);
  assert.deepEqual(seen, ['first']);
});

test('stopping invalidates a queued recovery batch before projection reads', async () => {
  let reads = 0;
  const service = createRecoveryAutomation({
    resumeDownload: () => false,
    jobs: { listDueManualRecovery: () => { reads++; return []; } },
    now: () => 1, canRun: () => true, generation: () => 0,
    refreshProjection: () => { reads++; }, assess: async () => {}, reportError: assert.fail,
  });
  const pending = service.run();
  service.stop();
  await pending;
  assert.equal(reads, 0);
  await service.run();
  assert.equal(reads, 2);
});

test('a failing batch cannot starve later jobs and retries after a cooldown', async () => {
  let now = 1;
  const jobs = Array.from({length: 26}, (_, i) => job(String(i)));
  jobs[0].kind = 'download';
  const errors: unknown[] = [], seen: string[] = [];
  const service = createRecoveryAutomation({
    resumeDownload: () => { throw new Error('bad download'); },
    jobs: { listDueManualRecovery: (_, __, limit) => jobs.slice(0, limit) },
    now: () => now, canRun: () => true, generation: () => 0, refreshProjection: () => {},
    assess: async id => { if (id !== '25') throw new Error('bad upload'); seen.push(id); },
    reportError: error => errors.push(error),
  });
  await service.run();
  assert.equal(errors.length, 25);
  now += 300000;
  await service.run();
  assert.deepEqual(seen, ['25']);
  jobs.pop(); // Successfully recovered jobs leave the due queue.
  assert.equal(errors.length, 25);
  now += 300000;
  await service.run();
  assert.equal(errors.length, 50);
  assert.equal(service.busy, false);
});

test('two full batches of errors still allow new and edited jobs through before retries', async () => {
  let now = 1;
  const jobs = Array.from({ length: 51 }, (_, i) => job(String(i)));
  const seen: string[] = [];
  const service = createRecoveryAutomation({
    resumeDownload: () => false, jobs: { listDueManualRecovery: (_, __, limit) => jobs.slice(0, limit) },
    now: () => now, canRun: () => true, generation: () => 0, refreshProjection() {},
    assess: async id => { seen.push(id); throw new Error('bad upload'); }, reportError() {},
  });
  await service.run();
  now += 300000;
  await service.run();
  jobs[30].updatedAt++;
  now += 300000;
  await service.run();
  assert.deepEqual(seen.slice(50, 53), ['30', '50', '0']);
});

test('database outages still stop the batch and release ownership', async () => {
  const seen: string[] = [];
  const service = createRecoveryAutomation({
    resumeDownload: () => false, jobs: { listDueManualRecovery: () => [job('a'), job('b')] },
    now: () => 1, canRun: () => true, generation: () => 0, refreshProjection() {},
    assess: async id => { seen.push(id); throw Object.assign(new Error('disk'), { code: 'SQLITE_IOERR_WRITE' }); },
    reportError: assert.fail,
  });
  await assert.rejects(service.run(), /disk/);
  assert.deepEqual(seen, ['a']);
  assert.equal(service.busy, false);
});
