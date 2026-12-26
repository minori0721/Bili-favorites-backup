import { appendUniqueItems, orderedQueue, type QueuePage, type Item } from './queue.js';
import { parsePlaybackQueuePage, parsePlaybackSearchPage } from '../../../../shared/api/playback-queue.js';
import { requireElement } from '../../shared/dom.js';
import type { PlaybackPorts } from './view.js';
import type { createRoutes } from './routes.js';
import type { createGestures } from './gestures.js';

type Dependencies = Pick<PlaybackPorts,
  'currentPlaybackItem' | 'savePlaybackProgress' | 'updatePlaybackNow'
  | 'playCurrentSelection' | 'document' | 'fetchJson' | 'elements' | 'playbackState'
  | 'safeText' | 'setHidden' | 'localCoverUrl' | 'frame'>
  & Pick<ReturnType<typeof createRoutes>, 'playbackQueueApiPath'>
  & Pick<ReturnType<typeof createGestures>, 'isPlaybackMobileLayout' | 'isPlaybackImmersiveActive'
  | 'setPlaybackQueueDrawer'>;

export function createQueueBrowser(deps: Dependencies) {
  const {
    currentPlaybackItem, savePlaybackProgress, isPlaybackMobileLayout,
    isPlaybackImmersiveActive, setPlaybackQueueDrawer, updatePlaybackNow, playCurrentSelection,
    playbackQueueApiPath, document, fetchJson, elements, playbackState, safeText, setHidden,
    localCoverUrl, frame,
  } = deps;

  function playbackQueueRenderKey() {
    return [
      playbackState.userId || '',
      playbackState.mediaId || '',
      playbackState.mode,
      playbackState.libraryContext ? JSON.stringify(playbackState.libraryContext) : '',
      ...Array.from(playbackState.pages.keys()).sort((left, right) => left - right)
    ].join(':');
  }

  function isPlaybackSearchView() {
    return playbackState.mode !== 'single' && Boolean(playbackState.search.shownQuery);
  }

  function playbackPageBounds() {
    const pages = Array.from(playbackState.pages.keys()).sort((left, right) => left - right);
    return {
      first: pages.length ? pages[0] : 1,
      last: pages.length ? pages[pages.length - 1] : 0
    };
  }

  function playbackPageCursor(page: number) {
    return playbackState.pageCursors.get(Number(page || 0)) || null;
  }

  function createPlaybackThumbnail(item: Item) {
    const thumb = document.createElement('span');
    thumb.className = 'playback-queue-thumb';
    const placeholder = document.createElement('span');
    placeholder.className = 'playback-queue-placeholder';
    placeholder.textContent = 'B';
    placeholder.setAttribute('aria-hidden', 'true');
    thumb.appendChild(placeholder);
    const local = localCoverUrl(item);
    const remote = item && item.cover ? String(item.cover).replace('http://', 'https://') : '';
    const sources = [...new Set([local, remote].filter(Boolean))];
    if (!sources.length) return thumb;
    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    let sourceIndex = 0;
    image.addEventListener('load', () => placeholder.classList.add('is-hidden'));
    image.addEventListener('error', () => {
      sourceIndex += 1;
      if (sourceIndex < sources.length) {
        image.src = sources[sourceIndex];
        return;
      }
      image.remove();
      placeholder.classList.remove('is-hidden');
    });
    image.src = sources[0];
    thumb.appendChild(image);
    return thumb;
  }

  function createPlaybackQueueNode(item: Item, view: string) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'playback-queue-item';
    button.dataset.playbackQueueBvid = item.bvid;
    button.dataset.playbackQueueView = view;
    const number = document.createElement('span');
    number.className = 'playback-queue-number';
    number.textContent = playbackState.mode === 'single' ? 'H' : String(Number(item.queuePosition || 0)).padStart(2, '0');
    const copy = document.createElement('span');
    copy.className = 'playback-queue-copy';
    const title = document.createElement('span');
    title.className = 'playback-queue-title';
    title.textContent = safeText(item.title || item.bvid, '未知视频');
    const meta = document.createElement('span');
    meta.className = 'playback-queue-meta';
    meta.textContent = item.parts.length + ' 个分P' + (item.partial ? ' · 部分备份' : '') + ' · ' + safeText(item.upperName, '未知UP');
    copy.appendChild(title);
    copy.appendChild(meta);
    button.appendChild(number);
    button.appendChild(createPlaybackThumbnail(item));
    button.appendChild(copy);
    button.addEventListener('click', async () => {
      if (view === 'search') {
        await selectPlaybackSearchResult(item, button);
        return;
      }
      const index = playbackState.items.findIndex((candidate) => candidate.bvid === item.bvid);
      if (index < 0) return;
      if (index === playbackState.itemIndex && playbackState.partIndex === 0) {
        setPlaybackQueueDrawer(false);
        return;
      }
      savePlaybackProgress();
      playbackState.itemIndex = index;
      playbackState.partIndex = 0;
      await playCurrentSelection(true);
      setPlaybackQueueDrawer(false);
    });
    return button;
  }

  function setPlaybackQueueFeedback(element: HTMLElement | null, text: string, retry?: (()=>void) | null) {
    if (!element) return;
    element.replaceChildren();
    if (text) element.append(document.createTextNode(text));
    if (retry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '重试';
      button.addEventListener('click', retry);
      element.appendChild(button);
    }
  }

  function updatePlaybackSearchHeader() {
    const controls = elements.playbackSearchControls;
    setHidden(controls, playbackState.mode === 'single');
    const search = playbackState.search;
    setHidden('playbackSearchClearBtn', !String(search.query || '').trim());
    const status = elements.playbackSearchStatus;
    status.replaceChildren();
    if (playbackState.mode === 'single') {
      return;
    } else if (search.loading) {
      status.textContent = search.shownQuery ? '正在搜索，保留当前结果' : '正在搜索';
    } else if (search.error) {
      status.textContent = search.shownQuery ? '搜索失败，保留上次结果' : '搜索失败';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重试';
      retry.addEventListener('click', () => runPlaybackSearch(search.query || search.shownQuery, 1, false));
      status.appendChild(retry);
    } else if (search.shownQuery) {
      status.textContent = search.total + ' 个结果';
    } else {
      status.textContent = '';
    }
  }

  function updatePlaybackQueueFeedback() {
    const host = elements.playbackQueueList;
    const top = host.querySelector<HTMLElement>('[data-playback-boundary="top"]');
    const bottom = host.querySelector<HTMLElement>('[data-playback-boundary="bottom"]');
    if (isPlaybackSearchView()) {
      setPlaybackQueueFeedback(top, '', null);
      const search = playbackState.search;
      if (search.loading && search.page > 0) setPlaybackQueueFeedback(bottom, '正在加载更多结果', null);
      else if (search.error && search.error.page > 1) {
        const failedPage = search.error.page;
        setPlaybackQueueFeedback(bottom, '更多结果加载失败', () => runPlaybackSearch(search.shownQuery, failedPage, true));
      } else setPlaybackQueueFeedback(bottom, '', null);
      return;
    }
    const error = playbackState.queueError;
    const loadingDirection = playbackState.queueLoadingDirection;
    if (error && error.direction === 'prepend') {
      setPlaybackQueueFeedback(top, '前面的队列加载失败', () => loadPlaybackQueuePage(error.page, { direction:'prepend' }).catch((loadError) => { console.debug('[Playback] retry previous queue page failed', loadError); }));
    } else {
      setPlaybackQueueFeedback(top, loadingDirection === 'prepend' ? '正在加载前面的归档' : '', null);
    }
    if (error && error.direction === 'append') {
      setPlaybackQueueFeedback(bottom, '后面的队列加载失败', () => loadPlaybackQueuePage(error.page, { direction:'append' }).catch((loadError) => { console.debug('[Playback] retry next queue page failed', loadError); }));
    } else {
      setPlaybackQueueFeedback(bottom, loadingDirection === 'append' ? '正在加载更多归档' : '', null);
    }
  }

  function createPlaybackQueueBoundary(direction: string) {
    const boundary = document.createElement('div');
    boundary.className = 'playback-queue-feedback';
    boundary.dataset.playbackBoundary = direction;
    return boundary;
  }

  function renderPlaybackQueueStructure(view: string) {
    const host = elements.playbackQueueList;
    host.replaceChildren();
    host.appendChild(createPlaybackQueueBoundary('top'));
    const items = view === 'search' ? playbackState.search.items : playbackState.items;
    const nodeMap = view === 'search' ? playbackState.search.nodes : playbackState.queueNodes;
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'playback-queue-empty';
      empty.textContent = view === 'search' ? '没有匹配的可播放归档' : '当前没有可播放归档';
      host.appendChild(empty);
    } else {
      for (const item of items) {
        let node = nodeMap.get(item.bvid);
        if (!node) {
          node = createPlaybackQueueNode(item, view);
          nodeMap.set(item.bvid, node);
        }
        host.appendChild(node);
      }
    }
    host.appendChild(createPlaybackQueueBoundary('bottom'));
    host.dataset.queueView = view;
    host.dataset.queueKey = view === 'search' ? 'search:' + playbackState.search.shownQuery : playbackQueueRenderKey();
    updatePlaybackQueueFeedback();
    setupPlaybackQueueObserver();
  }

  function syncPlaybackQueueSelection(options: {alignDesktop?: boolean; behavior?: ScrollBehavior; forceQueue?: boolean} = {}) {
    const host = elements.playbackQueueList;
    const item = currentPlaybackItem();
    const activeBvid = item ? item.bvid : '';
    const buttons = host.querySelectorAll<HTMLElement>('.playback-queue-item');
    buttons.forEach((button) => {
      const active = button.dataset.playbackQueueBvid === activeBvid;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    });

    if ((isPlaybackMobileLayout() && options.forceQueue !== true) || options.alignDesktop === false) return;
    frame(() => {
      const active = host.querySelector<HTMLElement>('.playback-queue-item.active');
      if (!active || !host.isConnected) return;
      const hostRect = host.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const margin = 7;
      let delta = 0;
      if (activeRect.top < hostRect.top + margin) delta = activeRect.top - hostRect.top - margin;
      else if (activeRect.bottom > hostRect.bottom - margin) delta = activeRect.bottom - hostRect.bottom + margin;
      if (!delta) return;
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      host.scrollTo({
        top: Math.max(0, host.scrollTop + delta),
        behavior: options.behavior || (reducedMotion ? 'auto' : 'smooth')
      });
    });
  }

  function setupPlaybackQueueObserver() {
    if (playbackState.queueObserver) playbackState.queueObserver.disconnect();
    playbackState.queueObserver = null;
    if (typeof IntersectionObserver !== 'function' || playbackState.mode === 'single') return;
    const host = elements.playbackQueueList;
    const root = isPlaybackImmersiveActive()
      ? host
      : (isPlaybackMobileLayout() ? document.querySelector<HTMLElement>('.playback-layout') : host);
    if (!root) return;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const direction = entry.target instanceof HTMLElement ? entry.target.dataset.playbackBoundary : undefined;
        if (isPlaybackSearchView()) {
          const search = playbackState.search;
          if (direction === 'bottom' && search.hasMore && !search.loading && search.query === search.shownQuery) {
            runPlaybackSearch(search.shownQuery, search.page + 1, true);
          }
          continue;
        }
        if (playbackState.queueLoading) continue;
        const bounds = playbackPageBounds();
        const firstCursor = playbackPageCursor(bounds.first);
        const lastCursor = playbackPageCursor(bounds.last);
        const canLoadPrevious = playbackState.mode === 'library'
          ? Boolean(firstCursor?.hasPrevious && firstCursor.previousCursor)
          : bounds.first > 1;
        const canLoadMore = playbackState.mode === 'library'
          ? Boolean(lastCursor?.hasMore && lastCursor.nextCursor)
          : bounds.last * playbackState.pageSize < playbackState.total;
        if (direction === 'top' && canLoadPrevious) {
          loadPlaybackQueuePage(bounds.first - 1, { direction:'prepend' }).catch((loadError) => { console.debug('[Playback] previous queue page failed', loadError); });
        } else if (direction === 'bottom' && canLoadMore) {
          loadPlaybackQueuePage(bounds.last + 1, { direction:'append' }).catch((loadError) => { console.debug('[Playback] next queue page failed', loadError); });
        }
      }
    }, { root, rootMargin:'140px 0px' });
    host.querySelectorAll('[data-playback-boundary]').forEach((boundary) => observer.observe(boundary));
    playbackState.queueObserver = observer;
  }

  function rebuildPlaybackItems(selectedBvid?: string) {
    const current = selectedBvid || currentPlaybackItem()?.bvid;
    playbackState.items = orderedQueue(playbackState.pages);
    const index = current ? playbackState.items.findIndex((item) => item.bvid === current) : -1;
    playbackState.itemIndex = index >= 0 ? index : Math.min(playbackState.itemIndex, Math.max(0, playbackState.items.length - 1));
    playbackState.items.forEach((item, itemIndex) => {
      const node = playbackState.queueNodes.get(item.bvid);
      if (node) node.dataset.playbackQueueIndex = String(itemIndex);
    });
  }

  function insertPlaybackQueueItems(items: Item[], direction: string) {
    const host = elements.playbackQueueList;
    if (host.dataset.queueView !== 'normal') return;
    const bottom = host.querySelector<HTMLElement>('[data-playback-boundary="bottom"]');
    if (!bottom) return;
    const beforeHeight = host.scrollHeight;
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      let node = playbackState.queueNodes.get(item.bvid);
      if (!node) {
        node = createPlaybackQueueNode(item, 'normal');
        playbackState.queueNodes.set(item.bvid, node);
      }
      if (!node.isConnected) fragment.appendChild(node);
    }
    if (!fragment.childNodes.length) return;
    if (direction === 'prepend') {
      const firstItem = host.querySelector<HTMLElement>('.playback-queue-item');
      host.insertBefore(fragment, firstItem || bottom);
      if (!isPlaybackMobileLayout() || isPlaybackImmersiveActive()) host.scrollTop += host.scrollHeight - beforeHeight;
    } else {
      host.insertBefore(fragment, bottom);
    }
  }

  function applyPlaybackQueuePage(data: QueuePage, options: {page?: number; reset?: boolean; selectedBvid?: string; render?: boolean; direction?: string} = {}) {
    const page = Number(data.page || options.page || 1);
    const pageItems = (Array.isArray(data.items) ? data.items : []).map((item, index) => ({
      ...item,
      queuePosition: Number(item.queuePosition || ((page - 1) * playbackState.pageSize + index + 1))
    }));
    const selectedBvid = options.selectedBvid || currentPlaybackItem()?.bvid;
    if (options.reset) {
      playbackState.pages.clear();
      playbackState.pageCursors.clear();
      playbackState.queueNodes.clear();
      playbackState.items = [];
    }
    playbackState.mode = data.mode || 'favorite';
    playbackState.page = page;
    playbackState.total = Number(data.total || 0);
    playbackState.focusIndex = Number(data.focusIndex ?? -1);
    playbackState.pages.set(page, pageItems);
    playbackState.pageCursors.set(page, {
      hasPrevious:Boolean(data.hasPrevious ?? page > 1),
      previousCursor:data.previousCursor || null,
      hasMore:Boolean(data.hasMore),
      nextCursor:data.nextCursor || null
    });
    rebuildPlaybackItems(selectedBvid);
    if (options.selectedBvid) {
      const selectedIndex = playbackState.items.findIndex((item) => item.bvid === options.selectedBvid);
      if (selectedIndex >= 0) playbackState.itemIndex = selectedIndex;
    }
    if (options.render === false) return;
    if (options.reset || elements.playbackQueueList.dataset.queueView !== 'normal') {
      renderPlaybackQueue(true);
    } else {
      insertPlaybackQueueItems(pageItems, options.direction || 'append');
      updatePlaybackQueueFeedback();
      setupPlaybackQueueObserver();
      syncPlaybackQueueSelection({ alignDesktop:false });
    }
  }

  function renderPlaybackQueue(force = false) {
    const host = elements.playbackQueueList;
    elements.playbackQueueHeading.textContent = playbackState.mode === 'library'
      ? '归档库顺序'
      : '收藏夹顺序';
    requireElement(document, '.playback-queue', HTMLElement).setAttribute(
      'aria-label',
      playbackState.mode === 'library' ? '归档库播放队列' : '收藏夹播放队列'
    );
    elements.playbackQueueCount.textContent = playbackState.mode === 'single'
      ? '历史记录 · 单独播放'
      : playbackState.total + ' 个视频';
    updatePlaybackSearchHeader();
    const view = isPlaybackSearchView() ? 'search' : 'normal';
    if (force || host.dataset.queueView !== view) renderPlaybackQueueStructure(view);
    else updatePlaybackQueueFeedback();
    syncPlaybackQueueSelection();
  }

  async function loadPlaybackQueuePage(page: number, options: {reset?: boolean; direction?: string; selectedBvid?: string} = {}): Promise<QueuePage | Item[] | null | undefined> {
    const normalizedPage = Math.max(1, Number(page || 1));
    if (playbackState.pages.has(normalizedPage) && !options.reset) return playbackState.pages.get(normalizedPage);
    if (playbackState.queueLoading) {
      const pending = playbackState.queuePromise;
      if (!pending) return null;
      await pending.catch((error) => { console.debug('[Playback] waiting for queue load failed', error); });
      if (playbackState.pages.has(normalizedPage) && !options.reset) return playbackState.pages.get(normalizedPage);
      if (playbackState.queueLoading) return null;
      return loadPlaybackQueuePage(normalizedPage, options);
    }
    playbackState.queueLoading = true;
    playbackState.queueLoadingDirection = options.direction || 'append';
    playbackState.queueError = null;
    if (playbackState.queueController) playbackState.queueController.abort();
    const controller = new AbortController();
    playbackState.queueController = controller;
    const token = ++playbackState.queueToken;
    updatePlaybackQueueFeedback();
    const operation = (async () => {
      try {
        const params = new URLSearchParams({ page:String(normalizedPage), pageSize:String(playbackState.pageSize) });
        if (playbackState.mode === 'library' && !options.reset) {
          const bounds = playbackPageBounds();
          if (normalizedPage === bounds.first - 1) {
            const boundary = playbackPageCursor(bounds.first);
            if (boundary?.previousCursor) {
              params.set('cursor', boundary.previousCursor);
              params.set('direction', 'before');
            }
          } else if (normalizedPage === bounds.last + 1) {
            const boundary = playbackPageCursor(bounds.last);
            if (boundary?.nextCursor) {
              params.set('cursor', boundary.nextCursor);
              params.set('direction', 'after');
            }
          }
        }
        const data = parsePlaybackQueuePage(await fetchJson(
          playbackQueueApiPath('/playback-queue?' + params.toString()),
          { signal:controller.signal }
        ));
        if (token !== playbackState.queueToken) return null;
        applyPlaybackQueuePage(data, {
          page: normalizedPage,
          direction: options.direction || 'append',
          reset: Boolean(options.reset),
          selectedBvid: options.selectedBvid
        });
        return data;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return null;
        if (token === playbackState.queueToken) {
          playbackState.queueError = {
            page: normalizedPage,
            direction: options.direction || 'append',
            message: error instanceof Error ? error.message : String(error)
          };
          updatePlaybackQueueFeedback();
        }
        throw error;
      } finally {
        if (token === playbackState.queueToken) {
          playbackState.queueLoading = false;
          playbackState.queueLoadingDirection = null;
          playbackState.queueController = null;
          updatePlaybackQueueFeedback();
          setupPlaybackQueueObserver();
        }
      }
    })();
    playbackState.queuePromise = operation;
    try {
      return await operation;
    } finally {
      if (playbackState.queuePromise === operation) playbackState.queuePromise = null;
    }
  }

  async function selectPlaybackQueuePosition(queuePosition: number, partIndex: number, autoplay: boolean) {
    const position = Math.max(1, Number(queuePosition || 1));
    let index = playbackState.items.findIndex((item) => Number(item.queuePosition) === position);
    if (index < 0) {
      const currentPosition = Number(currentPlaybackItem()?.queuePosition || 0);
      const page = Math.floor((position - 1) / playbackState.pageSize) + 1;
      await loadPlaybackQueuePage(page, { direction:position < currentPosition ? 'prepend' : 'append' });
      index = playbackState.items.findIndex((item) => Number(item.queuePosition) === position);
    }
    if (index < 0) throw new Error('播放队列已变化，请重新打开播放器');
    playbackState.itemIndex = index;
    const item = currentPlaybackItem();
    playbackState.page = Math.floor((position - 1) / playbackState.pageSize) + 1;
    playbackState.partIndex = item ? Math.min(Math.max(0, Number(partIndex || 0)), item.parts.length - 1) : 0;
    await playCurrentSelection(autoplay);
  }

  function clearPlaybackSearch(options: {render?: boolean} = {}) {
    const search = playbackState.search;
    search.token += 1;
    if (search.timer) clearTimeout(search.timer);
    if (search.controller) search.controller.abort();
    search.timer = null;
    search.controller = null;
    search.query = '';
    search.shownQuery = '';
    search.page = 0;
    search.total = 0;
    search.hasMore = false;
    search.items = [];
    search.nodes.clear();
    search.loading = false;
    search.error = null;
    const input = elements.playbackSearchInput;
    if (input) input.value = '';
    updatePlaybackSearchHeader();
    if (options.render !== false) renderPlaybackQueue(true);
  }

  function appendPlaybackSearchItems(items: Item[]) {
    const host = elements.playbackQueueList;
    if (host.dataset.queueView !== 'search') return;
    const bottom = host.querySelector<HTMLElement>('[data-playback-boundary="bottom"]');
    if (!bottom) return;
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      let node = playbackState.search.nodes.get(item.bvid);
      if (!node) {
        node = createPlaybackQueueNode(item, 'search');
        playbackState.search.nodes.set(item.bvid, node);
      }
      if (!node.isConnected) fragment.appendChild(node);
    }
    host.insertBefore(fragment, bottom);
  }

  async function runPlaybackSearch(query: string, page = 1, append = false) {
    const normalizedQuery = String(query || '').trim().slice(0, 80);
    if (!normalizedQuery || playbackState.mode === 'single') {
      clearPlaybackSearch();
      return;
    }
    const search = playbackState.search;
    if (search.controller) search.controller.abort();
    const controller = new AbortController();
    search.controller = controller;
    const token = ++search.token;
    search.loading = true;
    search.error = null;
    updatePlaybackSearchHeader();
    updatePlaybackQueueFeedback();
    try {
      const data = parsePlaybackSearchPage(await fetchJson(
        playbackQueueApiPath('/playback-search?' + (playbackState.mode === 'library' ? 'queueQ=' : 'q=') +
          encodeURIComponent(normalizedQuery) + '&page=' + page + '&pageSize=' + playbackState.pageSize),
        { signal:controller.signal }
      ));
      if (token !== search.token || search.query !== normalizedQuery) return;
      const incoming = Array.isArray(data.items) ? data.items : [];
      const canAppend = append && search.shownQuery === normalizedQuery;
      if (canAppend) {
        const fresh = appendUniqueItems(search.items, incoming, (item) => item?.bvid);
        search.items.push(...fresh);
        appendPlaybackSearchItems(fresh);
      } else {
        search.items = appendUniqueItems([], incoming, (item) => item?.bvid);
        search.nodes.clear();
      }
      search.shownQuery = normalizedQuery;
      search.page = Number(data.page || page);
      search.total = Number(data.total || 0);
      search.hasMore = Boolean(data.hasMore);
      search.error = null;
      if (canAppend) {
        updatePlaybackQueueFeedback();
        setupPlaybackQueueObserver();
        syncPlaybackQueueSelection({ alignDesktop:false });
      } else {
        renderPlaybackQueue(true);
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      if (token === search.token) {
        search.error = { page, message:error instanceof Error ? error.message : String(error) };
        updatePlaybackSearchHeader();
        updatePlaybackQueueFeedback();
      }
    } finally {
      if (token === search.token) {
        search.loading = false;
        search.controller = null;
        updatePlaybackSearchHeader();
        updatePlaybackQueueFeedback();
        if (isPlaybackSearchView()) setupPlaybackQueueObserver();
      }
    }
  }

  function schedulePlaybackSearch() {
    const search = playbackState.search;
    const input = elements.playbackSearchInput;
    const query = String(input.value || '').trim();
    search.query = query;
    if (search.timer) clearTimeout(search.timer);
    if (search.controller) search.controller.abort();
    search.token += 1;
    search.timer = null;
    search.controller = null;
    if (!query) {
      clearPlaybackSearch();
      return;
    }
    search.loading = true;
    search.error = null;
    updatePlaybackSearchHeader();
    search.timer = setTimeout(() => {
      search.timer = null;
      runPlaybackSearch(query, 1, false);
    }, 300);
  }

  async function selectPlaybackSearchResult(item: Item, trigger: HTMLElement) {
    if (!item || !item.bvid) return;
    const contextToken = playbackState.loadingToken;
    if (playbackState.queueLoading) {
      const pending = playbackState.queuePromise;
      if (pending) await pending.catch((error) => { console.debug('[Playback] waiting for queue selection failed', error); });
      if (contextToken !== playbackState.loadingToken) return;
      if (playbackState.queueLoading) return;
    }
    const previousBvid = currentPlaybackItem()?.bvid;
    const previousPart = playbackState.partIndex;
    playbackState.queueLoading = true;
    playbackState.search.loading = true;
    updatePlaybackSearchHeader();
    if (playbackState.queueController) playbackState.queueController.abort();
    const controller = new AbortController();
    playbackState.queueController = controller;
    const token = ++playbackState.queueToken;
    try {
      const data = parsePlaybackQueuePage(await fetchJson(
        playbackQueueApiPath('/playback-queue?focusBvid=' + encodeURIComponent(item.bvid) + '&pageSize=' + playbackState.pageSize),
        { signal:controller.signal }
      ));
      if (token !== playbackState.queueToken) return;
      applyPlaybackQueuePage(data, { reset:true, selectedBvid:item.bvid, render:false });
      playbackState.partIndex = previousBvid === item.bvid
        ? Math.min(previousPart, Math.max(0, (currentPlaybackItem()?.parts.length || 1) - 1))
        : 0;
      clearPlaybackSearch({ render:false });
      renderPlaybackQueue(true);
      if (document.activeElement === trigger) {
        const normalNode = playbackState.queueNodes.get(item.bvid);
        if (normalNode) normalNode.focus({ preventScroll:true });
      }
      if (previousBvid === item.bvid) updatePlaybackNow();
      else await playCurrentSelection(true);
      if (token !== playbackState.queueToken) return;
      setPlaybackQueueDrawer(false);
    } catch (error) {
      if (token !== playbackState.queueToken) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      playbackState.search.error = { page:1, message:error instanceof Error ? error.message : String(error) };
      updatePlaybackSearchHeader();
      updatePlaybackQueueFeedback();
    } finally {
      if (token === playbackState.queueToken) {
        playbackState.queueLoading = false;
        playbackState.search.loading = false;
        playbackState.queueController = null;
        updatePlaybackSearchHeader();
      }
    }
  }

  function cancelQueueRequests() {
    playbackState.queueToken += 1;
    playbackState.search.token += 1;
    if (playbackState.queueController) playbackState.queueController.abort();
    if (playbackState.search.controller) playbackState.search.controller.abort();
    if (playbackState.search.timer) clearTimeout(playbackState.search.timer);
    if (playbackState.queueObserver) playbackState.queueObserver.disconnect();
    playbackState.queueController = null;
    playbackState.queuePromise = null;
    playbackState.search.controller = null;
    playbackState.search.timer = null;
    playbackState.queueObserver = null;
  }

  function clearQueueView() {
    playbackState.items = [];
    playbackState.pages.clear();
    playbackState.pageCursors.clear();
    playbackState.queueNodes.clear();
    playbackState.search.items = [];
    playbackState.search.nodes.clear();
    playbackState.search.query = '';
    playbackState.search.shownQuery = '';
    playbackState.search.page = 0;
    playbackState.search.total = 0;
    playbackState.search.hasMore = false;
    playbackState.search.loading = false;
    playbackState.search.error = null;
    playbackState.queueLoading = false;
    playbackState.queueLoadingDirection = null;
    playbackState.queueError = null;
    const queueHost = elements.playbackQueueList;
    queueHost.replaceChildren();
    queueHost.scrollTop = 0;
    delete queueHost.dataset.queueKey;
    delete queueHost.dataset.queueView;
    const searchInput = elements.playbackSearchInput;
    if (searchInput) searchInput.value = '';
    setHidden('playbackSearchClearBtn', true);
    elements.playbackSearchStatus.textContent = '';
  }

  return {
    clearQueueView,
    cancelQueueRequests,
    updatePlaybackQueueFeedback, syncPlaybackQueueSelection, setupPlaybackQueueObserver,
    applyPlaybackQueuePage, renderPlaybackQueue, selectPlaybackQueuePosition,
    clearPlaybackSearch, schedulePlaybackSearch,
  };
}
