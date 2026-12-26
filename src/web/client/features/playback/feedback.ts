export function createConnectionFeedback(
  elements: { playbackMessageTitle: HTMLElement; playbackMessageDetail: HTMLElement },
  setHidden: (target: string, hidden: boolean) => void,
  currentToken: () => number,
) {
  let connectionFeedback: {token:number;phase:'player'|'address'|'buffer';at:number} | null = null;
  let connectionTimer: ReturnType<typeof setTimeout> | null = null;
  function setPlaybackMessage(title: string, detail: string, options: {retry?: boolean; skip?: boolean} = {}) {
    stopConnectionFeedback();
    elements.playbackMessageTitle.textContent = title || '无法播放';
    elements.playbackMessageDetail.textContent = detail || '';
    setHidden('playbackRetryBtn', options.retry === false);
    setHidden('playbackSkipBtn', options.skip === false);
    setHidden('playbackStageMessage', false);
  }

  function hidePlaybackMessage() {
    stopConnectionFeedback();
    setHidden('playbackStageMessage', true);
  }

  function stopConnectionFeedback() {
    connectionFeedback = null;
    if (connectionTimer) clearTimeout(connectionTimer);
    connectionTimer = null;
  }
  function renderConnectionFeedback() {
    const state = connectionFeedback;
    if (!state || state.token !== currentToken()) return;
    const seconds = Math.floor((Date.now() - state.at) / 1000);
    elements.playbackMessageTitle.textContent = state.phase === 'player' ? '正在加载播放器'
      : state.phase === 'address' ? '正在获取播放地址' : '正在缓冲视频';
    const detail = state.phase === 'player' ? '正在准备播放控件。'
      : state.phase === 'address' ? '正在向远端存储请求视频播放地址。' : '播放连接已建立，正在等待视频数据。';
    elements.playbackMessageDetail.textContent = detail + (seconds > 0 ? ` 已等待 ${seconds} 秒。` : '');
  }
  function advanceConnectionFeedback(phase: 'player'|'address'|'buffer') {
    if (!connectionFeedback) return;
    if (connectionFeedback.phase !== phase) connectionFeedback = {...connectionFeedback,phase,at:Date.now()};
    renderConnectionFeedback();
  }
  function beginConnectionFeedback(token: number) {
    setPlaybackMessage('正在加载播放器', '正在准备播放控件。', {retry:false,skip:false});
    connectionFeedback = {token,phase:'player',at:Date.now()};
    const tick = () => {
      if (!connectionFeedback || token !== currentToken()) return;
      renderConnectionFeedback(); connectionTimer = setTimeout(tick, 1000);
    };
    connectionTimer = setTimeout(tick, 1000);
  }

  return { setPlaybackMessage, hidePlaybackMessage, stopConnectionFeedback, advanceConnectionFeedback, beginConnectionFeedback };
}
