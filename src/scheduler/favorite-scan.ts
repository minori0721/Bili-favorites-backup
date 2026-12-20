import { AccountOperationCancelled, type AccountIdentity, type BiliUser, type UserStore } from '../users.js';
import type { StateManager, SourceAvailabilityReason } from '../state.js';
import { BiliResponseFormatError, BiliRiskOrLoginError, type listFavoriteItemsPage, type resolveSelfVisibleFavoriteItem } from '../bili.js';
import type { queueCoverCache } from '../cover-cache.js';
import { isAuthRefreshAttemptBlocked } from '../auth-refresh.js';
import { safeErrorSummary } from '../diagnostics.js';
import { logManager } from '../logger.js';
import { availabilityJitter } from './retry-policy.js';
interface ScanDependencies {
    state: Pick<StateManager, 'runAtomic' | 'getRelationStatus' | 'updateFolderScan' | 'markMissingFavoritesInactive' | 'getFolderScan' | 'getFolderIndexSummary' | 'recordFavoriteItem' | 'recordCoverCache' | 'getSourceAvailability' | 'listRelationsForBvid' | 'markAvailabilityPending'>;
    deletions: {
        folder(userId: string, mediaId: number): boolean;
        source(userId: string, mediaId: number, bvid: string): boolean;
    };
    users: Pick<UserStore, 'getById' | 'captureAccount' | 'getCurrentUser' | 'isScanCurrent' | 'isAuthorizationCurrent'>;
    now(): number;
    random(): number;
    sleep(milliseconds: number): Promise<void>;
    generation(): number;
    canRun(): boolean;
    listPage: typeof listFavoriteItemsPage;
    refreshAccount(userId: string, reason: 'on_error'): Promise<void>;
    resolveSelfVisible: typeof resolveSelfVisibleFavoriteItem;
    cacheCover: typeof queueCoverCache;
    progress(patch: {
        mode?: string;
        title?: string;
        userName?: string;
        folderTitle?: string;
        mediaId?: number;
        detail?: string;
        page?: number;
        pageSize?: number;
        biliTotal?: number;
        indexed?: number;
    }): void;
    recordCount(newItems: number, queuedItems: number): void;
    probe(bvid: string, options: {
        preferredUserId: string;
        notBefore: number;
        availabilityRound?: number;
        availabilityReason?: SourceAvailabilityReason;
    }): unknown;
    enqueue(user: BiliUser, mediaId: number, folderTitle: string, bvid: string): boolean;
}

