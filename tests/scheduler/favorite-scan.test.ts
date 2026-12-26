import { createAccountRefresh } from '../../src/account-refresh-service.js';
import { ImportMaintenance } from '../../src/import-maintenance.js';
import { AccountOperationCancelled, type UserStore } from '../../src/users.js';
import { memoryUsers } from '../fixtures/memory-users.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createFavoriteMembership } from '../../src/scheduler/favorite-membership.js';
import { createFavoriteScan } from '../../src/scheduler/favorite-scan.js';
import { StateManager } from '../../src/state.js';
import type { BiliUser } from '../../src/users.js';
import { BiliResponseFormatError, BiliRiskOrLoginError, decodeFavoriteItemsPage, type FavoriteItemsPage } from '../../src/bili.js';
import { createTestDir, removeTestDir } from '../helpers.js';
import { availabilityJitter } from '../../src/scheduler/retry-policy.js';
import { createSyncWorkflow } from '../../src/scheduler/sync-workflow.js';
import type { SchedulerSnapshot } from '../../src/scheduler/sync-runtime.js';

const user: BiliUser = { id: 'scan-account', uid: 1, name: 'Fixture', enabled: true, favorites: [{mediaId: 1, title: 'Favorites'}], lastLoginAt: '',
  cookie: { SESSDATA: '', bili_jct: '', DedeUserID: '1' } };

function sharedRefresh(accounts: UserStore, refresh: typeof import('../../src/bili.js').refreshUserAuth) {
  return createAccountRefresh({ users: accounts, refresh, maintenance: new ImportMaintenance(),
    info: async () => ({uid: accounts.list()[0].uid, name: accounts.list()[0].name}),
    wake() {}, transfersRunning: () => false, now: () => 1_000, timers: {set: setTimeout, clear: clearTimeout},
  }).refresh;
}

const item = { bvid: 'BVSCAN', title: 'Fixture', upperName: 'Fixture', cover: 'https://example.test/cover.jpg' };

function paginationFixture(total: number, reportShadow?: (report: import('../../src/scheduler/favorite-shadow.js').ShadowReport) => void) {
  const state = new StateManager({ dbPath: ':memory:', statePath: ':memory:' });
  const pages: number[] = [];
  const data = Array.from({ length: total }, (_, i) => ({ ...item, bvid: 'BVTEST' + i }));
  const omitted = new Set<string>();
  const probes: string[] = [], queued: string[] = [], calls: number[] = [];
  const covers: Array<(path: string) => void> = [];
  const checks = {
    covers,
    ids: async (page: number) => data.slice((page - 1) * 1000, page * 1000).map(i => i.bvid),
    membership: async (_id: string) => false,
  };
  const source = { generation: 0, total: total as number | undefined, stop: false, duplicate: false, change: false };
  const scan = createFavoriteScan({
    state, reportShadow, users: memoryUsers([user]), deletions: { folder: () => false, source: () => false },
    now: Date.now, random: () => 0, sleep: async () => {}, generation: () => source.generation, canRun: () => true,
    listIds: async (_, _id, page) => { calls.push(page); return checks.ids(page); },
    checkMembership: async (_, _mediaId, id) => checks.membership(id),
    listPage: async (_, _id, page = 1, pageSize = 20) => {
      pages.push(page);
      if (page > Math.max(1, Math.ceil(data.length / pageSize))) throw new Error('past last page');
      const items = data.slice((page - 1) * pageSize, page * pageSize).filter(i => !omitted.has(i.bvid));
      if (source.duplicate && page === 2) items[0] = data[0];
      return { items, page, pageSize, total: source.change && page === 2 ? total + 1 : source.total,
        hasMore: !source.stop && page * pageSize < data.length };
    },
    refreshAccount: async () => { throw new Error('unused'); }, resolveSelfVisible: async (_, _uid, value) => value,
    cacheCover(_id, _url, done) { if (done) covers.push(done); }, progress() {}, recordCount() {}, probe(id) { probes.push(id); }, enqueue: (_, __, ___, id) => { queued.push(id); return false; },
  });
  const workflow = createSyncWorkflow({ users: () => [user], currentUser: u => u, eligible: () => true, state, scan,
    scanPosition: () => null, progress() {}, enterUser() {}, leaveUser() {}, random: () => 0, sleep: async () => {} });
  return { state, pages, scan, source, data, workflow, checks, omitted, probes, queued, calls };
}

test('recent and historical scans stop at the last page and restart stale cursors within bounds', async () => {
  for (const total of [0, 1, 20, 27, 60, 261]) {
    const f = paginationFixture(total);
    try {
      f.state.updateFolderScan(user.id, 1, { nextHistoryPage: 99 });
      assert.deepEqual(await f.workflow.run(false, false), { completed: 1, failed: 0, skipped: 0 });
      assert.deepEqual(f.pages, Array.from({ length: Math.max(1, Math.ceil(total / 20)) }, (_, i) => i + 1));
      assert.equal(f.state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'complete');
      f.pages.length = 0;
      f.source.total = undefined;
      await f.workflow.run(true, false);
      assert.equal(f.pages.at(-1), Math.max(1, Math.ceil(total / 20)));
    } finally { f.state.close(); }
  }
});

test('only a complete, consistent source listing can retire missing favorites', async () => {
  const f = paginationFixture(27);
  const full = () => f.scan.all(user, 1, 'Favorites');
  const active = () => f.state.getRelationStatus(user.id, 1, 'BVTEST26')?.activeInFavorite;
  try {
    await full();
    for (const flag of ['stop', 'duplicate', 'change'] as const) {
      f.source[flag] = true;
      await assert.rejects(full(), BiliResponseFormatError);
      assert.equal(active(), true);
      assert.equal(f.state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'initializing');
      f.source[flag] = false;
    }
    f.data.pop();
    f.source.total = undefined;
    await assert.rejects(full(), BiliResponseFormatError);
    assert.equal(active(), true);
    f.source.total = 26;
    await full();
    assert.equal(active(), false);
  } finally { f.state.close(); }
});

for (const mode of ['hot', 'history', 'all'] as const) {
  test(mode + ' preserves positions and schedules only an availability probe for missing details', async () => {
    const f = paginationFixture(29);
    try {
      f.omitted.add('BVTEST26');
      if (mode === 'all') await f.scan.all(user, 1, 'Favorites');
      else await f.scan[mode](user, 1, 'Favorites', false);
      assert.deepEqual(f.calls, [1]);
      assert.deepEqual(f.probes, ['BVTEST26']);
      assert.equal(f.queued.length, 28);
      assert.ok(!f.queued.includes('BVTEST26'));
      const relation = f.state.getRelationStatus(user.id, 1, 'BVTEST26');
      assert.equal(relation?.activeInFavorite, true);
      assert.equal(relation?.favOrder, 27);
      assert.equal(f.state.getRelationStatus(user.id, 1, 'BVTEST27')?.favOrder, 28);
      assert.equal(f.state.getSourceAvailability('BVTEST26')?.reason, 'favorite_flag');
      assert.equal(f.state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'complete');
    } finally { f.state.close(); }
  });
}

