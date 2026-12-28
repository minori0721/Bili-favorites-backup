import fs from 'node:fs';
import path from 'node:path';
import { syncDirectory } from './durability.js';

export const RECOVERY_PROTECTION_FILE = '.bfb-recovery-protected';

const markerText = 'Automatic cleanup blocked: unresolved recovery evidence\n';

export function isProgramRecoveryMarker(file: string, stat: fs.BigIntStats) {
  return stat.isFile() && stat.nlink === 1n && stat.size === BigInt(Buffer.byteLength(markerText))
    && fs.readFileSync(file, 'utf8') === markerText;
}

function openMarker(marker: string) {
  try { return {fd: fs.openSync(marker, 'wx', 0o600), created: true}; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      return {fd: fs.openSync(marker, 'r+'), created: false};
    }
    throw error;
  }
}

/** A durable hold, distinct from upload/cleanup proof. Explicit user deletion is unaffected. */
export function protectRecoveryDirectory(directory: string) {
  if (!directory) return;
  let stat: fs.Stats;
  try { stat = fs.lstatSync(directory); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Recovery directory is not a regular directory');
  const marker = path.join(directory, RECOVERY_PROTECTION_FILE);
  const {fd, created} = openMarker(marker);
  try {
    if (created) fs.writeFileSync(fd, markerText);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDirectory(directory);
}

export function isRecoveryProtected(directory: string) {
  try { fs.lstatSync(path.join(directory, RECOVERY_PROTECTION_FILE)); return true; }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false; throw error; }
}

// An old program hold can be released by a verified plan. A new or
// rewritten hold belongs to another recovery and invalidates that plan.
export function recoveryHoldGuard(directory: string) {
  const marker = path.join(directory, RECOVERY_PROTECTION_FILE);
  const inspect = () => fs.lstatSync(marker, {bigint:true, throwIfNoEntry:false});
  const before = inspect();
  const valid = !before || isProgramRecoveryMarker(marker,before);
  return () => {
    if (!valid) return false;
    const now = inspect();
    return before ? !!now && now.dev===before.dev && now.ino===before.ino
      && now.ctimeNs===before.ctimeNs && now.mtimeNs===before.mtimeNs && now.size===before.size : !now;
  };
}
