import type { createRuntimeTimers } from '../runtime-timers.js';
import { TASK_HEARTBEAT_MS } from '../task-lease.js';

interface DispatchClock {
  timers: ReturnType<typeof createRuntimeTimers>;
  now(): number;
  nextDue(): number | undefined;
  dispatch(): void;
  renew(): void;
  refresh(): void;
  canProduce(): boolean;
  canRenew(): boolean;
}

// Draining queues still need their leases, but no new dispatch or background scans.
export function createDispatchClock(deps: DispatchClock) {
  const { timers } = deps;
  function heartbeat() {
    if (!deps.canRenew() || timers.has('heartbeat')) return;
    timers.start('heartbeat', () => {
      if (deps.canRenew()) deps.renew();
    }, TASK_HEARTBEAT_MS, true);
  }
  function start() {
    if (!timers.has('projection')) timers.start('projection', () => {
      if (deps.canProduce()) deps.refresh();
    }, 10_000, true);
    heartbeat();
  }
  function wake() {
    timers.cancel('dispatch');
    const deadline = deps.nextDue();
    if (deadline === undefined) return;
    timers.start('dispatch', () => {
      if (deps.canProduce()) deps.dispatch();
    }, Math.max(1_000, deadline - deps.now()));
  }
  return { start, heartbeat, wake };
}