test('hidden, returned and genuinely removed favorites are independent, including a stale ID response', async () => {
  const f = paginationFixture(30);
  const full = () => f.scan.all(user, 1, 'Favorites');
  const active = (id: string) => f.state.getRelationStatus(user.id, 1, id)?.activeInFavorite;
  try {
    await full();
    assert.deepEqual(f.calls, []);
    f.omitted.add('BVTEST2');
    f.omitted.add('BVTEST26');
    f.data.pop();
    f.source.total = 29;
    const ids = f.checks.ids;
    f.checks.ids = async page => f.calls.length === 2 ? (await ids(page)).reverse() : ids(page);
    await assert.rejects(full(), BiliResponseFormatError);
    assert.equal(active('BVTEST29'), true);
    assert.deepEqual(f.calls, [1, 1]);
    await full();
    assert.equal(active('BVTEST29'), false);
    for (const id of f.omitted) {
      assert.equal(active(id), true);
      assert.equal(f.state.getVideoMeta(id)?.title, item.title);
    }
    f.omitted.clear();
    await full();
    assert.ok(!f.state.getRelationStatus(user.id, 1, 'BVTEST2')?.favoriteUnavailable);
    assert.equal(f.calls.length, 4);
  } finally { f.state.close(); }
});

for (const fault of ['risk', 'timeout', 'partial', 'duplicate', 'replacement', 'reset', 'readded', 'hiddenRisk', 'visibleGap']) {
  test('preserve active relations during removal verification: ' + fault, async () => {
    const f = paginationFixture(3);
    const full = () => f.scan.all(user, 1, 'Favorites');
    try {
      await full();
      const removed = f.data.pop()!;
      f.source.total = 2;
      if (fault === 'hiddenRisk' || fault === 'visibleGap') {
        f.omitted.add('BVTEST1');
        f.checks.membership = async () => { throw fault === 'hiddenRisk' ? new BiliRiskOrLoginError('412') : new BiliResponseFormatError('unexpected'); };
      }
      f.checks.ids = async () => {
        if (fault === 'risk') throw new BiliRiskOrLoginError('412');
        if (fault === 'timeout') throw new Error('ETIMEDOUT');
        if (fault === 'partial') return ['BVTEST0'];
        if (fault === 'duplicate') return ['BVTEST0', 'BVTEST0'];
        if (fault === 'replacement') return ['BVTEST0', removed.bvid];
        if (fault === 'reset') f.scan.reset();
        if (fault === 'readded') f.state.recordFavoriteItem(user.id, 1, 'Favorites', removed, undefined, '2099-01-01T00:00:00.000Z');
        return f.data.map(i => i.bvid);
      };
      if (fault === 'readded' || fault === 'visibleGap') await full();
      else await assert.rejects(full());
      assert.equal(f.state.getRelationStatus(user.id, 1, removed.bvid)?.activeInFavorite, true);
      assert.equal(!!f.state.getRelationStatus(user.id, 1, 'BVTEST1')?.favoriteUnavailable, fault === 'visibleGap' || fault === 'hiddenRisk');
    } finally { f.state.close(); }
  });
}

test('empty folder needs a separately confirmed empty ID list, even after an incremental scan', async () => {
  const f = paginationFixture(1);
  const active = () => f.state.getRelationStatus(user.id, 1, 'BVTEST0')?.activeInFavorite;
  try {
    await f.scan.all(user, 1, 'Favorites');
    f.data.pop();
    f.source.total = 0;
    await f.scan.hot(user, 1, 'Favorites', false);
    assert.equal(active(), true);
    f.checks.ids = async () => ['BVTEST0'];
    await assert.rejects(f.scan.all(user, 1, 'Favorites'), BiliResponseFormatError);
    assert.equal(active(), true);
    f.checks.ids = async () => [];
    await f.scan.all(user, 1, 'Favorites');
    assert.equal(active(), false);
  } finally { f.state.close(); }
});

test('a detail gap retains verified archive and never schedules another upload', async () => {
  const f = paginationFixture(1);
  try {
    await f.scan.all(user, 1, 'Favorites');
    const id = f.data[0].bvid;
    f.state.markVerifiedUpload(id, '/archive', [{name: 'v.mp4', path: '/archive/v.mp4', verificationStatus: 'verified'}], user.id, 1);
    f.queued.length = 0;
    f.omitted.add(id);
    await f.scan.all(user, 1, 'Favorites');
    const relation = f.state.getRelationStatus(user.id, 1, id);
    assert.equal(relation?.backupStatus, 'verified');
    assert.equal(relation?.remoteFiles?.[0]?.path, '/archive/v.mp4');
    assert.equal(relation?.activeInFavorite, true);
    assert.deepEqual(f.queued, []);
    assert.deepEqual(f.probes, []);
  } finally { f.state.close(); }
});

test('refreshes ID membership without extending pending detail checks', async () => {
  const f = paginationFixture(1001);
  try {
    f.omitted.add('BVTEST1000');
    await f.scan.history(user, 1, 'Favorites', false, 50);
    const due = f.state.getSourceAvailability('BVTEST1000')?.nextCheckAt;
    await f.scan.history(user, 1, 'Favorites', false, 50);
    assert.deepEqual(f.calls, [2, 2]);
    assert.ok(due);
    assert.equal(f.state.getSourceAvailability('BVTEST1000')?.nextCheckAt, due);
    assert.equal(f.state.getRelationStatus(user.id, 1, 'BVTEST1000')?.favOrder, 1001);
  } finally { f.state.close(); }
});

test('a second ID page must confirm the boundary before retirement, including exact multiples', async () => {
  for (const total of [1000, 1001]) {
    const data = Array.from({ length: total }, (_, i) => ({ ...item, bvid: 'BV' + i }));
    let changed = true;
    const listing = createFavoriteMembership(async page => {
      if (page === 2 && changed) return [data[0].bvid];
      return data.slice((page - 1) * 1000, page * 1000).map(i => i.bvid);
    });
    for (let page = 1; page <= Math.ceil(total / 20); page++) {
      await listing.accept({ items: data.slice((page - 1) * 20, page * 20), page, pageSize: 20, total, hasMore: page * 20 < total }, page);
    }
    await assert.rejects(listing.verifyRemoval(), BiliResponseFormatError);
    changed = false;
    await listing.verifyRemoval();
  }
});

test('reordered visible items cannot be explained away as hidden; a duplicate across pages aborts incremental scans', async () => {
  for (const mode of ['hot', 'history'] as const) {
    const f = paginationFixture(22);
    try {
      f.source.duplicate = true;
      await assert.rejects(f.scan[mode](user, 1, 'Favorites', false), BiliResponseFormatError);
      f.source.duplicate = false;
      f.omitted.add('BVTEST20');
      f.checks.ids = async () => f.data.map(i => i.bvid).reverse();
      f.checks.membership = async () => assert.fail('contradictory order must abort before removal checks');
      await assert.rejects(f.scan[mode](user, 1, 'Favorites', false), BiliResponseFormatError);
      assert.equal(f.state.getRelationStatus(user.id, 1, 'BVTEST20'), null);
    } finally { f.state.close(); }
  }
});

