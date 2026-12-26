import { loadPlaybackPreferences } from './preferences.js';
import { requireElement } from '../../shared/dom.js';
import type { PlaybackPorts } from './view.js';

type Dependencies = Pick<PlaybackPorts,
  'persistPlaybackPreferences' | 'syncPlaybackQueueSelection' | 'setupPlaybackQueueObserver'
  | 'stepPlayback' | 'document' | 'elements' | 'playbackState' | 'later'>;

export function createGestures(deps: Dependencies) {
  const {
    persistPlaybackPreferences, syncPlaybackQueueSelection, setupPlaybackQueueObserver,
    stepPlayback, document, elements, playbackState, later,
  } = deps;

  function isPlaybackMobileLayout() {
    return window.matchMedia('(max-width: 720px)').matches;
  }

  function isPlaybackPortraitViewport() {
    return window.matchMedia('(max-width: 720px) and (orientation: portrait)').matches;
  }

  function isPlaybackImmersiveActive() {
    const modal = elements.playbackModal;
    const prefs = playbackState.preferences;
    return Boolean(
      modal.classList.contains('active')
      && prefs
      && prefs.mobilePortraitMode !== false
      && isPlaybackPortraitViewport()
    );
  }

  function syncPlaybackMobileModeButton() {
    const enabled = !playbackState.preferences || playbackState.preferences.mobilePortraitMode !== false;
    const button = elements.playbackMobilePortraitBtn;
    button.classList.toggle('active', enabled);
    button.setAttribute('aria-pressed', String(enabled));
    button.title = enabled ? '沉浸竖屏已开启，设备横屏时自动使用普通布局' : '开启沉浸竖屏';
  }

  function setPlaybackQueueDrawer(open: boolean) {
    const shell = requireElement(document, '.playback-shell', HTMLElement);
    const queue = requireElement(document, '.playback-queue', HTMLElement);
    const queueButton = elements.playbackImmersiveQueueBtn;
    const immersive = isPlaybackImmersiveActive();
    const nextOpen = Boolean(open && immersive);
    if (!nextOpen && queue.contains(document.activeElement) && immersive) {
      queueButton.focus({ preventScroll:true });
    }
    playbackState.drawerOpen = nextOpen;
    shell.classList.toggle('queue-open', nextOpen);
    queueButton.setAttribute('aria-expanded', String(nextOpen));
    if (immersive && !nextOpen) queue.setAttribute('inert', '');
    else queue.removeAttribute('inert');
    queue.setAttribute('aria-hidden', String(immersive && !nextOpen));
    elements.playbackDrawerBackdrop.tabIndex = nextOpen ? 0 : -1;
    setupPlaybackQueueObserver();
    if (nextOpen) {
      syncPlaybackQueueSelection({ forceQueue:true, alignDesktop:true, behavior:'auto' });
    }
  }

  function syncPlaybackImmersiveMode() {
    const shell = requireElement(document, '.playback-shell', HTMLElement);
    const active = isPlaybackImmersiveActive();
    shell.classList.toggle('is-mobile-immersive', active);
    syncPlaybackMobileModeButton();
    if (!active) {
      playbackState.drawerOpen = false;
      shell.classList.remove('queue-open');
      const queue = requireElement(document, '.playback-queue', HTMLElement);
      queue.removeAttribute('inert');
      queue.setAttribute('aria-hidden', 'false');
      elements.playbackImmersiveQueueBtn.setAttribute('aria-expanded', 'false');
      elements.playbackDrawerBackdrop.tabIndex = -1;
      resetPlaybackSwipe();
    } else if (!playbackState.drawerOpen) {
      const queue = requireElement(document, '.playback-queue', HTMLElement);
      queue.setAttribute('inert', '');
      queue.setAttribute('aria-hidden', 'true');
    }
    setupPlaybackQueueObserver();
    return active;
  }

  function setPlaybackMobilePortraitMode(enabled: boolean) {
    if (!playbackState.preferences) playbackState.preferences = loadPlaybackPreferences();
    playbackState.preferences.mobilePortraitMode = Boolean(enabled);
    persistPlaybackPreferences();
    const active = syncPlaybackImmersiveMode();
    if (active) {
      later(() => elements.closePlaybackImmersiveBtn.focus({ preventScroll:true }), 0);
    }
  }

  function resetPlaybackSwipe() {
    const swipe = playbackState.swipe;
    const stage = elements.playbackStage;
    swipe.pointerId = null;
    swipe.startX = 0;
    swipe.startY = 0;
    swipe.deltaX = 0;
    swipe.deltaY = 0;
    swipe.tracking = false;
    stage.classList.remove('is-swiping');
    stage.style.removeProperty('--playback-swipe-offset');
  }

  function playbackSwipeStartsOnControl(target: EventTarget | null) {
    if (!(target instanceof Element)) return true;
    return Boolean(target.closest([
      'button',
      'input',
      'select',
      'textarea',
      'a',
      '[role="button"]',
      '[contenteditable="true"]',
      '.art-controls',
      '.art-setting',
      '.art-selector',
      '.art-contextmenus',
      '.art-info',
      '.art-notice'
    ].join(',')));
  }

  function handlePlaybackSwipeStart(event: PointerEvent) {
    if (!isPlaybackImmersiveActive() || playbackState.drawerOpen || playbackState.swipeChanging) return;
    if (!event.isPrimary || event.button !== 0 || playbackSwipeStartsOnControl(event.target)) return;
    const swipe = playbackState.swipe;
    swipe.pointerId = event.pointerId;
    swipe.startX = event.clientX;
    swipe.startY = event.clientY;
    swipe.deltaX = 0;
    swipe.deltaY = 0;
    swipe.tracking = true;
    try { (event.currentTarget instanceof HTMLElement && event.currentTarget.setPointerCapture(event.pointerId)); } catch (error) { console.debug('[Playback] pointer capture skipped', error); }
  }

  function handlePlaybackSwipeMove(event: PointerEvent) {
    const swipe = playbackState.swipe;
    if (!swipe.tracking || swipe.pointerId !== event.pointerId) return;
    swipe.deltaX = event.clientX - swipe.startX;
    swipe.deltaY = event.clientY - swipe.startY;
    const vertical = Math.abs(swipe.deltaY) > 10 && Math.abs(swipe.deltaY) > Math.abs(swipe.deltaX) * 1.2;
    if (!vertical) return;
    event.preventDefault();
    const stage = elements.playbackStage;
    stage.classList.add('is-swiping');
    const offset = Math.max(-48, Math.min(48, swipe.deltaY * 0.35));
    stage.style.setProperty('--playback-swipe-offset', offset + 'px');
  }

  function handlePlaybackSwipeEnd(event: PointerEvent) {
    const swipe = playbackState.swipe;
    if (!swipe.tracking || swipe.pointerId !== event.pointerId) return;
    const deltaX = swipe.deltaX;
    const deltaY = swipe.deltaY;
    const shouldChange = Math.abs(deltaY) >= 72 && Math.abs(deltaY) > Math.abs(deltaX) * 1.25;
    resetPlaybackSwipe();
    if (!shouldChange || playbackState.swipeChanging) return;
    playbackState.swipeChanging = true;
    void stepPlayback(deltaY < 0 ? 1 : -1).finally(() => {
      playbackState.swipeChanging = false;
    });
  }

  function handlePlaybackSwipeCancel(event: PointerEvent) {
    if (playbackState.swipe.pointerId === event.pointerId) resetPlaybackSwipe();
  }

  function resetGestures() {
    const shell = requireElement(document, '.playback-shell', HTMLElement);
    shell.classList.remove('is-mobile-immersive', 'queue-open');
    const stage = elements.playbackStage;
    stage.classList.remove('is-portrait', 'is-swiping');
    stage.style.removeProperty('--playback-swipe-offset');
    const queue = requireElement(document, '.playback-queue', HTMLElement);
    queue.removeAttribute('inert');
    queue.setAttribute('aria-hidden', 'false');
    elements.playbackImmersiveQueueBtn.setAttribute('aria-expanded', 'false');
    elements.playbackDrawerBackdrop.tabIndex = -1;
    playbackState.drawerOpen = false;
    playbackState.swipeChanging = false;
    playbackState.swipe.pointerId = null;
    playbackState.swipe.tracking = false;
    playbackState.swipe.deltaX = 0;
    playbackState.swipe.deltaY = 0;
  }

  return {
    resetGestures,
    isPlaybackMobileLayout, isPlaybackImmersiveActive, setPlaybackQueueDrawer,
    syncPlaybackImmersiveMode, setPlaybackMobilePortraitMode, handlePlaybackSwipeStart,
    handlePlaybackSwipeMove, handlePlaybackSwipeEnd, handlePlaybackSwipeCancel,
  };
}
