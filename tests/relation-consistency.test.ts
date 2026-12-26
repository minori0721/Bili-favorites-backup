import assert from 'node:assert/strict';
import test from 'node:test';
import { StateManager } from '../src/state.js';

function fixture() {
  const s = new StateManager({dbPath: ':memory:', statePath: ':memory:'});
  const add = (id: string, user = 'u') => s.recordFavoriteItem(user, 1, 'folder', {bvid:id, title:id, upperName:'owner'});
  const active = (id: string, user = 'u') => s.getRelationStatus(user,1,id)?.activeInFavorite;
  return {s, add, active};
}

test('detach, restart and repeated login do not resurrect a removed favorite or affect another account', () => {
  const {s, add, active} = fixture();
  try {
    add('BVKEEP'); add('BVGONE'); add('BVGONE','other');
    s.runAtomic(() => s.markMissingFavoritesInactive('u',1,s.missingFavoriteBvids('u',1,new Set(['BVKEEP']))));
    s.detachUserRelations('u');
    s.reload();
    s.detachUserRelations('u');
    assert.equal(active('BVKEEP'),false);
    s.reattachUserRelations('u');
    s.reattachUserRelations('u');
    s.reload();
    assert.equal(active('BVKEEP'),true);
    assert.equal(active('BVGONE'),false);
    assert.equal(active('BVGONE','other'),true);
    add('BVGONE');
    assert.equal(active('BVGONE'),true);
  } finally { s.close(); }
});

test('uncommitted relations are visible to batch and account queries and disappear on rollback', () => {
  const {s, add, active} = fixture();
  try {
    assert.throws(() => s.runAtomic(() => {
      add('BVNEW');
      assert.equal(s.listRelationsForUser('u').length,1);
      assert.equal(s.listRelationsForBvids(['BVNEW','BVNEW']).length,1);
      assert.equal(s.missingFavoriteBvids('u',1,new Set()).length,1);
      throw new Error('simulated rollback');
    }), /simulated rollback/);
    assert.equal(active('BVNEW'),undefined);
    assert.equal(s.listRelationsForUser('u').length,0);
  } finally { s.close(); }
});

test('an interrupted account change rolls back every relation, even inside a deletion transaction', () => {
  const {s,add,active} = fixture();
  try {
    add('BV1'); add('BV2');
    assert.throws(() => s.runAtomic(() => {
      assert.equal(s.detachUserRelations('u'),2);
      assert.equal(s.activeSourceIds('u').size,0);
      throw new Error('aborted deletion');
    }), /aborted deletion/);
    assert.ok(active('BV1') && active('BV2'));
    assert.equal(s.reattachUserRelations('u'),0);
  } finally {s.close();}
});

test('legacy detached favorites wait for a fresh observation', () => {
  const {s,add,active} = fixture();
  try {
    add('BVOLD');
    s.detachUserRelations('u');
    s.getDatabase().db.prepare("UPDATE favorite_relations SET payload_json=json_remove(payload_json,'$.activeBeforeDetach')").run();
    s.reload();
    s.reattachUserRelations('u');
    assert.equal(active('BVOLD'),false);
    add('BVOLD');
    assert.equal(active('BVOLD'),true);
  } finally {s.close();}
});

test('large batches retain dirty relations across cache eviction and release them after rollback', () => {
  const {s, add, active} = fixture();
  try {
    s.runAtomic(() => {
      for (let i = 0; i < 320; i++) add('BVBATCH' + i);
      assert.equal(s.listRelationsForUser('u').length, 320);
    });
    assert.throws(() => s.runAtomic(() => {
      s.detachUserRelations('u');
      assert.equal(active('BVBATCH0'), false);
      assert.equal(active('BVBATCH319'), false);
      throw Error('rollback');
    }), /rollback/);
    assert.equal(s.activeSourceIds('u').size, 320);
    assert.equal(s.detachUserRelations('u'), 320);
    s.reload();
    assert.equal(s.reattachUserRelations('u'), 320);
    assert.equal(s.activeSourceIds('u').size, 320);
  } finally { s.close(); }
});