for (const fail of [false, true]) {
  test(`page metadata commits as a group before side effects: ${fail ? 'rollback' : 'success'}`, async () => {
    const root = await createTestDir('scan-page-commit');
    const state = new StateManager({statePath: path.join(root, 'state.json'), dbPath: path.join(root, 'state.sqlite')});
    const accounts = memoryUsers([user]);
    const items = Array.from({length: 20}, (_, i) => ({...item, bvid: `BVPAGE${i}`}));
    const database = state.getDatabase().db;
    let effects = 0, fresh = 0;
    if (fail) database.exec(`CREATE TRIGGER fail_scan_page BEFORE INSERT ON videos
      WHEN NEW.bvid='BVPAGE5' BEGIN SELECT RAISE(ABORT, 'injected page failure'); END`);
    const effect = () => {
      effects++;
      assert.equal(database.inTransaction, false);
      assert.ok(items.every(item => state.getVideoMeta(item.bvid)));
    };
    const scan = createFavoriteScan({state, users: accounts, deletions: {folder: () => false, source: () => false},
      now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
      listPage: async () => ({items, page: 1, pageSize: 20, total: 20, hasMore: false}),
      refreshAccount: async () => {throw new Error('unused');}, resolveSelfVisible: async (_cookie, _uid, value) => value,
      cacheCover: effect, progress() {}, recordCount(n) {fresh += n;}, probe: effect,
      enqueue() {effect(); return false;}});
    try {
      if (fail) {
        await assert.rejects(scan.all(user, 1, 'Favorites'), /page failure/);
        assert.equal(effects, 0);
        assert.equal(fresh, 0);
        assert.ok(items.every(item => state.getVideoMeta(item.bvid) === null));
        assert.notEqual(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'complete');
      } else {
        await scan.all(user, 1, 'Favorites');
        assert.equal(fresh, 20);
        assert.equal(effects, 40);
        assert.deepEqual(items.map(item => state.getRelationStatus(user.id, 1, item.bvid)?.favOrder),
          Array.from({length: 20}, (_, i) => i + 1));
      }
    } finally {state.close(); await removeTestDir(root);}
  });
}

for (const failure of [false, true]) {
  test(`self-visible ${failure ? 'failure' : 'success'} from superseded credentials cannot record or start a cooldown`, async () => {
    const root = await createTestDir('scan-visible-race');
    const state = new StateManager({statePath: path.join(root, 'state.json'), dbPath: path.join(root, 'state.sqlite')});
    const accounts = memoryUsers([user]);
    let started!: () => void, complete!: () => void;
    const entered = new Promise<void>(done => {started = done;});
    const pendingProbe = new Promise<void>(done => {complete = done;});
    const scan = createFavoriteScan({state, users: accounts, deletions: {folder: () => false, source: () => false},
      now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
      listPage: async () => ({items: [{...item, unavailable: true, upperMid: 1}], page: 1, pageSize: 20, hasMore: false, total: 1}),
      refreshAccount: async () => {throw new Error('unexpected refresh');},
      resolveSelfVisible: async (_cookie, _uid, value) => {started(); await pendingProbe;
        if (failure) throw new BiliRiskOrLoginError('old probe login expired');
        return {...value, selfVisible: true};},
      cacheCover() {}, progress() {}, recordCount() {}, probe() {}, enqueue: () => false});
    const workflow = createSyncWorkflow({users: () => accounts.list(), currentUser: value => accounts.getCurrentUser(value),
      eligible: value => value.enabled, state, scan, scanPosition: () => null, progress() {}, enterUser() {}, leaveUser() {},
      random: () => 0, sleep: async () => {}});
    try {
      const pending = workflow.run(true, true);
      await entered;
      accounts.updatePartial(user.id, {accessToken: 'new'});
      complete(); await pending;
      assert.equal(state.getVideoMeta(item.bvid), null);
      assert.equal(state.getUserCooldown(user.id), null);
      assert.equal(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'initializing');
    } finally {state.close(); await removeTestDir(root);}
  });
}

for (const change of ['removal', 'readd', 'selection', 'authorization', 'old-auth-error'] as const) {
  test(`a favorite page arriving after ${change} cannot record, enqueue or refresh authorization`, async () => {
    const root = await createTestDir('scan-account-race');
    const state = new StateManager({statePath: path.join(root, 'state.json'), dbPath: path.join(root, 'state.sqlite')});
    const original = {...user, accessToken: 'old', refreshToken: 'refresh'};
    const accounts = memoryUsers([original]);
    state.recordFavoriteItem(user.id, 1, 'Favorites', {...item, bvid: 'BVPREVIOUS'});
    let entered!: () => void;
    let resolve!: (value: FavoriteItemsPage) => void, reject!: (error: Error) => void;
    const started = new Promise<void>(done => {entered = done;});
    let enqueued = 0, refreshed = 0;
    const scan = createFavoriteScan({state, users: accounts, deletions: {folder: () => false, source: () => false},
      now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
      listPage: () => new Promise((done, fail) => {resolve = done; reject = fail; entered();}),
      refreshAccount: async () => {refreshed++;}, resolveSelfVisible: async (_cookie, _uid, value) => value,
      cacheCover() {}, progress() {}, recordCount() {}, probe() {}, enqueue: () => {enqueued++; return true;}});
    let release: (() => void) | undefined;
    try {
      const pending = scan.all(original, 1, 'Favorites');
      await started;
      if (change === 'removal' || change === 'readd') release = accounts.beginAccountRemoval(user.id);
      if (change === 'readd') {accounts.remove(user.id); release?.(); accounts.upsert(original);}
      if (change === 'selection') accounts.updateFavorites(user.id, []);
      if (change === 'authorization' || change === 'old-auth-error') accounts.updatePartial(user.id, {accessToken: 'new'});
      if (change === 'old-auth-error') reject(new BiliRiskOrLoginError('expired login'));
      else resolve({items: [item], page: 1, pageSize: 20, hasMore: false, total: 1});
      await assert.rejects(pending, AccountOperationCancelled);
      assert.equal(state.getVideoMeta(item.bvid), null);
      assert.equal(state.getRelationStatus(user.id, 1, 'BVPREVIOUS')?.activeInFavorite, true);
      assert.equal(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'initializing');
      assert.equal(state.getUserCooldown(user.id), null);
      assert.equal(enqueued, 0); assert.equal(refreshed, 0);
    } finally {release?.(); state.close(); await removeTestDir(root);}
  });
}

test('a contradictory later empty page preserves old relations and retries the folder on the next cycle', async t => {
  const root = await createTestDir('scan-empty-continuation');
  const state = new StateManager({statePath: path.join(root, 'state.json'), dbPath: path.join(root, 'state.sqlite')});
  const authUser = {...user, favorites: [{mediaId: 1, title: 'Favorites'}, {mediaId: 2, title: 'Independent'}]};
  const previous = {...item, bvid: 'BVPREVIOUS'};
  state.recordFavoriteItem(user.id, 1, 'Favorites', previous);
  let broken = true;
  const messages: string[] = [];
  const calls: Array<[number, number]> = [];
  t.mock.method(console, 'error', (message: string) => { messages.push(message); });
  const accounts = memoryUsers([authUser]);
  const scan = createFavoriteScan({
    state, deletions: {folder: () => false, source: () => false}, users: accounts,
    now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
    listPage: async (_cookie, mediaId, page = 1, pageSize = 20) => {
      calls.push([mediaId, page]);
      if (mediaId === 2) return decodeFavoriteItemsPage({medias: [], has_more: false}, page, pageSize);
      const medias = Array.from({length: 20}, (_, i) => ({ bvid: i ? `BV${page}_${i}` : page === 1 ? item.bvid : previous.bvid }));
      return decodeFavoriteItemsPage({medias: page === 2 && broken ? [] : medias, has_more: page === 1 || broken, info: {media_count: 40}}, page, pageSize);
    },
    refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected auth refresh'); }),
    resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {}, progress() {}, recordCount() {}, probe() {}, enqueue: () => false,
  });
  const workflow = createSyncWorkflow({users: () => [authUser], eligible: () => true, currentUser: account => accounts.getCurrentUser(account), state, scan,
    progress() {}, scanPosition: () => ({mediaId: 1, page: 2}), enterUser() {}, leaveUser() {}, random: () => 0, sleep: async () => {}});
  try {
    await workflow.run(true, true);
    assert.equal(state.getRelationStatus(user.id, 1, previous.bvid)?.activeInFavorite, true);
    assert.ok(state.getVideoMeta(item.bvid));
    assert.equal(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'initializing');
    assert.equal(state.getFolderScan(user.id, 2, 'Independent').initStatus, 'complete');
    assert.equal(state.getUserCooldown(user.id), null);
    assert.ok(messages.some(message => message.includes('category=response_format') && message.includes('empty_continuation')));
    broken = false;
    await workflow.run(true, true);
    assert.equal(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'complete');
    assert.equal(state.getRelationStatus(user.id, 1, previous.bvid)?.activeInFavorite, true);
    assert.deepEqual(calls, [[1, 1], [1, 2], [2, 1], [1, 1], [1, 2], [2, 1]]);
  } finally { state.close(); await removeTestDir(root); }
});

