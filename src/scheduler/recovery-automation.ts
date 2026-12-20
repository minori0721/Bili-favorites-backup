import type { JobRepository } from '../repositories/jobs.js';

export const RECOVERY_AUTOMATION_INTERVAL_MS = 5 * 60_000;

interface RecoveryAutomationDependencies {
  jobs: Pick<JobRepository, 'listDueManualRecovery'>;
  now(): number;
  canRun(): boolean;
  generation(): number;
  refreshProjection(): void;
  assess(jobId: string): Promise<unknown>;
  resumeDownload(jobId: string): boolean;
  reportError(error: unknown): void;
}

/** Owns recovery polling and its in-flight batch; shutdown must wait for busy=false. */
export function createRecoveryAutomation(deps: RecoveryAutomationDependencies) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let epoch = 0;
  const deferred = new Map<string, { until: number; updatedAt: number }>();
  async function recoverOne(job: { id: string; kind: string }) {
    try {
      if (job.kind === 'download') deps.resumeDownload(job.id);
      else await deps.assess(job.id);
      return { ok: true } as const;
    } catch (error) {
      if (error instanceof Error && 'code' in error && /^SQLITE_(IOERR|FULL|CORRUPT|NOTADB|READONLY|CANTOPEN|BUSY|LOCKED|NOMEM|PROTOCOL|SCHEMA|MISUSE)/.test(String(error.code))) throw error;
      return { ok: false, error } as const;
    }
  }

  function run() {
    if (pending) return pending;
    if (!deps.canRun()) return Promise.resolve();
    const current = epoch;
    const generation = deps.generation();
    const active = () => current === epoch && generation === deps.generation() && deps.canRun();
    // Publish the promise before invoking collaborators so reentrant calls share the batch.
    pending = Promise.resolve().then(async () => {
      if (!active()) return;
      deps.refreshProjection();
      const now = deps.now();
      // Read past failed rows so a full page of failures cannot starve later work.
      const jobs = deps.jobs.listDueManualRecovery(['upload', 'history_upload', 'download'], now, 25 + deferred.size);
      const due = new Set(jobs.map(job => job.id));
      for (const id of deferred.keys()) if (!due.has(id)) deferred.delete(id);
      // Preserve priority among fresh jobs, then retry the oldest failures first.
      const retryAt = (job: typeof jobs[number]) => {
        const item = deferred.get(job.id);
        return item?.updatedAt === job.updatedAt ? item.until : 0;
      };
      jobs.sort((a, b) => retryAt(a) - retryAt(b));
      let processed = 0;
      for (const job of jobs) {
        if (!active() || processed === 25) break;
        if (retryAt(job) > now) break;
        deferred.delete(job.id);
        processed++;
        const result = await recoverOne(job);
        if (result.ok) continue;
        if (!active()) break;
        deferred.set(job.id, { updatedAt: job.updatedAt, until: deps.now() + 2 * RECOVERY_AUTOMATION_INTERVAL_MS });
        const { error } = result;
        deps.reportError(new Error(`${job.kind} ${job.id}: ${error instanceof Error ? error.message : String(error)}`));
      }
    }).finally(() => { pending = undefined; });
    return pending;
  }
  return {
    run,
    get busy() { return pending !== undefined; },
    start() {
      if (timer || !deps.canRun()) return;
      const current = epoch;
      const invoke = () => {
        if (current === epoch) void run().catch(deps.reportError);
      };
      startup = setTimeout(() => { startup = undefined; invoke(); }, 30_000);
      startup.unref?.();
      timer = setInterval(invoke, RECOVERY_AUTOMATION_INTERVAL_MS);
      timer.unref?.();
    },
    stop() {
      epoch++;
      deferred.clear();
      if (timer) clearInterval(timer);
      if (startup) clearTimeout(startup);
      timer = undefined;
      startup = undefined;
    },
  };
}
