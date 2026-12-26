import { isRecord } from '../../../../shared/api/value.js';

export interface Preferences {version: number; volume: number; muted: boolean; rate: number; continuous: boolean; mobilePortraitMode: boolean; progress: Record<string,{time: number; updatedAt:number}>}
const PLAYBACK_STORAGE_KEY='bfb-playback-v1';

export function loadPlaybackPreferences(): Preferences {
  const fallback: Preferences = {
    version: 1,
    volume: 0.8,
    muted: false,
    rate: 1,
    continuous: true,
    mobilePortraitMode: true,
    progress: {}
  };
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PLAYBACK_STORAGE_KEY) || 'null');
    if (!isRecord(parsed) || parsed.version !== 1) return fallback;
    const progress: Preferences['progress'] = {};
    if (isRecord(parsed.progress)) for (const [key, value] of Object.entries(parsed.progress)) {
      if (isRecord(value) && typeof value.time === 'number' && Number.isFinite(value.time) && value.time >= 0 && typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)) {
        progress[key] = {time:value.time, updatedAt:value.updatedAt};
      }
    }
    return {
      version: 1,
      volume: Number.isFinite(Number(parsed.volume)) ? Math.min(1, Math.max(0, Number(parsed.volume))) : fallback.volume,
      muted: Boolean(parsed.muted),
      rate: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(Number(parsed.rate)) ? Number(parsed.rate) : 1,
      continuous: parsed.continuous !== false,
      mobilePortraitMode: parsed.mobilePortraitMode !== false,
      progress
    };
  } catch (_) {
    return fallback;
  }
}

export function savePreferences(prefs: Preferences | null) {
  if (!prefs) return;
  const entries = Object.entries(prefs.progress || {})
    .filter((entry) => entry[1] && Number.isFinite(Number(entry[1].updatedAt)))
    .sort((left, right) => Number(right[1].updatedAt) - Number(left[1].updatedAt))
    .slice(0, 500);
  prefs.progress = Object.fromEntries(entries);
  try {
    localStorage.setItem(PLAYBACK_STORAGE_KEY, JSON.stringify(prefs));
  } catch (error) {
    console.debug('[Playback] preferences could not be persisted', error);
  }
}
