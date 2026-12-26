import { type Part } from './queue.js';
import type { ArchiveContext } from '../../../../shared/api/archive-context.js';
import type { PlaybackPorts } from './view.js';

type Dependencies = Pick<PlaybackPorts,
  'currentPlaybackItem' | 'playbackState'>;

export function createRoutes(deps: Dependencies) {
  const { currentPlaybackItem, playbackState } = deps;

  function playbackLibraryContextParams() {
    const context: Partial<ArchiveContext> = playbackState.libraryContext || {};
    const params = new URLSearchParams({
      scope:String(context.scope || 'global'),
      q:String(context.query || ''),
      searchScope:String(context.searchScope || 'current'),
      filter:String(context.filter || 'all'),
      sort:String(context.sort || 'context')
    });
    if (context.userId) params.set('userId', String(context.userId));
    if (context.mediaId) params.set('mediaId', String(context.mediaId));
    return params;
  }

  function playbackQueueApiPath(suffix: string) {
    if (playbackState.mode === 'library') {
      const separator = suffix.indexOf('?');
      const pathname = separator >= 0 ? suffix.slice(0, separator) : suffix;
      const suffixParams = new URLSearchParams(separator >= 0 ? suffix.slice(separator + 1) : '');
      const params = playbackLibraryContextParams();
      suffixParams.forEach((value, key) => params.set(key, value));
      const query = params.toString();
      return '/api/archive-library' + pathname + (query ? '?' + query : '');
    }
    return '/api/users/' + encodeURIComponent(playbackState.userId || '') +
      '/favorites/' + playbackState.mediaId + suffix;
  }

  function playbackFileApiPath(part: Part, suffix: string) {
    if (!part) return '';
    return playbackSourceApiPath('/playback/files/' + Number(part.fileId) + suffix);
  }

  function playbackSourceApiPath(suffix: string) {
    const item = currentPlaybackItem();
    const source = item && item.source;
    const userId = source?.userId || playbackState.userId;
    const mediaId = Number(source?.mediaId || playbackState.mediaId || 0);
    if (!userId || !mediaId) return '';
    return '/api/users/' + encodeURIComponent(userId) + '/favorites/' + mediaId + suffix;
  }

  return { playbackQueueApiPath, playbackFileApiPath, playbackSourceApiPath };
}
