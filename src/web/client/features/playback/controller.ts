import { playbackElements, type PlaybackState, type PlaybackPorts } from './view.js';
import { createRoutes } from './routes.js';
import { createGestures } from './gestures.js';
import { createQueueBrowser } from './queue-browser.js';
import { createMediaControls } from './media-controls.js';
import { createPlayer } from './player.js';
import { createSessionTimers } from './session.js';
import { createConnectionFeedback } from './feedback.js';
import { loadPlaybackPreferences, savePreferences } from './preferences.js';
import { captureProgress } from './progress.js';
import { type Item, type Part } from './queue.js';
import type ArtplayerInstance from 'artplayer';
import { parsePlaybackQueuePage } from '../../../../shared/api/playback-queue.js';
import type { ArchiveContext } from '../../../../shared/api/archive-context.js';
import type { ApiClient } from '../../shared/api.js';
import { requireElement } from '../../shared/dom.js';
declare global { interface Window { Artplayer?: typeof ArtplayerInstance } }
interface Options {
  root: Document; api: ApiClient;
  openModal(id:string, trigger?:HTMLElement|null):void;closeModal(id:string):unknown;
  showToast(message:string,kind?:'success'|'error'):void;
  favoriteContext():{userId:string;mediaId:number}|null;
}
export function createPlayback({root:document,api,openModal,closeModal,showToast,favoriteContext}:Options) {
  const fetchJson=api.request;const fetchJsonSilent=api.silent;
  const elements = playbackElements(document);
  let artplayerLoader: Promise<typeof ArtplayerInstance> | null = null;
  let nextPreparation: AbortController | null = null;

    const playbackState: PlaybackState = {
      art: null,
      userId: null,
      mediaId: null,
      mode: 'favorite',
      page: 1,
      pageSize: 50,
      total: 0,
      focusIndex: -1,
      items: [],
      pages: new Map(),
      pageCursors: new Map(),
      queueNodes: new Map(),
      queueObserver: null,
      queueController: null,
      queuePromise: null,
      queueToken: 0,
      queueLoading: false,
      queueLoadingDirection: null,
      queueError: null,
      itemIndex: 0,
      partIndex: 0,
      loadingToken: 0,
      deliveryMode: 'auto',
      alistBrowserConfigured: false,
      deliveryAttemptId: null,
      deliveryStatus: 'pending',
      deliveryController: null,
      cachedDirect: false,
      metadataReported: new Set(),
      metadataReporting: new Set(),
      metadataControllers: new Map(),
      metadataRetryTimers: new Map(),
      progressTimer: null,
      continuous: true,
      preferences: null,
      drawerOpen: false,
      swipeChanging: false,
      swipe: {
        pointerId: null,
        startX: 0,
        startY: 0,
        deltaX: 0,
        deltaY: 0,
        tracking: false
      },
      trigger: null,
      focusBvid: null,
      libraryContext: null,
      search: {
        query: '',
        shownQuery: '',
        page: 0,
        total: 0,
        hasMore: false,
        items: [],
        nodes: new Map(),
        timer: null,
        controller: null,
        token: 0,
        loading: false,
        error: null
      }
    };
  let events:AbortController|null=null;
  const { later, frame, cancelScheduled } = createSessionTimers();
  function safeText(value:unknown,fallback='未知'){return String(value??'').trim()||fallback;}
  function localCoverUrl(item:{coverLocalPath?:string}|null){const path=(item?.coverLocalPath||'').trim();return path?'/'+path.split('/').filter(Boolean).join('/'):'';}
  function setHidden(target:string|HTMLElement|null,hidden:boolean){const el=typeof target==='string'?document.getElementById(target):target;el?.classList.toggle('is-hidden',hidden);}
    function persistPlaybackPreferences() {
      savePreferences(playbackState.preferences);
    }

    function currentPlaybackItem() {
      return playbackState.items[playbackState.itemIndex] || null;
    }

    function currentPlaybackPart() {
      const item = currentPlaybackItem();
      return item && item.parts ? item.parts[playbackState.partIndex] || null : null;
    }

    function savePlaybackProgress() {
      const art = playbackState.art;
      const part = currentPlaybackPart();
      const prefs = playbackState.preferences;
      if (!art || !part || !prefs) return;
      if (!captureProgress(art, part.fingerprint, prefs)) return;
      persistPlaybackPreferences();
      updateMediaSessionPosition();
    }

    function destroyCurrentArt() {
      stopConnectionFeedback();
      nextPreparation?.abort(); nextPreparation = null;
      if (!playbackState.art) return;
      const art = playbackState.art;
      playbackState.art = null;
      try { art.destroy(true); } catch (error) { console.debug('[Playback] player destroy failed', error); }
      elements.playbackArt.replaceChildren();
    }

    function clearMediaSession() {
      if (!('mediaSession' in navigator)) return;
      try {
        (['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto'] satisfies MediaSessionAction[]).forEach((action) => {
          navigator.mediaSession.setActionHandler(action, null);
        });
        navigator.mediaSession.metadata = null;
      } catch (error) { console.debug('[Playback] media session cleanup failed', error); }
    }

    function destroyPlaybackSession() {
      cancelScheduled();
      playbackState.loadingToken += 1;
      cancelQueueRequests();
      cancelDelivery();
      savePlaybackProgress();
      if (playbackState.progressTimer) clearInterval(playbackState.progressTimer);
      playbackState.progressTimer = null;
      destroyCurrentArt();
      clearMediaSession();
      resetGestures();
      clearQueueView();
      playbackState.userId = null;
      playbackState.mediaId = null;
      playbackState.trigger = null;
      playbackState.focusBvid = null;
      playbackState.libraryContext = null;
    }

    function loadArtplayer(): Promise<typeof ArtplayerInstance> {
      if (window.Artplayer) return Promise.resolve(window.Artplayer);
      if (artplayerLoader) return artplayerLoader;
      artplayerLoader = new Promise<typeof ArtplayerInstance>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/assets/vendor/artplayer-5.4.0.js';
        script.async = true;
        script.dataset.bfbArtplayer = '5.4.0';
        script.addEventListener('load', () => {
          if (window.Artplayer) resolve(window.Artplayer);
          else reject(new Error('播放器脚本加载完成但未能初始化'));
        }, { once:true });
        script.addEventListener('error', () => {
          script.remove();
          reject(new Error('播放器资源加载失败，请重试；如果仍无法打开，请检查网络或服务状态。'));
        }, { once:true });
        document.head.appendChild(script);
      }).catch((error) => {
        artplayerLoader = null;
        throw error;
      });
      return artplayerLoader;
    }

    const { setPlaybackMessage, hidePlaybackMessage, stopConnectionFeedback,
      advanceConnectionFeedback, beginConnectionFeedback } = createConnectionFeedback(
        elements, setHidden, () => playbackState.loadingToken);

    function prepareNextPlayback(item: Item, part: Part) {
      if (document.hidden || playbackState.deliveryMode === 'proxy') return;
      const nextItem = playbackState.partIndex + 1 < item.parts.length ? item
        : playbackState.continuous ? playbackState.items[playbackState.itemIndex + 1] : undefined;
      const nextPart = nextItem === item ? item.parts[item.parts.indexOf(part) + 1] : nextItem?.parts[0];
      if (!nextItem || !nextPart) return;
      nextPreparation?.abort(); const own = new AbortController(); nextPreparation = own;
      const url = `/api/users/${encodeURIComponent(nextItem.source.userId)}/favorites/${nextItem.source.mediaId}/playback/files/${nextPart.fileId}/prepare`;
      void api.silent(url, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'link'}),signal:own.signal})
        .catch(() => { if (!own.signal.aborted) console.debug('[Playback] next-link preparation unavailable'); })
        .finally(() => { if (nextPreparation === own) nextPreparation = null; });
    }

    function playbackCoverUrl(item: Item | null) {
      return localCoverUrl(item) || (item && item.cover ? String(item.cover).replace('http://', 'https://') : '');
    }

  const actions: PlaybackPorts = {
    playbackState, elements, document, fetchJson, fetchJsonSilent, later, frame,
    safeText, setHidden, localCoverUrl, persistPlaybackPreferences, currentPlaybackItem, currentPlaybackPart,
    savePlaybackProgress, destroyCurrentArt, loadArtplayer, prepareNextPlayback, playbackCoverUrl, stepPlayback,
    setPlaybackMessage, hidePlaybackMessage, stopConnectionFeedback, advanceConnectionFeedback, beginConnectionFeedback,
    // The modules are wired once. Cross-module calls only run after the player opens.
    playCurrentSelection: (...args) => playCurrentSelection(...args),
    syncPlaybackQueueSelection: options => syncPlaybackQueueSelection(options),
    setupPlaybackQueueObserver: () => setupPlaybackQueueObserver(),
    updatePlaybackNow: () => updatePlaybackNow(),
  };
  const { playbackQueueApiPath, playbackFileApiPath, playbackSourceApiPath } = createRoutes(actions);
  const { resetGestures,
    isPlaybackMobileLayout, isPlaybackImmersiveActive, setPlaybackQueueDrawer,
    syncPlaybackImmersiveMode, setPlaybackMobilePortraitMode, handlePlaybackSwipeStart,
    handlePlaybackSwipeMove, handlePlaybackSwipeEnd, handlePlaybackSwipeCancel,
  } = createGestures(actions);
  const { clearQueueView, cancelQueueRequests,
    updatePlaybackQueueFeedback, syncPlaybackQueueSelection, setupPlaybackQueueObserver,
    applyPlaybackQueuePage, renderPlaybackQueue, selectPlaybackQueuePosition,
    clearPlaybackSearch, schedulePlaybackSearch,
  } = createQueueBrowser({...actions, isPlaybackMobileLayout, isPlaybackImmersiveActive, setPlaybackQueueDrawer, playbackQueueApiPath});
  const {
    updatePlaybackNavigation, renderPlaybackMetadata, updatePlaybackNow,
    updateMediaSessionPosition, setupMediaSession,
  } = createMediaControls({...actions, renderPlaybackQueue, playbackFileApiPath});
  const { cancelDelivery, playCurrentSelection } = createPlayer({...actions, renderPlaybackMetadata, updateMediaSessionPosition, setupMediaSession, playbackFileApiPath, playbackSourceApiPath});

    async function stepPlayback(direction: number, fromEnded = false) {
      const token = playbackState.loadingToken;
      const item = currentPlaybackItem();
      if (!item) return;
      try {
        savePlaybackProgress();
        if (direction > 0) {
          if (playbackState.partIndex + 1 < item.parts.length) {
            playbackState.partIndex += 1;
            await playCurrentSelection(true);
            return;
          }
          const nextPosition = Number(item.queuePosition || 0) + 1;
          if (playbackState.mode !== 'single' && nextPosition <= playbackState.total) {
            await selectPlaybackQueuePosition(nextPosition, 0, true);
            return;
          }
          if (fromEnded) setPlaybackMessage('已播放到收藏夹末尾', '你可以选择队列中的视频重新播放。', { retry:false, skip:false });
          return;
        }
        if (playbackState.partIndex > 0) {
          playbackState.partIndex -= 1;
          await playCurrentSelection(true);
          return;
        }
        const previousPosition = Number(item.queuePosition || 0) - 1;
        if (playbackState.mode !== 'single' && previousPosition >= 1) {
          await selectPlaybackQueuePosition(previousPosition, Number.MAX_SAFE_INTEGER, true);
        }
      } catch (error) {
        if (token !== playbackState.loadingToken) return;
        setPlaybackMessage('无法读取下一页队列', error instanceof Error ? error.message : String(error), { retry:true, skip:false });
      }
    }

    function skipCurrentPlaybackVideo() {
      const token = playbackState.loadingToken;
      const item = currentPlaybackItem();
      if (!item) return;
      savePlaybackProgress();
      const nextPosition = Number(item.queuePosition || 0) + 1;
      if (playbackState.mode !== 'single' && nextPosition <= playbackState.total) {
        selectPlaybackQueuePosition(nextPosition, 0, true).catch((error) => {
          if (token !== playbackState.loadingToken) return;
          setPlaybackMessage('无法读取下一页队列', error instanceof Error ? error.message : String(error), { retry:true, skip:false });
        });
        return;
      }
      setPlaybackMessage('已到收藏夹末尾', '当前没有下一条可播放归档。', { retry:false, skip:false });
    }

    async function refreshLibraryPlaybackSelection(autoplay = true) {
      const current = currentPlaybackItem();
      const bvid = current?.bvid || playbackState.focusBvid;
      if (playbackState.mode !== 'library' || !bvid) throw new Error('归档库播放上下文已经失效');
      const previousFingerprint = currentPlaybackPart()?.fingerprint;
      if (playbackState.queueController) playbackState.queueController.abort();
      const controller = new AbortController();
      playbackState.queueController = controller;
      const token = ++playbackState.queueToken;
      playbackState.queueLoading = true;
      playbackState.queueLoadingDirection = null;
      playbackState.queueError = null;
      playbackState.queuePromise = null;
      try {
        const data = parsePlaybackQueuePage(await fetchJson(
          playbackQueueApiPath('/playback-queue?focusBvid=' + encodeURIComponent(bvid) + '&pageSize=' + playbackState.pageSize),
          { signal:controller.signal }
        ));
        if (token !== playbackState.queueToken) return;
        applyPlaybackQueuePage(data, { reset:true, selectedBvid:bvid, render:false });
        const selected = currentPlaybackItem();
        const previousPartIndex = selected?.parts.findIndex((part) => part.fingerprint === previousFingerprint) ?? -1;
        playbackState.partIndex = previousPartIndex >= 0 ? previousPartIndex : 0;
        renderPlaybackQueue(true);
        await playCurrentSelection(autoplay);
      } finally {
        if (token === playbackState.queueToken) {
          playbackState.queueLoading = false;
          playbackState.queueLoadingDirection = null;
          if (playbackState.queueController === controller) playbackState.queueController = null;
          updatePlaybackQueueFeedback();
        }
      }
    }

    async function retryCurrentPlayback() {
      try {
        if (playbackState.mode === 'library') {
          await refreshLibraryPlaybackSelection(true);
          return;
        }
        if (currentPlaybackPart()) {
          await playCurrentSelection(true);
          return;
        }
        if (playbackState.focusBvid) await openArchivePlayback(playbackState.focusBvid, playbackState.trigger);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setPlaybackMessage('无法重新读取播放来源', error instanceof Error ? error.message : String(error), { retry:true, skip:true });
      }
    }

    async function openArchiveLibraryPlayback(bvid: string, trigger: HTMLElement | null, libraryContext: ArchiveContext) {
      if (!bvid) return;
      destroyPlaybackSession();
      playbackState.mode = 'library';
      playbackState.libraryContext = libraryContext;
      playbackState.pageSize = 50;
      playbackState.preferences = loadPlaybackPreferences();
      playbackState.continuous = playbackState.preferences.continuous;
      playbackState.trigger = trigger || null;
      playbackState.focusBvid = bvid;
      openModal('playbackModal', trigger);
      setPlaybackQueueDrawer(false);
      if (syncPlaybackImmersiveMode()) {
        later(() => elements.closePlaybackImmersiveBtn.focus({ preventScroll:true }), 0);
      }
      elements.playbackQueueHeading.textContent = '归档库顺序';
      setPlaybackMessage('正在准备归档库队列', '将按照当前目录、筛选、搜索和排序读取本地可播放归档。', { retry:false, skip:false });
      const controller = new AbortController();
      playbackState.queueController = controller;
      const token = ++playbackState.queueToken;
      try {
        const data = parsePlaybackQueuePage(await fetchJson(
          playbackQueueApiPath('/playback-queue?focusBvid=' + encodeURIComponent(bvid) + '&pageSize=' + playbackState.pageSize),
          { signal:controller.signal }
        ));
        if (token !== playbackState.queueToken) return;
        applyPlaybackQueuePage(data, { reset:true, selectedBvid:bvid, render:false });
        playbackState.partIndex = 0;
        playbackState.progressTimer = setInterval(savePlaybackProgress, 5000);
        await playCurrentSelection(true);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        if (token !== playbackState.queueToken) return;
        setPlaybackMessage('无法打开归档库播放器', error instanceof Error ? error.message : String(error), { retry:true, skip:false });
      } finally {
        if (token === playbackState.queueToken) playbackState.queueController = null;
      }
    }

    async function openArchivePlayback(bvid: string, trigger: HTMLElement | null) {
      const context=favoriteContext();
      if (!context || !bvid) return;
      destroyPlaybackSession();
      playbackState.mode = 'favorite';
      playbackState.libraryContext = null;
      playbackState.userId = context.userId;
      playbackState.mediaId = context.mediaId;
      playbackState.pageSize = 50;
      playbackState.preferences = loadPlaybackPreferences();
      playbackState.continuous = playbackState.preferences.continuous;
      playbackState.trigger = trigger || null;
      playbackState.focusBvid = bvid;
      openModal('playbackModal', trigger);
      setPlaybackQueueDrawer(false);
      if (syncPlaybackImmersiveMode()) {
        later(() => elements.closePlaybackImmersiveBtn.focus({ preventScroll:true }), 0);
      }
      setPlaybackMessage('正在准备播放队列', '只会列出当前收藏夹中已通过远端确认的归档视频。', { retry:false, skip:false });
      const controller = new AbortController();
      playbackState.queueController = controller;
      const token = ++playbackState.queueToken;
      try {
        const data = parsePlaybackQueuePage(await fetchJson(
          '/api/users/' + encodeURIComponent(playbackState.userId || '') +
          '/favorites/' + playbackState.mediaId +
          '/playback-queue?focusBvid=' + encodeURIComponent(bvid) + '&pageSize=' + playbackState.pageSize,
          { signal:controller.signal }
        ));
        if (token !== playbackState.queueToken) return;
        applyPlaybackQueuePage(data, { reset:true, selectedBvid:bvid, render:false });
        const foundIndex = playbackState.items.findIndex((item) => item.bvid === bvid);
        playbackState.itemIndex = foundIndex >= 0 ? foundIndex : 0;
        playbackState.partIndex = 0;
        playbackState.progressTimer = setInterval(savePlaybackProgress, 5000);
        await playCurrentSelection(true);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        if (token !== playbackState.queueToken) return;
        setPlaybackMessage('无法打开归档播放器', error instanceof Error ? error.message : String(error), { retry:true, skip:false });
      } finally {
        if (token === playbackState.queueToken) playbackState.queueController = null;
      }
    }

  function init() {
    if(events)return;events=new AbortController();const signal=events.signal;
    document.addEventListener('visibilitychange', () => { if (document.hidden) nextPreparation?.abort(); }, {signal});
    function listen<K extends keyof HTMLElementEventMap>(element:HTMLElement,type:K,callback:(event:HTMLElementEventMap[K])=>void){element.addEventListener(type,callback,{signal});}
    listen(elements.closePlaybackBtn, 'click', () => closeModal('playbackModal'));
    listen(elements.closePlaybackImmersiveBtn, 'click', () => closeModal('playbackModal'));
    listen(elements.playbackImmersiveQueueBtn, 'click', () => setPlaybackQueueDrawer(!playbackState.drawerOpen));
    listen(elements.playbackImmersiveExitBtn, 'click', () => setPlaybackMobilePortraitMode(false));
    listen(elements.playbackMobilePortraitBtn, 'click', () => {
      const enabled = !playbackState.preferences || playbackState.preferences.mobilePortraitMode !== false;
      setPlaybackMobilePortraitMode(!enabled);
    });
    listen(elements.playbackDrawerBackdrop, 'click', () => setPlaybackQueueDrawer(false));
    listen(elements.playbackQueueCloseBtn, 'click', () => setPlaybackQueueDrawer(false));
    const playbackStage = elements.playbackStage;
    listen(playbackStage, 'pointerdown', handlePlaybackSwipeStart);
    listen(playbackStage, 'pointermove', handlePlaybackSwipeMove);
    listen(playbackStage, 'pointerup', handlePlaybackSwipeEnd);
    listen(playbackStage, 'pointercancel', handlePlaybackSwipeCancel);
    listen(playbackStage, 'lostpointercapture', handlePlaybackSwipeCancel);
    listen(elements.playbackPreviousBtn, 'click', () => stepPlayback(-1));
    listen(elements.playbackNextBtn, 'click', () => stepPlayback(1));
    listen(elements.playbackSearchInput, 'input', schedulePlaybackSearch);
    listen(elements.playbackSearchClearBtn, 'click', () => {
      clearPlaybackSearch();
      elements.playbackSearchInput.focus({ preventScroll:true });
    });
    const handlePlaybackViewportChange = () => {
      if (!elements.playbackModal.classList.contains('active')) return;
      syncPlaybackImmersiveMode();
    };
    window.matchMedia('(max-width: 720px)').addEventListener('change', handlePlaybackViewportChange, {signal});
    window.matchMedia('(orientation: portrait)').addEventListener('change', handlePlaybackViewportChange, {signal});
    listen(elements.playbackContinuousBtn, 'click', () => {
      playbackState.continuous = !playbackState.continuous;
      if (playbackState.preferences) playbackState.preferences.continuous = playbackState.continuous;
      persistPlaybackPreferences();
      updatePlaybackNavigation();
    });
    listen(elements.playbackRetryBtn, 'click', retryCurrentPlayback);
    listen(elements.playbackSkipBtn, 'click', skipCurrentPlaybackVideo);

  }
  function destroy(){destroyPlaybackSession();events?.abort();events=null;}
  return {init,destroy,deactivate:destroyPlaybackSession,open:openArchivePlayback,openLibrary:openArchiveLibraryPlayback,preparePlayer:loadArtplayer,
    closeDrawer:()=>setPlaybackQueueDrawer(false),get drawerOpen(){return playbackState.drawerOpen;},
    configure(value:{deliveryMode:string;alistBrowserConfigured:boolean}){playbackState.deliveryMode=value.deliveryMode;playbackState.alistBrowserConfigured=value.alistBrowserConfigured;}};
}
