import { type Item, type Part } from './queue.js';
import { playbackQualityLabel, playbackCodecLabel } from './labels.js';
import type { PlaybackPorts } from './view.js';
import type { createRoutes } from './routes.js';
import type { createQueueBrowser } from './queue-browser.js';

type Dependencies = Pick<PlaybackPorts,
  'currentPlaybackItem' | 'currentPlaybackPart' | 'savePlaybackProgress'
  | 'playbackCoverUrl' | 'playCurrentSelection' | 'stepPlayback' | 'document' | 'elements'
  | 'playbackState' | 'safeText' | 'setHidden'>
  & Pick<ReturnType<typeof createRoutes>, 'playbackFileApiPath'>
  & Pick<ReturnType<typeof createQueueBrowser>, 'renderPlaybackQueue'>;

export function createMediaControls(deps: Dependencies) {
  const {
    currentPlaybackItem, currentPlaybackPart, savePlaybackProgress, playbackCoverUrl,
    renderPlaybackQueue, playCurrentSelection, playbackFileApiPath, stepPlayback, document,
    elements, playbackState, safeText, setHidden,
  } = deps;

  function updatePlaybackNavigation() {
    const item = currentPlaybackItem();
    const queuePosition = Number(item && item.queuePosition || 0);
    const hasPrevious = Boolean(item) && (playbackState.partIndex > 0
      || (playbackState.mode !== 'single' ? queuePosition > 1 : playbackState.itemIndex > 0));
    const hasNext = item !== null && (playbackState.partIndex + 1 < item.parts.length
      || (playbackState.mode !== 'single' ? queuePosition < playbackState.total : playbackState.itemIndex + 1 < playbackState.items.length));
    elements.playbackPreviousBtn.disabled = !hasPrevious;
    elements.playbackNextBtn.disabled = !hasNext;
    const continuous = elements.playbackContinuousBtn;
    continuous.classList.toggle('active', playbackState.continuous);
    continuous.setAttribute('aria-pressed', String(playbackState.continuous));
  }

  function renderPlaybackParts() {
    const host = elements.playbackPartList;
    host.replaceChildren();
    const item = currentPlaybackItem();
    if (!item) return;
    item.parts.forEach((part, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'playback-part-button' + (index === playbackState.partIndex ? ' active' : '');
      button.setAttribute('aria-pressed', String(index === playbackState.partIndex));
      button.textContent = part.label || ('P' + (index + 1));
      const detail = [playbackQualityLabel(part), playbackCodecLabel(part)].filter(Boolean).join(' · ');
      button.title = detail || button.textContent;
      button.addEventListener('click', () => {
        if (index === playbackState.partIndex) return;
        savePlaybackProgress();
        playbackState.partIndex = index;
        playCurrentSelection(true);
      });
      host.appendChild(button);
    });
  }

  function playbackDeliveryLabel() {
    if (playbackState.deliveryStatus === 'direct') return '网盘直连';
    if (playbackState.deliveryStatus === 'proxy') return 'BFB代理';
    if (playbackState.deliveryStatus === 'unknown') return '传输方式未知';
    return '检测传输中';
  }

  function playbackOpenInAlistUrl(part: Part | null) {
    if (!part || !playbackState.alistBrowserConfigured) return '';
    return playbackFileApiPath(part, '/open-in-alist');
  }

  function renderPlaybackMetadata() {
    const item = currentPlaybackItem();
    const part = currentPlaybackPart();
    const meta = [];
    if (part) {
      meta.push(part.label || ('P' + (playbackState.partIndex + 1)));
      meta.push(playbackQualityLabel(part));
      const codecLabel = playbackCodecLabel(part);
      if (codecLabel) meta.push(codecLabel);
      meta.push(playbackDeliveryLabel());
    }
    if (item && item.partial) meta.push('部分备份');
    const nowMeta = elements.playbackNowMeta;
    nowMeta.replaceChildren(document.createTextNode(meta.join(' · ')));
    const alistUrl = playbackOpenInAlistUrl(part);
    if (alistUrl) {
      nowMeta.appendChild(document.createTextNode(' · '));
      const link = document.createElement('a');
      link.href = alistUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '在网盘中查看 ↗';
      nowMeta.appendChild(link);
    }
    const immersiveAlist = elements.playbackImmersiveAlistLink;
    if (alistUrl) immersiveAlist.href = alistUrl;
    else immersiveAlist.removeAttribute('href');
    setHidden(immersiveAlist, !alistUrl);
    elements.playbackImmersiveTitle.textContent = item ? safeText(item.title || item.bvid, '未知视频') : '未选择视频';
    elements.playbackImmersiveDetail.textContent = meta.join(' · ');
  }

  function updatePlaybackNow() {
    const item = currentPlaybackItem();
    elements.playbackDialogTitle.textContent = item ? safeText(item.title || item.bvid, '收藏夹播放器') : '收藏夹播放器';
    elements.playbackNowTitle.textContent = item ? safeText(item.title || item.bvid, '未知视频') : '未选择视频';
    renderPlaybackMetadata();
    const queuePosition = Number(item && item.queuePosition || 0);
    const position = playbackState.mode !== 'single' && queuePosition
      ? queuePosition + ' / ' + playbackState.total
      : '历史记录';
    const partPosition = item && item.parts && item.parts.length > 1
      ? ' · P' + (playbackState.partIndex + 1) + ' / ' + item.parts.length
      : '';
    elements.playbackImmersivePosition.textContent = position + partPosition;
    renderPlaybackParts();
    renderPlaybackQueue();
    updatePlaybackNavigation();
  }

  function updateMediaSessionPosition() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const art = playbackState.art;
    if (!art) return;
    const duration = Number(art.duration || 0);
    const position = Number(art.currentTime || 0);
    const rate = Number(art.playbackRate || 1);
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: rate > 0 ? rate : 1,
        position: Math.min(duration, Math.max(0, position))
      });
    } catch (error) { console.debug('[Playback] position state update skipped', error); }
  }

  function setupMediaSession(item: Item, part: Part) {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    try {
      const cover = playbackCoverUrl(item);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: safeText(item.title || item.bvid, '归档视频') + (item.parts.length > 1 ? ' · ' + part.label : ''),
        artist: safeText(item.upperName, '未知UP'),
        album: 'BFB 收藏夹归档',
        artwork: cover ? [{ src:cover }] : []
      });
      navigator.mediaSession.setActionHandler('play', () => playbackState.art && playbackState.art.play());
      navigator.mediaSession.setActionHandler('pause', () => playbackState.art && playbackState.art.pause());
      navigator.mediaSession.setActionHandler('previoustrack', () => stepPlayback(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepPlayback(1));
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        if (playbackState.art) playbackState.art.currentTime = Math.max(0, playbackState.art.currentTime - Number(details.seekOffset || 10));
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        if (playbackState.art) playbackState.art.currentTime = Math.min(playbackState.art.duration || Infinity, playbackState.art.currentTime + Number(details.seekOffset || 10));
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (playbackState.art && Number.isFinite(Number(details.seekTime))) playbackState.art.currentTime = Number(details.seekTime);
      });
    } catch (error) { console.debug('[Playback] media session setup skipped', error); }
  }

  return {
    updatePlaybackNavigation, renderPlaybackMetadata, updatePlaybackNow,
    updateMediaSessionPosition, setupMediaSession,
  };
}
