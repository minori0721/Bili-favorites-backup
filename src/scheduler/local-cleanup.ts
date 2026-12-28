import {remoteStorageIdentity} from '../remote-storage.js';
import {cacheBlocker,interruptedReviews,reviewReceipt} from '../repositories/cache-review.js';
import {recoveryHoldGuard} from '../recovery-file-protection.js';
import {onlyCacheControls,reviewCache} from './cache-review.js';
import {scheduleSystemTimer} from './runtime-timers.js';
import type { createLocalCleanupStorage } from './local-cleanup-storage.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { StateManager, LocalCleanupPlan, RemoteFileRecord } from '../state.js';
import type { JobRepository } from '../repositories/jobs.js';
import type { TransferSessionRepository } from '../repositories/transfer-sessions.js';
import type { inspectRemoteFileSize } from '../uploader.js';
import { DOWNLOAD_SESSION_FILE, cleanupUploadedSessionFiles, readDownloadSession, type DownloadCleanupAuthorization, type DownloadCleanupOptions } from '../download-session.js';
import { logManager } from '../logger.js';
import { safeErrorSummary } from '../diagnostics.js';
import { computeLocalCleanupRetryDelayMs } from './retry-policy.js';
import { isRecord } from '../shared/api/value.js';
import type { ScheduleTimer } from '../ports/timer.js';
import { cleanupRecoveryReplacement } from './recovery-replacement-cleanup.js';
import { inspectLocalCleanupDirectory, sameCleanupRoot, type CleanupRootIdentity } from './local-cleanup-directory.js';

function readCleanupManifest(localDir: string) {
    const session = readDownloadSession(localDir);
    if (session.kind === 'invalid') {
        console.warn(`[Cleanup] corrupt download manifest retained dir=${localDir} reason=${session.reason}${session.field ? ` field=${session.field}` : ''}`);
        return null;
    }
    return session.kind === 'valid' ? session.manifest : null;
}