test('a newly visible favorite advances one probe without clearing its persisted backoff', async () => {
  const runtime = await createTestDir('scan-availability-signal');
  const state = new StateManager({statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite')});
  const now = Date.parse('2026-09-01T00:00:00.000Z');
  const due = new Date(now + 30 * 24 * 60 * 60_000).toISOString();
  state.recordFavoriteItem(user.id, 1, 'Favorites', {...item, unavailable: true});
  state.markAvailabilityConfirmedUnavailable(item.bvid, 'api_not_found', new Date(now).toISOString(), due, 3);
  const probes: {notBefore: number; preferredUserId: string}[] = [];
  const accounts = memoryUsers([user]);
  const scan = createFavoriteScan({
    deletions: {folder: () => false, source: () => false},
    state, users: accounts,
    now: () => now, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
    listPage: async () => ({items: [item], page: 1, pageSize: 20, hasMore: false, total: 1}),
    refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected refresh'); }),
    resolveSelfVisible: async (_cookie, _uid, value) => value,
    cacheCover() {}, progress() {}, recordCount() {},
    probe: (_bvid, options) => { probes.push(options); }, enqueue: () => false,
  });
  try {
    await scan.hot(user, 1, 'Favorites', false);
    await scan.hot(user, 1, 'Favorites', false);
    assert.deepEqual(probes, [{preferredUserId: user.id, notBefore: now + availabilityJitter(item.bvid), availabilityRound: 3, availabilityReason: 'api_not_found'}]);
    assert.equal(state.getSourceAvailability(item.bvid)?.state, 'confirmed_unavailable');
    assert.equal(state.getSourceAvailability(item.bvid)?.nextCheckAt, due);
  } finally { state.close(); await removeTestDir(runtime); }
});

test('full scan keeps completed pages but does not complete after a malformed later page', async () => {
  const runtime = await createTestDir('scan-malformed-page');
  const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
  const accounts = memoryUsers([user]);
  const scan = createFavoriteScan({
    deletions: { folder: () => false, source: () => false },
    state, users: accounts, now: () => 1_000, random: () => 0, sleep: async () => {},
    generation: () => 0, canRun: () => true,
    listPage: async (_cookie, _mediaId, page = 1) => {
      if (page === 1) return { items: [item, ...Array.from({length: 19}, (_, i) => ({...item, bvid: "BV" + i}))], page, pageSize: 20, hasMore: true, total: 21 };
      throw new BiliResponseFormatError('favorite.medias');
    },
    refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected refresh'); }),
    resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {}, progress() {}, recordCount() {}, probe() {},
    enqueue: () => false,
  });
  try {
    await assert.rejects(scan.all(user, 1, 'Favorites'), BiliResponseFormatError);
    assert.ok(state.getVideoMeta(item.bvid));
    assert.equal(state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'initializing');
  } finally { state.close(); await removeTestDir(runtime); }
});

for (const retryError of [
  new BiliResponseFormatError('favorite.medias'),
  Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }),
  new BiliRiskOrLoginError('new login rejection'),
]) {
  test(`auth refresh retry reports the actual ${retryError.name}: ${retryError.message}`, async () => {
    const runtime = await createTestDir('scan-auth-format-retry');
    const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
    const authUser: BiliUser = {
      ...user,
      id: 'scan-auth-format',
      cookie: { ...user.cookie },
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expires: 1,
    };
    let pageCalls = 0;
    const accounts = memoryUsers([authUser]);
  const scan = createFavoriteScan({
      deletions: { folder: () => false, source: () => false },
      state,
      users: accounts,
      now: () => 1_000,
      random: () => 0,
      sleep: async () => {},
      generation: () => 0,
      canRun: () => true,
      listPage: async () => {
        pageCalls += 1;
        if (pageCalls === 1) throw new BiliRiskOrLoginError('expired login');
        throw retryError;
      },
      refreshAccount: sharedRefresh(accounts, async () => ({
        rawAuth: '{}',
        cookie: { SESSDATA: 'fresh', bili_jct: 'fresh', DedeUserID: '1' },
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expires: 2_000,
        uid: 1,
      })),
      resolveSelfVisible: async (_cookie, _uid, value) => value,
      cacheCover() {},
      progress() {},
      recordCount() {},
      probe() {},
      enqueue: () => false,
    });
    try {
      await assert.rejects(scan.hot(authUser, 1, 'Favorites', false), error => error === retryError);
      assert.equal(pageCalls, 2);
      assert.equal(accounts.getById(authUser.id)?.accessToken, 'new-access');
    } finally { state.close(); await removeTestDir(runtime); }
  });
}

for (const failurePoint of ['late-response', 'late-risk-response', 'late-network-response'] as const) {
  test(`refreshed auth ${failurePoint} cannot become an obsolete risk cooldown`, async (t) => {
    const runtime = await createTestDir('scan-auth-failure');
    const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
    const authUser: BiliUser = { ...user, id: 'auth-failure', cookie: { ...user.cookie }, favorites: [{ mediaId: 1, title: 'Favorites' }], accessToken: 'old-access', refreshToken: 'old-refresh' };
    let pageCalls = 0;
    let generation = 0;
    let position: { mediaId?: number; page?: number } = {};
    const messages: string[] = [];
    t.mock.method(console, 'error', (message: string) => { messages.push(message); });
    const accounts = memoryUsers([authUser]);
  const scan = createFavoriteScan({
      state, deletions: { folder: () => false, source: () => false },
      users: accounts,
      now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => generation, canRun: () => true,
      listPage: async () => {
        pageCalls++;
        if (pageCalls === 1) throw new BiliRiskOrLoginError('old expired login');
        generation++;
        if (failurePoint === 'late-risk-response') throw new BiliRiskOrLoginError('late rejected login');
        if (failurePoint === 'late-network-response') throw Object.assign(new Error('late reset'), { code: 'ECONNRESET' });
        return { items: [item], page: 1, pageSize: 20, hasMore: false };
      },
      refreshAccount: sharedRefresh(accounts, async () => ({ rawAuth: '{}', cookie: { ...user.cookie }, accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expires: 2_000, uid: 1 })),
      resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {},
      progress: patch => { position = { ...position, ...patch }; }, recordCount() {}, probe() {}, enqueue: () => false,
    });
    const workflow = createSyncWorkflow({
      users: () => [authUser], eligible: () => true, currentUser: account => accounts.getCurrentUser(account), state, scan, scanPosition: () => position,
      progress: patch => { position = { ...position, ...patch }; }, enterUser() {}, leaveUser() {}, random: () => 0, sleep: async () => {},
    });
    try {
      await workflow.run(false, false);
      assert.equal(state.getUserCooldown(authUser.id), null);
      assert.equal(state.getVideoMeta(item.bvid), null);
      assert.equal(pageCalls, failurePoint.startsWith('late-') ? 2 : 1);
      assert.equal(messages.length, 0);
    } finally { state.close(); await removeTestDir(runtime); }
  });
}

