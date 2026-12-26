import type { ObservedFavoriteItem, VideoArchiveEntry } from '../state.js';
import { hasUsableFavoriteMeta, isPlaceholderTitle, isPlaceholderUpperName } from './archive-rules.js';

export function mergeFavoriteMetadata(existing: VideoArchiveEntry, item: ObservedFavoriteItem, seenAt: string) {
  if (!isPlaceholderTitle(item.title)) {
    existing.title = item.title || existing.title;
  }
  if (!isPlaceholderUpperName(item.upperName)) {
    existing.upperName = item.upperName || existing.upperName;
  }
  if (Number(item.upperMid || 0) > 0) {
    existing.upperMid = Number(item.upperMid);
  }
  if (item.cover) {
    existing.cover = item.cover;
  }
  if (item.description !== undefined) {
    existing.description = item.description;
  }
  if (hasUsableFavoriteMeta(item)) {
    existing.originalMeta = {
      title: isPlaceholderTitle(item.title) ? existing.originalMeta?.title || existing.title || item.bvid : item.title,
      upperName: isPlaceholderUpperName(item.upperName) ? existing.originalMeta?.upperName || existing.upperName || "Unknown" : item.upperName,
      cover: item.cover || existing.originalMeta?.cover || existing.cover,
      coverLocalPath: existing.originalMeta?.coverLocalPath,
      description: item.description ?? existing.originalMeta?.description ?? existing.description,
      capturedAt: seenAt,
    };
  }
}
