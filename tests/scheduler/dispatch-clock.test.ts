import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatchClock } from '../../src/scheduler/core/dispatch-clock.js';
import { createRuntimeTimers } from '../../src/scheduler/runtime-timers.js';

test('superseded wake, draining and late timer callbacks respect ownership', () => {
  const events: string[] = [];
  const callbacks: Array<() => void> = [];
  const timers = createRuntimeTimers(callback => { callbacks.push(callback); return () => {}; });
  let accepting = true;
  let healthy = true;
  const clock = createDispatchClock({
    timers, now: () => 10, nextDue: () => 100, canProduce: () => accepting, canRenew: () => healthy,
    refresh: () => events.push('refresh'), renew: () => events.push('renew'), dispatch: () => events.push('dispatch'),
  });
  clock.start();
  clock.start();
  clock.wake();
  clock.wake();
  assert.equal(callbacks.length, 4);
  callbacks.forEach(fn => fn());
  assert.deepEqual(events, ['refresh','renew','dispatch']);
  accepting = false;
  timers.stopProducers();
  clock.heartbeat();
  callbacks.forEach(fn => fn());
  assert.equal(events.join(','), 'refresh,renew,dispatch,renew');
  healthy = false;
  callbacks.forEach(fn => fn());
  timers.dispose();
  callbacks.forEach(fn => fn());
  assert.equal(events.length, 4);
});
