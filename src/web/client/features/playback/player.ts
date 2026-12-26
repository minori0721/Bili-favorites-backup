import type ArtplayerInstance from 'artplayer';
import { loadPlaybackPreferences } from './preferences.js';
import { type Part } from './queue.js';
import { createPlaybackAttemptId, playbackStreamUrl } from './connection.js';
import { parsePlaybackDelivery, parsePlaybackMetadata } from '../../../../shared/api/playback-queue.js';
import {
  decidePlaybackMediaError, resolvePlaybackDeliveryViewStatus,
} from '../../../../shared/playback-policy.js';
import { bindPlaybackAccessibility } from './accessibility.js';
import type { PlaybackPorts } from './view.js';
import type { createRoutes } from './routes.js';
import type { createMediaControls } from './media-controls.js';

type Dependencies = Pick<PlaybackPorts,
  'persistPlaybackPreferences' | 'currentPlaybackItem' | 'currentPlaybackPart'
  | 'savePlaybackProgress' | 'destroyCurrentArt' | 'loadArtplayer' | 'prepareNextPlayback'
  | 'playbackCoverUrl' | 'updatePlaybackNow' | 'stepPlayback' | 'fetchJson' | 'fetchJsonSilent'
  | 'elements' | 'playbackState' | 'safeText' | 'later' | 'setPlaybackMessage'
  | 'hidePlaybackMessage' | 'advanceConnectionFeedback' | 'beginConnectionFeedback'>
  & Pick<ReturnType<typeof createRoutes>, 'playbackFileApiPath' | 'playbackSourceApiPath'>
  & Pick<ReturnType<typeof createMediaControls>, 'renderPlaybackMetadata'
  | 'updateMediaSessionPosition' | 'setupMediaSession'>;

