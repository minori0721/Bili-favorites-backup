import type { FavoriteRelation } from '../state.js';

export function overlayRelations(rows: FavoriteRelation[], dirty: ReadonlySet<string>,
  cache: ReadonlyMap<string, FavoriteRelation>, matches: (row: FavoriteRelation) => boolean,
  keyFor: (userId: string, mediaId: number, bvid: string) => string) {
  if (!dirty.size) return rows;
  const result = new Map(rows.map(r => [keyFor(r.userId, r.mediaId, r.bvid), r]));
  for (const key of dirty) {
    const row = cache.get(key);
    if (row && matches(row)) result.set(key, row);
    else result.delete(key);
  }
  return [...result.values()];
}

export function detachRelation(row: FavoriteRelation, at: string) {
  if (row.accountDetachedAt) return false;
  row.activeBeforeDetach = row.activeInFavorite;
  row.activeInFavorite = false;
  row.accountDetachedAt = at;
  return true;
}

export function reattachRelation(row: FavoriteRelation) {
  if (!row.accountDetachedAt) return false;
  row.accountDetachedAt = undefined;
  // Older records did not preserve membership. Wait for positive evidence from the folder.
  row.activeInFavorite = row.activeBeforeDetach ?? (row.sourceKind === 'manual' || row.sourceKind === 'up');
  row.activeBeforeDetach = undefined;
  return true;
}
