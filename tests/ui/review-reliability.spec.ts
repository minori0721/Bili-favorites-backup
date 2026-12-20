import {revealControl,toggleSetting} from './workspace-navigation.js';
import { readField } from '../contract-values.js';
import { expect, test, type Page } from "@playwright/test";

async function showVideo(page: Page, item: Record<string, unknown>) {
  await page.route('**/api/users/*/favorites/*/detail-items?**', route => route.fulfill({json:{success:true,data:{items:[item],page:1,hasMore:false}}}));
  const modal = page.locator('#videoDetailModal');
  if (await modal.evaluate(element => element.classList.contains('active'))) await (await revealControl(page,page.locator('#closeVideoDetailBtn'))).click();
  await (await revealControl(page,page.locator('[data-action="favorite_detail"]').first())).click();
  await expect(page.locator('#videoGrid [data-playback-bvid]')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.request.post("/__test/reset");
  await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ status: 200, body: "" }));
  await page.goto('/?page=accounts');
  await expect(page.locator(".user-item")).toHaveCount(1);
});

test("archived unavailable cards do not claim background work and nested controls keep keyboard actions", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/videos/*/availability-recheck", async (route) => {
    requests += 1;
    await route.fulfill({ json: { success: true, data: {} } });
  });
  let playbackRequests = 0;
  await page.route('**/*/playback-queue?**', route => {
    playbackRequests += 1;
    return route.fulfill({json:{success:false,message:'隔离播放请求'}});
  });
  await showVideo(page, { bvid: "BV1TEST00001", title: "已归档的失效视频", processed: true, unavailable: true,
    backupStatus: "verified" as const, playback: { available: true, partCount: 1 },
    sourceAvailability: { state: "pending_confirmation" as const, reason: "favorite_flag" } });
  await expect(page.locator(".video-source-availability")).not.toContainText("正在后台复核");
  await expect(page.locator("#videoGrid .video-badge")).toHaveText("已归档 · 收藏夹显示失效");
  const button = page.locator(".video-source-availability button");
  for (const key of ["Enter", " "]) {
    await button.evaluate((el: HTMLButtonElement) => { el.disabled = false; });
    await (await revealControl(page,button)).focus();
    await (await revealControl(page,button)).press(key);
    await expect(button).toHaveText("已加入复核");
  }
  expect(requests).toBe(2);
  expect(playbackRequests).toBe(0);
  await (await revealControl(page,page.locator("#videoGrid [data-playback-bvid]"))).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => playbackRequests).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
});

test("source diagnostics name only explicit evidence and preserve archive playback", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const [reason, label, state] of [
    ["under_review", "B站稿件审核中", "unknown"],
    ["uploader_only", "仅UP主自己可见", "unknown"],
    ["submission_invisible", "B站稿件不可见，具体原因未公开", "confirmed_unavailable"],
    ["api_not_found", "B站未找到该视频", "confirmed_unavailable"],
  ]) {
    await showVideo(page, { bvid: "BV1TEST00001", title: "源站状态测试", processed: true,
      backupStatus: "verified" as const, playback: { available: true, partCount: 1 }, sourceAvailability: { state, reason } });
    await expect(page.locator(".video-source-availability")).toContainText(label);
    await expect(page.locator(".video-source-availability")).toContainText("已有归档和封面不受影响");
    await expect(page.locator(".video-source-availability")).not.toContainText("已删除");
    await expect(page.locator("#videoGrid [data-playback-bvid]")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);

  }
  await expect(page.locator("#recoveryIssuesBtn")).toHaveText("待处理 0");
  expect(errors).toEqual([]);
});

test('archived favorite-only evidence is visible without changing unavailable or promising probes', async ({ page }) => {
  await showVideo(page, { bvid: 'BV1TEST00001', title: '已留档', processed: true, unavailable: false,
    archivedSourceUnavailable: true, favoriteUnavailable: true, backupStatus: 'verified' as const,
    playback: { available: true, partCount: 1 },
    sourceAvailability: { state: 'pending_confirmation' as const, reason: 'favorite_flag' } });
  await expect(page.locator('#videoGrid .video-badge')).toHaveText('已归档 · 收藏夹显示失效');
  await expect(page.locator('.video-source-availability')).toContainText('尚未确认B站源状态');
  await expect(page.locator('.video-source-availability')).not.toContainText('会稍后复核');
  await expect(page.locator('#vdFilterUploadedUnavailableBtn')).toContainText('已上传且失效');
  await expect(page.locator('#videoGrid [data-playback-bvid]')).toBeVisible();
});

