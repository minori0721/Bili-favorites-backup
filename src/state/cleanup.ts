import type { LocalCleanupPlan } from '../state.js';

export function matchesCleanupSnapshot(dir: string, expected: readonly LocalCleanupPlan[],
  current: readonly LocalCleanupPlan[], session?: {id: string; localDir: string}) {
  if (!expected.length || current.length !== expected.length || expected.some(plan => plan.localDir !== dir)) return false;
  if (session?.localDir === dir && !expected.some(plan => plan.manifestSessionId === session.id)) return false;
  const snapshot = (plans: readonly LocalCleanupPlan[]) => plans.map(plan => JSON.stringify(plan)).sort();
  const actual = snapshot(current);
  return snapshot(expected).every((plan, i) => plan === actual[i]);
}
