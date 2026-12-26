export function createSessionTimers() {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const frames = new Set<number>();
  function later(callback: () => void, delay: number) {
    const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
    timers.add(timer);
  }
  function frame(callback: () => void) {
    const id = requestAnimationFrame(() => { frames.delete(id); callback(); });
    frames.add(id);
  }
  function cancelScheduled() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const id of frames) cancelAnimationFrame(id);
    frames.clear();
  }
  return { later, frame, cancelScheduled };
}
