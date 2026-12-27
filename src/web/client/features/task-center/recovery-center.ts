import { createOrganizationPanel } from './archive-organization.js';
import { isRecord } from '../../../../shared/api/value.js';
import { parseRecoveryIssue, parseRecoverySummary, type RecoveryIssue, type RecoveryAction } from '../../../../shared/api/recovery-issues.js';
import type { ApiClient } from '../../shared/api.js';
import type { ConfirmAction } from '../../shared/confirmation.js';
import { requireElement } from '../../shared/dom.js';
import type { createQueueSnapshotResource } from './snapshot.js';
import type { createMediaRetryDialog } from './media-retry.js';
type Summary = ReturnType<typeof parseRecoverySummary>;
interface Options {
  root: Document; api: ApiClient; queueSnapshots: Pick<ReturnType<typeof createQueueSnapshotResource>, 'request' | 'applyIssueUpdate'>;
  mediaRetry: Pick<ReturnType<typeof createMediaRetryDialog>, 'open' | 'encodingPriority'>;
  confirmAction: ConfirmAction; formatBytes(value: number): string; formatDateTime(value: number): string;
  copyTextToClipboard(text: string, trigger?: HTMLButtonElement): Promise<boolean>; showToast(message: string, kind: 'success' | 'error'): void;
  openModal(id: string, trigger?: HTMLElement | null): void; closeModal(id: string, options?: {restoreFocus?: boolean}): unknown;
  boardActive(): boolean;
  openStorageSettings():Promise<void>;
}
export function createRecoveryCenter({root: document, api, queueSnapshots, mediaRetry, confirmAction, formatBytes, formatDateTime, copyTextToClipboard, showToast, openModal, closeModal, boardActive,openStorageSettings}: Options) {
  const organization = createOrganizationPanel(document,api,confirmAction,formatBytes,formatDateTime,showToast);
  const elements = {
    recoveryIssuesBtn: requireElement(document, '#recoveryIssuesBtn', HTMLButtonElement),
    recoveryIssuesDetail: requireElement(document, '#recoveryIssuesDetail', HTMLElement),
    recoveryIssuesStatus: requireElement(document, '#recoveryIssuesStatus', HTMLElement),
    recoveryIssuesStatusMessage: requireElement(document, '#recoveryIssuesStatusMessage', HTMLElement),
    recoveryIssuesRetryBtn: requireElement(document, '#recoveryIssuesRetryBtn', HTMLButtonElement),
    recoveryIssuesEmptyState: requireElement(document, '#recoveryIssuesEmptyState', HTMLElement),
    recoveryIssuesEmptyTitle: requireElement(document, '#recoveryIssuesEmptyTitle', HTMLElement),
    recoveryIssuesEmptyMessage: requireElement(document, '#recoveryIssuesEmptyMessage', HTMLElement),
    recoveryIssuesEmptyRetryBtn: requireElement(document, '#recoveryIssuesEmptyRetryBtn', HTMLButtonElement),
    recoveryIssuesSummary: requireElement(document, '#recoveryIssuesSummary', HTMLElement),
    recoveryIssuesListCount: requireElement(document, '#recoveryIssuesListCount', HTMLElement),
    recoveryIssuesModal: requireElement(document, '#recoveryIssuesModal', HTMLElement),
    recoveryIssuesList: requireElement(document, '#recoveryIssuesList', HTMLElement),
    recoveryChoiceTitle: requireElement(document, '#recoveryChoiceTitle', HTMLElement),
    recoveryChoiceCopy: requireElement(document, '#recoveryChoiceCopy', HTMLElement),
    recoveryChoiceSelect: requireElement(document, '#recoveryChoiceSelect', HTMLSelectElement),
    recoveryChoiceStatus: requireElement(document, '#recoveryChoiceStatus', HTMLElement),
    recoveryIssuesLive: requireElement(document, '#recoveryIssuesLive', HTMLElement),
    closeRecoveryIssuesBtn: requireElement(document, '#closeRecoveryIssuesBtn', HTMLButtonElement),
    recoveryIssuesBackBtn: requireElement(document, '#recoveryIssuesBackBtn', HTMLButtonElement),
    recoveryChoiceSubmitBtn: requireElement(document, '#recoveryChoiceSubmitBtn', HTMLButtonElement),
    recoveryChoiceCancelBtn: requireElement(document, '#recoveryChoiceCancelBtn', HTMLButtonElement),
  };
  let recoveryIssuePollTimer: ReturnType<typeof setInterval> | null = null;
  let recoveryIssueRequestInFlight = false;
  const recoveryIssueState: {items: RecoveryIssue[]; selectedId: string | null; focusId: string | null; controller: AbortController | null; token: number; error: string | null; summary: Summary | null} = {
    items: [], selectedId: null, focusId: null, controller: null, token: 0, error: null, summary: null,
  };
  let recoveryChoiceDialogState: {resolve(value: string | null): void; action: RecoveryAction; trigger: HTMLElement} | null = null;
  const actionRequests = new Set<AbortController>();
  const busyActions = new Set<string>();
  let lifecycleGeneration = 0;
  let automatic: RecoveryIssue[] = [];
  let showAutomatic = false;
  function groups(items: RecoveryIssue[]) {
    const map = new Map<string,RecoveryIssue[]>();
    for (const item of items) {
      const key = item.groupKey || item.id;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    return [...map.values()];
  }
  const visibleGroups = () => groups(showAutomatic ? automatic : recoveryIssueState.items);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let events: AbortController | null = null;
  function later(callback: () => void, delay: number) {
    const timer=setTimeout(()=>{timers.delete(timer);callback();},delay);timers.add(timer);
  }
  async function runRecoveryIssueAction(issue: RecoveryIssue, action: RecoveryAction | undefined, trigger: HTMLElement, selection?: RecoveryIssue[]) {
    const key = lifecycleGeneration + ':' + (issue.groupKey || issue.id);
    if (!action || busyActions.has(key)) return;
    busyActions.add(key);
    try { await performRecoveryIssueAction(issue, action, trigger, selection); }
    finally { busyActions.delete(key); }
  }
    function recoveryIssueCounts(items: RecoveryIssue[]) {
      const list = Array.isArray(items) ? items : [];
      const actionRequired = groups(list).map(group=>group[0]).filter((item) => (item.disposition || 'action_required') === 'action_required');
      const intentional = list.filter((item) => item.disposition === 'intentional_confirmation');
      return {
        background:automatic.length, total:actionRequired.length,
        danger:actionRequired.filter((item) => item.severity === 'danger').length,
        warning:actionRequired.filter((item) => item.severity === 'warning').length,
        info:actionRequired.filter((item) => item.severity === 'info').length,
        actionRequired:actionRequired.length,
        intentional:intentional.length,
      };
    }

    function updateRecoveryIssuesEntry(summary: Summary) {
      const button = elements.recoveryIssuesBtn;
      if (!button) return;
      const total = Number(summary?.total || 0);
      const danger = Number(summary?.danger || 0);
      const intentional = Number(summary?.intentional || 0);
      button.textContent = '待处理 ' + total + (intentional > 0 ? ' · 待确认 ' + intentional : '');
      button.classList.toggle('has-issues', total > 0);
      button.classList.toggle('has-danger', danger > 0);
      button.setAttribute('aria-label', total > 0 || intentional > 0
        ? '打开恢复中心，待处理 ' + total + ' 项，待确认 ' + intentional + ' 项'
        : '打开恢复中心，当前没有需要处理或确认的项目');
    }

    function renderRecoveryIssueStatus() {
      const shell = document.querySelector<HTMLElement>('.recovery-issues-shell');
      const layout = document.querySelector<HTMLElement>('.recovery-issues-layout');
      const listPane = document.querySelector<HTMLElement>('.recovery-issues-list-pane');
      const detail = elements.recoveryIssuesDetail;
      const status = elements.recoveryIssuesStatus;
      const message = elements.recoveryIssuesStatusMessage;
      const retry = elements.recoveryIssuesRetryBtn;
      const emptyState = elements.recoveryIssuesEmptyState;
      const emptyTitle = elements.recoveryIssuesEmptyTitle;
      const emptyMessage = elements.recoveryIssuesEmptyMessage;
      const emptyRetry = elements.recoveryIssuesEmptyRetryBtn;
      const summaryBadge = elements.recoveryIssuesSummary;
      const listCount = elements.recoveryIssuesListCount;
      const hasItems = visibleGroups().length > 0;
      const hasError = Boolean(recoveryIssueState.error);
      const actionCount = Number(recoveryIssueState.summary?.total || 0);
      const confirmationCount = Number(recoveryIssueState.summary?.intentional || 0);
      if (shell) {
        shell.classList.toggle('is-empty', !hasItems);
        if (!hasItems) shell.classList.remove('show-detail');
      }
      if (layout) layout.classList.toggle('is-empty', !hasItems);
      if (listPane) listPane.hidden = !hasItems;
      if (detail) detail.hidden = !hasItems;
      if (emptyState) {
        emptyState.hidden = hasItems;
        emptyState.classList.toggle('is-error', !hasItems && hasError);
        emptyState.setAttribute('role', hasError ? 'alert' : 'status');
      }
      const intentionalOnly = !hasItems && Number(recoveryIssueState.summary?.intentional || 0) > 0;
      if (emptyTitle) emptyTitle.textContent = hasError
        ? '待处理问题暂时无法加载'
        : (intentionalOnly ? '当前没有需要立即处理的问题' : '当前没有需要处理的问题');
      if (emptyMessage) emptyMessage.textContent = hasError
        ? '当前没有可用的问题列表，已有数据不会被清除。请重新加载。'
        : (intentionalOnly ? '仍有待确认项目，请打开恢复中心查看。' : '系统会继续在后台自动复核，新的异常会出现在这里。');
      if (emptyRetry) {
        emptyRetry.hidden = !hasError;
        emptyRetry.disabled = recoveryIssueRequestInFlight;
      }
      if (summaryBadge) {
        const summaryParts = [];
        if (actionCount > 0) summaryParts.push('待处理 ' + actionCount);
        if (confirmationCount > 0) summaryParts.push('待确认 ' + confirmationCount);
        summaryBadge.hidden = summaryParts.length === 0;
        summaryBadge.textContent = summaryParts.join(' · ');
      }
      const heading = listCount.previousElementSibling;
      if (heading) heading.textContent = showAutomatic ? '自动恢复' : '需要你处理';
      const title = elements.recoveryIssuesModal.querySelector('#recoveryIssuesTitle');
      if (title) title.textContent = showAutomatic ? '自动恢复' : '待处理问题';
      if (listCount) listCount.textContent = hasItems ? visibleGroups().length + ' 项' : '';
      let toggle = elements.recoveryIssuesModal.querySelector<HTMLButtonElement>('.recovery-auto-switch');
      if (!toggle && automatic.length) {
        toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'recovery-auto-switch';
        elements.closeRecoveryIssuesBtn.before(toggle);
        toggle.onclick = () => {
          showAutomatic = !showAutomatic;
          recoveryIssueState.selectedId = visibleGroups()[0]?.[0]?.id || null;
          shell?.classList.remove('show-detail');
          renderRecoveryIssueCenter();
        };
      }
      if (toggle) {
        toggle.hidden = !automatic.length;
        toggle.textContent = showAutomatic ? '返回待处理' : '自动恢复 ' + groups(automatic).length;
      }
      if (!status || !message || !retry) return;
      status.hidden = !hasItems || !hasError;
      message.textContent = recoveryIssueState.error || '';
      retry.disabled = recoveryIssueRequestInFlight;
    }

    function setRecoveryIssueItems(items: unknown, summary?: unknown, background?: unknown) {
      const incoming = Array.isArray(items) ? items.map(parseRecoveryIssue) : [];
      automatic = (Array.isArray(background) && !incoming.some(i=>i.disposition==='background')
        ? background.map(parseRecoveryIssue) : incoming).filter(i=>i.disposition==='background');
      const parsed = incoming.filter(i=>i.disposition!=='background');
      if (!automatic.length) showAutomatic = false;
      const parsedSummary = summary == null ? recoveryIssueCounts(parsed) : parseRecoverySummary(summary);
      recoveryIssueState.error = null;
      recoveryIssueState.items = parsed;
      recoveryIssueState.summary = parsedSummary;
      const focused = recoveryIssueState.focusId;
      if (focused && [...parsed,...automatic].some(item=>item.id===focused)) {
        showAutomatic = automatic.some(item=>item.id===focused);
        recoveryIssueState.selectedId = focused;
        recoveryIssueState.focusId = null;
      } else if (!(showAutomatic ? automatic : parsed).some(item => item.id === recoveryIssueState.selectedId)) {
        recoveryIssueState.selectedId = visibleGroups()[0]?.[0]?.id || null;
      }
      updateRecoveryIssuesEntry(recoveryIssueState.summary);
      if (elements.recoveryIssuesModal?.classList.contains('active')) {
        renderRecoveryIssueCenter();
      }
    }

    function recoveryIssueStatusLabel(issue: RecoveryIssue) {
      if (issue?.busy) return '处理中';
      if (issue.disposition === 'background') return '自动恢复';
      if (issue?.disposition === 'intentional_confirmation') return '待确认';
      if (issue?.severity === 'danger') return '需要处理';
      if (issue?.severity === 'warning') return '建议处理';
      return '待处理';
    }

    function recoveryIssueTypeLabel(issue: RecoveryIssue) {
      const labels: Record<string, string> = {
        remote_size_limit:'远端单文件超过限制',
        remote_write_rejected:'远端写入结果未确认',
        remote_size_conflict:'远端存在同名冲突',
        partial_remote_state:'多分P状态不一致',
        local_file_missing:'本地补传文件已丢失',
        local_file_changed:'本地补传文件已变化',
        remote_permission:'存储权限被拒绝',
        remote_connection:'存储连接暂时不可用',
        recovery_source_wait:'等待来源恢复后重新探测',
        recovery_evidence_wait:'等待后台重建恢复记录',
        remote_unsupported:'存储不支持当前方法',
        remote_unknown:'存储返回未知错误',
        unknown_same_size:'远端证明还未确认',
        legacy_conflict_interrupted:'旧冲突归档待复核',
        conflict_candidate_ready:'新候选等待选择',
        encoding_retry_failed:'媒体替换未完成',
        download_retry_exhausted:'下载重试次数已用完',
        download_account_required:'下载账号需要更换',
        download_tool_failure:'本地下载工具异常',
        quality_failed:'画质重调已暂停',
        storage_backend:'存储设置需要检查',
        manual_review:'上传任务需要复核',
      };
      if (issue.cause && issue.title) return issue.title;
      return labels[issue.kind || ''] || '任务需要复核';
    }

    function recoveryIssueTargetTitle(issue: RecoveryIssue) {
      return issue?.videoTitle || (issue?.bvid ? '视频 ' + issue.bvid : '') || issue?.fileName || '存储后端';
    }

    function recoveryIssueTargetMeta(issue: RecoveryIssue) {
      return [issue?.upperName, issue?.bvid].filter(Boolean).join(' · ') || (issue?.kind === 'storage_backend' ? 'OpenList / AList' : '系统级任务');
    }

    function recoveryIssueMeta(issue: RecoveryIssue) {
      return [issue.bvid, issue.folderTitle, issue.fileName].filter(Boolean).join(' · ') || '系统级问题';
    }

    function renderRecoveryIssueList() {
      const host = elements.recoveryIssuesList;
      host.innerHTML = '';
      visibleGroups().forEach((members) => {
        const issue = members.find(i=>i.id===recoveryIssueState.selectedId) || members[0];
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'recovery-issue-row ' + (issue.severity || 'info');
        row.dataset.issueId = issue.id;
        row.classList.toggle('active', issue.id === recoveryIssueState.selectedId);
        row.setAttribute('aria-pressed', String(issue.id === recoveryIssueState.selectedId));
        row.setAttribute('aria-label', [recoveryIssueStatusLabel(issue), recoveryIssueTargetTitle(issue), recoveryIssueTypeLabel(issue), recoveryIssueTargetMeta(issue)].join(' · '));
        const marker = document.createElement('span');
        marker.className = 'recovery-issue-marker';
        marker.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'recovery-issue-row-copy';
        const status = document.createElement('span');
        status.className = 'recovery-issue-row-status';
        status.textContent = recoveryIssueStatusLabel(issue);
        const title = document.createElement('span');
        title.className = 'recovery-issue-row-title';
        title.textContent = members.length > 1 ? recoveryIssueTypeLabel(issue) : recoveryIssueTargetTitle(issue);
        const problem = document.createElement('span');
        problem.className = 'recovery-issue-row-problem';
        problem.textContent = members.length > 1 ? members.length + ' 个任务 · ' + (issue.folderTitle || '同一目录') : recoveryIssueTypeLabel(issue);
        const meta = document.createElement('span');
        meta.className = 'recovery-issue-row-meta';
        meta.textContent = members.length > 1 ? recoveryIssueTargetTitle(members[0]) + ' 等' : recoveryIssueTargetMeta(issue) + (issue.fileName ? ' · ' + issue.fileName : '');
        text.append(status, title, problem, meta);
        const arrow = document.createElement('span');
        arrow.className = 'recovery-issue-row-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '›';
        row.append(marker, text, arrow);
        row.addEventListener('click', () => {
          recoveryIssueState.selectedId = issue.id;
          renderRecoveryIssueCenter();
          document.querySelector<HTMLElement>('.recovery-issues-shell')?.classList.add('show-detail');
          elements.recoveryIssuesDetail?.focus({ preventScroll:true });
        });
        host.appendChild(row);
      });
    }

    function appendRecoveryDetailSection(host: HTMLElement, titleText: string, content: Node | string) {
      const section = document.createElement('section');
      section.className = 'recovery-detail-section';
      const title = document.createElement('h3');
      title.textContent = titleText;
      section.appendChild(title);
      if (content instanceof Node) section.appendChild(content);
      else {
        const text = document.createElement('p');
        text.textContent = String(content || '');
        section.appendChild(text);
      }
      host.appendChild(section);
    }

    function finishRecoveryChoiceDialog(value: string | null) {
      const pending = recoveryChoiceDialogState;
      if (!pending) return;
      recoveryChoiceDialogState = null;
      closeModal('recoveryChoiceModal', { restoreFocus:true });
      pending.resolve(value);
    }

    function openRecoveryChoiceDialog(action: RecoveryAction, trigger: HTMLElement): Promise<string | null> {
      if (recoveryChoiceDialogState) return Promise.resolve(null);
      const choices = Array.isArray(action?.choices) ? action.choices.filter((choice) => choice?.value) : [];
      if (choices.length === 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        recoveryChoiceDialogState = { resolve, action, trigger };
        elements.recoveryChoiceTitle.textContent = action.label || '选择恢复方式';
        elements.recoveryChoiceCopy.textContent = action.description || '';
        const select = elements.recoveryChoiceSelect;
        select.innerHTML = '';
        choices.forEach((choice) => {
          const option = document.createElement('option');
          option.value = String(choice.value);
          option.textContent = String(choice.label || choice.value);
          select.appendChild(option);
        });
        elements.recoveryChoiceStatus.textContent = '';
        openModal('recoveryChoiceModal', trigger);
      });
    }

    async function performRecoveryIssueAction(issue: RecoveryIssue, action: RecoveryAction | undefined, trigger: HTMLElement, selection?: RecoveryIssue[]) {
      if (!issue || !action) return;
      if (action.id === 'open_settings') {
        await openStorageSettings();
        return;
      }
      const actionToken = lifecycleGeneration;
      let actionBody: Record<string, unknown> | undefined;
      if (selection || ['resume_missing','quota_retry','quota_later'].includes(action.id)) {
        const targets = (selection || [issue]).map(({id,revision})=>({id,revision}));
        if (selection || action.id === 'resume_missing') {
          const confirmed = await confirmAction({title:action.label, message:issue.stage === 'candidate' && action.id === 'resume_missing'
              ? '继续上传「'+recoveryIssueTargetTitle(issue)+'」的现有候选？'
              : '将处理选中的 ' + targets.length + ' 个任务。',
            detail:action.description, confirmText:'确认执行', danger:false, trigger});
          if (!confirmed) return;
        }
        actionBody = {targets};
      }
      if (['redownload_with_encoding','redownload_with_quality','retry_quality_with_encoding','retry_quality_with_quality'].includes(action.id)) {
        const selected = await mediaRetry.open(issue, action, trigger, action.id.startsWith('retry_quality_') ? 'quality' : 'upload');
        if (!selected) return;
        actionBody = { strict:true };
        if (selected.quality) actionBody.quality = selected.quality;
        if (selected.encoding) actionBody.encodingPriority = mediaRetry.encodingPriority(selected.encoding);
      }
      if (action.id === 'retry_download_with_account') {
        const userId = await openRecoveryChoiceDialog(action, trigger);
        if (!userId) return;
        actionBody = { userId };
      }
      if (action.id === 'create_candidate') {
        const confirmed = await confirmAction({
          title:'生成隔离候选',
          message:'系统会把当前完整文件组上传到独立候选目录。',
          detail:'正式旧路径不会覆盖、移动或删除；该操作会占用额外远端空间和上传流量，完整验证后再让你选择保留哪一份。',
          confirmText:'生成候选',
          danger:false,
          trigger,
        });
        if (!confirmed) return;
      }
      if (action.id === 'retry_download') {
        const confirmed = await confirmAction({
          title:'重新下载一次',
          message:'重置这个任务的失败次数并重新进入下载队列。',
          detail:'已有本地进度、收藏来源和远端目标保持不变；不会删除任何归档。',
          confirmText:'重新下载',
          danger:false,
          trigger,
        });
        if (!confirmed) return;
      }
      if (action.id === 'abandon_attempt') {
        const confirmed = await confirmAction({
          title:'停止本次尝试',
          message:'结束当前恢复尝试并从待处理中心移除。',
          detail:'停止时不删除本地文件或远端文件。与正式归档一致的候选副本经核验后保留 7 天，可在归档整理中取消清理。不同内容会保留。',
          confirmText:'停止本次尝试',
          danger:true,
          trigger,
        });
        if (!confirmed) return;
      }
      if (action.id === 'reupload' || action.id === 'redownload') {
        const reupload = action.id === 'reupload';
        const confirmed = await confirmAction({
          title:reupload ? '确认继续上传' : '确认重新下载',
          message:reupload
            ? '系统会重新检查远端，只为当前任务授权一次上传。'
            : '系统会结束失效的补传尝试，在独立目录安排一次下载恢复。',
          detail:reupload
            ? '发现同名异大小文件时仍会停止，不会直接覆盖。'
            : '原本地文件和远端归档继续保留；新下载可能占用额外本地空间和下载流量。',
          confirmText:reupload ? '继续上传' : '重新下载',
          danger:reupload,
          trigger,
        });
        if (!confirmed) return;
      }
      if (action.id === 'keep_existing' || action.id === 'use_candidate') {
        const useCandidate = action.id === 'use_candidate';
        const confirmed = await confirmAction({
          title:useCandidate ? '采用新候选' : '保留现有归档',
          message:useCandidate
            ? '将已验证的新候选设为这个收藏来源的当前可播放归档。'
            : '继续使用SQLite中记录的现有归档证明。',
          detail:useCandidate
            ? '正式旧路径不会移动或删除。先从候选目录播放，空闲时尝试整理到正式目录。重复副本经核验后保留 7 天。'
            : '不同内容会保留。与原归档完全相同的候选副本经核验后保留 7 天。',
          confirmText:useCandidate ? '采用候选' : '保留现有',
          danger:false,
          trigger,
        });
        if (!confirmed) return;
      }
      if (actionToken !== lifecycleGeneration) return false;
      const controller = new AbortController();
      actionRequests.add(controller);
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.recovery-issues-detail button'));
      buttons.forEach((button) => { button.disabled = true; });
      try {
        const data = await api.request('/api/recovery-issues/' + encodeURIComponent(issue.id) + '/actions/' + encodeURIComponent(action.id), {
          method:'POST', signal:controller.signal,
          ...(actionBody ? { headers:{'Content-Type':'application/json'}, body:JSON.stringify(actionBody) } : {}),
        });
        if (actionToken !== lifecycleGeneration || controller.signal.aborted) return false;
        queueSnapshots.applyIssueUpdate(data);
        const result = isRecord(data) && typeof data.processed === 'number'
          ? '已处理 ' + data.processed + ' 项' + (data.skipped ? '，跳过 ' + data.skipped + ' 项，请查看单项状态' : '')
          : action.label + '已执行';
        elements.recoveryIssuesLive.textContent = result;
        showToast(result, isRecord(data) && data.processed === 0 ? 'error' : 'success');
    } catch (error) {
        // boundary-critical: surface the action error unless the request is stale or cancelled.
        if (actionToken !== lifecycleGeneration || controller.signal.aborted) return false;
        buttons.forEach((button) => { button.disabled = false; });
        if (!(error instanceof Error && error.name === 'AbortError')) showToast(error instanceof Error ? error.message : '处理失败', 'error');
        return false;
      } finally { actionRequests.delete(controller);
      }
    }

    function renderRecoveryIssueDetail() {
      const host = elements.recoveryIssuesDetail;
      host.innerHTML = '';
      const members = visibleGroups().find(group=>group.some(i=>i.id===recoveryIssueState.selectedId));
      if (!members) return;
      const issue = members.find((item) => item.id === recoveryIssueState.selectedId);
      if (!issue) {
        const empty = document.createElement('div');
        empty.className = 'recovery-issues-empty';
        empty.textContent = '从左侧选择一项查看详情。';
        host.appendChild(empty);
        return;
      }
      const kicker = document.createElement('div');
      kicker.className = 'recovery-detail-kicker ' + (issue.severity || 'info');
      kicker.textContent = recoveryIssueStatusLabel(issue);
      const heading = document.createElement('h2');
      heading.className = 'recovery-detail-title';
      heading.textContent = recoveryIssueTargetTitle(issue);
      const problem = document.createElement('p');
      problem.className = 'recovery-detail-problem';
      problem.textContent = recoveryIssueTypeLabel(issue);
      const meta = document.createElement('div');
      meta.className = 'recovery-detail-meta';
      meta.textContent = issue.occurredAt ? '发生于 ' + formatDateTime(issue.occurredAt) : '';
      host.append(kicker, heading, problem, meta);
      if (issue.disposition === 'background' && issue.nextAutomaticCheckAt) meta.textContent = '下次自动处理 ' + formatDateTime(issue.nextAutomaticCheckAt);
      if (members.length > 1) {
        const group = document.createElement('div');
        const picker = document.createElement('select');
        picker.className = 'recovery-member';
        picker.setAttribute('aria-label','查看单项任务');
        for (const item of members) {
          const option = document.createElement('option');
          option.value = item.id;
          option.textContent = recoveryIssueTargetTitle(item) + (item.bvid ? ' · ' + item.bvid : '');
          option.selected = item.id === issue.id;
          picker.append(option);
        }
        picker.onchange = () => { recoveryIssueState.selectedId = picker.value; renderRecoveryIssueCenter(); };
        const buttons = document.createElement('div');
        buttons.className = 'recovery-secondary-actions';
        const names:Record<string,string> = {recheck:'批量复核',resume_missing:'批量续传',quota_retry:'批量重试',quota_later:'全部延后 1 小时'};
        for (const action of issue.availableActions) {
          if (!names[action.id]) continue;
          const button = document.createElement('button');
          button.type = 'button';
          const batch = [issue,...members.filter(i=>i.id!==issue.id)].slice(0,100);
          button.textContent = names[action.id] + (batch.length < members.length ? '（当前及前 99 项）' : '');
          button.onclick = () => void runRecoveryIssueAction(issue,{...action,label:button.textContent || action.label},button,batch);
          buttons.append(button);
        }
        group.append(picker,buttons);
        appendRecoveryDetailSection(host, '同一问题 · ' + members.length + ' 个任务',group);
      }

      const targetCard = document.createElement('div');
      targetCard.className = 'recovery-target-card';
      const targetFields = [
        ['来源收藏夹', issue.folderTitle || '系统级任务'],
        ['UP主 / BV', recoveryIssueTargetMeta(issue)],
        ...(issue.stage === 'candidate' && issue.totalPages && issue.verifiedPages != null
          ? [['候选目录可见', issue.verifiedPages + ' / ' + issue.totalPages + ' 个分 P']] : []),
        [issue.stage === 'candidate' && issue.fileName && issue.recommendedAction?.id === 'resume_missing' ? '首个缺失文件' : '文件',
          issue.fileName || (issue.stage === 'candidate' ? '整组文件' : '未指定')],
      ];
      if (Number.isFinite(Number(issue.expectedSize)) || Number.isFinite(Number(issue.observedSize))) {
        const expected = Number.isFinite(Number(issue.expectedSize)) ? formatBytes(Number(issue.expectedSize)) : '未知';
        const observed = Number.isFinite(Number(issue.observedSize)) ? formatBytes(Number(issue.observedSize)) : '未知';
        targetFields.push(['大小', expected + ' / 远端 ' + observed]);
      }
      targetFields.forEach(([label, value]) => {
        const field = document.createElement('div');
        field.className = 'recovery-target-field';
        const fieldLabel = document.createElement('span');
        fieldLabel.className = 'recovery-target-field-label';
        fieldLabel.textContent = label;
        const fieldValue = document.createElement('strong');
        fieldValue.className = 'recovery-target-field-value';
        fieldValue.textContent = String(value);
        field.append(fieldLabel, fieldValue);
        targetCard.appendChild(field);
      });
      host.appendChild(targetCard);

      const summary = document.createElement('p');
      summary.textContent = issue.summary || '任务已安全暂停。';
      if (issue.severity === 'danger') summary.setAttribute('role', 'alert');
      appendRecoveryDetailSection(host, '发生了什么', summary);

      const protectedList = document.createElement('ul');
      protectedList.className = 'recovery-protected-list';
      (issue.protectedFacts || []).forEach((fact) => {
        const item = document.createElement('li');
        item.textContent = String(fact);
        protectedList.appendChild(item);
      });
      if (protectedList.childElementCount) appendRecoveryDetailSection(host, '系统保护了什么', protectedList);
      if (issue.busy) {
        const busyNote = document.createElement('p');
        busyNote.className = 'recovery-safety-note';
        busyNote.textContent = '替换下载、上传或远端确认正在进行。替换流程不会主动清理旧文件，期间不能重复启动另一种编码。';
        appendRecoveryDetailSection(host, '当前进度', busyNote);
      } else if (issue.recommendedAction) {
        const actions = document.createElement('div');
        const primary = document.createElement('button');
        primary.type = 'button';
        primary.className = 'recovery-primary-action' + (issue.recommendedAction.danger ? ' danger-action' : '');
        primary.textContent = issue.recommendedAction.label;
        primary.title = issue.recommendedAction.description || '';
        primary.addEventListener('click', () => void runRecoveryIssueAction(issue, issue.recommendedAction, primary));
        actions.appendChild(primary);
        const secondaryActions = (issue.availableActions || []).filter((action) => action.id !== issue.recommendedAction?.id);
        if (secondaryActions.length > 0) {
          const secondary = document.createElement('div');
          secondary.className = 'recovery-secondary-actions';
          secondaryActions.forEach((action) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = action.label;
            button.title = action.description || '';
            button.addEventListener('click', () => void runRecoveryIssueAction(issue, action, button));
            secondary.appendChild(button);
          });
          actions.appendChild(secondary);
        }
        const description = document.createElement('p');
        description.className = 'muted status-line recovery-action-note';
        description.textContent = issue.recommendedAction.description || '';
        actions.appendChild(description);
        appendRecoveryDetailSection(host, '下一步', actions);
      }

      const technical = document.createElement('details');
      technical.className = 'recovery-technical';
      const technicalSummary = document.createElement('summary');
      technicalSummary.textContent = '技术详情';
      const grid = document.createElement('div');
      grid.className = 'recovery-technical-grid';
      const technicalRows = [
        ['问题类型', recoveryIssueTypeLabel(issue)],
        ...(issue.transport ? [['传输方式',issue.transport]] : []),
        ...(issue.remoteErrorCode ? [['网盘错误码',issue.remoteErrorCode]] : []),
        ...(issue.stage ? [['发生阶段',({upload:'上传',download:'下载',candidate:'上传隔离候选',history_upload:'历史分 P 上传'} as Record<string,string>)[issue.stage] || issue.stage]] : []),
        ['最近复核', issue.checkedAt ? formatDateTime(issue.checkedAt) : '尚未复核'],
        ['下次自动复核', issue.nextAutomaticCheckAt ? formatDateTime(issue.nextAutomaticCheckAt) : '按需复核'],
        ...(issue.requestedQuality ? [['请求画质', issue.requestedQuality + (issue.qualityMismatch ? '（未满足）' : '')]] : []),
        ...(issue.actualQualities?.length ? [['实际画质', issue.actualQualities.join('、')]] : []),
        ...(issue.requestedEncoding ? [['请求编码', issue.requestedEncoding + (issue.encodingMismatch ? '（未满足）' : '')]] : []),
        ...(issue.actualEncodings?.length ? [['实际编码', issue.actualEncodings.join('、')]] : []),
        ['文件', issue.fileName || '未指定'],
        ['期望大小', Number.isFinite(Number(issue.expectedSize)) ? formatBytes(Number(issue.expectedSize)) : '未知'],
        ['远端大小', Number.isFinite(Number(issue.observedSize)) ? formatBytes(Number(issue.observedSize)) : '未知'],
      ];
      technicalRows.forEach(([label, value]) => {
        const row = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = label + '：';
        row.append(strong, document.createTextNode(String(value)));
        grid.appendChild(row);
      });
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'recovery-copy-diagnostic';
      copy.textContent = '复制诊断摘要';
      copy.addEventListener('click', async () => {
        const copied = await copyTextToClipboard(issue.safeDiagnostic || '', copy);
        showToast(copied ? '诊断摘要已复制' : '复制失败', copied ? 'success' : 'error');
      });
      technical.append(technicalSummary, grid, copy);
      host.appendChild(technical);
    }

    function renderRecoveryIssueCenter() {
      renderRecoveryIssueStatus();
      renderRecoveryIssueList();
      renderRecoveryIssueDetail();
    }

    async function refreshRecoveryIssues() {
      if (recoveryIssueRequestInFlight) return;
      recoveryIssueRequestInFlight = true;
      if (recoveryIssueState.controller) recoveryIssueState.controller.abort();
      const controller = new AbortController();
      const token = ++recoveryIssueState.token;
      recoveryIssueState.controller = controller;
      try {
        const snapshot = await queueSnapshots.request(controller.signal);
        if (token !== recoveryIssueState.token) return false;

      // boundary-critical: retain the last valid issue list and expose a retry
      // state; a failed read never becomes an empty recovery center.
      } catch (error) {
        // boundary-critical: retain the last known list and surface the read failure.
        if (token !== recoveryIssueState.token) return false;
        if (!(error instanceof Error && error.name === 'AbortError') && elements.recoveryIssuesModal?.classList.contains('active')) {
          recoveryIssueState.error = '待处理问题加载失败，已有列表会保留；请点击“重试”再次加载。';
          elements.recoveryIssuesLive.textContent = '待处理问题加载失败，请稍后重试。';
          renderRecoveryIssueCenter();
        } else if (!(error instanceof Error && error.name === 'AbortError')) {
          recoveryIssueState.error = '待处理问题加载失败，已有列表会保留；请打开面板后重试。';
        }
        return false;
      } finally {
        if (token === recoveryIssueState.token) {
          recoveryIssueState.controller = null;
          recoveryIssueRequestInFlight = false;
        }
        if (token === recoveryIssueState.token && elements.recoveryIssuesModal?.classList.contains('active')) {
          renderRecoveryIssueStatus();
        }
      }
    }

    function openRecoveryIssues(trigger: HTMLElement | null, focusId: string | null = null) {
      showAutomatic = false;
      if (!recoveryIssueState.items.some(i=>i.id===recoveryIssueState.selectedId)) recoveryIssueState.selectedId = recoveryIssueState.items[0]?.id || null;
      recoveryIssueState.focusId = focusId || null;
      document.querySelector<HTMLElement>('.recovery-issues-shell')?.classList.remove('show-detail');
      openModal('recoveryIssuesModal', trigger);
      void organization.refresh();
      renderRecoveryIssueCenter();
      void refreshRecoveryIssues();
    }

    function startRecoveryIssuePolling() {
      if (recoveryIssuePollTimer) clearInterval(recoveryIssuePollTimer);
      if (document.hidden) return;
      if (!boardActive()) void refreshRecoveryIssues();
      recoveryIssuePollTimer = setInterval(() => {
        if (!boardActive()) void refreshRecoveryIssues();
      }, 10_000);
    }

    function stopRecoveryIssuePolling() {
      if (recoveryIssuePollTimer) {
        clearInterval(recoveryIssuePollTimer);
        recoveryIssuePollTimer = null;
      }
    }


  function deactivateChoice() {
    const pending = recoveryChoiceDialogState; recoveryChoiceDialogState = null; pending?.resolve(null);
  }
  function deactivate() {
    lifecycleGeneration++;
    organization.close();
    recoveryIssueState.controller?.abort(); recoveryIssueState.controller = null;
    recoveryIssueRequestInFlight = false; recoveryIssueState.token++;
    for (const controller of actionRequests) controller.abort();
    actionRequests.clear(); busyActions.clear();
    document.querySelector('.recovery-issues-shell')?.classList.remove('show-detail');
  }
  function init() {
    if (events) return;
    events = new AbortController();
    const signal = events.signal;
    function listen(element: HTMLElement, type: string, callback: (event: Event) => void) { element.addEventListener(type, callback, {signal}); }
    listen(elements.recoveryIssuesBtn, 'click', (event) => openRecoveryIssues(elements.recoveryIssuesBtn));
    listen(elements.recoveryIssuesRetryBtn, 'click', () => void refreshRecoveryIssues());
    listen(elements.recoveryIssuesEmptyRetryBtn, 'click', () => void refreshRecoveryIssues());
    listen(elements.closeRecoveryIssuesBtn, 'click', () => closeModal('recoveryIssuesModal'));
    listen(elements.recoveryIssuesBackBtn, 'click', () => {
      document.querySelector('.recovery-issues-shell')?.classList.remove('show-detail');
      const selected = document.querySelector('.recovery-issue-row.active');
      if (selected instanceof HTMLElement) later(() => selected.focus({ preventScroll:true }), 0);
    });
    listen(elements.recoveryChoiceSubmitBtn, 'click', () => {
      if (!recoveryChoiceDialogState) return;
      const value = elements.recoveryChoiceSelect.value;
      if (!value) {
        elements.recoveryChoiceStatus.textContent = '请选择一个可用选项。';
        return;
      }
      finishRecoveryChoiceDialog(value);
    });
    listen(elements.recoveryChoiceCancelBtn, 'click', () => finishRecoveryChoiceDialog(null));

  }
  function destroy() {
    deactivate(); deactivateChoice(); stopRecoveryIssuePolling();
    events?.abort(); events=null;
    elements.recoveryIssuesModal.querySelector('.recovery-auto-switch')?.remove();
    automatic = [];
    showAutomatic = false;
    for (const timer of timers) clearTimeout(timer); timers.clear();
  }
  return {init, destroy, deactivate, deactivateChoice, receive: setRecoveryIssueItems, open: openRecoveryIssues, startPolling: startRecoveryIssuePolling, stopPolling: stopRecoveryIssuePolling};
}