export function createPlayer(deps: Dependencies) {
  const {
    persistPlaybackPreferences, currentPlaybackItem, currentPlaybackPart, savePlaybackProgress,
    destroyCurrentArt, loadArtplayer, prepareNextPlayback, playbackCoverUrl,
    renderPlaybackMetadata, updatePlaybackNow, updateMediaSessionPosition, setupMediaSession,
    playbackFileApiPath, playbackSourceApiPath, stepPlayback, fetchJson, fetchJsonSilent,
    elements, playbackState, safeText, later, setPlaybackMessage, hidePlaybackMessage,
    advanceConnectionFeedback, beginConnectionFeedback,
  } = deps;

  async function pollPlaybackDelivery(attemptId: string, token: number) {
    if (playbackState.deliveryController) playbackState.deliveryController.abort();
    const controller = new AbortController();
    playbackState.deliveryController = controller;
    const delays = [250, 500, 1000, 2000, 2000, 2000, 2000];
    try {
      for (const delay of delays) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          const timer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, delay);
          controller.signal.addEventListener('abort', onAbort, { once:true });
        });
        if (token !== playbackState.loadingToken || attemptId !== playbackState.deliveryAttemptId) return;
        const data = parsePlaybackDelivery(await fetchJson(playbackSourceApiPath('/playback/delivery/' + attemptId), { signal:controller.signal }));
        if (token !== playbackState.loadingToken || attemptId !== playbackState.deliveryAttemptId) return;
        playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
          playbackState.deliveryStatus,
          data.status || 'pending',
          false
        );
        playbackState.cachedDirect = data.cachedDirect;
        if (data.status === 'direct' || data.status === 'proxy') advanceConnectionFeedback('buffer');
        renderPlaybackMetadata();
        if (data.status && data.status !== 'pending') return;
      }
      if (token === playbackState.loadingToken && attemptId === playbackState.deliveryAttemptId) {
        playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
          playbackState.deliveryStatus,
          'unknown',
          true
        );
        renderPlaybackMetadata();
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError') && token === playbackState.loadingToken
        && attemptId === playbackState.deliveryAttemptId) {
        playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
          playbackState.deliveryStatus,
          'unknown',
          true
        );
        renderPlaybackMetadata();
      }
    } finally {
      if (playbackState.deliveryController === controller) playbackState.deliveryController = null;
    }
  }

  function browserSupportsHevc(video: HTMLVideoElement) {
    if (!video || typeof video.canPlayType !== 'function') return false;
    try {
      return Boolean(video.canPlayType('video/mp4; codecs="hvc1"')
        || video.canPlayType('video/mp4; codecs="hev1"'));
    } catch (_) {
      return false;
    }
  }

  async function finalizePlaybackDelivery(attemptId: string, token: number) {
    if (playbackState.deliveryController) playbackState.deliveryController.abort();
    const controller = new AbortController();
    playbackState.deliveryController = controller;
    playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
      playbackState.deliveryStatus,
      'unknown',
      true
    );
    renderPlaybackMetadata();
    try {
      const data = parsePlaybackDelivery(await fetchJson(playbackSourceApiPath('/playback/delivery/' + attemptId), { signal:controller.signal }));
      if (token !== playbackState.loadingToken || attemptId !== playbackState.deliveryAttemptId) return;
      playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
        playbackState.deliveryStatus,
        data.status || 'pending',
        true
      );
      playbackState.cachedDirect = data.cachedDirect;
      renderPlaybackMetadata();
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError') && token === playbackState.loadingToken
        && attemptId === playbackState.deliveryAttemptId) {
        playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
          playbackState.deliveryStatus,
          'unknown',
          true
        );
        renderPlaybackMetadata();
      }
    } finally {
      if (playbackState.deliveryController === controller) playbackState.deliveryController = null;
    }
  }

  function showFinalPlaybackError(title: string, detail: string, attemptId: string, token: number) {
    playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(
      playbackState.deliveryStatus,
      'unknown',
      true
    );
    renderPlaybackMetadata();
    setPlaybackMessage(title, detail, { retry:true, skip:true });
    void finalizePlaybackDelivery(attemptId, token);
  }

  async function reportPlaybackMediaMetadata(part: Part, art: ArtplayerInstance, token: number, retryAttempt = 0) {
    if (!part || part.actualWidth || part.actualHeight || playbackState.metadataReported.has(part.fingerprint)
      || playbackState.metadataReporting.has(part.fingerprint) || playbackState.metadataRetryTimers.has(part.fingerprint)) return;
    const width = Number(art.video && art.video.videoWidth || 0);
    const height = Number(art.video && art.video.videoHeight || 0);
    const duration = Number(art.duration || 0);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16
      || !Number.isFinite(duration) || duration <= 0) return;
    playbackState.metadataReporting.add(part.fingerprint);
    const controller = new AbortController();
    playbackState.metadataControllers.set(part.fingerprint, controller);
    try {
      const data = parsePlaybackMetadata(await fetchJsonSilent(playbackFileApiPath(part, '/media-metadata'), {
        method:'PUT',
        headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ fingerprint:part.fingerprint, width, height, duration }),
        signal:controller.signal
      }));
      if (token !== playbackState.loadingToken || currentPlaybackPart() !== part) return;
      const metadata = data.mediaMetadata || { width, height, duration, source:'browser' };
      part.actualWidth = Number(metadata.width || width);
      part.actualHeight = Number(metadata.height || height);
      part.actualQuality = String(data.actualQuality || '');
      part.quality = part.actualQuality;
      part.mediaMetadataSource = metadata.source || 'browser';
      playbackState.metadataReported.add(part.fingerprint);
      updatePlaybackNow();
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError') && retryAttempt < 1
        && token === playbackState.loadingToken && currentPlaybackPart() === part) {
        const timer = setTimeout(() => {
          playbackState.metadataRetryTimers.delete(part.fingerprint);
          if (token === playbackState.loadingToken && currentPlaybackPart() === part) {
            void reportPlaybackMediaMetadata(part, art, token, retryAttempt + 1);
          }
        }, 3000);
        playbackState.metadataRetryTimers.set(part.fingerprint, timer);
      }
    } finally {
      if (playbackState.metadataControllers.get(part.fingerprint) === controller) {
        playbackState.metadataControllers.delete(part.fingerprint);
        playbackState.metadataReporting.delete(part.fingerprint);
      }
    }
  }

  async function playCurrentSelection(autoplay: boolean, options: {forceProxy?: boolean; resumeTime?: number; attemptId?: string; refreshDirect?:boolean} = {}) {
    const item = currentPlaybackItem();
    const part = currentPlaybackPart();
    if (!item || !part) {
      setPlaybackMessage('没有可播放文件', '该条目的远端文件状态可能已经变化。', { retry:false, skip:true });
      return;
    }
    const forceProxy = playbackState.deliveryMode === 'proxy' || options.forceProxy === true;
    const resumeTime = Number(options.resumeTime || 0);
    const attemptId = options.attemptId || createPlaybackAttemptId();
    const token = ++playbackState.loadingToken;
    playbackState.metadataControllers.forEach((controller) => controller.abort());
    playbackState.metadataControllers.clear();
    playbackState.metadataReporting.clear();
    playbackState.metadataRetryTimers.forEach((timer) => clearTimeout(timer));
    playbackState.metadataRetryTimers.clear();
    if (playbackState.deliveryController) playbackState.deliveryController.abort();
    playbackState.deliveryController = null;
    const previousDeliveryStatus = attemptId === playbackState.deliveryAttemptId
      ? playbackState.deliveryStatus
      : 'pending';
    playbackState.deliveryAttemptId = attemptId;
    playbackState.cachedDirect = false;
    playbackState.deliveryStatus = resolvePlaybackDeliveryViewStatus(previousDeliveryStatus, 'pending', false);
    destroyCurrentArt();
    updatePlaybackNow();
    void pollPlaybackDelivery(attemptId, token);
    beginConnectionFeedback(token);
    try {
      const Artplayer = await loadArtplayer();
      if (token !== playbackState.loadingToken) return;
      advanceConnectionFeedback('address');
      const prefs = playbackState.preferences || loadPlaybackPreferences();
      const videoAttributes: {preload:'metadata'; playsinline:string; 'webkit-playsinline':string; referrerpolicy:string} = {preload:'metadata', playsinline:'', 'webkit-playsinline':'', referrerpolicy:'no-referrer'};
      const playerOptions = {
        container: elements.playbackArt,
        url: playbackStreamUrl(part, forceProxy, attemptId, options.refreshDirect),
        title: safeText(item.title || item.bvid, '归档视频'),
        poster: playbackCoverUrl(item),
        theme: '#39C5BB',
        volume: prefs.volume,
        muted: prefs.muted,
        autoplay: Boolean(autoplay),
        playbackRate: true,
        aspectRatio: true,
        setting: true,
        pip: true,
        fullscreen: true,
        fullscreenWeb: true,
        playsInline: true,
        autoOrientation: true,
        hotkey: true,
        mutex: true,
        moreVideoAttr: videoAttributes
      };
      const art = new Artplayer(playerOptions);
      playbackState.art = art;
      bindPlaybackAccessibility(art);
      function listenToPlayer(event: string, handler: () => void) {
        art.on(event, () => {
          if (token === playbackState.loadingToken && playbackState.art === art) handler();
        });
      }
      art.playbackRate = prefs.rate;
      let fallbackStarted = false;
      listenToPlayer('video:loadedmetadata', () => {
        if (token !== playbackState.loadingToken) return;
        const isPortrait = Number(art.video.videoHeight || 0) > Number(art.video.videoWidth || 0);
        elements.playbackStage.classList.toggle('is-portrait', isPortrait);
        const saved = prefs.progress && prefs.progress[part.fingerprint];
        const savedTime = Number(saved && saved.time || 0);
        const duration = Number(art.duration || 0);
        if (resumeTime > 0 && duration - resumeTime > 1) art.currentTime = resumeTime;
        else if (savedTime >= 10 && duration - savedTime >= 15) art.currentTime = savedTime;
        if (!autoplay || art.video.paused) hidePlaybackMessage();
        else advanceConnectionFeedback('buffer');
        updateMediaSessionPosition();
        void reportPlaybackMediaMetadata(part, art, token);
      });
      let nextPrepared = false;
      listenToPlayer('video:canplay', () => {
        hidePlaybackMessage();
        if (!nextPrepared) { nextPrepared = true; prepareNextPlayback(item, part); }
      });
      listenToPlayer('video:playing', hidePlaybackMessage);
      listenToPlayer('video:pause', savePlaybackProgress);
      listenToPlayer('video:volumechange', () => {
        prefs.volume = Number(art.volume || 0);
        prefs.muted = Boolean(art.muted);
        persistPlaybackPreferences();
      });
      listenToPlayer('video:ratechange', () => {
        prefs.rate = Number(art.playbackRate || 1);
        persistPlaybackPreferences();
        updateMediaSessionPosition();
      });
      listenToPlayer('video:play', () => {
        try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; } catch (error) { console.debug('[Playback] media session play state skipped', error); }
      });
      listenToPlayer('video:pause', () => {
        try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; } catch (error) { console.debug('[Playback] media session pause state skipped', error); }
      });
      listenToPlayer('video:ended', () => {
        if (prefs.progress) delete prefs.progress[part.fingerprint];
        persistPlaybackPreferences();
        if (playbackState.continuous) stepPlayback(1, true);
      });
      listenToPlayer('video:error', async () => {
        if (token !== playbackState.loadingToken || fallbackStarted) return;
        const mediaErrorCode = Number(art.video && art.video.error && art.video.error.code || 0);
        const action = decidePlaybackMediaError({
          mediaErrorCode,
          forceProxy,
          fallbackStarted,
          actualCodec:part.codec,
          requestedCodec:part.requestedCodec,
          browserSupportsHevc:browserSupportsHevc(art.video)
        });
        if (action === 'ignore') return;
        if (action === 'proxy') {
          fallbackStarted = true;
          const failedAt = Number(art.currentTime || 0);
          if (!options.refreshDirect) {
            await finalizePlaybackDelivery(attemptId, token);
            if (token !== playbackState.loadingToken) return;
            if (playbackState.cachedDirect) {
              setPlaybackMessage('正在更新播放地址', '重新获取地址后继续播放。', {retry:false,skip:false});
              later(() => { if (token === playbackState.loadingToken) void playCurrentSelection(true, {refreshDirect:true,resumeTime:failedAt}); }, 0);
              return;
            }
          }
          setPlaybackMessage('网盘直连暂时不可用', '正在切换为 BFB 代理播放。', { retry:false, skip:false });
          later(() => {
            if (token !== playbackState.loadingToken) return;
            void playCurrentSelection(true, { forceProxy:true, resumeTime:failedAt, attemptId });
          }, 0);
          return;
        }
        if (action === 'hevc') {
          const actualHevc = /hevc|h.265|h265|hev1|hvc1/i.test(String(part.codec || ''));
          showFinalPlaybackError(
            actualHevc ? '当前浏览器无法解码HEVC' : '此旧归档可能使用HEVC',
            actualHevc
              ? '请使用支持HEVC的Edge、Safari、系统浏览器或远端存储客户端。本项目不会转码视频。'
              : '该文件的下载目标为HEVC，但旧记录尚无实际编码。当前浏览器未报告HEVC支持，切换代理也不会改变编码。',
            attemptId,
            token
          );
          return;
        }
        if (action === 'decode') {
          showFinalPlaybackError(
            '归档视频解码失败',
            '当前浏览器无法解码该媒体，或文件使用了尚未识别的编码。BFB代理不会转码视频。',
            attemptId,
            token
          );
          return;
        }
        showFinalPlaybackError(
          forceProxy ? '归档视频传输失败' : '归档视频无法直接播放',
          forceProxy
            ? '网盘直连和BFB代理均未能提供浏览器可播放的媒体数据。'
            : '文件可能暂时不可见、会话已过期，或当前浏览器不支持此媒体来源。',
          attemptId,
          token
        );
      });
      setupMediaSession(item, part);
    } catch (error) {
      if (token !== playbackState.loadingToken) return;
      setPlaybackMessage('播放器初始化失败', error instanceof Error ? error.message : String(error), { retry:true, skip:true });
    }
  }

  function cancelDelivery() {
    if (playbackState.deliveryController) playbackState.deliveryController.abort();
    playbackState.deliveryController = null;
    playbackState.deliveryAttemptId = null;
    playbackState.deliveryStatus = 'pending';
    playbackState.metadataReported.clear();
    playbackState.metadataReporting.clear();
    playbackState.metadataControllers.forEach((controller) => controller.abort());
    playbackState.metadataControllers.clear();
    playbackState.metadataRetryTimers.forEach((timer) => clearTimeout(timer));
    playbackState.metadataRetryTimers.clear();
  }

  return { cancelDelivery, playCurrentSelection };
}