interface LocalCleanupDependencies {
    schedule?: ScheduleTimer;
    reviewState?: StateManager;
    reviewIdle?(): boolean;
    reviewStorage?: Parameters<typeof reviewCache>[0]['storage'];
    canRun(): boolean;
    generation(): number;
    now(): number;
    config: {
        get(): AppConfig;
    };
    state: Pick<StateManager, 'getLocalCleanupPlans' | 'listVerifiedLocalCleanupPage' | 'listRelationsForBvid' | 'getVideoMeta' | 'reconcileLocalCleanupPlans' | 'markLocalUploadGroupComplete' | 'finishLocalCleanupDirectory'>;
    storage: ReturnType<typeof createLocalCleanupStorage>;
    jobs: Pick<JobRepository, 'hasActiveJobsForBvid'>;
    transfers: Pick<TransferSessionRepository, 'get' | 'hasActiveForBvid'>;
    tempRoot: string;
    inspectRemote: typeof inspectRemoteFileSize;
    safeCandidate(path: string): boolean;
    refreshCapacity(force: boolean): void;
    cleanupFiles?: typeof cleanupUploadedSessionFiles;
    inspectDirectory?: typeof inspectLocalCleanupDirectory;
}
/** Owns cleanup work, retry scheduling and authorization checks. Stores are rebound by the maintenance barrier. */
export function createLocalCleanup(deps: LocalCleanupDependencies) {
    let reviewTimer: (()=>void)|undefined;
    const reviews=new Map<string,Awaited<ReturnType<typeof reviewCache>>|'pending'>();
    let reviewQueue:string[]=[];
    let reviewing=false;
    function summary(){
        const counts={upload:0,pending:0,protected:0,changed:0,remote:0,error:0};
        for(const value of reviews.values()){
            if(value==='busy'||value==='cleaned') continue;
            counts[value]++;
        }
        return counts;
    }
    function queueReview(bvid:string){
        if(!reviewQueue.includes(bvid))reviewQueue.push(bvid);
        reviews.set(bvid,'pending');
        if(!reviewing)return;
        reviewTimer?.();
        reviewTimer=undefined;
        scheduleReview(3000);
    }
    function scheduleReview(delay:number){
        const state=deps.reviewState;
        if(!state||reviewTimer)return;
        const generation=deps.generation();
        const cancel=(deps.schedule||scheduleSystemTimer)(()=>{
            if(reviewTimer!==cancel||generation!==deps.generation())return;
            reviewTimer=undefined;
            if(!deps.canRun()||reviewing||deps.reviewIdle?.()===false){scheduleReview(15000);return;}
            if(!reviewQueue.length){
                try{
                    const names=fs.readdirSync(deps.tempRoot,{withFileTypes:true})
                      .filter(e=>e.isDirectory()&&/^BV[A-Za-z0-9]{10}$/.test(e.name)).map(e=>e.name);
                    const present=new Set([...names,...interruptedReviews(state)]);
                    for(const name of reviews.keys())if(!present.has(name))reviews.delete(name);
                    reviewQueue=[...present];
                    for(const name of names)if(!reviews.has(name))reviews.set(name,'pending');
                }catch(error){
                    console.warn('[LocalCleanup] cache inspection deferred',safeErrorSummary(error));
                    scheduleReview(60000);return;
                }
            }
            const bv=reviewQueue.shift();
            if(bv)requestSingleCleanup(bv,path.join(deps.tempRoot,bv));
            scheduleReview(reviewQueue.length?3000:30*60000);
        },delay,false);
        reviewTimer=cancel;
    }
    async function review(bvid:string,dir:string,plans:LocalCleanupPlan[],generation:number){
        if(!deps.reviewState||!/^BV[A-Za-z0-9]{10}$/.test(bvid)||dir!==path.join(deps.tempRoot,bvid))return;
        if(!fs.existsSync(dir)&&!reviewReceipt(deps.reviewState,bvid).read()){reviews.delete(bvid);return;}
        if(reviewing||deps.reviewIdle?.()===false){
            queueReview(bvid);
            if(!reviewing){
                reviewTimer?.();
                reviewTimer=undefined;
                scheduleReview(15000);
            }
            return;
        }
        reviewing=true;
        const current=()=>deps.canRun()&&generation===deps.generation()&&deps.reviewIdle?.()!==false;
        const plansCurrent=()=>plans.every(plan=>cleanupGenerationIsCurrent(plan,bvid));
        const previous=reviews.get(bvid);
        reviews.set(bvid,'pending');
        try{
            const outcome=await reviewCache({state:deps.reviewState,root:deps.tempRoot,config:()=>deps.config.get(),
                current:()=>current()&&plansCurrent(),storage:deps.reviewStorage,
                inspectPlan:async file=>await inspectCleanupRemoteFile(deps.config.get(),file)==='verified',
                released:()=>deps.refreshCapacity(true)},bvid,plans);
            if(!current()){
                if(deps.canRun()&&generation===deps.generation())queueReview(bvid);
                return;
            }
            if(outcome==='cleaned'){reviews.delete(bvid);deps.refreshCapacity(true);return;}
            if(!plansCurrent()){reviews.set(bvid,'protected');return;}
            reviews.set(bvid,outcome);
            if(previous!==outcome&&outcome!=='upload'&&outcome!=='busy'){
                logManager.push({timestamp:new Date(deps.now()).toISOString(),type:'system',level:'warn',bvid,
                  summary:bvid+' 本地缓存已保留，'+({remote:'网盘文件或完整指纹暂不可用',changed:'文件内容或属性变化',protected:'存在保护标记或归档证明不完整',error:'本地检查异常'})[outcome],
                  raw:'[LocalCleanup] review '+outcome,simpleVisible:true,debugVisible:true});
            }
        }catch(error){
            if(current()){
                reviews.set(bvid,'error');
                console.warn('[LocalCleanup] cache review failed',bvid,safeErrorSummary(error));
                deps.refreshCapacity(true);
            }
        }finally{reviewing=false;}
    }
    let localCleanupRetryTimer: (() => void) | null = null;
    let localCleanupSweepPromise: Promise<void> | null = null;
    const localCleanupInFlight = new Map<string, Promise<void>>();
    const localCleanupRetries = new Map<string, {
        attempts: number;
        nextAt: number;
        localDir: string;
        bvid: string;
    }>();
    function scheduleLocalCleanupRetryTimer() {
        if (localCleanupRetryTimer) {
            localCleanupRetryTimer();
            localCleanupRetryTimer = null;
        }
        if (!deps.canRun() || localCleanupRetries.size === 0)
            return;
        const next = [...localCleanupRetries.values()]
            .map((item) => item.nextAt)
            .reduce((minimum, value) => Math.min(minimum, value), Number.POSITIVE_INFINITY);
        if (!Number.isFinite(next))
            return;
        const schedule = deps.schedule || ((callback: () => void, delayMs: number, _recurring: boolean) => {
            const timer = setTimeout(callback, delayMs);
            timer.unref?.();
            return () => clearTimeout(timer);
        });
        localCleanupRetryTimer = schedule(() => {
            localCleanupRetryTimer = null;
            const now = deps.now();
            for (const item of localCleanupRetries.values()) {
                if (item.nextAt <= now)
                    requestSingleCleanup(item.bvid, item.localDir);
            }
            scheduleLocalCleanupRetryTimer();
        }, Math.max(1000, next - deps.now()), false);
    }
    function scheduleLocalCleanupRetry(bvid: string, localDir: string, error: unknown) {
        const key = cleanupKey(bvid, localDir);
        const previous = localCleanupRetries.get(key);
        const attempts = (previous?.attempts || 0) + 1;
        localCleanupRetries.set(key, {
            bvid,
            attempts,
            nextAt: deps.now() + computeLocalCleanupRetryDelayMs(attempts - 1),
            localDir,
        });
        scheduleLocalCleanupRetryTimer();
        logManager.push({
            timestamp: new Date(deps.now()).toISOString(),
            type: "system",
            level: "warn",
            summary: `已验证归档暂未完成本地清理，将在稍后自动重试 ${bvid}`,
            raw: `[DownloadRecovery] local cleanup will retry; attempt=${attempts}; reason=${safeErrorSummary(error)}`,
            bvid,
            simpleVisible: true,
            debugVisible: true,
        });
    }
    function startLocalCleanupSweep() {
        if (localCleanupSweepPromise || !deps.canRun())
            return;
        scheduleReview(15000);
        localCleanupSweepPromise = (async () => {
            let cursor: import("../database.js").VerifiedLocalCleanupCursor | null = null;
            while (deps.canRun()) {
                const page = deps.state.listVerifiedLocalCleanupPage(cursor, 25);
                if (page.items.length === 0)
                    break;
                for (const video of page.items) {
                    if (!deps.canRun())
                        break;
                    const directories = new Set(deps.state.getLocalCleanupPlans(video.bvid).map((plan) => plan.localDir));
                    for (const localDir of directories) {
                        const work = requestLocalCleanup(video.bvid, localDir);
                        if (work)
                            await work;
                    }
                }
                if (!page.nextCursor)
                    break;
                cursor = page.nextCursor;
            }
        })().catch((error) => {
            console.warn(`[Scheduler] Verified local cleanup sweep stopped: ${safeErrorSummary(error)}`);
        }).finally(() => {
            localCleanupSweepPromise = null;
        });
    }
    function localCleanupRetryableError() {
        return Object.assign(new Error("Remote archive proof is not ready for local cleanup"), { localCleanupRetryable: true });
    }
    async function inspectCleanupRemoteFile(config: AppConfig, file: RemoteFileRecord) {
        if (!file.path || !Number.isFinite(Number(file.size)))
            return "structural" as const;
        try {
            const result = await deps.inspectRemote(config, file.path, Number(file.size));
            return result.status === "verified" ? "verified" as const : "remote_retry" as const;
        }
        catch {
            return "remote_retry" as const;
        }
    }
    function cleanupGenerationIsCurrent(plan: LocalCleanupPlan, bvid: string) {
        if (plan.verifiedCandidateId) {
            const session = plan.transferSessionId ? deps.transfers.get(plan.transferSessionId) : null;
            if (plan.transferSessionId && (!session || session.generation !== plan.transferGeneration
                || !['completed', 'superseded'].includes(session.phase))) return false;
            return deps.state.listRelationsForBvid(bvid).some(relation => relation.remoteConflictCandidates?.some(candidate =>
                candidate.id === plan.verifiedCandidateId && Boolean(candidate.resolution)
                && (plan.replacementFiles || plan.files.flatMap(file => file.remotePaths.map(remote => ({ path: remote, size: file.expectedSize }))))
                  .every(file => candidate.files.some(proof => proof.path === file.path && proof.size === file.size))));
        }
        if (!plan.transferSessionId)
            return plan.reason === "quality_upgrade";
        const session = deps.transfers.get(plan.transferSessionId);
        return Boolean(session && session.generation === plan.transferGeneration && session.phase === "completed");
    }
    function inspectDirectory(localDir: string) {
        try {
            return (deps.inspectDirectory || inspectLocalCleanupDirectory)(deps.tempRoot, localDir);
        } catch (error) {
            throw Object.assign(new Error(`Local cleanup inspection failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
        }
    }
    function finishMissingDirectory(bvid: string, localDir: string, plans: LocalCleanupPlan[], root: CleanupRootIdentity, generation: number) {
        if (!deps.canRun() || generation !== deps.generation()
            || deps.jobs.hasActiveJobsForBvid(bvid) || deps.transfers.hasActiveForBvid(bvid)
            || !plans.every(plan => cleanupGenerationIsCurrent(plan, bvid))) return false;
        const confirmation = inspectDirectory(localDir);
        if (confirmation.kind === 'unsafe') return false;
        if (!sameCleanupRoot(root, confirmation.root)) throw Object.assign(new Error('Local cleanup root changed before commit'), { localCleanupRetryable: true });
        if (confirmation.kind !== 'missing' || !deps.canRun() || generation !== deps.generation()
            || deps.jobs.hasActiveJobsForBvid(bvid) || deps.transfers.hasActiveForBvid(bvid)
            || !plans.every(plan => cleanupGenerationIsCurrent(plan, bvid))) return false;
        let finished: boolean;
        try {
            finished = deps.state.finishLocalCleanupDirectory(bvid, localDir, plans);
        } catch (error) {
            throw Object.assign(new Error(`Local cleanup finalization failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
        }
        if (finished) {
            reviews.delete(bvid);
            deps.refreshCapacity(true);
        }
        return finished;
    }
    function planGuard(bvid:string,dir:string,plans:LocalCleanupPlan[],generation:number) {
        const unchanged = recoveryHoldGuard(dir);
        const storage = remoteStorageIdentity(deps.config.get());
        return () => deps.canRun() && generation===deps.generation() && unchanged() && storage===remoteStorageIdentity(deps.config.get())
            && plans.every(plan=>cleanupGenerationIsCurrent(plan,bvid))
            && !deps.jobs.hasActiveJobsForBvid(bvid) && !deps.transfers.hasActiveForBvid(bvid)
            && !(deps.reviewState && cacheBlocker(deps.reviewState,bvid,dir));
    }
    async function performVerifiedLocalCleanup(bvid: string, localDir: string) {
        const generation = deps.generation();
        if (!deps.canRun() || !localDir)
            return;
        const cleanupPlans = deps.state.getLocalCleanupPlans(bvid, localDir);
        if (cleanupPlans.length === 0 || (deps.reviewState && localDir===path.join(deps.tempRoot,bvid)
            && reviewReceipt(deps.reviewState,bvid).read())) return review(bvid,localDir,cleanupPlans,generation);
        if (deps.reviewState) {
            const blocked=cacheBlocker(deps.reviewState,bvid,localDir);
            if (blocked) { reviews.set(bvid,blocked); return; }
        }
        if (deps.jobs.hasActiveJobsForBvid(bvid) || deps.transfers.hasActiveForBvid(bvid)) throw localCleanupRetryableError();
        const directory = inspectDirectory(localDir);
        if (directory.kind === 'unsafe') return;
        if (directory.kind === 'missing') {
            finishMissingDirectory(bvid, localDir, cleanupPlans, directory.root, generation);
            return;
        }
        const canDelete=planGuard(bvid,localDir,cleanupPlans,generation);
        if (!canDelete()) { reviews.set(bvid,'protected'); return; }
        // Legacy fast cleanup could lose power between unlinking the manifest
        // and rmdir. An empty directory needs no remote read or media deletion.
        if (!fs.existsSync(path.join(localDir,DOWNLOAD_SESSION_FILE)) && fs.readdirSync(localDir).length===0 && canDelete()) {
            fs.rmdirSync(localDir);
            finishMissingDirectory(bvid,localDir,cleanupPlans,directory.root,generation);
            return;
        }
        const replacementPlans = cleanupPlans.filter(plan => plan.reason === 'recovery_replaced');
        if (replacementPlans.length) {
            const proofFiles = () => [...(deps.storage.video(bvid)?.remoteFiles || []),
                ...deps.state.listRelationsForBvid(bvid).flatMap(relation => [...(relation.remoteFiles || []),
                    ...(relation.remoteConflictCandidates || []).filter(candidate => candidate.resolution).flatMap(candidate => candidate.files)])];
            for (const plan of replacementPlans) {
                try {
                    await cleanupRecoveryReplacement(plan, {
                        tempRoot: deps.tempRoot,
                        current: canDelete,
                        proof: file => proofFiles().some(proof => proof.path === file.path && proof.size === file.size
                            && proof.filenameMetadata?.cid === file.filenameMetadata?.cid && proof.verificationStatus === 'verified'),
                        inspect: file => inspectCleanupRemoteFile(deps.config.get(), file).then(result => result === 'verified'),
                    });
                    if (!deps.canRun() || generation !== deps.generation()) return;
                } catch (error) {
                    throw Object.assign(new Error(`Recovery cleanup failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
                }
            }
            if (!deps.canRun() || generation !== deps.generation()) return;
            const after = inspectDirectory(localDir);
            if (after.kind === 'unsafe') return;
            if (!sameCleanupRoot(directory.root, after.root)) throw Object.assign(new Error('Local cleanup root changed before reconciliation'), { localCleanupRetryable: true });
            if (after.kind === 'missing') {
                finishMissingDirectory(bvid, localDir, cleanupPlans, directory.root, generation);
                return;
            }
            const remainingPaths = [...new Set(cleanupPlans.flatMap(plan => plan.files.map(file => file.relativePath)))].filter(relative => {
                try { fs.lstatSync(path.join(localDir, relative)); return true; }
                catch (error) {
                    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
                    throw Object.assign(new Error(`Recovery cleanup reconciliation failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
                }
            });
            deps.state.reconcileLocalCleanupPlans(bvid, localDir, remainingPaths, false);
            deps.refreshCapacity(true);
            return;
        }
        if (path.basename(path.resolve(localDir)) !== bvid) {
            return performPlannedLocalCleanup(bvid, localDir, cleanupPlans, canDelete);
        }
        const video = deps.storage.video(bvid);
        if (!video)
            return;
        video.localDir = localDir;
        if (!["verified", "partial_verified"].includes(video.backupStatus || ""))
            return;
        const relations = deps.state.listRelationsForBvid(bvid);
        if (relations.length === 0 || relations.some((relation) => !["verified", "partial_verified"].includes(relation.backupStatus || "")))
            return;
        const manifest = readCleanupManifest(localDir);
        if (!manifest || manifest.bvid !== bvid || !["complete", "partial"].includes(manifest.status))
            return;
        if (deps.reviewState && /^BV[A-Za-z0-9]{10}$/.test(bvid) && localDir===path.join(deps.tempRoot,bvid)
            && manifest.status==='complete' && manifest.kind==='backup' && !manifest.history.length
            && manifest.outputs.length>1 && video.backupStatus==='verified'
            && cleanupPlans.every(plan=>plan.reason==='upload_verified' && !plan.verifiedCandidateId
                && plan.files.length===manifest.outputs.length)) {
            return review(bvid,localDir,cleanupPlans,generation);
        }
        const normalizeRelative = (value: string) => value.replace(/\\/g, "/");
        const localFileIsValid = async (relativePath: string, expectedSize: number) => {
            const normalized = normalizeRelative(relativePath);
            const localFile = path.resolve(localDir, normalized);
            const localRoot = path.resolve(localDir);
            if (localFile === localRoot || !localFile.startsWith(`${localRoot}${path.sep}`))
                return false;
            try {
                const stat = await fs.promises.lstat(localFile);
                if (!stat.isFile()) return false;
                if (stat.size === 0 && expectedSize > 0) return 'empty' as const;
                return stat.size === expectedSize ? stat : false;
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing" as const;
                throw Object.assign(new Error(`Local file inspection failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
            }
        };
        const proofByRelativePath = new Map<string, RemoteFileRecord[]>();
        const addProof = (file: RemoteFileRecord) => {
            if (["awaiting_verification", "failed"].includes(file.verificationStatus || ""))
                return;
            const relative = file.localRelativePath ? normalizeRelative(file.localRelativePath) : "";
            if (!relative || !Number.isFinite(Number(file.size)) || !file.path)
                return;
            const list = proofByRelativePath.get(relative) || [];
            if (!list.some((candidate) => candidate.path === file.path && candidate.size === file.size))
                list.push(file);
            proofByRelativePath.set(relative, list);
        };
        for (const file of video.remoteFiles || [])
            addProof(file);
        for (const relation of relations) {
            for (const file of relation.remoteFiles || [])
                addProof(file);
            for (const candidate of relation.remoteConflictCandidates || []) {
                if (candidate.resolution) for (const file of candidate.files) addProof(file);
            }
        }
        const manifestFiles = [...manifest.outputs, ...(manifest.history || [])];
        const authorizedFiles: DownloadCleanupAuthorization[] = [];
        for (const plan of cleanupPlans) {
            if (plan.manifestSessionId !== manifest.sessionId || !cleanupGenerationIsCurrent(plan, bvid))
                return;
            for (const planned of plan.files) {
                const relativePath = normalizeRelative(planned.relativePath);
                const output = manifestFiles.find((file) => normalizeRelative(file.relativePath) === relativePath);
                if (!output)
                    continue;
                if (Number(output.size) !== Number(planned.expectedSize))
                    return;
                const localIdentity = await localFileIsValid(relativePath, Number(planned.expectedSize));
                const noMedia = localIdentity === 'empty' ||
                    (localIdentity === 'missing' && !authorizedFiles.length && onlyCacheControls(localDir));
                if (noMedia && deps.reviewState && localDir === path.join(deps.tempRoot,bvid)
                    && manifest.status === 'complete' && !manifest.history?.length
                    && cleanupPlans.every(p => p.reason === 'upload_verified')) {
                    return review(bvid,localDir,cleanupPlans,generation);
                }
                if (!localIdentity || localIdentity === 'empty') {
                    reviews.set(bvid,'changed');
                    return;
                }
                if (deps.reviewState && localIdentity !== 'missing'
                    && (localIdentity.ctimeMs !== planned.expectedIdentity.ctimeMs
                      || localIdentity.mtimeMs !== planned.expectedIdentity.mtimeMs
                      || localIdentity.ino !== planned.expectedIdentity.ino || localIdentity.dev !== planned.expectedIdentity.dev)) {
                    return review(bvid,localDir,cleanupPlans,generation);
                }
                const proofs = (proofByRelativePath.get(relativePath) || [])
                    .filter((file) => Number(file.size) === Number(planned.expectedSize) && planned.remotePaths.includes(file.path));
                if (proofs.length === 0)
                    return;
                let verified = false;
                for (const proof of proofs) {
                    if (await inspectCleanupRemoteFile(deps.config.get(), proof) === "verified") {
                        verified = true;
                        break;
                    }
                }
                if (!verified)
                    throw localCleanupRetryableError();
                authorizedFiles.push({
                    relativePath,
                    expectedSize: Number(planned.expectedSize),
                    manifestSessionId: manifest.sessionId,
                    expectedIdentity: planned.expectedIdentity,
                });
            }
        }
        const authorizedPaths = new Set(authorizedFiles.map((file) => normalizeRelative(file.relativePath)));
        if (authorizedPaths.size === 0 && manifestFiles.length > 0)
            return;
        if (!deps.canRun() || generation !== deps.generation())
            return;
        const cleanupOptions: DownloadCleanupOptions = {
            allowProtected: true,
            authorizedFiles,
            canDelete,
            preserveManifest: manifestFiles.some((file) => !authorizedPaths.has(normalizeRelative(file.relativePath))),
        };
        await cleanupSharedUploadDir(localDir, new Set([bvid]), cleanupOptions);
    }
    async function performPlannedLocalCleanup(bvid: string, localDir: string, cleanupPlans:LocalCleanupPlan[], canDelete:()=>boolean) {
        const generation = deps.generation();
        if (!deps.canRun() || !localDir || cleanupPlans.length === 0)
            return;
        if (deps.jobs.hasActiveJobsForBvid(bvid) || deps.transfers.hasActiveForBvid(bvid))
            return;
        if (!deps.safeCandidate(localDir))
            return;
        const manifest = readCleanupManifest(localDir);
        if (!manifest || manifest.bvid !== bvid || !["complete", "partial"].includes(manifest.status))
            return;
        const manifestFiles = [...manifest.outputs, ...(manifest.history || [])];
        const proofByRelativePath = new Map<string, RemoteFileRecord[]>();
        const addProof = (file: RemoteFileRecord) => {
            const relativePath = String(file.localRelativePath || "").replace(/\\/g, "/");
            if (!relativePath || !file.path || !Number.isFinite(Number(file.size)) || ["awaiting_verification", "failed"].includes(file.verificationStatus || ""))
                return;
            const list = proofByRelativePath.get(relativePath) || [];
            if (!list.some((candidate) => candidate.path === file.path && Number(candidate.size) === Number(file.size)))
                list.push(file);
            proofByRelativePath.set(relativePath, list);
        };
        const video = deps.storage.video(bvid);
        for (const file of video?.remoteFiles || [])
            addProof(file);
        for (const relation of deps.state.listRelationsForBvid(bvid)) {
            for (const file of relation.remoteFiles || [])
                addProof(file);
            for (const candidate of relation.remoteConflictCandidates || []) {
                if (candidate.resolution) for (const file of candidate.files) addProof(file);
            }
        }
        const authorizedFiles: DownloadCleanupAuthorization[] = [];
        for (const plan of cleanupPlans) {
            if (plan.manifestSessionId !== manifest.sessionId || !cleanupGenerationIsCurrent(plan, bvid))
                return;
            for (const planned of plan.files) {
                const relativePath = String(planned.relativePath || "").replace(/\\/g, "/");
                const manifestFile = manifestFiles.find((file) => file.relativePath.replace(/\\/g, "/") === relativePath);
                if (!manifestFile)
                    continue;
                if (Number(manifestFile.size) !== Number(planned.expectedSize))
                    return;
                const localFile = path.resolve(localDir, relativePath);
                const localRoot = path.resolve(localDir);
                if (localFile === localRoot || !localFile.startsWith(`${localRoot}${path.sep}`))
                    return;
                try {
                    const localIdentity = await fs.promises.lstat(localFile);
                    if (!localIdentity.isFile() || localIdentity.isSymbolicLink() || localIdentity.size !== Number(planned.expectedSize))
                        return;
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                        throw Object.assign(new Error(`Local file inspection failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
                }
                const proofs = (proofByRelativePath.get(relativePath) || [])
                    .filter((file) => Number(file.size) === Number(planned.expectedSize) && planned.remotePaths.includes(file.path));
                if (proofs.length === 0)
                    return;
                let verified = false;
                for (const proof of proofs) {
                    if (await inspectCleanupRemoteFile(deps.config.get(), proof) === "verified") {
                        verified = true;
                        break;
                    }
                }
                if (!verified)
                    throw localCleanupRetryableError();
                authorizedFiles.push({ relativePath, expectedSize: Number(planned.expectedSize), manifestSessionId: manifest.sessionId,
                    expectedIdentity: planned.expectedIdentity });
            }
        }
        const authorizedPaths = new Set(authorizedFiles.map((file) => file.relativePath));
        if (authorizedPaths.size === 0 && manifestFiles.length > 0)
            return;
        if (!deps.canRun() || generation !== deps.generation())
            return;
        await cleanupSharedUploadDir(localDir, new Set([bvid]), {
            allowProtected: true,
            authorizedFiles,
            canDelete,
            preserveManifest: manifestFiles.some((file) => !authorizedPaths.has(file.relativePath.replace(/\\/g, "/"))),
        });
    }
    function localArchiveReleaseCandidates(bvid: string) {
        const groups = new Map<string, LocalCleanupPlan[]>();
        for (const plan of deps.state.getLocalCleanupPlans(bvid)) {
            const key = `${plan.localDir}\u0000${plan.manifestSessionId}`;
            const list = groups.get(key) || [];
            list.push(plan);
            groups.set(key, list);
        }
        const candidates: Array<{
            releaseId: string;
            localDir: string;
            manifestSessionId: string;
            fileCount: number;
            totalBytes: number;
            manualFiles?: DownloadCleanupAuthorization[];
            sessionStamp?: string;
            hasVerifiedArchive?: boolean;
        }> = [];
        for (const plans of groups.values()) {
            if (plans.length === 0 || !plans.every((plan) => cleanupGenerationIsCurrent(plan, bvid)))
                continue;
            const localDir = plans[0].localDir;
            const manifest = readCleanupManifest(localDir);
            if (!manifest || manifest.bvid !== bvid || manifest.sessionId !== plans[0].manifestSessionId)
                continue;
            const manifestFiles = new Map([...manifest.outputs, ...(manifest.history || [])]
                .map((file) => [String(file.relativePath).replace(/\\/g, "/"), file] as const));
            const files = new Map<string, LocalCleanupPlan["files"][number]>();
            let stale = false;
            for (const plan of plans) {
                if (plan.localDir !== localDir || plan.manifestSessionId !== manifest.sessionId) {
                    stale = true;
                    break;
                }
                for (const file of plan.files) {
                    const relativePath = String(file.relativePath).replace(/\\/g, "/");
                    const manifestFile = manifestFiles.get(relativePath);
                    if (!manifestFile || Number(manifestFile.size) !== Number(file.expectedSize)) {
                        stale = true;
                        break;
                    }
                    const target = path.resolve(localDir, relativePath);
                    const root = path.resolve(localDir);
                    if (target === root || !target.startsWith(`${root}${path.sep}`)) {
                        stale = true;
                        break;
                    }
                    try {
                        const stat = fs.lstatSync(target);
                        const identity = file.expectedIdentity;
                        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== Number(file.expectedSize)
                            || stat.dev !== identity.dev || stat.ino !== identity.ino
                            || stat.mtimeMs !== identity.mtimeMs || stat.ctimeMs !== identity.ctimeMs) {
                            stale = true;
                            break;
                        }
                        const previous = files.get(relativePath);
                        if (previous && (previous.expectedSize !== file.expectedSize
                            || JSON.stringify(previous.expectedIdentity) !== JSON.stringify(file.expectedIdentity))) {
                            stale = true;
                            break;
                        }
                        files.set(relativePath, file);
                    }
                    catch (error) {
                        if ((error as NodeJS.ErrnoException).code === "ENOENT")
                            continue;
                        stale = true;
                        break;
                    }
                }
                if (stale)
                    break;
            }
            if (stale || files.size === 0)
                continue;
            const orderedFiles = [...files.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
            const releaseId = crypto.createHash("sha256").update(JSON.stringify({
                bvid,
                localDir,
                manifestSessionId: manifest.sessionId,
                planIds: plans.map((plan) => plan.id).sort(),
                files: orderedFiles.map((file) => ({
                    relativePath: file.relativePath,
                    expectedSize: file.expectedSize,
                    expectedIdentity: file.expectedIdentity,
                })),
            })).digest("hex").slice(0, 32);
            candidates.push({
                releaseId,
                localDir,
                manifestSessionId: manifest.sessionId,
                fileCount: orderedFiles.length,
                totalBytes: orderedFiles.reduce((sum, file) => sum + Number(file.expectedSize || 0), 0),
            });
        }
        // Failed/stopped attempts have no success cleanup plan. User authorization
        // is resolved separately from automatic cleanup, using only tracked files.
        const directories = deps.storage.trackedDirectories(bvid);
        for (const localDir of directories) {
            if (!localDir || candidates.some((item) => path.resolve(item.localDir) === path.resolve(localDir)))
                continue;
            try {
                const root = fs.realpathSync(deps.tempRoot);
                const realDir = fs.realpathSync(localDir);
                if (!realDir.startsWith(`${root}${path.sep}`) || fs.lstatSync(localDir).isSymbolicLink())
                    continue;
                const manifest = readCleanupManifest(localDir);
                if (!manifest || manifest.bvid !== bvid)
                    continue;
                const files = new Map<string, DownloadCleanupAuthorization>();
                for (const file of [...manifest.outputs, ...(manifest.history || [])]) {
                    const target = path.resolve(localDir, file.relativePath);
                    if (!target.startsWith(`${path.resolve(localDir)}${path.sep}`))
                        continue;
                    try {
                        if (!fs.realpathSync(target).startsWith(`${realDir}${path.sep}`))
                            continue;
                        const stat = fs.lstatSync(target);
                        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.size)
                            continue;
                        files.set(file.relativePath, { relativePath: file.relativePath, expectedSize: stat.size,
                            manifestSessionId: manifest.sessionId,
                            expectedIdentity: { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } });
                    }
                    catch (error) { console.debug('[LocalCleanup] skipped a missing or changed release candidate', error); }
                }
                if (!files.size)
                    continue;
                const manualFiles = [...files.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
                const sessionStamp = localReleaseSessionStamp(bvid);
                const hasVerifiedArchive = deps.state.listRelationsForBvid(bvid).some((relation) => relation.remoteFiles?.some((file) => file.verificationStatus === "verified"));
                const releaseId = crypto.createHash("sha256").update(JSON.stringify({ bvid, localDir, manifest, manualFiles, sessionStamp })).digest("hex").slice(0, 32);
                candidates.push({ releaseId, localDir, manifestSessionId: manifest.sessionId,
                    fileCount: manualFiles.length, totalBytes: manualFiles.reduce((sum, file) => sum + file.expectedSize, 0),
                    manualFiles, sessionStamp, hasVerifiedArchive });
            }
            catch (error) { console.debug('[LocalCleanup] skipped a directory that no longer qualifies for release', error); }
        }
        return candidates;
    }
    function localReleaseSessionStamp(bvid: string) {
        return deps.storage.sessionStamp(bvid);
    }
    function previewLocalArchiveRelease(bvidValue: string) {
        const bvid = String(bvidValue || "").trim();
        if (!bvid || !deps.state.getVideoMeta(bvid)) {
            return { ok: false as const, status: 404 as const, message: "本地没有该视频记录" };
        }
        const candidates = localArchiveReleaseCandidates(bvid);
        return {
            ok: true as const,
            bvid,
            fileCount: candidates.reduce((sum, item) => sum + item.fileCount, 0),
            totalBytes: candidates.reduce((sum, item) => sum + item.totalBytes, 0),
            candidates: candidates.map(({ localDir: _localDir, manualFiles, sessionStamp: _stamp, ...item }) => ({
                ...item, requiresExplicitDeletion: Boolean(manualFiles),
            })),
        };
    }
    function requestLocalArchiveRelease(bvidValue: string, releaseIdValue: string, confirmation: string) {
        const bvid = String(bvidValue || "").trim();
        const releaseId = String(releaseIdValue || "").trim();
        if (confirmation !== "DELETE LOCAL") {
            return { ok: false as const, status: 400 as const, message: "请输入 DELETE LOCAL 确认释放本地文件" };
        }
        const candidate = localArchiveReleaseCandidates(bvid).find((item) => item.releaseId === releaseId);
        if (!candidate) {
            return { ok: false as const, status: 409 as const, message: "本地文件或归档授权已变化，请重新预览后再操作" };
        }
        if (deps.jobs.hasActiveJobsForBvid(bvid) || deps.transfers.hasActiveForBvid(bvid)) {
            return { ok: false as const, status: 409 as const, message: "该视频仍有传输任务，请先停止本次尝试，再删除本地文件" };
        }
        if (candidate.manualFiles) {
            if (!deps.canRun() || [...localCleanupInFlight.keys()].some(key => key.startsWith(`${bvid}\u0000`))) {
                return { ok: false as const, status: 409 as const, message: "本地清理正在进行，请稍后重试" };
            }
            const work = cleanupSharedUploadDir(candidate.localDir, new Set([bvid]), {
                authorizedFiles: candidate.manualFiles,
                allowProtected: true,
                canDelete: () => deps.canRun() && localReleaseSessionStamp(bvid) === candidate.sessionStamp
                    && !deps.jobs.hasActiveJobsForBvid(bvid) && !deps.transfers.hasActiveForBvid(bvid),
            }).catch(error => { console.warn(`[LocalCleanup] explicit release failed: ${safeErrorSummary(error)}`); })
                .finally(() => localCleanupInFlight.delete(cleanupKey(bvid, candidate.localDir)));
            localCleanupInFlight.set(cleanupKey(bvid, candidate.localDir), work);
            return { ok: true as const, status: 202 as const, bvid, releaseId, fileCount: candidate.fileCount, totalBytes: candidate.totalBytes };
        }
        const work = requestLocalCleanup(bvid, candidate.localDir);
        if (!work) {
            return { ok: false as const, status: 409 as const, message: "本地清理正在进行或等待安全复核，请稍后重试" };
        }
        void work;
        return { ok: true as const, status: 202 as const, bvid, releaseId, fileCount: candidate.fileCount, totalBytes: candidate.totalBytes };
    }
    function cleanupKey(bvid: string, localDir: string) { return `${bvid}\u0000${path.resolve(localDir)}`; }
    function requestLocalCleanup(bvid: string, localDir: string) {
        if (!localDir || !deps.canRun()) return null;
        const directories = new Set([localDir, ...deps.state.getLocalCleanupPlans(bvid).map(plan => plan.localDir)]);
        const work = [...directories].map(dir => requestSingleCleanup(bvid, dir)).filter(item => item !== null);
        return work.length ? Promise.all(work).then(() => undefined) : null;
    }
    function requestSingleCleanup(bvid: string, localDir: string) {
        if (!deps.canRun() || !localDir)
            return null;
        const generation = deps.generation();
        const key = cleanupKey(bvid, localDir);
        const active = localCleanupInFlight.get(key);
        if (active)
            return active;
        const retry = localCleanupRetries.get(key);
        if (retry && retry.nextAt > deps.now())
            return null;
        const work = performVerifiedLocalCleanup(bvid, localDir)
            .then(() => {
            if (generation !== deps.generation())
                return;
            localCleanupRetries.delete(key);
            scheduleLocalCleanupRetryTimer();
        })
            .catch((error: unknown) => {
            if (generation !== deps.generation())
                return;
            if (isRecord(error) && error.localCleanupRetryable) {
                if(deps.reviewState)reviews.set(bvid,'error');
                scheduleLocalCleanupRetry(bvid, localDir, error);
            }
            else {
                console.warn(`[Scheduler] Verified local cleanup skipped for ${bvid}: ${safeErrorSummary(error)}`);
            }
        })
            .finally(() => {
            localCleanupInFlight.delete(key);
        });
        localCleanupInFlight.set(key, work);
        return work;
    }
    async function cleanupSharedUploadDir(downloadDir: string, bvids: Set<string> = new Set(), options: DownloadCleanupOptions = {}) {
        const generation = deps.generation();
        const current = () => deps.canRun() && generation === deps.generation();
        try {
            const directory = inspectDirectory(downloadDir);
            if (directory.kind === 'unsafe' || !current()) return;
            const plans = new Map([...bvids].map(bvid => [bvid, deps.state.getLocalCleanupPlans(bvid, downloadDir)]));
            if (directory.kind === 'missing') {
                for (const [bvid, expected] of plans) if (expected.length) finishMissingDirectory(bvid, downloadDir, expected, directory.root, generation);
                return;
            }
            if (!options.canDelete?.()) return;
            const result = await (deps.cleanupFiles || cleanupUploadedSessionFiles)(downloadDir, {
                ...options, canDelete: () => current() && (options.canDelete?.() ?? false),
            });
            if (!current())
                return;
            if (result.removedDirectory) {

                for (const [bvid, expected] of plans) {
                    if (expected.length) finishMissingDirectory(bvid, downloadDir, expected, directory.root, generation);
                    else {
                        const confirmation = inspectDirectory(downloadDir);
                        if (confirmation.kind === 'unsafe') continue;
                        if (!sameCleanupRoot(directory.root, confirmation.root)) throw Object.assign(new Error('Local cleanup root changed before explicit release completion'), { localCleanupRetryable: true });
                        if (confirmation.kind === 'missing' && current() && options.canDelete?.()
                            && deps.state.getLocalCleanupPlans(bvid, downloadDir).length === 0) {
                            deps.state.markLocalUploadGroupComplete(bvid, downloadDir);
                            reviews.delete(bvid);
                            if (deps.reviewState && downloadDir===path.join(deps.tempRoot,bvid))
                                reviewReceipt(deps.reviewState,bvid).clear();
                        }
                    }
                }
                return;
            }
            const remainingManifest = readCleanupManifest(downloadDir);
            const remainingPaths = remainingManifest
                ? [...remainingManifest.outputs, ...(remainingManifest.history || [])].map((file) => file.relativePath)
                : [];
            if (remainingManifest) {
                for (const bvid of bvids) {
                    deps.state.reconcileLocalCleanupPlans(bvid, downloadDir, remainingPaths, false);
                }
            }
            if (remainingManifest
                && remainingManifest.outputs.length === 0
                && (remainingManifest.history || []).length === 0) {
                for (const bvid of bvids) {
                    deps.state.markLocalUploadGroupComplete(bvid, downloadDir);
                }
            }
            logManager.push({
                timestamp: new Date().toISOString(),
                type: "system",
                level: "warn",
                summary: `本地文件已保留，未授权清理的文件不会自动删除`,
                raw: `[DownloadRecovery] retained ${result.retainedBytes} bytes in ${downloadDir}`,
                simpleVisible: true,
                debugVisible: true,
            });
        }
        catch (error: unknown) {
            throw Object.assign(new Error(`Local cleanup failed: ${safeErrorSummary(error)}`), { cause: error, localCleanupRetryable: true });
        }
        finally {
            if (current())
                deps.refreshCapacity(true);
        }
    }
    function stop() {
        reviewTimer?.();reviewTimer=undefined;
        reviewQueue=[];
        if (localCleanupRetryTimer)
            localCleanupRetryTimer();
        localCleanupRetryTimer = null;
    }
    function reset() {
        if (localCleanupSweepPromise || localCleanupInFlight.size)
            throw new Error('Local cleanup must drain before storage rebind');
        stop();
        localCleanupRetries.clear();
        reviews.clear();
    }
    return {
        summary, startSweep: startLocalCleanupSweep, request: requestLocalCleanup,
        preview: previewLocalArchiveRelease, release: requestLocalArchiveRelease,
        perform: performVerifiedLocalCleanup, stop, reset,
        get sweeping() { return Boolean(localCleanupSweepPromise); },
        get busy() { return Boolean(localCleanupSweepPromise) || localCleanupInFlight.size > 0; },
        retryState(bvid: string) { const retry = [...localCleanupRetries.values()].find(item => item.bvid === bvid); return retry ? { ...retry } : undefined; },
    };
}