test('a retried network failure reports its page without cooling the refreshed account', async (t) => {
  const runtime = await createTestDir('scan-auth-network');
  const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
  const authUser: BiliUser = { ...user, id: 'auth-network', cookie: { ...user.cookie }, favorites: [{ mediaId: 1, title: 'Favorites' }], accessToken: 'old-access', refreshToken: 'old-refresh' };
  let pageCalls = 0;
  let position: { mediaId?: number; page?: number } = {};
  const messages: string[] = [];
  t.mock.method(console, 'error', (message: string) => { messages.push(message); });
  const accounts = memoryUsers([authUser]);
  const scan = createFavoriteScan({
    state, deletions: { folder: () => false, source: () => false },
    users: accounts,
    now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
    listPage: async () => {
      pageCalls++;
      if (pageCalls === 1) throw new BiliRiskOrLoginError('expired login');
      throw Object.assign(new Error('read reset access_token=secret-value'), { code: 'ECONNRESET' });
    },
    refreshAccount: sharedRefresh(accounts, async () => ({ rawAuth: '{}', cookie: { ...user.cookie }, accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expires: 2_000, uid: 1 })),
    resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {},
    progress: patch => { position = { ...position, ...patch }; }, recordCount() {}, probe() {}, enqueue: () => false,
  });
  try {
    await createSyncWorkflow({
      users: () => [authUser], eligible: () => true, currentUser: account => accounts.getCurrentUser(account), state, scan, scanPosition: () => position,
      progress: patch => { position = { ...position, ...patch }; }, enterUser() {}, leaveUser() {}, random: () => 0, sleep: async () => {},
    }).run(false, false);
    assert.equal(pageCalls, 2);
    assert.equal(accounts.getById(authUser.id)?.accessToken, 'fresh-access');
    assert.equal(state.getUserCooldown(authUser.id), null);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /phase=hot page=1 category=network code=ECONNRESET/);
    assert.doesNotMatch(messages[0], /secret-value|expired login/);
  } finally { state.close(); await removeTestDir(runtime); }
});

test('each scan request publishes its current page and display identity before waiting', async () => {
  const runtime = await createTestDir('scan-request-progress');
  const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
  const snapshots: Array<Partial<SchedulerSnapshot>> = [];
  let requests = 0;
  const accounts = memoryUsers([user]);
  const scan = createFavoriteScan({
    state, deletions: { folder: () => false, source: () => false },
    users: accounts,
    now: () => 1_000, random: () => 0, sleep: async () => {}, generation: () => 0, canRun: () => true,
    listPage: async (_cookie, mediaId, page = 1, pageSize = 20) => {
      requests++;
      const current = snapshots.at(-1);
      assert.equal(current?.userName, user.name);
      assert.equal(current?.folderTitle, 'Favorites');
      assert.equal(current?.mediaId, mediaId);
      assert.equal(current?.page, page);
      assert.equal(current?.pageSize, pageSize);
      assert.match(current?.detail ?? '', new RegExp(`第 ${page} 页`));
      return { items: [], page, pageSize, hasMore: false, total: 0 };
    },
    refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected refresh'); }),
    resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {},
    progress: patch => { snapshots.push(patch); }, recordCount() {}, probe() {}, enqueue: () => false,
  });
  try {
    await scan.all(user, 1, 'Favorites');
    await scan.hot(user, 1, 'Favorites', false);
    await scan.history(user, 1, 'Favorites', false);
    assert.equal(requests, 3);
  } finally { state.close(); await removeTestDir(runtime); }
});

for (const interruption of ['generation', 'maintenance', 'reset'] as const) {
  test(`late scan page cannot commit after ${interruption}`, async () => {
    const runtime = await createTestDir('scan-late');
    const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
    let resolve!: (page: FavoriteItemsPage) => void;
    let generation = 0;
    let admitted = true;
    let queued = 0;
    const accounts = memoryUsers([user]);
  const scan = createFavoriteScan({
      deletions: { folder: (u,m) => state.getDatabase().isArchiveFolderDeletionActive(u,m), source: (u,m,b) => state.getDatabase().isArchiveSourceDeletionActive(u,m,b) },
      state, users: accounts, now: () => 1_000, random: () => 0, sleep: async () => {},
      generation: () => generation, canRun: () => admitted,
      listPage: () => new Promise(done => { resolve = done; }), refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected refresh'); }),
      resolveSelfVisible: async (_cookie, _uid, value) => value, cacheCover() {}, progress() {}, recordCount() {}, probe() {},
      enqueue() { queued++; return true; },
    });
    try {
      const work = scan.hot(user, 1, 'Favorites', false);
      if (interruption === 'generation') generation++;
      if (interruption === 'maintenance') admitted = false;
      if (interruption === 'reset') scan.reset();
      resolve({ items: [item], page: 1, pageSize: 20, hasMore: false, total: 1 });
      await assert.rejects(work, AccountOperationCancelled);
      assert.equal(queued, 0);
      assert.equal(state.getVideoMeta(item.bvid), null);
    } finally { state.close(); await removeTestDir(runtime); }
  });
}

test('scan preserves page policy and rejects a late cover callback after reset', async () => {
  const runtime = await createTestDir('scan-policy');
  const state = new StateManager({ statePath: path.join(runtime, 'state.json'), dbPath: path.join(runtime, 'state.sqlite') });
  const pages: number[] = [], waits: number[] = [];
  let cover: ((path: string) => void) | undefined;
  const entries = [item, ...Array.from({length: 99}, (_, i) => ({...item, bvid: "BV" + i}))];
  for (const entry of entries.slice(1)) state.recordFavoriteItem(user.id, 1, 'Favorites', entry);
  let fresh = 0;
  const accounts = memoryUsers([user]);
  const scan = createFavoriteScan({
      deletions: { folder: (u,m) => state.getDatabase().isArchiveFolderDeletionActive(u,m), source: (u,m,b) => state.getDatabase().isArchiveSourceDeletionActive(u,m,b) },
    state, users: accounts, now: () => 1_000, random: () => 0.5,
    sleep: async ms => { waits.push(ms); }, generation: () => 0, canRun: () => true,
    listPage: async (_cookie, _mediaId, page = 1, pageSize = 20) => { pages.push(page); return { items: entries.slice((page - 1) * pageSize, page * pageSize), page, pageSize, hasMore: true, total: 100 }; },
    refreshAccount: sharedRefresh(accounts, async () => { throw new Error('unexpected refresh'); }), resolveSelfVisible: async (_cookie, _uid, value) => value,
    cacheCover(_bvid, _url, callback) { cover = callback; }, progress() {}, recordCount(n) { fresh += n; }, probe() {}, enqueue: () => false,
  });
  try {
    await scan.hot(user, 1, 'Favorites', false);
    assert.deepEqual(pages, [1, 2, 3, 4]);
    assert.deepEqual(waits, [2000, 2000, 2000]);
    assert.equal(fresh, 1);
    scan.reset();
    cover?.('stale-cover.jpg');
    assert.equal(state.getVideoMeta(item.bvid)?.coverLocalPath, undefined);
  } finally { state.close(); await removeTestDir(runtime); }
});

