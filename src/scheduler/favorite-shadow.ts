import { favoriteIdsPageSize } from '../bili.js';

/** Read-only experiment. Never returns a list of IDs to deactivate. */
export async function compareFavoriteScan(previous: ReadonlySet<string>, details: readonly string[],
  total: number, readIds: (page: number) => Promise<readonly string[]>) {
  const ids = new Set<string>();
  const pages = new Set<number>();
  let requests = 0;
  if (!Number.isSafeInteger(total) || total < 0 || total !== details.length || new Set(details).size !== total) {
    return {consistent:false, requests};
  }
  for (let offset = 0; offset <= total; offset += favoriteIdsPageSize) {
    const chunk = await readIds(++requests);
    if (chunk.length !== Math.min(favoriteIdsPageSize, total - offset)) return {consistent:false, requests};
    for (const id of chunk) {
      if (!id || ids.has(id) || details[ids.size] !== id) return {consistent:false, requests};
      if (!previous.has(id)) pages.add(1 + Math.floor(ids.size / 20));
      ids.add(id);
    }
  }
  let absent = 0;
  for (const id of previous) if (!ids.has(id)) absent++;
  return {consistent:true, requests, detailPages:[...pages], absent};
}

export interface ShadowReport {
  status: 'match' | 'different' | 'unavailable';
  fullPages: number;
  detailPages?: number;
  additionalRequests: number;
  absent?: number;
}

export async function measureFavoriteDelta(previous: ReadonlySet<string>, details: ReadonlySet<string>,
  total: number, fullPages: number, listIds: (page: number) => Promise<string[]>, verified?: string[][]): Promise<ShadowReport> {
  let additionalRequests = 0;
  let unavailable = false;
  const result = await compareFavoriteScan(previous, [...details], total, async page => {
    if (verified) return verified[page - 1];
    additionalRequests++;
    try { return await listIds(page); }
    catch { unavailable = true; return []; }
  });
  if (unavailable) return {status: 'unavailable', fullPages, additionalRequests};
  return {status: result.consistent ? 'match' : 'different', fullPages,
    detailPages: result.detailPages?.length, additionalRequests, absent: result.absent};
}
