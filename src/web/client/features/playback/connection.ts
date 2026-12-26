import type { Part } from './queue.js';

export function createPlaybackAttemptId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

export function playbackStreamUrl(part: Part, forceProxy: boolean, attemptId: string, refreshDirect = false) {
  const params = new URLSearchParams();
  if (forceProxy) params.set('delivery', 'proxy');
  if (attemptId) params.set('attempt', attemptId);
  if (refreshDirect) params.set('refresh', '1');
  const query = params.toString();
  return part.streamUrl + (query ? (part.streamUrl.includes('?') ? '&' : '?') + query : '');
}