test('a stale removal check cannot override a newer scan of the same folder', async () => {
  const f = paginationFixture(1);
  const full = () => f.scan.all(user, 1, 'Favorites');
  try {
    await full();
    const saved = f.data.pop()!;
    f.source.total = 0;
    f.checks.ids = async () => {
      f.data.push(saved);
      f.source.total = 1;
      await f.scan.hot(user, 1, 'Favorites', true);
      return [];
    };
    await assert.rejects(full(), AccountOperationCancelled);
    assert.equal(f.state.getRelationStatus(user.id, 1, saved.bvid)?.activeInFavorite, true);
    await full();
  } finally { f.state.close(); }
});

test('cover callbacks outlive a completed scan but cannot outlive a reset', async () => {
  const f = paginationFixture(1);
  try {
    await f.scan.all(user, 1, 'Favorites');
    const cover = () => f.state.getStateSnapshot().videos?.BVTEST0.originalMeta?.coverLocalPath;
    f.checks.covers[0]('first.jpg');
    assert.equal(cover(), 'first.jpg');
    f.scan.reset();
    f.checks.covers[0]('late.jpg');
    assert.equal(cover(), 'first.jpg');
  } finally { f.state.close(); }
});

test('live shadow reuses removal evidence and a 412 or stale IDs never mutates the authoritative result', async () => {
  const reports: Array<import('../../src/scheduler/favorite-shadow.js').ShadowReport> = [];
  const f = paginationFixture(21, report => reports.push(report));
  const full = () => f.scan.all(user, 1, 'Favorites');
  try {
    await full();
    assert.equal(reports[0].detailPages, 2);
    await full();
    assert.equal(reports[1].detailPages, 0);
    f.data.pop();
    f.source.total = 20;
    await full();
    assert.deepEqual(reports[2], {status:'match', fullPages:1, absent:1, detailPages:0, additionalRequests:0});
    assert.equal(f.calls.length, 3);
    f.checks.ids = async () => [];
    await full();
    assert.equal(reports[3].status, 'different');
    f.checks.ids = async () => { throw Error('412'); };
    await full();
    assert.equal(reports[4].status, 'unavailable');
    assert.equal(f.state.getFolderScan(user.id, 1, 'Favorites').initStatus, 'complete');
    assert.equal(f.state.getRelationStatus(user.id, 1, 'BVTEST19')?.activeInFavorite, true);
    f.data.pop();
    f.source.total = 19;
    await assert.rejects(full(), /412/);
    assert.equal(reports.length, 5);
    assert.equal(f.state.getRelationStatus(user.id, 1, 'BVTEST19')?.activeInFavorite, true);
  } finally { f.state.close(); }
});

test('automatic bootstrap, deep insertion, rolling history refresh and manual full reconciliation', async () => {
  const f = paginationFixture(161);
  const run = () => f.workflow.run(false, false);
  try {
    assert.equal((await run()).completed, 1);
    assert.deepEqual(f.pages, [1,2,3,4,5,6,7,8,9]);
    f.pages.length = f.calls.length = f.queued.length = 0;
    f.data[74] = {...item, bvid: 'BVTEST74', title: 'changed title'};
    f.data.push({...item, bvid: 'BVDEEP'});
    f.source.total = f.data.length;
    assert.equal((await run()).completed, 1);
    assert.deepEqual(f.pages, [1,2,3,9]);
    assert.deepEqual(f.calls, [1]);
    assert.ok(f.queued.includes('BVDEEP'));
    f.pages.length = 0;
    f.state.reload();
    assert.equal((await run()).completed, 1);
    assert.deepEqual(f.pages, [1,4,5]);
    assert.equal(f.state.getVideoMeta('BVTEST74')?.title, 'changed title');
    f.pages.length = 0;
    assert.equal((await f.workflow.run(true, true)).completed, 1);
    assert.deepEqual(f.pages, [1,2,3,4,5,6,7,8,9]);
  } finally { f.state.close(); }
});

test('new head shifts unread positions without altering last-seen, proof or another folder', async () => {
  const f = paginationFixture(141);
  try {
    await f.scan.all(user,1,'Favorites');
    const id = 'BVTEST99';
    f.state.recordFavoriteItem(user.id,2,'other',f.data[99],{favOrder:8});
    const before = f.state.getRelationStatus(user.id,1,id)!;
    f.data.unshift({...item,bvid:'BVNEW'});
    f.source.total = f.data.length;
    assert.equal((await f.workflow.run(false,false)).completed,1);
    const after = f.state.getRelationStatus(user.id,1,id)!;
    assert.equal(after.favOrder,101);
    assert.equal(after.favPage,6);
    assert.equal(after.favIndexInPage,0);
    assert.equal(after.lastSeenAt,before.lastSeenAt);
    assert.equal(after.backupStatus,before.backupStatus);
    f.state.reload();
    assert.equal(f.state.getRelationStatus(user.id,1,id)?.favOrder,101);
    assert.equal(f.state.getRelationStatus(user.id,2,id)?.favOrder,8);
    assert.equal(f.state.favoriteIndex(user.id,1).get(id)?.order,101);
  } finally { f.state.close(); }
});

for (const fault of ['short','duplicate','timeout','risk','reset','reordered','final412','readd','same-clock','firstMismatch','hidden','verified']) {
  test('automatic removal and replacement with ' + fault, async () => {
    const f = paginationFixture(103);
    try {
      await f.scan.all(user, 1, 'Favorites');
      const old = f.data.pop()!;
      const lastSeen = f.state.getRelationStatus(user.id,1,old.bvid)!.lastSeenAt;
      f.data.push({...item, bvid: 'BVREPLACEMENT'});
      f.state.recordFavoriteItem(user.id,2,'Other',old);
      f.pages.length = f.calls.length = 0;
      const read = f.checks.ids;
      if (fault === 'hidden') f.omitted.add('BVTEST62');
      f.checks.ids = async page => {
        const ids = await read(page);
        if (fault === 'firstMismatch') return ids.reverse();
        if (fault === 'short') return ids.slice(1);
        if (fault === 'duplicate') return [ids[0],...ids.slice(0,-1)];
        if (fault === 'timeout') throw Error('ETIMEDOUT');
        if (fault === 'risk' || fault === 'final412' && f.calls.length === 2) throw new BiliRiskOrLoginError('412');
        if (fault === 'reset') f.scan.reset();
        if (fault === 'reordered' && f.calls.length === 2) return ids.reverse();
        if (fault === 'readd' && f.calls.length === 1 || fault === 'same-clock' && f.calls.length === 2)
          f.state.recordFavoriteItem(user.id,1,'Favorites',old,undefined,fault === 'same-clock' ? lastSeen : '2099-01-01T00:00:00.000Z');
        return ids;
      };
      let result = await f.workflow.run(false,false);
      assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,true);
      if (['verified','hidden','reordered','final412','same-clock','readd'].includes(fault)) {
        result = await f.workflow.run(false,false);
      }
      const retire = fault === 'verified' || fault === 'hidden';
      f.state.reload();
      assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,!retire);
      assert.equal(f.state.getRelationStatus(user.id,2,old.bvid)?.activeInFavorite,true);
      if (retire) {
        assert.equal(result.completed,1);
        assert.ok(f.queued.includes('BVREPLACEMENT'));
        assert.ok(f.calls.length >= 2);
        assert.equal(f.state.getRelationStatus(user.id,1,'BVTEST62')?.activeInFavorite,true);
      }
      if (['short','timeout','duplicate','firstMismatch'].includes(fault)) {
        assert.equal(result.completed,1);
        assert.ok(f.pages.length > 1);
      }
      if (fault === 'risk' || fault === 'final412') {
        assert.equal(result.failed,1);
        assert.ok(f.state.getUserCooldown(user.id));
      }
      if (fault === 'reset') assert.equal(result.completed,0);
      if (fault === 'reordered') assert.equal(result.completed,1); // valid details only
    } finally { f.state.close(); }
  });
}

