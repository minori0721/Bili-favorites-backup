import type { SourceAvailability, VideoArchiveEntry } from '../state.js';
import { isSourceAvailabilityError } from './archive-rules.js';

export function applyAvailability(entry: VideoArchiveEntry,
  value: Pick<SourceAvailability, 'state' | 'reason'> & Partial<Pick<SourceAvailability, 'checkRound' | 'nextCheckAt'>>,
  checkedAt: string) {
  const previous = entry.sourceAvailability;
  const next: SourceAvailability = {
    state: value.state,
    reason: value.reason,
    firstSeenAt: previous?.firstSeenAt || checkedAt,
    lastCheckedAt: checkedAt,
    nextCheckAt: value.nextCheckAt,
    checkRound: Math.max(0, Number(value.checkRound ?? previous?.checkRound ?? 0)),
  };
  const changed = JSON.stringify(previous || null) !== JSON.stringify(next)
    || entry.biliStatus !== (value.state === "confirmed_unavailable" || value.state === "dormant" ? "unavailable" : "unknown");
  entry.sourceAvailability = next;
  const unavailable = value.state === "confirmed_unavailable" || value.state === "dormant";
  entry.biliStatus = unavailable ? "unavailable" : "unknown";
  if (unavailable) {
    entry.lastError = "Video is currently unavailable on Bilibili.";
  } else if (isSourceAvailabilityError(entry.lastError)) {
    entry.lastError = undefined;
  }
  return { changed, unavailable };
}
