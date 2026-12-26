import type { PersistentJobRecord } from '../../database.js';

// Heartbeat timestamps may advance while I/O is in flight. Ownership and inputs may not.
export function sameJobSnapshot(current: PersistentJobRecord, expected: PersistentJobRecord) {
  return current.id === expected.id && current.kind === expected.kind && current.bvid === expected.bvid
    && current.userId === expected.userId && current.mediaId === expected.mediaId
    && current.status === expected.status && current.attempts === expected.attempts
    && current.leaseOwner === expected.leaseOwner && JSON.stringify(current.payload) === JSON.stringify(expected.payload);
}
