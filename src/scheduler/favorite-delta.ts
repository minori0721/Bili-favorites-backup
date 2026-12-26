import { favoriteIdsPageSize } from '../bili.js';

export type FavoriteIndex = ReadonlyMap<string, { order: number | null; seen: number }>;

// A plan selects reads only. Even a complete ID listing cannot retire a relation.
export async function planFavoriteDelta(index: FavoriteIndex, total: number, cursor: number,
    read: (page: number) => Promise<string[]>, first: readonly {bvid: string}[], verifying = false) {
  const ids: string[] = [];
  const seen = new Set<string>();
  const pages = new Set([1]);
  const moved: Array<{bvid: string; order: number; seen: number}> = [];
  const last = Math.ceil(total / 20);
  let next = cursor >= 2 && cursor <= last ? cursor : 2;
  // Reserve one history slot for checking the previous position during confirmation.
  const historyPages = verifying ? 1 : 2;
  for (let i = 0; i < historyPages && next <= last; i++) pages.add(next++);
  if (next > last) next = 2;

  // A matching prefix and sample can predict positions, never absence.
  // Require at least half a page of overlap for a head insertion.
  const added = total - index.size;
  if (!verifying && (total > favoriteIdsPageSize || added > 0) && added >= 0 && added <= 10
      && first.length === 20 && first.every((v, i) => i < added
        ? !index.has(v.bvid) : index.get(v.bvid)?.order === i + 1 - added)) {
    const prior = Array<string>(total);
    for (let i = 0; i < added; i++) prior[i] = first[i].bvid;
    let ordered = true;
    for (const [id, {order}] of index) {
      if (!order || !Number.isSafeInteger(order) || order < 1 || order > index.size || prior[order + added - 1]) { ordered = false; break; }
      prior[order + added - 1] = id;
    }
    if (ordered) {
      const chunk = Math.floor(Math.max(0, cursor - 2) / 2) % Math.ceil(total / favoriteIdsPageSize);
      const offset = chunk * favoriteIdsPageSize;
      const sample = await read(chunk + 1);
      if (sample.length !== Math.min(favoriteIdsPageSize, total - offset)
          || new Set(sample).size !== sample.length) return null;
      if (sample.every((id, i) => id === prior[offset + i])) {
        if (added) {
          for (const [bvid, row] of index) {
            const order = row.order! + added;
            if (!pages.has(Math.ceil(order / 20))) moved.push({bvid, order, seen: row.seen});
          }
        }
        return {ids: prior, missing: [], pages: [...pages], next, moved};
      }
    }
  }

  for (let offset = 0; offset <= total; offset += favoriteIdsPageSize) {
    const batch = await read(1 + offset / favoriteIdsPageSize);
    if (batch.length !== Math.min(favoriteIdsPageSize, total - offset)) return null;
    for (const id of batch) {
      if (!id || seen.has(id)) return null;
      seen.add(id);
      const order = ids.push(id);
      const prior = index.get(id);
      if (!prior) pages.add(Math.ceil(order / 20));
      else if (prior.order !== order) moved.push({bvid: id, order, seen: prior.seen});
    }
  }

  const missing: string[] = [];
  for (const [id, row] of index) {
    if (seen.has(id)) continue;
    missing.push(id);
    // Corroborate missing IDs against the old detail positions. Clamp
    // a disappearing tail to the last page, even at a page boundary.
    if (verifying) pages.add(Math.max(1, Math.min(last, Math.ceil((row.order || total) / 20))));
  }
  return {
    ids, missing, pages: [...pages].sort((a,b) => a-b), next,
    moved: moved.filter(row => !pages.has(Math.ceil(row.order / 20))),
  };
}
