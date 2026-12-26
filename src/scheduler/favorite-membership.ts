import { BiliResponseFormatError, favoriteIdsPageSize, type FavoriteGapReason, type FavoriteItemsPage } from '../bili.js';

// One scan only. Never use an earlier scan's IDs as evidence of removal.
export function createFavoriteMembership(
    listIds: (page: number) => Promise<string[]>,
    confirmHidden: (bvid: string) => Promise<FavoriteGapReason>,
    expectedTotal?: number,
) {
    const seen = new Set<string>();
    const hidden = new Map<string, FavoriteGapReason>();
    const chunks = new Map<number, string[]>();
    let total = expectedTotal;
    let started = false;

    async function readChunk(index: number) {
        const ids = await listIds(index + 1);
        if (total === undefined || ids.length !== Math.min(favoriteIdsPageSize, total - index * favoriteIdsPageSize)
            || new Set(ids).size !== ids.length) throw new BiliResponseFormatError('favorite.ids.incomplete');
        return ids;
    }

    async function accept(result: FavoriteItemsPage, page: number) {
        if ((started || total !== undefined) && result.total !== total) throw new BiliResponseFormatError('favorite.pagination.total_changed');
        started = true;
        total = result.total;
        const offset = (page - 1) * 20;
        const expected = total === undefined ? (result.hasMore ? 20 : result.items.length) : Math.min(20, total - offset);
        if (result.page !== page || result.pageSize !== 20 || result.items.length > 20 || result.items.length > expected
            || (page > 1 && expected <= 0) || (total !== undefined && result.hasMore !== (offset + 20 < total))) {
            throw new BiliResponseFormatError('favorite.pagination.incomplete');
        }
        let items = result.items;
        if (items.length < expected) {
            if (total === undefined) throw new BiliResponseFormatError('favorite.pagination.unconfirmed_total');
            const index = Math.floor(offset / favoriteIdsPageSize);
            const ids = chunks.get(index) ?? await readChunk(index);
            chunks.clear(); // Sequential scans only revisit the current ID page.
            chunks.set(index, ids);
            const start = offset % favoriteIdsPageSize;
            const slice = ids.slice(start, start + expected);
            let cursor = 0;
            const gaps: string[] = [];
            items = slice.map(bvid => {
                if (result.items[cursor]?.bvid === bvid) return result.items[cursor++];
                gaps.push(bvid);
                return { bvid, title: 'Untitled', upperName: 'Unknown', unavailable: true };
            });
            if (cursor !== result.items.length) throw new BiliResponseFormatError('favorite.ids.order');
            if (slice.some(id => seen.has(id))) throw new BiliResponseFormatError('favorite.pagination.duplicate');
            for (const bvid of gaps) {
                hidden.set(bvid, await confirmHidden(bvid));
            }
        }
        for (const { bvid } of items) {
            if (seen.has(bvid)) throw new BiliResponseFormatError('favorite.pagination.duplicate');
            seen.add(bvid);
        }
        return items;
    }

    async function verifyRemoval(capture?: string[][]) {
        if (total === undefined || seen.size !== total) throw new BiliResponseFormatError('favorite.pagination.unconfirmed_total');
        const ordered = [...seen];
        // Include the empty page at exact multiples to detect an appended item.
        for (let offset = 0; offset <= total; offset += favoriteIdsPageSize) {
            const ids = await readChunk(offset / favoriteIdsPageSize);
            if (ids.some((id, i) => id !== ordered[offset + i])) throw new BiliResponseFormatError('favorite.ids.changed');
            capture?.push(ids);
        }
    }
    return { accept, verifyRemoval, listIds, seen, hidden, get total() { return total; } };
}
