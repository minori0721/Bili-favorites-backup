import type { AppConfig } from '../../config.js';
import { TaskQueue, type Task } from '../../queue.js';
import { DownloadTask, QualityUpgradeDownloadTask } from '../../tasks.js';
import { createArchiveTaskAdmission } from '../archive-task-admission.js';
import { TASK_LEASE_MS } from '../task-lease.js';

export type QueueFactory = (stage: 'download' | 'upload' | 'verification', concurrency: number, maxSize: number) => TaskQueue;

export function queueHighWater(concurrency = 1, batchSize = 25) {
  return Math.max(Math.max(1, concurrency) * 2, Math.max(5, batchSize));
}

export function transferConcurrency(config: AppConfig) {
  return {
    download: config.concurrentDownloads || 1,
    upload: config.concurrentUploads || 2,
    verification: Math.max(1, Math.min(10, config.remoteVerifyConcurrency || 3)),
  };
}

interface Admission {
  createQueue?: QueueFactory;
  archive: Parameters<typeof createArchiveTaskAdmission>[0];
  markRunning(id: string, owner: string, duration: number): boolean;
  fail(error: unknown): void;
  download(task: DownloadTask | QualityUpgradeDownloadTask): boolean;
  remoteAllowed(task: Task): boolean;
  uploadKey(task: Task): string;
  allowStart(key: string): boolean;
}

export function createTransferQueues(config: AppConfig, deps: Admission) {
  const concurrency = transferConcurrency(config);
  const admit = createArchiveTaskAdmission(deps.archive);
  const make: QueueFactory = deps.createQueue ?? ((_, n, size) => new TaskQueue(n, size));
  function create(stage: keyof typeof concurrency) {
    const count = concurrency[stage];
    const queue = make(stage, count, queueHighWater(count, config.queuePrefetchLimit));
    queue.setBeforeRun(task => {
      if (task.persistentJobId && !deps.markRunning(task.persistentJobId, deps.archive.leaseOwner, TASK_LEASE_MS)) return false;
      return stage === 'verification' || admit(task);
    });
    queue.setFailureHandler(deps.fail);
    queue.setStartGate(task => {
      if (stage === 'download') return (task instanceof DownloadTask || task instanceof QualityUpgradeDownloadTask)
        && deps.download(task);
      if (!deps.remoteAllowed(task)) return false;
      return deps.allowStart(stage === 'verification' ? `verify:${task.bvid || task.id}` : deps.uploadKey(task));
    });
    return queue;
  }
  return {download: create('download'), upload: create('upload'), verification: create('verification')};
}
