import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import Database from 'better-sqlite3';
import { StateManager } from '../src/state.js';
import { createTestDir, removeTestDir } from './helpers.js';

test('folder summaries isolate accounts, transactions, rollbacks and another connection', async () => {
  const root = await createTestDir('folder-pages');
  const dbPath = path.join(root, 'state.db');
  const state = new StateManager({dbPath, statePath: path.join(root, 'state.json')});
  const other = new Database(dbPath);
  const store = state.getDatabase();
  const page = (filter = 'all', user = 'u') => store.queryFolderPage(user, 1, filter, 0, 20);
  try {
    assert.equal(page().totalFiltered, 0);
    state.recordFavoriteItem('u', 1, 'f', { bvid: 'BV1', title: '1', upperName: 'owner' });
    assert.equal(page('pending').totalFiltered, 1);
    assert.equal(page('all', 'other').totalFiltered, 0);
    assert.throws(store.db.transaction(() => {
      store.db.exec("UPDATE favorite_relations SET backup_status='verified'");
      assert.equal(page('uploaded').totalFiltered, 1);
      throw Error('abort');
    }), /abort/);
    assert.equal(page('uploaded').totalFiltered, 0);
    other.exec("UPDATE videos SET bili_status='unavailable'");
    assert.equal(page('pending_unavailable').totalFiltered, 1);
    assert.equal(page('pending').totalFiltered, 0);
    store.db.exec("UPDATE favorite_relations SET backup_status='verified'");
    assert.equal(page('uploaded_unavailable').totalFiltered, 1);
    for (const filter of ['all','pending','uploaded','pending_unavailable','uploaded_unavailable']) {
      const result = page(filter);
      assert.equal(result.rows.length, result.totalFiltered);
    }
  } finally {
    other.close();
    state.close();
    await removeTestDir(root);
  }
});
