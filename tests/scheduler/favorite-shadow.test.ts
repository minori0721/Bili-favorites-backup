import assert from 'node:assert/strict';
import test from 'node:test';
import { compareFavoriteScan } from '../../src/scheduler/favorite-shadow.js';
import { createFavoriteMembership } from '../../src/scheduler/favorite-membership.js';

for (const size of [0,1,20,29,999,1000,1001,5000]) {
  test('shadow agrees with fully reconciled details, size ' + size, async () => {
    const ids = Array.from({length:size}, (_,i) => 'BV' + i);
    const previous = new Set([...ids.slice(1), 'removed']);
    const read = async (page:number) => ids.slice((page-1)*1000,page*1000);
    const a = createFavoriteMembership(read, async bvid => {assert.equal(bvid,'BV26');return 'uploader_only';});
    for (let page=1; page<=Math.max(1,Math.ceil(size/20)); page++) {
      const items = ids.slice((page-1)*20,page*20).filter(id=>id!=='BV26').map(bvid=>({bvid,title:bvid,upperName:'owner'}));
      await a.accept({items, total:size, page, pageSize:20, hasMore:page*20<size},page);
    }
    const b = await compareFavoriteScan(previous,[...a.seen],size,read);
    assert.equal(b.consistent,true);
    assert.equal(b.absent,1);
    assert.deepEqual(b.detailPages,size?[1]:[]);
    assert.equal(b.requests,Math.floor(size/1000)+1);
    assert.ok(previous.has('removed'));
    if (size>1) {
      for (const broken of [ids.slice(1),ids.slice().reverse(),[ids[0],...ids.slice(0,-1)]]) {
        assert.equal((await compareFavoriteScan(previous,ids,size,async page => broken.slice((page-1)*1000,page*1000))).consistent,false);
      }
    }
    await assert.rejects(compareFavoriteScan(previous,ids,size,async()=>{throw Error('412');}),/412/);
  });
}
