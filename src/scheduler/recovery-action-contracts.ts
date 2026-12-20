import type { RecoveryIssue } from './recovery-contracts.js';

export type RecoveryActionResult =
  | { ok: false; status: number; message: string }
  | { ok: true; issues?: RecoveryIssue[]; processed?: number; skipped?: number; idempotent?: boolean; childJobId?: string; jobId?: string };

export interface RecoveryActionOptions {
  targets?: unknown;
  encodingPriority?: unknown;
  strict?: unknown;
  userId?: unknown;
  quality?: unknown;
}