test('same-count replacement outside this rotation is never retired on a sampled page', async () => {
  const f = paginationFixture(1002);
  try {
    await f.scan.all(user,1,'Favorites');
    const old = f.data.pop()!;
    f.data.push({...item,bvid:'BVCHANGED'});
    f.calls.length = f.pages.length = 0;
    await f.workflow.run(false,false);
    assert.deepEqual(f.calls,[1]);
    assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,true);
    await f.workflow.run(false,false);
    assert.deepEqual(f.calls,[1,2,1,2]);
    assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,true);
    await f.workflow.run(false,false);
    assert.deepEqual(f.calls,[1,2,1,2,1,2]);
    assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,false);
    assert.equal(f.state.getRelationStatus(user.id,1,'BVCHANGED')?.activeInFavorite,true);
  } finally { f.state.close(); }
});

test('failed cursor write rolls back unread order and retry repairs the whole folder', async () => {
  const f = paginationFixture(141);
  try {
    await f.scan.all(user, 1, 'Favorites');
    const save = f.state.updateFolderScan.bind(f.state);
    const before = f.state.getFolderScan(user.id, 1, 'Favorites').catchupPage;
    f.data.unshift({...item, bvid: 'BVNEW'});
    f.source.total = f.data.length;
    f.state.updateFolderScan = () => { throw Error('disk full'); };
    assert.equal((await f.workflow.run(false, false)).failed, 1);
    f.state.updateFolderScan = save;
    f.state.reload();
    assert.equal(f.state.getFolderScan(user.id, 1, 'Favorites').catchupPage, before);
    assert.equal(f.state.favoriteIndex(user.id, 1).get('BVTEST99')?.order, 100);
    assert.equal((await f.workflow.run(false, false)).completed, 1);
    assert.equal(f.state.favoriteIndex(user.id, 1).get('BVTEST99')?.order, 101);
  } finally { f.state.close(); }
});

test('incremental ID reads reject extra tail and cross-page duplicates', async () => {
  const {planFavoriteDelta} = await import('../../src/scheduler/favorite-delta.js');
  const ids = Array.from({length: 1000}, (_, i) => 'BV' + i);
  const read = async (page: number) => page === 1 ? ids : [ids[0]];
  for (const n of [1000, 1001]) {
    assert.equal(await planFavoriteDelta(new Map(), n, 2, read, []), null);
  }
});

test('interrupted removal proof resumes safely across reloads and a concurrent return', async () => {
  for (const returned of [true, false]) {
    const f = paginationFixture(363);
    try {
      await f.scan.all(user, 1, 'Favorites');
      const old = f.data.pop()!;
      f.source.total = f.data.length;
      const read = f.checks.ids;
      f.checks.ids = async page => {
        if (f.calls.length === 2) throw Error('ETIMEDOUT');
        return read(page);
      };
      assert.equal((await f.workflow.run(false, false)).completed, 1);
      // A timed-out second proof falls back to positive-only detail reads.
      assert.equal((await f.workflow.run(false, false)).completed, 1);
      assert.equal(f.calls.length, 2);
      f.state.reload();
      assert.equal(f.state.getRelationStatus(user.id, 1, old.bvid)?.activeInFavorite, true);
      f.checks.ids = read;
      if (returned) f.data.push(old);
      f.source.total = f.data.length;
      for (let round = 0; round < 3; round++) {
        assert.equal((await f.workflow.run(false, false)).completed, 1);
        f.state.reload();
        if (returned || round === 0) {
          assert.equal(f.state.getRelationStatus(user.id, 1, old.bvid)?.activeInFavorite, true);
        }
      }
      assert.equal(f.state.getRelationStatus(user.id, 1, old.bvid)?.activeInFavorite, returned);
      assert.equal(f.state.favoriteIndex(user.id, 1).size, f.data.length);
    } finally { f.state.close(); }
  }
});

for (const fault of ['reset', 'manual', 'same-clock', 'bad-second-page', 'rollback', 'identity', 'changed-order']) {
  test('a pending absence cannot survive ' + fault, async () => {
    const f = paginationFixture(181);
    const run = () => f.workflow.run(false, false);
    try {
      await f.scan.all(user, 1, 'Favorites');
      const old = f.data.pop()!;
      f.source.total = f.data.length;
      const active = () => f.state.getRelationStatus(user.id, 1, old.bvid)?.activeInFavorite;
      const time = f.state.getRelationStatus(user.id, 1, old.bvid)!.lastSeenAt;
      assert.equal((await run()).completed, 1);
      assert.equal(active(), true);
      if (fault === 'reset') f.scan.reset();
      if (fault === 'manual') await f.workflow.run(true, false);
      if (fault === 'same-clock') f.state.recordFavoriteItem(user.id,1,'Favorites',old,undefined,time);
      if (fault === 'identity') f.source.generation++;
      if (fault === 'changed-order') [f.data[81], f.data[82]] = [f.data[82], f.data[81]];
      if (fault === 'bad-second-page') {
        const read = f.checks.ids;
        f.checks.ids = async page => {
          const ids = await read(page);
          if (f.calls.length === 2) f.source.total = 181;
          return ids;
        };
      }
      const save = f.state.updateFolderScan.bind(f.state);
      if (fault === 'rollback') f.state.updateFolderScan = () => { throw Error('disk full'); };
      const failed = fault === 'rollback' || fault === 'bad-second-page';
      assert.equal((await run()).failed, Number(failed));
      f.state.updateFolderScan = save;
      f.source.total = f.data.length;
      f.state.reload();
      assert.equal(active(), true);
      if (failed) {
        await run();
        assert.equal(active(), true);
      }
      await run();
      assert.equal(active(), false);
    } finally { f.state.close(); }
  });
}

test('two identical wrong ID lists cannot remove a video still visible on the old detail page', async () => {
  const f = paginationFixture(243);
  try {
    await f.scan.all(user, 1, 'Favorites');
    const old = f.data[213];
    const tail = f.data.pop()!;
    f.source.total = f.data.length;
    const fake = f.data.filter(v => v !== old).concat(tail).map(v => v.bvid);
    f.checks.ids = async () => fake;
    for (let i = 0; i < 4; i++) {
      await f.workflow.run(false, false);
      assert.equal(f.state.getRelationStatus(user.id, 1, old.bvid)?.activeInFavorite, true);
    }
    assert.ok(f.pages.filter(p => p === 11).length >= 3);
  } finally { f.state.close(); }
});

