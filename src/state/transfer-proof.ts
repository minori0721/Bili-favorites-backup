import type { FavoriteRelation, RemoteFileRecord, VideoArchiveEntry } from '../state.js';

// Only the caller can promote the aggregate status after checking all owners.
export function applyTransferProof(entry: FavoriteRelation | VideoArchiveEntry,
  remotePath: string, remoteFiles: RemoteFileRecord[], at: string) {
  entry.remotePath = remotePath;
  entry.remoteFiles = remoteFiles;
  entry.uploadedAt = at;
  entry.lastRemoteCheckAt = at;
  entry.nextRemoteCheckAt = undefined;
  entry.remoteMissingCount = 0;
}
