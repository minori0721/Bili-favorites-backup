import type { parsePlaybackQueuePage } from '../../../../shared/api/playback-queue.js';

export type QueuePage = ReturnType<typeof parsePlaybackQueuePage>;
export type Item = QueuePage['items'][number];
export type Part = Item['parts'][number];

export function appendUniqueItems<T>(target: T[], incoming: T[], keyOf: (item: T) => string) {
  const seen = new Set(target.map(keyOf));
  return incoming.filter(item => {
    const key = keyOf(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function orderedQueue(pages: Map<number, Item[]>) {
  const seen = new Set<string>();
  return Array.from(pages.entries())
    .sort((left, right) => left[0] - right[0])
    .flatMap((entry) => entry[1])
    .filter((item) => {
      if (!item || seen.has(item.bvid)) return false;
      seen.add(item.bvid);
      return true;
    })
    .sort((left, right) => Number(left.queuePosition || 0) - Number(right.queuePosition || 0));
}
