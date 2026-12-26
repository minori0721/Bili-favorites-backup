/** A proof can satisfy exactly one path of the current generation. */
export function matchesTransferProof(files: readonly {finalPath: string; expectedSize: number}[],
  proof: readonly {path: string; size?: number}[]) {
  if (!files.length || files.length !== proof.length) return false;
  const sizes = new Map(proof.map(item => [item.path, item.size]));
  if (sizes.size !== files.length) return false;
  for (const file of files) {
    if (!file.finalPath || !Number.isSafeInteger(file.expectedSize) || file.expectedSize <= 0
        || sizes.get(file.finalPath) !== file.expectedSize) return false;
    sizes.delete(file.finalPath);
  }
  return true;
}
