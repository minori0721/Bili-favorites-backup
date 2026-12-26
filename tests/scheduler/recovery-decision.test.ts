import test from 'node:test';
import assert from 'node:assert/strict';
import { assessRemoteGroup, missingUploadReview } from '../../src/scheduler/recovery-decision.js';

test('combined inspection failures cannot authorize writes by changing part order', () => {
  const categories = ['permission','unsupported','transient','unknown'] as const;
  for (const a of categories) for (const b of categories) {
    const failures = [a,b].map(category => ({status:'unknown' as const, failure:{category}, parentStatus:'visible' as const}));
    for (const group of [failures, [...failures].reverse()]) {
      const result = assessRemoteGroup(group);
      assert.equal(result.primary?.failure.category, categories.find(category => [a,b].includes(category)));
      if ([a,b].some(c => c === 'permission' || c === 'transient')) assert.equal(result.candidateSafe, false);
      assert.equal(result.complete,false);
      assert.equal(result.allMissing,false);
      assert.equal(assessRemoteGroup([...group,{status:'mismatch',parentStatus:'visible'}]).candidateSafe,false);
    }
  }
});

test('absence and verification need evidence, prior receipts prevent blind quota resumption', () => {
  assert.equal(assessRemoteGroup([]).complete,false);
  assert.equal(assessRemoteGroup([]).allMissing,false);
  assert.equal(assessRemoteGroup([{status:'verified'},{status:'missing'}]).partial,true);
  assert.equal(missingUploadReview(true,true,[{status:'failed'}]),'quota');
  assert.equal(missingUploadReview(false,true,[{status:'failed'}]),'repair');
  for (const file of [{status:'verified'},{status:'awaiting_remote'},{status:'failed',putAcceptedAt:1}]) {
    assert.equal(missingUploadReview(true,true,[file,{status:'failed'}]),undefined);
  }
});

import { recoveryDownloadPlan } from '../../src/scheduler/recovery-download-plan.js';

test('recovery requires positive admission across manual, startup and automatic checks', () => {
  for (const remote of [true, false]) for (const allow of [true, false]) {
    for (const state of ['source_wait','account_required','exhausted','stopped','eligible'] as const) {
      const plan = recoveryDownloadPlan(state, allow, 'missing', null, 1000, remote);
      if (remote && !['source_wait','eligible'].includes(state)) {
        assert.equal(plan.action, 'review');
      } else if (state !== 'eligible') {
        assert.equal(plan.action, 'wait');
        assert.equal(plan.assessment.localStatus, 'missing');
        assert.equal(plan.assessment.checkedAt, 1000);
      } else assert.equal(plan.action, allow ? remote ? 'queue' : 'preserve' : remote ? 'review' : 'wait');
    }
  }
});
