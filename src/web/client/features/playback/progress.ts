import type ArtplayerInstance from 'artplayer';
import type { Preferences } from './preferences.js';

export function captureProgress(art: ArtplayerInstance, fingerprint: string, prefs: Preferences) {
  const currentTime = Number(art.currentTime || 0);
  const duration = Number(art.duration || 0);
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0) return false;
  if (currentTime < 10 || duration - currentTime < 15) {
    delete prefs.progress[fingerprint];
  } else {
    prefs.progress[fingerprint] = { time: currentTime, updatedAt: Date.now() };
  }
  prefs.volume = Number(art.volume || 0);
  prefs.muted = Boolean(art.muted);
  prefs.rate = Number(art.playbackRate || 1);
  return true;
}