export interface FavoriteScanPort {
  all(user: BiliUser, mediaId: number, folderTitle: string): Promise<void>;
  /** null means the recent scan reached the end, including an empty folder. */
  hot(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean): Promise<number | null>;
  history(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean, startAfterPage?: number): Promise<void>;
}
/** Owns scan policy and observations; admission, persistent enqueue and progress belong to scheduling control. */
export function createFavoriteScan(deps: ScanDependencies): FavoriteScanPort & { reset(): void } {
    let epoch = 0;
    function checkpoint(user: BiliUser, mediaId: number) {
        const snapshot = deps.users.getCurrentUser(user) && deps.users.captureAccount(user.id);
        if (!snapshot) throw new AccountOperationCancelled();
        const currentEpoch = epoch;
        const generation = deps.generation();
        const current = () => currentEpoch === epoch && generation === deps.generation() && deps.canRun()
            && deps.users.isScanCurrent(snapshot.identity, mediaId) && !deps.deletions.folder(user.id, mediaId);
        return Object.assign(() => { if (!current())
            throw new AccountOperationCancelled(); }, { current });
    }
    const hotScanMinPages = 3;
    const hotScanMaxPages = 12;
    const hotScanBurstBudget = 3;
    const historyPagesPerTick = 2;
    const initialHistoryPagesPerTick = 12;
    const manualHistoryPagesPerTick = 20;
    const selfVisibleProbeCache = new Map<string, {
        expiresAt: number;
        identity: AccountIdentity;
        item: Awaited<ReturnType<typeof listFavoriteItemsPage>>["items"][number];
    }>();
    async function listFavoriteItemsPageWithAuthRetry(user: BiliUser, mediaId: number, page: number, pageSize: number, context: { folderTitle: string; detail: string }, assertCurrent: ReturnType<typeof checkpoint>) {
        async function requestPage() {
            assertCurrent();
            const snapshot = deps.users.captureAccount(user.id);
            if (!snapshot) throw new AccountOperationCancelled();
            try {
                const result = await deps.listPage(snapshot.user.cookie, mediaId, page, pageSize);
                assertCurrent();
                if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
                return result;
            } catch (error) {
                assertCurrent();
                if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
                throw error;
            }
        }
        assertCurrent();
        deps.progress({ userName: user.name, ...context, mediaId, page, pageSize });
        try { return await requestPage(); }
        catch (error: unknown) {
            assertCurrent();
            if (!(error instanceof BiliRiskOrLoginError)) throw error;
            const current = deps.users.getById(user.id);
            if (!current?.accessToken || !current.refreshToken
                || isAuthRefreshAttemptBlocked(current.authRefreshFailureCategory, current.authRefreshFailureAttempts, current.authRefreshRetryAt, deps.now())) throw error;
            await deps.refreshAccount(user.id, 'on_error');
            assertCurrent();
            console.warn(`[Scheduler] Refreshed auth for ${user.name} after login/risk error; retrying page ${page}.`);
            // The actual retry or persistence error propagates to the caller.
            return requestPage();
        }
    }
    function selfVisibleProbeKey(userId: string, bvid: string) {
        return `${userId}:${bvid}`;
    }
    async function resolveSelfVisibleItemForSync(user: BiliUser, mediaId: number, item: Awaited<ReturnType<typeof listFavoriteItemsPage>>["items"][number], assertCurrent: ReturnType<typeof checkpoint>) {
        assertCurrent();
        if (!item.unavailable || !user.uid || Number(item.upperMid || 0) !== Number(user.uid)) {
            return item;
        }
        const key = selfVisibleProbeKey(user.id, item.bvid);
        if (selfVisibleProbeCache.size > 500) {
            const now = deps.now();
            for (const [cacheKey, value] of selfVisibleProbeCache) {
                if (value.expiresAt <= now)
                    selfVisibleProbeCache.delete(cacheKey);
            }
        }
        const cached = selfVisibleProbeCache.get(key);
        if (cached && cached.expiresAt > deps.now() && deps.users.isAuthorizationCurrent(cached.identity)) {
            return cached.item;
        }
        const previousRelation = deps.state.getRelationStatus(user.id, mediaId, item.bvid);
        const wasSelfVisible = previousRelation?.selfVisible === true;
        const snapshot = deps.users.captureAccount(user.id);
        if (!snapshot) throw new AccountOperationCancelled();
        let resolved: typeof item;
        try { resolved = await deps.resolveSelfVisible(snapshot.user.cookie, snapshot.user.uid, item); }
        catch (error) {
            assertCurrent();
            if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
            throw error;
        }
        assertCurrent();
        if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
        selfVisibleProbeCache.set(key, {
            expiresAt: deps.now() + 10 * 60000,
            identity: snapshot.identity,
            item: resolved,
        });
        if (resolved.selfVisible && !wasSelfVisible) {
            logManager.push({
                timestamp: new Date(deps.now()).toISOString(),
                type: "system",
                level: "info",
                summary: `自稿件失效项已恢复详情 ${item.bvid}`,
                raw: `[SelfVisible] ${user.name}/${item.bvid} resolved from favorite-unavailable to self-visible`,
                bvid: item.bvid,
                simpleVisible: true,
                debugVisible: true,
            });
        }
        return resolved;
    }
    async function scanAllPages(user: BiliUser, mediaId: number, folderTitle: string) {
        const assertCurrent = checkpoint(user, mediaId);
        assertCurrent();
        deps.progress({
            mode: "reconcile",
            title: "全量扫描并对账",
            userName: user.name,
            folderTitle,
            mediaId,
            page: 1,
            detail: "正在全量扫描 B 站收藏夹。",
        });
        let page = 1;
        const scanStartedAt = new Date(deps.now()).toISOString();
        const seenBvids = new Set<string>();
        let lastTotal: number | undefined;
        deps.state.updateFolderScan(user.id, mediaId, {
            folderTitle,
            initStatus: "initializing",
            lastHotScanAt: scanStartedAt,
            lastHistoryScanAt: scanStartedAt,
        });
        while (true) {
            const result = await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20, { folderTitle, detail: `正在全量扫描第 ${page} 页。` }, assertCurrent);
            assertCurrent();
            if (result.total !== undefined) {
                if (lastTotal !== undefined && lastTotal !== result.total) throw new BiliResponseFormatError('favorite.pagination.total_changed');
                lastTotal = result.total;
            }
            // Count the source page before local deletion filters. A skipped source
            // is still present in the upstream folder.
            for (const item of result.items) {
                if (seenBvids.has(item.bvid)) throw new BiliResponseFormatError('favorite.pagination.duplicate');
                seenBvids.add(item.bvid);
            }
            deps.progress({
                userName: user.name,
                folderTitle,
                mediaId,
                page,
                pageSize: 20,
                indexed: seenBvids.size,
                biliTotal: result.total,
                detail: `正在全量扫描第 ${page} 页。`,
            });
            await recordPage(user, mediaId, folderTitle, result.items, page, 20, scanStartedAt, assertCurrent);
            assertCurrent();
            if (lastTotal !== undefined && (result.hasMore ? seenBvids.size >= lastTotal : seenBvids.size !== lastTotal)) {
                throw new BiliResponseFormatError('favorite.pagination.incomplete');
            }
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle,
                initStatus: "initializing",
                nextHistoryPage: page + 1,
                catchupPage: 1,
                lastHotScanAt: scanStartedAt,
                lastHistoryScanAt: scanStartedAt,
                total: result.total,
            });
            if (!result.hasMore) {
                break;
            }
            page += 1;
            await deps.sleep(1000 + Math.floor(deps.random() * 2000));
            assertCurrent();
        }
        if (lastTotal === undefined && deps.state.getFolderIndexSummary(user.id, mediaId).activeTotal > seenBvids.size) {
            throw new BiliResponseFormatError('favorite.pagination.unconfirmed_total');
        }
        deps.state.runAtomic(() => {
            assertCurrent();
            if (lastTotal !== undefined) deps.state.markMissingFavoritesInactive(user.id, mediaId, seenBvids);
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle, initStatus: "complete", nextHistoryPage: 1, catchupPage: 1,
                lastHotScanAt: scanStartedAt, lastHistoryScanAt: scanStartedAt, total: lastTotal,
            });
        });
    }
    function checkPageBoundary(result: Awaited<ReturnType<typeof listFavoriteItemsPage>>) {
        if (result.total === undefined) return;
        const end = (result.page - 1) * result.pageSize + result.items.length;
        if (result.hasMore ? end >= result.total : end !== result.total) {
            throw new BiliResponseFormatError('favorite.pagination.incomplete');
        }
    }
    async function scanHotPages(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean) {
        const assertCurrent = checkpoint(user, mediaId);
        assertCurrent();
        deps.progress({
            mode: manual ? "manual" : "auto",
            title: manual ? "立即同步" : "自动同步",
            userName: user.name,
            folderTitle,
            mediaId,
            detail: "正在扫描收藏夹近期页面。",
        });
        let consecutiveKnownPages = 0;
        let burstBudget = 0;
        const minPages = manual ? 10 : hotScanMinPages;
        const maxPages = manual ? 40 : hotScanMaxPages;
        let lastPage = 0;
        for (let page = 1; page <= maxPages; page += 1) {
            const result = await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20, { folderTitle, detail: `正在扫描近期第 ${page} 页。` }, assertCurrent);
            assertCurrent();
            deps.progress({
                userName: user.name,
                folderTitle,
                mediaId,
                page,
                pageSize: 20,
                biliTotal: result.total,
                detail: `正在扫描近期第 ${page} 页。`,
            });
            const pageStats = await recordPage(user, mediaId, folderTitle, result.items, page, 20, undefined, assertCurrent);
            assertCurrent();
            checkPageBoundary(result);
            if (!result.hasMore) {
                deps.state.updateFolderScan(user.id, mediaId, {
                    folderTitle, initStatus: "complete", nextHistoryPage: 1, catchupPage: 1,
                    lastHotScanAt: new Date(deps.now()).toISOString(), total: result.total,
                });
                return null;
            }
            lastPage = page;
            const previousScan = deps.state.getFolderScan(user.id, mediaId, folderTitle);
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle,
                initStatus: previousScan.initStatus === "complete" ? "complete" : "initializing",
                lastHotScanAt: new Date(deps.now()).toISOString(),
                total: result.total,
            });
            if (pageStats.newItems === 0) {
                consecutiveKnownPages += 1;
                if (burstBudget > 0) {
                    burstBudget -= 1;
                }
            }
            else {
                consecutiveKnownPages = 0;
                burstBudget = hotScanBurstBudget;
            }
            const canStopForKnownPages = page >= minPages && consecutiveKnownPages >= 2 && burstBudget === 0;
            if (canStopForKnownPages) {
                break;
            }
            await deps.sleep(1000 + Math.floor(deps.random() * 2000));
            assertCurrent();
        }
        return lastPage;
    }
    async function scanHistoryPages(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean, startAfterPage = 0) {
        const assertCurrent = checkpoint(user, mediaId);
        assertCurrent();
        deps.progress({
            userName: user.name,
            folderTitle,
            mediaId,
            detail: "正在补扫收藏夹历史页面。",
        });
        const scan = deps.state.getFolderScan(user.id, mediaId, folderTitle);
        const hasKnownTotal = typeof scan.total === "number" && scan.total > 0;
        const totalPages = hasKnownTotal ? Math.max(1, Math.ceil((scan.total || 0) / 20)) : null;
        const inCatchupMode = scan.initStatus === "complete" && !manual;
        const firstHistoryPage = startAfterPage + 1;
        if (totalPages && firstHistoryPage > totalPages) throw new BiliResponseFormatError('favorite.pagination.out_of_range');
        let page = Math.max((inCatchupMode ? scan.catchupPage : scan.nextHistoryPage) || 1, firstHistoryPage);
        if (totalPages && page > totalPages) page = firstHistoryPage;
        const pagesThisRun = inCatchupMode
            ? historyPagesPerTick
            : (manual ? manualHistoryPagesPerTick : initialHistoryPagesPerTick);
        for (let i = 0; i < pagesThisRun; i += 1) {
            const result = await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20, { folderTitle, detail: `正在补扫历史第 ${page} 页。` }, assertCurrent);
            assertCurrent();
            deps.progress({
                userName: user.name,
                folderTitle,
                mediaId,
                page,
                pageSize: 20,
                biliTotal: result.total,
                detail: `正在补扫历史第 ${page} 页。`,
            });
            await recordPage(user, mediaId, folderTitle, result.items, page, 20, undefined, assertCurrent);
            assertCurrent();
            checkPageBoundary(result);
            if (!result.hasMore) {
                deps.state.updateFolderScan(user.id, mediaId, {
                    folderTitle,
                    initStatus: "complete",
                    nextHistoryPage: 1,
                    catchupPage: 1,
                    lastHistoryScanAt: new Date(deps.now()).toISOString(),
                    total: result.total,
                });
                break;
            }
            page += 1;
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle,
                initStatus: scan.initStatus === "complete" ? "complete" : "initializing",
                nextHistoryPage: inCatchupMode ? (scan.nextHistoryPage || 1) : page,
                catchupPage: inCatchupMode ? page : (scan.catchupPage || 1),
                lastHistoryScanAt: new Date(deps.now()).toISOString(),
                total: result.total,
            });
            await deps.sleep(1000 + Math.floor(deps.random() * 2000));
            assertCurrent();
        }
    }
    async function recordPage(user: BiliUser, mediaId: number, folderTitle: string, items: Awaited<ReturnType<typeof listFavoriteItemsPage>>["items"], page: number, pageSize: number, seenAt: string = new Date(deps.now()).toISOString(), assertCurrent: ReturnType<typeof checkpoint>) {
        assertCurrent();
        let newItems = 0;
        const resolved: Array<{item: (typeof items)[number]; indexInPage: number}> = [];
        for (const [indexInPage, rawItem] of items.entries()) {
            if (deps.deletions.source(user.id, mediaId, rawItem.bvid)) {
                continue;
            }
            const item = await resolveSelfVisibleItemForSync(user, mediaId, rawItem, assertCurrent);
            assertCurrent();
            if (deps.deletions.source(user.id, mediaId, item.bvid))
                continue;
            resolved.push({item, indexInPage});
        }
        const afterCommit: Array<() => void> = [];
        // Resolve network observations first. One synchronous transaction records the page;
        // cover downloads, admission and task execution start only after its commit.
        deps.state.runAtomic(() => {
          assertCurrent();
          for (const {item, indexInPage} of resolved) {
            const previousRelation = deps.state.getRelationStatus(user.id, mediaId, item.bvid);
            const favOrder = (Math.max(1, page) - 1) * Math.max(1, pageSize) + indexInPage + 1;
            const result = deps.state.recordFavoriteItem(user.id, mediaId, folderTitle, item, {
                favOrder,
                favPage: page,
                favIndexInPage: indexInPage,
            }, seenAt);
            if (!item.unavailable && item.cover) {
                afterCommit.push(() => deps.cacheCover(item.bvid, item.cover!, (coverLocalPath) => {
                    if (assertCurrent.current())
                        deps.state.recordCoverCache(item.bvid, coverLocalPath);
                }));
            }
            const availability = deps.state.getSourceAvailability(item.bvid);
            const shouldAutoProbe = availability && deps.state.listRelationsForBvid(item.bvid).some((relation) => relation.activeInFavorite
                && relation.sourceKind !== "manual"
                && !relation.selfVisible
                && !["uploaded", "verified", "partial_verified"].includes(relation.backupStatus || ""));
            if (shouldAutoProbe && availability) {
                if (item.unavailable && !item.selfVisible && !["confirmed_unavailable", "dormant"].includes(availability.state)) {
                    const persistedNextAt = Date.parse(availability.nextCheckAt || "");
                    const nextAt = Number.isFinite(persistedNextAt) && persistedNextAt > deps.now()
                        ? persistedNextAt
                        : deps.now() + availabilityJitter(item.bvid);
                    if (!availability.nextCheckAt || !Number.isFinite(persistedNextAt) || persistedNextAt <= deps.now()) {
                        deps.state.markAvailabilityPending(item.bvid, "favorite_flag", seenAt, new Date(nextAt).toISOString());
                    }
                    afterCommit.push(() => deps.probe(item.bvid, {
                        preferredUserId: user.id,
                        notBefore: nextAt,
                        availabilityRound: availability.checkRound,
                        availabilityReason: availability.reason,
                    }));
                } else if (!item.unavailable && !item.selfVisible
                    && (!previousRelation || previousRelation.favoriteUnavailable)) {
                    // A newly visible favorite is a signal to check the actual
                    // video with this account, not proof that all accounts can download it.
                    afterCommit.push(() => deps.probe(item.bvid, {
                        preferredUserId: user.id,
                        notBefore: deps.now() + availabilityJitter(item.bvid),
                        availabilityRound: availability.checkRound,
                        availabilityReason: availability.reason,
                    }));
                }
            }
            if (!result.wasKnown) {
                newItems += 1;
            }
            afterCommit.push(() => {
                if (deps.enqueue(user, mediaId, folderTitle, item.bvid)) deps.recordCount(0, 1);
            });
          }
        });
        if (newItems) deps.recordCount(newItems, 0);
        for (const effect of afterCommit) {
            assertCurrent();
            effect();
        }
        return { newItems };
    }
    return { all: scanAllPages, hot: scanHotPages, history: scanHistoryPages, reset() { epoch++; selfVisibleProbeCache.clear(); } };
}