test("settings folds preserve unified save and reveal invalid hidden controls", async ({ page }) => {
  await expect(page.locator('#saveConfigBtn')).toBeEnabled();
  expect(await page.getByRole('navigation',{name:'主导航',exact:true}).getByRole('button').allTextContents()).toEqual(['概览','归档库','UP 订阅','任务','账号','设置']);
  await expect(page.locator('.settings-fold')).toHaveCount(6);
  await expect(page.locator('#storageSettings')).not.toHaveAttribute('open');
  let writes = 0;
  let saved: unknown;
  await page.route('**/api/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes += 1;
    saved = route.request().postDataJSON();
    await route.fulfill({ json: { success: true, data: {} } });
  });
  await page.locator('#concurrentDownloads').evaluate((el: HTMLInputElement) => { el.value = '0'; });
  await (await revealControl(page,page.locator('#saveConfigBtn'))).click();
  await expect(page.locator('#queueSettings')).toHaveAttribute('open');
  await expect(page.locator('#concurrentDownloads')).toBeFocused();
  expect(writes).toBe(0);
  await (await revealControl(page,page.locator('#concurrentDownloads'))).fill('2');
  await toggleSetting(page,'queueSettings');
  await (await revealControl(page,page.locator('#saveConfigBtn'))).click();
  await expect.poll(() => writes).toBe(1);
  expect(readField(saved, 'concurrentDownloads')).toBe(2);
  expect(readField(saved, 'alistUrl')).toBe('http://openlist:5244');
  expect(readField(saved, 'bbdownEncodingPriority')).toHaveLength(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
});

test("a late migration response cannot restart polling after close", async ({ page }) => {
  let requests = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/path-migration/state', async route => {
    requests += 1;
    await pending;
    await route.fulfill({json:{success:true,data:{id:'migration',status:'copying' as const,entryCount:2}}}).catch(() => {});
  });
  await toggleSetting(page,'storageSettings');
  await (await revealControl(page,page.locator('#pathMigrationBtn'))).click();
  await expect.poll(() => requests).toBe(1);
  await (await revealControl(page,page.locator('#closePathMigrationBtn'))).click();
  await expect(page.locator('#pathMigrationModal')).not.toHaveClass(/active/);
  release();
  await page.waitForTimeout(1700);
  expect(requests).toBe(1);
});

test('migration preview deduplicates repeated clicks and ignores completion after close', async ({page}) => {
  let reads = 0, writes = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/path-migration/state',route => {
    reads += 1;
    return route.fulfill({json:{success:true,data:null}});
  });
  await page.route('**/api/path-migration/preview',async route => {
    writes += 1;
    await pending;
    await route.fulfill({json:{success:true,data:{}}}).catch(() => {});
  });
  await toggleSetting(page,'storageSettings');
  await (await revealControl(page,page.locator('#pathMigrationBtn'))).click();
  await expect(page.locator('#pathMigrationSummary')).toContainText('还没有路径预览');
  await (await revealControl(page,page.locator('#pathMigrationDestination'))).fill('/new');
  await page.locator('#pathMigrationPreviewBtn').dispatchEvent('click');
  await page.locator('#pathMigrationPreviewBtn').dispatchEvent('click');
  await expect.poll(() => writes).toBe(1);
  await (await revealControl(page,page.locator('#closePathMigrationBtn'))).click();
  release();
  await page.waitForTimeout(1700);
  expect(reads).toBe(1);
  expect(writes).toBe(1);
});

test("migration conflict details are paginated and recover from a failed page", async ({ page }) => {
  let fail = true;
  const offsets: number[] = [];
  await page.route("**/api/path-migration/items?**", async (route) => {
    const offset = Number(new URL(route.request().url()).searchParams.get("offset"));
    offsets.push(offset);
    if (offset === 20 && fail) {
      fail = false;
      await route.fulfill({ status: 503, json: { success: false, message: "暂时无法读取" } });
      return;
    }
    await route.fulfill({ json: { success: true, data: Array.from({ length: offset ? 1 : 21 }, (_, index) => ({
      migrationId: "migration", relativePath: "深层目录/" + "中文".repeat(30) + (offset + index) + ".mp4",
      itemType: "file", expectedSize: 1024, status: "conflict" as const, lastError: "目标大小不一致",
    })) } });
  });
  await page.route('**/api/path-migration/state', route => route.fulfill({json:{success:true,data:{
    id:'migration',status:'ready' as const,conflictCount:21,sourceRoot:'/old',destinationRoot:'/new',
  }}}));
  await toggleSetting(page,'storageSettings');
  await (await revealControl(page,page.locator('#pathMigrationBtn'))).click();
  await (await revealControl(page,page.getByRole("button", { name: "查看冲突与失败项目" }))).click();
  await expect(page.locator("#pathMigrationItems .cleanup-item")).toHaveCount(20);
  expect(offsets).toEqual([0]);
  const bounds = await page.evaluate(() => {
    const body = document.querySelector("#pathMigrationModal .path-migration-body")!.getBoundingClientRect();
    const footer = document.querySelector("#pathMigrationModal .modal-actions")!.getBoundingClientRect();
    return { bodyBottom: body.bottom, footerTop: footer.top };
  });
  expect(bounds.bodyBottom).toBeLessThanOrEqual(bounds.footerTop + 1);
  await (await revealControl(page,page.getByRole("button", { name: "下一页", exact: true }))).click();
  await expect(page.locator("#pathMigrationItems")).toContainText("暂时无法读取");
  await (await revealControl(page,page.locator("#pathMigrationItems").getByRole("button", { name: "重试", exact: true }))).click();
  await expect(page.locator("#pathMigrationItems .cleanup-item")).toHaveCount(1);
  await expect(page.locator("#pathMigrationItems")).toContainText("第 2 页");
  await expect(page.getByRole("button", { name: "下一页", exact: true })).toBeDisabled();
  await (await revealControl(page,page.getByRole("button", { name: "上一页", exact: true }))).click();
  await expect(page.locator("#pathMigrationItems .cleanup-item")).toHaveCount(20);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
});
