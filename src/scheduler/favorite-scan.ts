import { planFavoriteDelta, type FavoriteIndex } from './favorite-delta.js';
import { measureFavoriteDelta, type ShadowReport } from './favorite-shadow.js';
import { createFavoriteMembership } from './favorite-membership.js';
import type { BiliContentPort } from '../ports/external.js';
import { AccountOperationCancelled, type AccountIdentity, type BiliUser, type UserStore } from '../users.js';
import type { StateManager, SourceAvailabilityReason } from '../state.js';
import { BiliResponseFormatError, BiliRiskOrLoginError, type FavoriteItemsPage, type listFavoriteItemsPage, type resolveSelfVisibleFavoriteItem } from '../bili.js';
import type { queueCoverCache } from '../cover-cache.js';
import { isAuthRefreshAttemptBlocked } from '../auth-refresh.js';
import { safeErrorSummary } from '../diagnostics.js';
import { logManager } from '../logger.js';
import { availabilityJitter } from './retry-policy.js';
interface ScanDependencies extends Pick<BiliContentPort, 'listIds' | 'checkMembership'> {
    state: Pick<StateManager, 'onFavoriteObserved' | 'favoriteIndex' | 'updateFavoriteOrder' | 'runAtomic' | 'getRelationStatus' | 'updateFolderScan' | 'markMissingFavoritesInactive' | 'getFolderScan' | 'missingFavoriteBvids' | 'recordFavoriteItem' | 'recordCoverCache' | 'getSourceAvailability' | 'listRelationsForBvid' | 'markAvailabilityPending'>;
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
    reportShadow?(report: ShadowReport): void;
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
  /** False asks the caller to use recent pages and the existing history cursor. */
  automatic?(user: BiliUser, mediaId: number, folderTitle: string): Promise<boolean>;
  all(user: BiliUser, mediaId: number, folderTitle: string): Promise<void>;
  /** null means the recent scan reached the end, including an empty folder. */
  hot(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean): Promise<number | null>;
  history(user: BiliUser, mediaId: number, folderTitle: string, manual: boolean, startAfterPage?: number): Promise<void>;
}
/** Owns scan policy and observations; admission, persistent enqueue and progress belong to scheduling control. */
export function createFavoriteScan(deps: ScanDependencies): FavoriteScanPort & { reset(): void } {
    // Supersede only the same account and folder. A newer scan can positively
    // observe a favorite within the very same millisecond as the old scan.
    let epoch = 0;
    const scans = new Map<string, { superseded: boolean; observed?: Set<string> }>();
    const scanKey = (user: BiliUser, mediaId: number) => JSON.stringify([user.id, mediaId]);
    type Proof = {
        ids: readonly string[];
        candidates: Map<string, string>;
        current(): boolean;
        stop(): void;
    };
    // Consume on entry, never on success: errors, cancellations, manual scans
    // and restarts break the chain of consecutive automatic observations.
    const pending = new Map<string, Proof>();
    function takeProof(key: string) {
        const proof = pending.get(key);
        if (!proof) return;
        pending.delete(key);
        proof.stop();
        return proof.current() ? proof : undefined;
    }

    async function commitScan(user: BiliUser, mediaId: number, check: ReturnType<typeof checkpoint>,
        missing: Array<{bvid: string; lastSeenAt: string}>, hasGaps: boolean, save: () => void,
        automatic?: {ids: readonly string[]; prior?: Proof}) {
        const prior = automatic?.prior;
        const agrees = prior && prior.ids.length === automatic.ids.length
            && prior.ids.every((id, i) => id === automatic.ids[i]);
        // A second endpoint can veto a suspicious removal, never authorize one.
        // Sample at most three candidates even when a whole folder disappears.
        const checkMembership = deps.checkMembership;
        let veto = false;
        if (checkMembership && missing.length && (!automatic || agrees)) {
            const suspicious = missing.filter(({bvid, lastSeenAt}) =>
                (!automatic || prior?.candidates.get(bvid) === lastSeenAt)
                && (hasGaps || missing.length > 1 || !automatic?.ids.length
                    || deps.state.getRelationStatus(user.id, mediaId, bvid)?.favoriteUnavailable));
            for (const {bvid} of suspicious.slice(0, 3)) {
                await deps.sleep(1000);
                try {
                    if (!await authorized(user, check, cookie => checkMembership(cookie, mediaId, bvid))) continue;
                    console.warn('[Scheduler] Favorite removal deferred: fav_state still present', mediaId, bvid);
                } catch (error) {
                    check();
                    if (error instanceof AccountOperationCancelled || error instanceof BiliRiskOrLoginError) throw error;
                    console.warn('[Scheduler] Favorite removal deferred:', mediaId, safeErrorSummary(error));
                }
                veto = true;
                break;
            }
        }
        const candidates = new Map<string, string>();
        deps.state.runAtomic(() => {
            check();
            const confirmed = missing.filter(({bvid, lastSeenAt}) => {
                if (veto || check.observed?.has(bvid)) return false;
                if (!automatic || (agrees && prior.candidates.get(bvid) === lastSeenAt)) return true;
                candidates.set(bvid, lastSeenAt);
                return false;
            });
            if (confirmed.length) deps.state.markMissingFavoritesInactive(user.id, mediaId, confirmed);
            save();
        });
        if (automatic && candidates.size) {
            const key = scanKey(user, mediaId);
            const stop = deps.state.onFavoriteObserved((owner, folder, id) => {
                if (owner === user.id && folder === mediaId && candidates.delete(id) && !candidates.size) {
                    stop();
                    pending.delete(key);
                }
            });
            pending.set(key, {ids: automatic.ids, candidates, current: check.current, stop});
        }
    }

    function latest<Args extends unknown[], Result>(
        run: (user: BiliUser, mediaId: number, ...args: Args) => Promise<Result>,
        mode: 'automatic' | 'full' | 'partial' = 'partial',
    ) {
        return async (user: BiliUser, mediaId: number, ...args: Args) => {
            const key = scanKey(user, mediaId);
            for (const [folder, proof] of pending) {
                if (!proof.current() || (folder === key && mode !== 'automatic')) takeProof(folder);
            }
            const previous = scans.get(key);
            if (previous) previous.superseded = true;
            const observed = mode !== 'partial' ? new Set<string>() : undefined;
            const stop = observed && deps.state.onFavoriteObserved((owner, folder, id) => {
                if (owner === user.id && folder === mediaId) observed.add(id);
            });
            const token = { superseded: false, observed };
            scans.set(key, token);
            try { return await run(user, mediaId, ...args); }
            finally {
                stop?.();
                observed?.clear();
                if (scans.get(key) === token) scans.delete(key);
            }
        };
    }
    function checkpoint(user: BiliUser, mediaId: number) {
        const snapshot = deps.users.getCurrentUser(user) && deps.users.captureAccount(user.id);
        if (!snapshot) throw new AccountOperationCancelled();
        const key = scanKey(user, mediaId);
        const token = scans.get(key);
        const currentEpoch = epoch;
        const generation = deps.generation();
        const current = () => currentEpoch === epoch && !token?.superseded && generation === deps.generation() && deps.canRun()
            && deps.users.isScanCurrent(snapshot.identity, mediaId) && !deps.deletions.folder(user.id, mediaId);
        return Object.assign(() => { if (!current())
            throw new AccountOperationCancelled(); }, { current, observed: token?.observed });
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
    async function authorized<T>(user: BiliUser, assertCurrent: ReturnType<typeof checkpoint>, request: (cookie: BiliUser["cookie"]) => Promise<T>) {
        assertCurrent();
        const snapshot = deps.users.captureAccount(user.id);
        if (!snapshot) throw new AccountOperationCancelled();
        try {
            const result = await request(snapshot.user.cookie);
            assertCurrent();
            if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
            return result;
        } catch (error) {
            assertCurrent();
            if (!deps.users.isAuthorizationCurrent(snapshot.identity)) throw new AccountOperationCancelled();
            throw error;
        }
    }
    function membership(user: BiliUser, mediaId: number, assertCurrent: ReturnType<typeof checkpoint>, total?: number) {
        const { listIds } = deps;
        // Pace unusual folders in small windows. Do not abandon a partially checked page.
        let windowStart = deps.now();
        let requests = 0;
        async function pace() {
            assertCurrent();
            const elapsed = deps.now() - windowStart;
            const delay = requests >= 5 ? Math.max(1000, 10_000 - Math.max(0, elapsed)) : 1000;
            await deps.sleep(delay);
            assertCurrent();
            if (requests >= 5 || deps.now() - windowStart >= 10_000) {
                requests = 0;
                windowStart = deps.now();
            }
            requests++;
        }
        return createFavoriteMembership(async page => {
            if (!listIds) throw new BiliResponseFormatError('favorite.ids.unavailable');
            await pace();
            return authorized(user, assertCurrent, cookie => listIds(cookie, mediaId, page));
        }, total);
    }
    async function listFavoriteItemsPageWithAuthRetry(user: BiliUser, mediaId: number, page: number, pageSize: number, context: { folderTitle: string; detail: string }, assertCurrent: ReturnType<typeof checkpoint>) {
        const requestPage = () => authorized(user, assertCurrent, cookie => deps.listPage(cookie, mediaId, page, pageSize, true));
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
    async function scanAutomatically(user: BiliUser, mediaId: number, folderTitle: string) {
        const prior = takeProof(scanKey(user, mediaId));
        if (!deps.listIds) return false;
        const assertCurrent = checkpoint(user, mediaId);
        assertCurrent();
        const scan = deps.state.getFolderScan(user.id, mediaId, folderTitle);
        // Let an interrupted initial scan resume with the regular history cursor.
        if (scan.initStatus === 'initializing') return false;
        const index = deps.state.favoriteIndex(user.id, mediaId);
        if (scan.initStatus === 'pending') {
            await scanAllPages(user, mediaId, folderTitle, {index});
            return true;
        }
        const first = await listFavoriteItemsPageWithAuthRetry(user, mediaId, 1, 20,
            {folderTitle, detail: '正在检查收藏夹变化。'}, assertCurrent);
        assertCurrent();
        const total = first.total;
        if (total === undefined || !Number.isSafeInteger(total) || total < 0) return false;
        // For at most three pages a full read costs no more than a delta scan.
        if (total <= 60) {
            await scanAllPages(user, mediaId, folderTitle, {index, first, prior});
            return true;
        }
        const listing = membership(user, mediaId, assertCurrent, total);
        let plan;
        try {
            plan = await planFavoriteDelta(index, total, scan.catchupPage || 2, listing.listIds, first.items, !!prior);
        } catch (error) {
            assertCurrent();
            if (error instanceof AccountOperationCancelled || error instanceof BiliRiskOrLoginError) throw error;
            console.warn('[Scheduler] Favorite ID scan unavailable, falling back to detail pages:', safeErrorSummary(error));
            return false;
        }
        assertCurrent();
        if (!plan || (first.items.length === 20 && first.items.some((v, i) => v.bvid !== plan.ids[i]))) return false;

        // Validate the selected detail pages before updating order or advancing
        // the cursor. Unchanged ID-only rows never count as fresh metadata.
        const observations = [];
        for (const page of plan.pages) {
            if (page !== 1) {
                await deps.sleep(1000 + Math.floor(deps.random() * 2000));
                assertCurrent();
            }
            const result = page === 1 ? first : await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20,
                {folderTitle, detail: `正在更新收藏夹第 ${page} 页。`}, assertCurrent);
            assertCurrent();
            const items = await listing.accept(result, page);
            assertCurrent();
            if (items.some((item, i) => item.bvid !== plan.ids[(page - 1) * 20 + i])) return false;
            observations.push({page, items});
        }
        const at = new Date(deps.now()).toISOString();
        for (const {page, items} of observations) {
            await recordPage(user, mediaId, folderTitle, items, listing.hidden, page, 20, at, assertCurrent);
            assertCurrent();
        }
        const missing = plan.missing.flatMap(bvid => {
            const row = deps.state.getRelationStatus(user.id, mediaId, bvid);
            return row?.activeInFavorite && Date.parse(row.lastSeenAt) === index.get(bvid)?.seen
                ? [{bvid, lastSeenAt: row.lastSeenAt}] : [];
        });
        await commitScan(user, mediaId, assertCurrent, missing, listing.hidden.size > 0, () => {
            deps.state.updateFavoriteOrder(user.id, mediaId, plan.moved, at);
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle, total, lastHotScanAt: at, lastHistoryScanAt: at, catchupPage: plan.next,
            });
        }, {ids: plan.ids, prior});
        return true;
    }

    async function scanAllPages(user: BiliUser, mediaId: number, folderTitle: string,
        auto?: {index: FavoriteIndex; first?: FavoriteItemsPage; prior?: Proof}) {
        const assertCurrent = checkpoint(user, mediaId);
        assertCurrent();
        deps.progress({
            mode: auto ? 'auto' : 'reconcile',
            title: auto ? '自动同步' : '全量扫描并对账',
            userName: user.name,
            folderTitle,
            mediaId,
            page: 1,
            detail: "正在全量扫描 B 站收藏夹。",
        });
        let page = 1;
        const baseline = auto?.index ?? deps.state.favoriteIndex(user.id, mediaId);
        const previous = deps.reportShadow ? new Set<string>() : undefined;
        const scanStartedAt = new Date(deps.now()).toISOString();
        const listing = membership(user, mediaId, assertCurrent);
        deps.state.updateFolderScan(user.id, mediaId, {
            folderTitle,
            initStatus: "initializing",
            lastHotScanAt: scanStartedAt,
            lastHistoryScanAt: scanStartedAt,
        });
        while (true) {
            const result = page === 1 && auto?.first ? auto.first : await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20, { folderTitle, detail: `正在全量扫描第 ${page} 页。` }, assertCurrent);
            assertCurrent();
            const items = await listing.accept(result, page);
            assertCurrent();
            deps.progress({
                userName: user.name,
                folderTitle,
                mediaId,
                page,
                pageSize: 20,
                indexed: listing.seen.size,
                biliTotal: result.total,
                detail: `正在全量扫描第 ${page} 页。`,
            });
            await recordPage(user, mediaId, folderTitle, items, listing.hidden, page, 20, scanStartedAt, assertCurrent, previous);
            assertCurrent();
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
        const missing = deps.state.missingFavoriteBvids(user.id, mediaId, listing.seen)
            .filter(row => baseline.get(row.bvid)?.seen === Date.parse(row.lastSeenAt));
        const verified: string[][] | undefined = previous && missing.length ? [] : undefined;
        if (missing.length) await listing.verifyRemoval(verified);
        await commitScan(user, mediaId, assertCurrent, missing, listing.hidden.size > 0, () => {
            deps.state.updateFolderScan(user.id, mediaId, {
                folderTitle, initStatus: "complete", nextHistoryPage: 1, catchupPage: 1,
                lastHotScanAt: scanStartedAt, lastHistoryScanAt: scanStartedAt, total: listing.total,
            });
        }, auto ? {ids: missing.length ? [...listing.seen] : [], prior: auto.prior} : undefined);
        // A shadow observation cannot authorize or undo a membership change.
        if (previous && deps.reportShadow && listing.total !== undefined) {
            for (const row of missing) previous.add(row.bvid);
            const report = await measureFavoriteDelta(previous, listing.seen, listing.total, page, listing.listIds, verified);
            if (assertCurrent.current()) deps.reportShadow(report);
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
        const listing = membership(user, mediaId, assertCurrent);
        let consecutiveKnownPages = 0;
        let burstBudget = 0;
        const minPages = manual ? 10 : hotScanMinPages;
        const maxPages = manual ? 40 : hotScanMaxPages;
        let lastPage = 0;
        for (let page = 1; page <= maxPages; page += 1) {
            const result = await listFavoriteItemsPageWithAuthRetry(user, mediaId, page, 20, { folderTitle, detail: `正在扫描近期第 ${page} 页。` }, assertCurrent);
            assertCurrent();
            const items = await listing.accept(result, page);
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
            const pageStats = await recordPage(user, mediaId, folderTitle, items, listing.hidden, page, 20, undefined, assertCurrent);
            assertCurrent();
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
        const listing = membership(user, mediaId, assertCurrent, startAfterPage ? scan.total : undefined);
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
            const items = await listing.accept(result, page);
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
            await recordPage(user, mediaId, folderTitle, items, listing.hidden, page, 20, undefined, assertCurrent);
            assertCurrent();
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
    async function recordPage(user: BiliUser, mediaId: number, folderTitle: string, items: Awaited<ReturnType<typeof listFavoriteItemsPage>>["items"], hidden: ReadonlySet<string>, page: number, pageSize: number, seenAt: string = new Date(deps.now()).toISOString(), assertCurrent: ReturnType<typeof checkpoint>, previous?: Set<string>) {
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
            if (previousRelation?.activeInFavorite) previous?.add(item.bvid);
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
                    const reason = availability.reason;
                    const persistedNextAt = Date.parse(availability.nextCheckAt || "");
                    const nextAt = Number.isFinite(persistedNextAt) && persistedNextAt > deps.now()
                        ? persistedNextAt
                        : deps.now() + availabilityJitter(item.bvid);
                    if (!availability.nextCheckAt || !Number.isFinite(persistedNextAt) || persistedNextAt <= deps.now()) {
                        deps.state.markAvailabilityPending(item.bvid, reason, seenAt, new Date(nextAt).toISOString());
                    }
                    afterCommit.push(() => deps.probe(item.bvid, {
                        preferredUserId: user.id,
                        notBefore: nextAt,
                        availabilityRound: availability.checkRound,
                        availabilityReason: reason,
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
            if (!hidden.has(item.bvid)) afterCommit.push(() => {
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
    return { automatic: latest(scanAutomatically, 'automatic'), all: latest(scanAllPages, 'full'), hot: latest(scanHotPages), history: latest(scanHistoryPages), reset() {
        epoch++;
        for (const proof of pending.values()) proof.stop();
        pending.clear();
        scans.clear();
        selfVisibleProbeCache.clear();
    } };
}
