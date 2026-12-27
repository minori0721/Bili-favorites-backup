import {revealControl} from './workspace-navigation.js';
import { expect, test as base, type Page, type TestInfo } from "@playwright/test";

const test = base.extend<{ browserProblems: string[] }>({
  browserProblems: async ({ page }, use) => {
    const problems: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console: ${message.text()}`);
    });
    page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    page.on("response", (response) => {
      if (response.status() === 404) problems.push(`404: ${response.url()}`);
    });
    await use(problems);
    expect(problems).toEqual([]);
  },
});

type RecoveryFixtureKind = "visibility" | "reprobe_exhausted" | "candidate" | "create_candidate" | "download" | "quality" | "storage";

test("polished recovery and media picker keep compact layout and hidden legacy controls", async ({ page, browserProblems }) => {
  void browserProblems;
  await openRecoveryCenter(page, "quality");
  await (await revealControl(page,page.locator('.recovery-issue-row'))).click();
  await expect(page.locator('#recoveryIssuesDetail')).toHaveCSS('display', 'block');
  await (await revealControl(page,page.getByRole('button', { name: '重新选择画质与编码' }))).click();
  await expect(page.locator('#encodingRetryPriorityEditor')).toBeHidden();
  await expect(page.locator('#encodingRetryStatus')).toBeHidden();
  await expect(page.locator('#encodingRetryProbeBtn')).toHaveCSS('border-radius', '12px');
  await expect(page.locator('#encodingRetryCombinations button').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await (await revealControl(page,page.locator('#encodingRetryCancelBtn'))).click();
  await expect(page.locator('#recoveryIssuesModal')).toHaveClass(/active/);
});

async function openRecoveryCenter(
  page: Page,
  recoveryIssueKind: RecoveryFixtureKind = "candidate",
  resetData: Record<string, unknown> = {},
) {
  await page.request.post("/__test/reset", { data: { ...resetData, recoveryIssueKind } });
  await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto('/?page=tasks');
  const expectedBadge = recoveryIssueKind === "candidate" ? "待处理 0 · 待确认 1" : "待处理 1";
  await expect(page.locator("#recoveryIssuesBtn")).toHaveText(expectedBadge);
  await (await revealControl(page,page.locator("#recoveryIssuesBtn"))).click();
  await expect(page.locator("#recoveryIssuesModal")).toHaveClass(/active/);
  await expect(page.locator(".recovery-issue-row")).toHaveCount(1);
}

test("problem center explains protection and resolves one action without duplicate requests", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await openRecoveryCenter(page);
  const row = page.locator(".recovery-issue-row");
  if (testInfo.project.name !== "desktop") await (await revealControl(page,row)).tap();
  else await (await revealControl(page,row)).click();
  await expect(row).toContainText("测试归档视频：新候选待确认");
  await expect(page.locator("#recoveryIssuesSummary")).toContainText("待确认 1");
  await expect(page.locator("#recoveryIssuesListCount")).toHaveText("1 项");
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("发生了什么");
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("来源收藏夹");
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("下一步");
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("没有自动覆盖或删除远端文件");
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("正式旧路径保持不变");
  const action = page.getByRole("button", { name: "立即重新检查" });
  await action.evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  await expect(page.locator("#recoveryIssuesEmptyTitle")).toHaveText("当前没有需要处理的问题");
  await expect(page.locator("#recoveryIssuesBtn")).toHaveText("待处理 0");
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
});

test("problem center keeps focus contained and uses a two-level mobile flow", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await openRecoveryCenter(page);
  const modal = page.locator("#recoveryIssuesModal");
  await expect(page.locator("body > main")).toHaveAttribute("inert", "");
  await page.evaluate(() => document.getElementById("logDebugBtn")!.focus());
  await expect.poll(()=>page.locator('#recoveryIssuesModal').evaluate(modal=>modal.contains(document.activeElement))).toBe(true);

  if (testInfo.project.name === "desktop") {
    await expect(page.locator(".recovery-issues-layout")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(modal).not.toHaveClass(/active/);
    await expect(page.locator("#recoveryIssuesBtn")).toBeFocused();
    return;
  }

  await (await revealControl(page,page.locator(".recovery-issue-row"))).tap();
  await expect(page.locator(".recovery-issues-shell")).toHaveClass(/show-detail/);
  await page.keyboard.press("Escape");
  await expect(page.locator(".recovery-issues-shell")).not.toHaveClass(/show-detail/);
  await expect(page.locator(".recovery-issue-row")).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(modal).not.toHaveClass(/active/);
});

test("problem center uses one compact empty state when no issues exist", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await page.request.post("/__test/reset", { data: { recoveryIssueEmpty: true } });
  await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto('/?page=tasks');
  await expect(page.locator("#recoveryIssuesBtn")).toHaveText("待处理 0");
  await (await revealControl(page,page.locator("#recoveryIssuesBtn"))).click();
  await expect(page.locator("#recoveryIssuesModal")).toHaveClass(/active/);
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  await expect(page.locator("#recoveryIssuesEmptyTitle")).toHaveText("当前没有需要处理的问题");
  await expect(page.locator("#recoveryIssuesEmptyMessage")).toContainText("新的异常会出现在这里");
  await expect(page.locator(".recovery-issues-layout")).toHaveClass(/is-empty/);
  await expect(page.locator("#recoveryIssuesSummary")).toBeHidden();
  await expect(page.locator(".recovery-issues-list-pane")).toBeHidden();
  await expect(page.locator("#recoveryIssuesDetail")).toBeHidden();
  await expect(page.getByText("当前没有需要处理的问题", { exact:true })).toHaveCount(1);
  if (testInfo.project.name === "desktop") {
    const metrics = await page.locator(".recovery-issues-shell").evaluate((shell) => {
      const layout = shell.querySelector<HTMLElement>(".recovery-issues-layout")!;
      const empty = shell.querySelector<HTMLElement>(".recovery-issues-empty-state")!;
      const shellRect = shell.getBoundingClientRect();
      const layoutRect = layout.getBoundingClientRect();
      const emptyRect = empty.getBoundingClientRect();
      return {
        shellLeft: shellRect.left,
        shellRight: shellRect.right,
        viewportWidth: innerWidth,
        layoutGridRow: getComputedStyle(layout).gridRowStart,
        layoutHeight: layoutRect.height,
        emptyHeight: emptyRect.height,
        emptyBottom: emptyRect.bottom,
        layoutBottom: layoutRect.bottom,
      };
    });
    expect(metrics.shellLeft).toBeGreaterThan(0);
    expect(metrics.shellRight).toBeLessThan(metrics.viewportWidth);
    expect(metrics.layoutGridRow).toBe("3");
    expect(metrics.emptyHeight).toBeGreaterThan(metrics.layoutHeight - 1);
    expect(Math.abs(metrics.emptyBottom - metrics.layoutBottom)).toBeLessThan(1);
  }
  await expect.poll(()=>page.locator('#recoveryIssuesModal').evaluate(modal=>modal.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#recoveryIssuesModal")).not.toHaveClass(/active/);
  await expect(page.locator("#recoveryIssuesBtn")).toBeFocused();
});

test("background remote visibility recovery does not ask for manual action", async ({ page, browserProblems }) => {
  void browserProblems;
  await page.request.post("/__test/reset", { data: { recoveryIssueKind: "visibility" } });
  await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto('/?page=tasks');
  await expect(page.locator("#recoveryIssuesBtn")).toHaveText("待处理 0");
  await (await revealControl(page,page.locator("#recoveryIssuesBtn"))).click();
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  await expect(page.locator("#recoveryIssuesEmptyTitle")).toHaveText("当前没有需要处理的问题");
});

for (const kind of ['source_wait', 'evidence_wait']) {
  test(`automatic recovery ${kind} stays out of the manual problem count on all devices`, async ({ page, browserProblems }) => {
    void browserProblems;
    await page.request.post('/__test/reset', { data: { recoveryIssueKind: kind } });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await page.goto('/?page=tasks');
    await expect(page.locator('#recoveryIssuesBtn')).toHaveText('待处理 0');
    await (await revealControl(page,page.locator('#recoveryIssuesBtn'))).click();
    await expect(page.locator('#recoveryIssuesEmptyState')).toBeVisible();
    await expect(page.locator('#recoveryIssuesEmptyTitle')).toHaveText('当前没有需要处理的问题');
    await expect(page.locator('.recovery-issue-row')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("problem center shows a visible retry state and preserves the last list", async ({ page, browserProblems }) => {
  void browserProblems;
  await openRecoveryCenter(page);
  let fail = true;
  await page.route("**/api/queue/state", async (route) => {
    if (fail) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: false, message: "模拟加载失败" }),
      });
      return;
    }
    await route.continue();
  });
  await (await revealControl(page,page.locator("#closeRecoveryIssuesBtn"))).click();
  await (await revealControl(page,page.locator("#recoveryIssuesBtn"))).click();
  await expect(page.locator("#recoveryIssuesStatus")).toBeVisible();
  await expect(page.locator("#recoveryIssuesStatus")).toContainText("已有列表会保留");
  await expect(page.locator("#recoveryIssuesList .recovery-issue-row")).toHaveCount(1);
  await expect(page.locator("#recoveryIssuesList")).not.toContainText("当前没有需要你处理的问题");

  fail = false;
  await (await revealControl(page,page.locator("#recoveryIssuesRetryBtn"))).click();
  await expect(page.locator("#recoveryIssuesStatus")).toBeHidden();
  await expect(page.locator("#recoveryIssuesList .recovery-issue-row")).toHaveCount(1);
});

test("conflict candidate confirmation explains both retained copies and sends one action", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop candidate decision coverage");
  await openRecoveryCenter(page, "candidate");
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await expect(page.locator("#recoveryIssuesDetail")).toContainText("正式旧路径保持不变");
  const action = page.getByRole("button", { name: "采用新候选" });
  await (await revealControl(page,action)).click();
  await expect(page.locator("#confirmActionModal")).toHaveClass(/active/);
  await expect(page.locator("#confirmActionMessage")).toContainText("当前可播放归档");
  await expect(page.locator("#confirmActionDetail")).toContainText("正式旧路径不会移动或删除");
  await page.locator("#confirmActionOkBtn").evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  await expect(page.locator("#recoveryIssuesEmptyTitle")).toHaveText("当前没有需要处理的问题");
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
});

test("abandon candidate requires confirmation and is sent only once", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await openRecoveryCenter(page, "candidate");
  const row = page.locator(".recovery-issue-row");
  if (testInfo.project.name === "desktop") await (await revealControl(page,row)).click();
  else await (await revealControl(page,row)).tap();
  await (await revealControl(page,page.getByRole("button", { name: "停止本次尝试" }))).click();
  await expect(page.locator("#confirmActionModal")).toHaveClass(/active/);
  await expect(page.locator("#confirmActionDetail")).toContainText("不删除本地文件或远端文件");
  await page.locator("#confirmActionOkBtn").evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
  expect(state.lastRecoveryAction).toBe("abandon_attempt");
});

test("exhausted automatic recovery allows one confirmed independent download without duplicate requests", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await openRecoveryCenter(page, 'reprobe_exhausted');
  const row = page.locator('.recovery-issue-row');
  if (testInfo.project.name === 'desktop') await (await revealControl(page,row)).click();
  else await (await revealControl(page,row)).tap();
  await expect(page.locator('#recoveryIssuesDetail')).toContainText('下载重试次数已用完');
  await (await revealControl(page,page.getByRole('button', { name: '重新下载', exact: true }))).click();
  await expect(page.locator('#confirmActionModal')).toHaveClass(/active/);
  await expect(page.locator('#confirmActionMessage')).toContainText('独立目录');
  await expect(page.locator('#confirmActionDetail')).toContainText('原本地文件和远端归档继续保留');
  await expect(page.locator('#confirmActionDetail')).toContainText('额外本地空间和下载流量');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('#confirmActionOkBtn').evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(page.locator('#recoveryIssuesEmptyState')).toBeVisible();
  const state = await page.request.get('/__test/state').then(response => response.json());
  expect(state.recoveryActionCount).toBe(1);
  expect(state.lastRecoveryAction).toBe('redownload');
});

test("complete local groups can create one isolated candidate without touching the official path", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop nested confirmation coverage");
  await openRecoveryCenter(page, "create_candidate");
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "生成隔离候选" }))).click();
  await expect(page.locator("#confirmActionModal")).toHaveClass(/active/);
  await expect(page.locator("#confirmActionTitle")).toHaveText("生成隔离候选");
  await expect(page.locator("#confirmActionDetail")).toContainText("正式旧路径不会覆盖、移动或删除");
  await expect(page.locator("#confirmActionDetail")).toContainText("额外远端空间和上传流量");
  await expect(page.locator("#recoveryIssuesModal")).toHaveAttribute("aria-hidden", "true");
  await page.locator("#confirmActionOkBtn").evaluate((element: HTMLButtonElement) => {
    element.click();
    element.click();
  });
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
  expect(state.lastRecoveryAction).toBe("create_candidate");
});

test("alternate-account download recovery submits only the selected account", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  await openRecoveryCenter(page, "download");
  const row = page.locator(".recovery-issue-row");
  if (testInfo.project.name === "desktop") await (await revealControl(page,row)).click();
  else await (await revealControl(page,row)).tap();
  await (await revealControl(page,page.getByRole("button", { name: "换账号下载" }))).click();
  await expect(page.locator("#recoveryChoiceModal")).toHaveClass(/active/);
  await expect(page.locator("#recoveryChoiceSelect")).toHaveValue("user-2");
  await expect(page.locator("#recoveryChoiceSelect")).toContainText("备用账号（UID 20002）");
  await (await revealControl(page,page.locator("#recoveryChoiceSubmitBtn"))).click();
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
  expect(state.lastRecoveryAction).toBe("retry_download_with_account");
  expect(state.lastRecoveryBody).toEqual({ userId: "user-2" });
});

test("quality recovery probes Bili23-style media combinations, refines size, and submits one strict profile", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop encoding dialog coverage");
  await openRecoveryCenter(page, "quality");
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "重新选择画质与编码" }))).click();
  await expect(page.locator("#encodingRetryModal")).toHaveClass(/active/);
  await expect(page.locator("#encodingRetryTitle")).toHaveText("重新选择画质与编码");
  await expect(page.locator("#encodingRetryCopy")).toContainText("可用媒体组合和大小");
  await expect(page.locator("#encodingRetryCopy")).toContainText("现有归档不会进入覆盖或删除流程");
  const hevc1080 = page.getByRole("radio", { name: /1080P · HEVC/ });
  await expect(hevc1080).toBeEnabled();
  await expect(hevc1080).toContainText("15.0 MB");
  await (await revealControl(page,hevc1080)).click();
  await expect(page.locator("#encodingRetryProbeSummary")).toContainText("已更新所选组合的大小信息");
  await expect(page.locator("#encodingRetryEstimate")).toContainText("预计成品 15.0 MB");
  await expect(page.locator("#encodingRetryEstimate")).toContainText("Range 精确大小");
  await (await revealControl(page,page.locator("#encodingRetrySubmitBtn"))).click();
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.recoveryActionCount).toBe(1);
  expect(state.lastRecoveryAction).toBe("retry_quality_with_encoding");
  expect(state.lastRecoveryBody).toEqual({ quality: "1080P", encodingPriority: ["HEVC", "AVC", "AV1"], strict: true });
  expect(state.mediaProbeStartCount).toBe(2);
  expect(state.mediaProbeBodies).toEqual([
    { userId: "user-1", bvid: "BV1RECOVERY1", strict: false },
    { userId: "user-1", bvid: "BV1RECOVERY1", quality: "1080P", encoding: "HEVC", strict: true },
  ]);
});

test("an unavailable Bilibili item exposes an explicit unknown-size strict fallback without preselecting a codec", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop media fallback coverage");
  await openRecoveryCenter(page, "quality", { mediaProbeMode: "failed" });
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "重新选择画质与编码" }))).click();
  await expect(page.locator("#encodingRetryProbeSummary")).toContainText("稿件不可见");
  await expect(page.locator("#encodingRetryManual")).toBeVisible();
  await expect(page.locator("#encodingRetryQuality").locator("option").first()).toHaveText("不限定画质（沿用任务设置）");
  await expect(page.locator("#encodingRetryEncoding").locator("option").first()).toHaveText("不限定编码（沿用当前偏好）");
  await expect(page.locator(".media-retry-strict-note")).toContainText("所选规格逐分P严格匹配");
  await expect(page.locator(".media-retry-strict-note")).toContainText("不匹配则停止上传，保留原归档");
  await expect(page.locator("#encodingRetryEncoding")).toHaveValue("");
  await expect(page.locator("#encodingRetrySubmitBtn")).toBeDisabled();
  await page.locator("#encodingRetryQuality").selectOption("1080P");
  await page.locator("#encodingRetryEncoding").selectOption("AV1");
  await expect(page.locator("#encodingRetryEstimate")).toContainText("可用性和大小尚未确认");
  await (await revealControl(page,page.locator("#encodingRetrySubmitBtn"))).click();
  await expect(page.locator("#confirmActionModal")).toHaveClass(/active/);
  await expect(page.locator("#confirmActionMessage")).toContainText("只能提供估算");
  await (await revealControl(page,page.locator("#confirmActionOkBtn"))).click();
  await expect(page.locator("#recoveryIssuesEmptyState")).toBeVisible();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.lastRecoveryBody).toEqual({ quality: "1080P", encodingPriority: ["AV1", "HEVC", "AVC"], strict: true });
  expect(state.mediaProbeStartCount).toBe(1);
});

test("strict retry cannot submit while the selected combination is being refined", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop media refinement timing coverage");
  await openRecoveryCenter(page, "quality");
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "重新选择画质与编码" }))).click();
  await expect(page.getByRole("radio", { name: /1080P · HEVC/ })).toBeEnabled();

  let delayedRefinement = false;
  await page.route("**/api/media-probe/probe-online-1", async (route) => {
    if (route.request().method() === "GET" && !delayedRefinement) {
      delayedRefinement = true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await route.continue();
  });

  await (await revealControl(page,page.getByRole("radio", { name: /1080P · HEVC/ }))).click();
  await expect(page.locator("#encodingRetrySubmitBtn")).toBeDisabled();
  await expect(page.locator("#encodingRetrySubmitBtn")).toHaveText("正在读取大小...");
  await expect(page.locator("#encodingRetryProbeSummary")).toContainText("已更新所选组合的大小信息");
  await expect(page.locator("#encodingRetrySubmitBtn")).toBeEnabled();
});

test("size refinement never substitutes a different media combination", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop media refinement coverage");
  await openRecoveryCenter(page, "quality", { mediaProbeMode: "refine_mismatch" });
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "重新选择画质与编码" }))).click();
  const selected = page.getByRole("radio", { name: /1080P · HEVC/ });
  await (await revealControl(page,selected)).click();
  await expect(page.locator("#encodingRetryProbeSummary")).toContainText("所选组合没有覆盖全部分P");
  await expect(selected).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radio", { name: /4K · AV1/ })).toHaveAttribute("aria-checked", "false");
});

test("storage recovery opens settings and performs exactly one read-only draft check", async ({ page, browserProblems }, testInfo) => {
  void browserProblems;
  test.skip(testInfo.project.name !== "desktop", "desktop settings focus coverage");
  await openRecoveryCenter(page, "storage", { storageCheckMode: "path_error" });
  await (await revealControl(page,page.locator(".recovery-issue-row"))).click();
  await (await revealControl(page,page.getByRole("button", { name: "检查存储配置" }))).click();
  await expect(page.locator("#recoveryIssuesModal")).not.toHaveClass(/active/);
  await expect(page.locator("#storageCheckBtn")).toBeFocused();
  await (await revealControl(page,page.locator("#storageCheckBtn"))).click();
  await expect(page.locator("#storageCheckStatus")).toContainText("归档目录不可访问");
  await expect(page.locator("#storageCheckStatus")).toContainText("目标目录不存在");
  await expect(page.locator("#alistDest")).toBeFocused();
  const state = await page.request.get("/__test/state").then((response) => response.json());
  expect(state.storageCheckCount).toBe(1);
  expect(state.storageCheckBody).toEqual({
    alistUrl: "http://openlist:5244",
    alistUsername: "",
    alistPassword: "",
    alistDest: "/archive",
  });
  expect(state.recoveryActionCount).toBe(0);
});

test('same cause actions send only selected revisions and automatic waits stay separate', async ({page,browserProblems})=>{
  void browserProblems;
  await openRecoveryCenter(page, 'storage', {queueBoardMode:'grouped'});
  await (await revealControl(page,page.locator('.recovery-issue-row'))).click();
  const picker = page.locator('.recovery-member');
  await expect(picker.locator('option')).toHaveCount(2);
  await picker.selectOption('upload.2');
  await expect(page.locator('#recoveryIssuesDetail')).toContainText('测试视频 2');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await (await revealControl(page,page.locator('.recovery-auto-switch'))).click();
  await expect(page.locator('.recovery-issue-row')).toContainText('网盘今日流量已达上限');
  await (await revealControl(page,page.locator('.recovery-issue-row'))).click();
  await expect(page.getByRole('button',{name:'延后 1 小时'})).toBeVisible();
  await (await revealControl(page,page.locator('.recovery-auto-switch'))).click();
  await (await revealControl(page,page.locator('.recovery-issue-row'))).click();
  await (await revealControl(page,page.getByRole('button',{name:'批量续传'}))).click();
  const request = page.waitForRequest(r=>r.url().endsWith('/actions/resume_missing'));
  await page.getByRole('button',{name:'确认执行'}).click();
  expect((await request).postDataJSON()).toEqual({targets:[{id:'upload.1',revision:'rev1'},{id:'upload.2',revision:'rev2'}]});
});

test('candidate resume shows real progress and requires confirmation of legacy files',async({page,browserProblems})=>{
  void browserProblems;
  await openRecoveryCenter(page,'storage',{queueBoardMode:'candidate_resume'});
  await (await revealControl(page,page.locator('.recovery-issue-row'))).click();
  const details=page.locator('#recoveryIssuesDetail');
  await expect(details).toContainText('12 / 16 个分 P');
  await expect(details).toContainText('P13.mp4');
  await expect(details).not.toContainText('生成隔离候选');
  const calls:string[]=[];
  page.on('request',r=>{if(r.url().includes('/actions/')) calls.push(r.url());});
  await (await revealControl(page,page.getByRole('button',{name:'继续现有候选'}))).click();
  await expect(page.locator('#confirmActionDetail')).toBeVisible();
  await expect(page.locator('#confirmActionDetail')).toContainText('将沿用候选目录中缺少回执');
  expect(calls).toEqual([]);
  const req=page.waitForRequest(r=>r.url().endsWith('/actions/resume_missing'));
  await page.getByRole('button',{name:'确认执行'}).click();
  expect((await req).postDataJSON()).toEqual({targets:[{id:'upload.test-recovery',revision:'legacy12'}]});
  expect(calls).toHaveLength(1);
});
test('permission denial after quota shows current cause and no upload shortcuts',async({page,browserProblems})=>{
  void browserProblems;
  await openRecoveryCenter(page,'storage',{queueBoardMode:'candidate_denied'});
  const row=page.locator('.recovery-issue-row');
  await expect(row).toContainText('无法访问目标目录');
  await (await revealControl(page,row)).click();
  const detail=page.locator('#recoveryIssuesDetail');
  await expect(detail).toContainText('读取候选目录被拒绝');
  await expect(detail).toContainText('上次上传');
  await expect(detail.getByRole('button',{name:'检查存储配置'})).toBeVisible();
  await expect(detail.getByRole('button',{name:/续传|继续现有|生成隔离/})).toHaveCount(0);
});

test("archive cleanup needs the correct BV and can be cancelled within grace",async({page,browserProblems})=>{
  void browserProblems;
  const bvid='BV17x411w7KC';
  const item={bvid,folder:'测试收藏夹',selected:false,files:16,bytes:4096,note:''};
  const actions:string[]=[];
  await page.route('**/api/archive-organization**',async route=>{
    const request=route.request();
    if (request.method()==='POST') {
      const payload=request.postDataJSON();
      if(payload.action==='discard') expect(payload.confirmation).toBe(bvid);
      actions.push(payload.action);
    }
    const data=actions.length>1?[]:[{...item,id:(actions.length?'b':'a').repeat(64),
      phase:actions.length?'grace':'ready',due:actions.length?Date.now()+604800000:0}];
    await route.fulfill({json:{success:true,data}});
  });
  await openRecoveryCenter(page);
  const panel=page.locator('#archiveOrganization');
  await panel.locator('summary').click();
  await panel.getByRole('button',{name:'放弃候选'}).click();
  const confirm=page.locator('#confirmActionOkBtn');
  await page.locator('#confirmActionInput').fill('wrong');
  await expect(confirm).toBeDisabled();
  await page.locator('#confirmActionInput').fill(bvid);
  await confirm.click();
  await expect(panel).toContainText('待清理候选副本');
  await panel.getByRole('button',{name:'保留副本'}).click();
  await confirm.click();
  await expect(panel).toBeHidden();
  expect(actions).toEqual(['discard','cancel']);
  await expect(page.locator('.recovery-issue-row')).toHaveCount(1);
});