test('a transient empty folder never clears the collection; a confirmed empty folder takes two rounds', async () => {
  const f = paginationFixture(82);
  try {
    await f.scan.all(user, 1, 'Favorites');
    const saved = f.data.splice(0);
    for (const [count, expected] of [[0,82], [82,82], [0,82], [0,0]]) {
      f.data.splice(0, f.data.length, ...saved.slice(0, count));
      f.source.total = count;
      assert.equal((await f.workflow.run(false,false)).completed, 1);
      assert.equal(f.state.favoriteIndex(user.id,1).size, expected);
    }
  } finally { f.state.close(); }
});

test('two missing items, same-clock return of just one, and a hidden neighbor stay independent', async () => {
  const f = paginationFixture(188);
  try {
    await f.scan.all(user,1,'Favorites');
    const [keep, retire] = f.data.splice(147,2);
    f.source.total = f.data.length;
    f.omitted.add('BVTEST151');
    const status = (id: string) => f.state.getRelationStatus(user.id,1,id)!;
    const seen = status(keep.bvid).lastSeenAt;
    await f.workflow.run(false,false);
    f.state.recordFavoriteItem(user.id,1,'Favorites',keep,undefined,seen);
    await f.workflow.run(false,false);
    assert.equal(status(keep.bvid).activeInFavorite,true);
    assert.equal(status(retire.bvid).activeInFavorite,false);
    assert.equal(status('BVTEST151').activeInFavorite,true);
  } finally { f.state.close(); }
});

test('rotating samples cannot authorize a deep removal concealed by a simultaneous head insertion', async () => {
  const f = paginationFixture(1111);
  try {
    await f.scan.all(user,1,'Favorites');
    f.data.unshift({...item, bvid: 'BVHEAD'});
    const [old] = f.data.splice(1050,1,{...item,bvid:'BVSUBSTITUTE'});
    f.source.total = f.data.length;
    f.calls.length = f.pages.length = 0;
    for (let round = 0; round < 3; round++) {
      assert.equal((await f.workflow.run(false,false)).completed,1);
      assert.equal(f.state.getRelationStatus(user.id,1,old.bvid)?.activeInFavorite,round < 2);
    }
    assert.equal(f.state.getRelationStatus(user.id,1,'BVSUBSTITUTE')?.activeInFavorite,true);
    assert.ok(f.pages.length <= 11);
  } finally { f.state.close(); }
});

for (const page of [3,8,36,44]) {
  test('automatic scan advances past missing video details on page ' + page, async () => {
    const f = paginationFixture(1000);
    try {
      // Reproduce a completed index with holes at the two production page boundaries.
      f.state.updateFolderScan(user.id,1,{folderTitle:'Favorites',initStatus:'complete',catchupPage:18,total:1000});
      const gap = (page - 1) * 20 + 5;
      const missing = f.data[gap].bvid;
      const privateId = f.data[gap - 1].bvid;
      f.state.runAtomic(() => {
        f.data.forEach((video,i) => {
          if (i !== gap && !(page !== 36 && i === gap - 1))
            f.state.recordFavoriteItem(user.id,1,'Favorites',video,{favOrder:i+1});
        });
      });
      f.omitted.add(missing);
      if (page !== 36) f.omitted.add(privateId);
      assert.equal((await f.workflow.run(false,false)).completed,1);
      assert.ok(f.pages.includes(page));
      assert.equal(f.state.getFolderScan(user.id,1,'Favorites').catchupPage,20);
      f.state.reload();
      assert.equal(f.state.favoriteIndex(user.id,1).size,1000);
      assert.equal(f.state.getRelationStatus(user.id,1,missing)?.favOrder,gap+1);
      assert.equal(f.state.getSourceAvailability(missing)?.reason,'favorite_flag');
      assert.ok(f.probes.includes(missing));
      assert.ok(!f.queued.includes(missing));
      if (page !== 36) {
        assert.equal(f.state.getSourceAvailability(privateId)?.reason,'favorite_flag');
        assert.ok(!f.queued.includes(privateId));
      }
    } finally { f.state.close(); }
  });
}

for (const fault of ['none','risk','network','unknown','still-present','duplicate','readd','reset','stale-ids']) {
  test('detail gaps and genuine removal with ' + fault, async () => {
    const f = paginationFixture(126);
    try {
      await f.scan.all(user,1,'Favorites');
      const old = f.data.pop()!;
      f.source.total = f.data.length;
      const active = (id: string) => f.state.getRelationStatus(user.id,1,id)?.activeInFavorite;
      await f.workflow.run(false,false);
      assert.equal(active(old.bvid),true);
      const one = 'BVTEST65', two = 'BVTEST66';
      f.omitted.add(one);
      f.omitted.add(two);
      f.queued.length = 0;
      const read = f.checks.ids;
      let count = 0;
      f.checks.ids = async page => {
        const ids = await read(page);
        if (++count === 2) {
          if (fault === 'duplicate') ids[66] = ids[65];
          if (fault === 'stale-ids') ids[66] = 'BVSTALE';
        }
        return ids;
      };
      f.checks.membership = async id => {
        if (id !== old.bvid) throw new Error('wrong removal candidate');
        if (fault === 'still-present') return true;
        if (fault === 'risk') throw new BiliRiskOrLoginError('412');
        if (fault === 'network') throw Error('ETIMEDOUT');
        if (fault === 'unknown') throw new BiliResponseFormatError('fav_state');
        if (fault === 'reset') f.scan.reset();
        if (fault === 'readd') f.state.recordFavoriteItem(user.id,1,'Favorites',old);
        return false;
      };
      const result = await f.workflow.run(false,false);
      f.state.reload();
      assert.equal(active(old.bvid),fault !== 'none');
      assert.equal(active(one),true);
      assert.equal(active(two),true);
      assert.equal(active('BVSTALE'),undefined);
      assert.ok(!f.queued.includes(one) && !f.queued.includes(two));
      if (fault === 'none') {
        assert.equal(result.completed,1);
        assert.equal(f.state.getSourceAvailability(one)?.reason,'favorite_flag');
        assert.equal(f.state.getSourceAvailability(two)?.reason,'favorite_flag');
      }
      if (fault === 'risk') assert.ok(f.state.getUserCooldown(user.id));
    } finally { f.state.close(); }
  });
}

for (const veto of [false,true]) {
  test('bounded fav_state checks on empty folder, first round never removes, veto=' + veto, async () => {
    const f = paginationFixture(25);
    try {
      await f.scan.all(user,1,'Favorites');
      f.data.length = f.source.total = 0;
      let calls = 0;
      f.checks.membership = async () => ++calls === 2 && veto;
      const count = () => f.state.favoriteIndex(user.id,1).size;
      await f.workflow.run(false,false);
      assert.equal(calls,0);
      assert.equal(count(),25);
      await f.workflow.run(false,false);
      assert.equal(calls,veto ? 2 : 3);
      assert.equal(count(),veto ? 25 : 0);
      if (veto) {
        await f.workflow.run(false,false);
        assert.equal(count(),25);
        await f.workflow.run(false,false);
        assert.equal(count(),0);
      }
    } finally { f.state.close(); }
  });
}

test('a complete detail gap keeps all IDs and never queries fav_state for known membership', async () => {
  const f = paginationFixture(1000);
  try {
    let checks = 0;
    f.checks.membership = async () => { checks++; return false; };
    for (const entry of f.data) f.omitted.add(entry.bvid);
    await f.scan.all(user,1,'Favorites');
    assert.equal(checks,0);
    assert.deepEqual(f.calls,[1]);
    assert.equal(f.state.favoriteIndex(user.id,1).size,1000);
    assert.equal(f.probes.length,1000);
    assert.deepEqual(f.queued,[]);
  } finally { f.state.close(); }
});
