import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { ARIA2_DOWNLOAD_ARGS } from "./aria2-options.js";
import { tempDir } from "./paths.js";
import { createBBDownCredentialDirectory } from "./credential-temp.js";
import { buildCookieString, BiliCookie } from "./users.js";
import { AppConfig, DEFAULT_BBDOWN_ENCODING_PRIORITY, type BBDownApiMode, type BBDownEncoding } from "./config.js";
import { createBBDownSelectionTracker, logManager, parseBBDownOutput, type BBDownSelectedVideoSelection } from "./logger.js";
import { normalizeActualCodec, normalizeBilibiliQualityLabel } from "./media-metadata.js";
import { getVideoPageSnapshot, type VideoAccessSnapshot, type VideoPageSnapshotResult } from "./bili.js";
import { cacheLocalCover } from "./cover-cache.js";
import { safeErrorSummary } from "./diagnostics.js";
import { createDownloadProgressSampler, downloadProgressPolicy, readDownloadDirectorySize } from "./download-progress.js";
import { downloadTransport, shutdownDownloadTransport } from './transfer-bandwidth.js';
import type { DownloadTransport } from './managed-aria2.js';
import { createDebugLogPath, writeDebugLogAtomic } from "./debug-log-retention.js";
import {
  buildSelectPageArgument,
  buildDownloadConfigFingerprint,
  assessStrictEncoding,
  assessStrictQuality,
  currentSessionFiles,
  createStrictEncodingValidationError,
  StrictQualityValidationError,
  findLegacyCover,
  markDownloadSessionStatus,
  prepareDownloadSession,
  reuseVerifiedRecoveryOutputs,
  quarantineBrokenAria2Track,
  readDownloadSession,
  recordDownloadSelectedStream,
  refreshDownloadSessionOutputs,
  type Aria2TrackRecoveryIssue,
  type DownloadSessionKind,
  type DownloadSessionManifest,
} from "./download-session.js";

interface DownloadErrorMetadata {
  code?: string;
  permanent?: boolean;
  deferToNextCycle?: boolean;
  downloadFailureCategory?: 'transient' | 'source_unavailable' | 'tool' | 'account';
  availabilityReason?: VideoPageSnapshotResult['availabilityReason'];
  aria2RecoveryIssue?: Aria2TrackRecoveryIssue;
  biliRiskControl?: boolean;
  apiMode?: BBDownApiMode;
  appNoVideoInfo?: boolean;
  filenameTooLong?: boolean;
}

function errorRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
}

function withDownloadErrorMetadata<T extends Error>(error: T, metadata: DownloadErrorMetadata): T & DownloadErrorMetadata {
  return Object.assign(error, metadata);
}

export interface DownloadResult {
  downloadDir: string;
  files: string[];
  recoveredPages: number;
  totalPages: number;
  partial: boolean;
  /** The source was explicitly unavailable; do not create an upload task. */
  sourceUnavailable?: boolean;
  availabilityReason?: VideoPageSnapshotResult["availabilityReason"];
}

export class ChargingRestrictedError extends Error {
  readonly chargingRestricted = true;
  readonly access: VideoAccessSnapshot;
  readonly accountUid: number;

  constructor(bvid: string, accountUid: number, access: VideoAccessSnapshot) {
    super(`Charging-exclusive video requires access: ${bvid}`);
    this.name = "ChargingRestrictedError";
    this.access = access;
    this.accountUid = accountUid;
  }
}

async function listInvalidArtifacts(downloadDir: string) {
  const files = new Set<string>();
  const invalidDir = path.join(downloadDir, "_invalid");
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) files.add(path.relative(downloadDir, fullPath));
    }
  };
  await walk(invalidDir);
  return files;
}

async function cleanupNewInvalidArtifacts(downloadDir: string, baseline: Set<string>) {
  const current = await listInvalidArtifacts(downloadDir);
  let removed = 0;
  for (const relativePath of current) {
    if (baseline.has(relativePath)) continue;
    try {
      await fs.promises.unlink(path.join(downloadDir, relativePath));
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.debug('[BBDown] failed to remove a newly-created partial file', error);
    }
  }
  return removed;
}

const activeDownloadChildren = new Map<ReturnType<typeof spawn>, string>();
const activeDownloadRuns = new Set<{ accountUid: string; cancelled: boolean }>();
let shutdownRequested = false;
const DEBUG_PROBE_TIMEOUT_MS = 45_000;
const DEBUG_PROBE_OUTPUT_LIMIT = 1_000_000;

export async function shutdownActiveDownloads(timeoutMs = 20_000) {
  shutdownRequested = true;
  const children = [...activeDownloadChildren.keys()];
  await Promise.all(children.map((child) => terminateDownloadProcessTree(child, false)));
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while ((activeDownloadChildren.size > 0 || activeDownloadRuns.size > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const forceTargets = children.filter((child) => activeDownloadChildren.has(child));
  await Promise.all(forceTargets.map((child) => terminateDownloadProcessTree(child, true)));
  for (const child of forceTargets) {
    if (activeDownloadChildren.has(child)) {
      console.warn(`[BBDown] Process ${child.pid || "unknown"} remained active after forced shutdown`);
    }
  }
  if (activeDownloadChildren.size > 0 || activeDownloadRuns.size > 0) throw new Error('Download processes or transports did not stop before the shutdown deadline');
  await shutdownDownloadTransport(Math.max(100, deadline - Date.now()));
}

export async function cancelActiveDownloadsForAccount(accountUid: string, timeoutMs = 20_000) {
  const runs = [...activeDownloadRuns].filter(run => run.accountUid === String(accountUid || ''));
  for (const run of runs) run.cancelled = true;
  const children = [...activeDownloadChildren.entries()]
    .filter(([, uid]) => uid === String(accountUid || ""))
    .map(([child]) => child);
  await Promise.all(children.map((child) => terminateDownloadProcessTree(child, false)));
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while ((children.some((child) => activeDownloadChildren.has(child)) || runs.some(run => activeDownloadRuns.has(run))) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await Promise.all(children.filter((child) => activeDownloadChildren.has(child)).map((child) => terminateDownloadProcessTree(child, true)));
  if (runs.some(run => activeDownloadRuns.has(run))) throw new Error('Account download transports did not stop before the deadline');
  return children.length;
}

export interface WindowsTaskkillResult {
  ok: boolean;
  timedOut: boolean;
  code?: number | null;
  error?: string;
}

export interface BBDownProbeTrack {
  bilibiliQuality?: string;
  codec?: string;
  resolution?: string;
  frameRate?: string | number;
  bitrateKbps?: number;
  estimatedBytes?: number;
  sizeSource?: BBDownProbeSizeSource;
}

export type BBDownProbeSizeSource = "api" | "bitrate_estimate" | "head" | "range" | "unknown";

export interface BBDownProbeAudio {
  codec?: string;
  bitrateKbps?: number;
  estimatedBytes?: number;
  sizeSource?: BBDownProbeSizeSource;
}

export interface BBDownProbeTarget {
  quality?: string;
  encoding?: "HEVC" | "AVC" | "AV1";
}

export interface BBDownProbeOptions {
  pagesOnly?: boolean;
  command?: string;
  commandArgsPrefix?: string[];
  timeoutMs?: number;
  target?: BBDownProbeTarget;
  workingRoot?: string;
}

export interface BBDownProbePage {
  version: number;
  bvid: string;
  cid: string;
  pageIndex: number;
  pageTitle: string;
  publishedAt?: number;
  durationSeconds?: number;
  api?: string;
  /** Protocol v2. Missing means a v1 producer; null means the page has no audio track. */
  selectedAudio?: BBDownProbeAudio | null;
  tracks: BBDownProbeTrack[];
}

const MAX_BBDOWN_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;
const supportedProbeVersions = new Set([1, 2]);
const supportedProbeSizeSources = new Set<BBDownProbeSizeSource>(["api", "bitrate_estimate", "head", "range", "unknown"]);

interface BBDownSelectionTarget {
  quality?: string;
  encoding?: BBDownEncoding;
}

export function buildBBDownTrackSelectionArgs(config: AppConfig, target?: BBDownSelectionTarget) {
  const targetConfig: AppConfig = {
    ...config,
    ...(target?.quality ? { bbdownQuality: target.quality } : {}),
    ...(target?.encoding ? { bbdownEncoding: target.encoding } : {}),
  };
  const encodingPriority = buildEncodingPriority(targetConfig);
  const dfnPriority = buildDfnPriority(targetConfig);
  const encodingArgs = encodingPriority ? ["--encoding-priority", encodingPriority] : [];
  const qualityArgs = dfnPriority ? ["--dfn-priority", dfnPriority] : [];

  // Exact-quality work must not lose to the global codec preference. Ordinary
  // downloads intentionally retain BFB's user-configured codec-first policy.
  return target?.quality
    ? [...qualityArgs, ...encodingArgs]
    : [...encodingArgs, ...qualityArgs];
}

export function buildBBDownProbeArgs(
  bvid: string,
  credentialPath: string,
  probeDir: string,
  config: AppConfig,
  target?: BBDownProbeTarget,
) {
  const args = [
    `https://www.bilibili.com/video/${bvid}`,
    "--config-file", credentialPath,
    "--work-dir", probeDir,
    "--only-show-info",
    "--hide-streams",
    "--bfb-probe-json",
  ];
  args.push(...buildBBDownTrackSelectionArgs(config, target));
  if (target?.quality) args.push("--bfb-probe-quality", target.quality);
  if (target?.encoding) args.push("--bfb-probe-encoding", target.encoding);
  if (config.bbdownApiMode === "app") args.push("-app");
  return args;
}

function validProbeNumber(value: unknown, integer = false) {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= Number.MAX_SAFE_INTEGER
    && (!integer || Number.isInteger(value));
}

function validOptionalProbeNumber(value: unknown, integer = false) {
  return value === undefined || value === null || validProbeNumber(value, integer);
}

function validProbeString(value: unknown, maxLength = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function validProbeSizeSource(value: unknown) {
  return value === undefined || supportedProbeSizeSources.has(value as BBDownProbeSizeSource);
}

function validProbeTrack(value: unknown): value is BBDownProbeTrack {
  if (!value || typeof value !== "object") return false;
  const track = value as BBDownProbeTrack;
  return validProbeString(track.bilibiliQuality, 128)
    && validProbeString(track.codec, 64)
    && (track.resolution === undefined || validProbeString(track.resolution, 64))
    && (track.frameRate === undefined
      || validProbeString(track.frameRate, 64)
      || validProbeNumber(track.frameRate))
    && validOptionalProbeNumber(track.bitrateKbps)
    && validOptionalProbeNumber(track.estimatedBytes, true)
    && validProbeSizeSource(track.sizeSource);
}

function validProbeAudio(value: unknown) {
  if (value === undefined || value === null) return true;
  if (typeof value !== "object") return false;
  const audio = value as BBDownProbeAudio;
  return validProbeString(audio.codec, 64)
    && validOptionalProbeNumber(audio.bitrateKbps)
    && validOptionalProbeNumber(audio.estimatedBytes, true)
    && validProbeSizeSource(audio.sizeSource);
}

function validProbePage(value: unknown, expectedBvid?: string): value is BBDownProbePage {
  if (!value || typeof value !== "object") return false;
  const page = value as BBDownProbePage;
  return validProbeNumber(page.version, true)
    && supportedProbeVersions.has(page.version)
    && validProbeString(page.bvid, 32)
    && (!expectedBvid || page.bvid === expectedBvid)
    && validProbeString(page.cid, 64)
    && validProbeNumber(page.pageIndex, true)
    && page.pageIndex > 0
    && validProbeString(page.pageTitle, 1_000)
    && validOptionalProbeNumber(page.publishedAt, true)
    && validOptionalProbeNumber(page.durationSeconds)
    && (page.api === undefined || validProbeString(page.api, 32))
    && validProbeAudio(page.selectedAudio)
    && Array.isArray(page.tracks)
    && page.tracks.length <= 256
    && page.tracks.every(validProbeTrack);
}

export type BBDownProbeParseResult =
  | { kind: "empty" }
  | { kind: "invalid"; reason: "malformed_json" | "invalid_page" | "duplicate_page" | "duplicate_cid"; line: number }
  | { kind: "partial"; pages: BBDownProbePage[]; reason: "malformed_json" | "invalid_page" | "duplicate_page" | "duplicate_cid"; line: number }
  | { kind: "ok"; pages: BBDownProbePage[] };

export function parseBBDownProbeOutput(output: string, expectedBvid?: string): BBDownProbeParseResult {
  const records = output.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("BFB_PROBE_JSON:"));
  if (records.length === 0) return { kind: "empty" };

  const pages: BBDownProbePage[] = [];
  const pageIndexes = new Set<number>();
  const cids = new Set<string>();
  const invalid = (reason: "malformed_json" | "invalid_page" | "duplicate_page" | "duplicate_cid", line: number): BBDownProbeParseResult =>
    pages.length ? { kind: "partial", pages, reason, line } : { kind: "invalid", reason, line };
  for (const [index, line] of records.entries()) {
    let page: unknown;
    try {
      page = JSON.parse(line.slice("BFB_PROBE_JSON:".length));
    } catch {
      return invalid("malformed_json", index + 1);
    }
    if (!validProbePage(page, expectedBvid)) return invalid("invalid_page", index + 1);
    if (pageIndexes.has(page.pageIndex)) return invalid("duplicate_page", index + 1);
    if (cids.has(page.cid)) return invalid("duplicate_cid", index + 1);
    pageIndexes.add(page.pageIndex);
    cids.add(page.cid);
    pages.push(page);
  }
  return { kind: "ok", pages: pages.sort((left, right) => left.pageIndex - right.pageIndex) };
}

export async function probeMediaWithBBDown(
  bvid: string,
  cookie: BiliCookie,
  config: AppConfig,
  options: BBDownProbeOptions = {},
): Promise<{ bvid: string; pages: BBDownProbePage[]; source: "bbdown" }> {
  const command = options.command || process.env.BBDOWN_PATH || "BBDown";
  const workingRoot = path.resolve(options.workingRoot || tempDir);
  await fs.promises.mkdir(workingRoot, { recursive: true });
  const probeDir = await fs.promises.mkdtemp(path.join(workingRoot, `media-probe-${bvid}-`));
  const credential = await createBBDownCredentialConfig(
    buildCookieString(cookie),
    config.bbdownApiMode === "app" ? String(cookie.accessToken || "") : "",
    config.bbdownApiMode === "app" ? String(cookie.appBuvid || "") : "",
  );
  const args = buildBBDownProbeArgs(bvid, credential.configPath, probeDir, config, options.target);
  if (options.pagesOnly) args.push("--bfb-pages-json");
  // A probe must expose all combinations. Applying the configured download
  // preference here would hide alternatives needed by exact retries.
  const spawnArgs = [...(options.commandArgsPrefix || []), ...args];
  const sensitive = credential.sensitiveValues;
  let stdoutOutput = "";
  let stdoutBytes = 0;
  const timeoutMs = Math.max(5_000, Math.min(120_000, Number(options.timeoutMs || 45_000)));
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, spawnArgs, { cwd: probeDir, windowsHide: true, detached: process.platform !== "win32" });
      child.stdout.setEncoding("utf8");
      activeDownloadChildren.set(child, String(cookie.DedeUserID || ""));
      let settled = false;
      let outputLimitExceeded = false;
      let terminationError: Error | undefined;
      let forceTimer: NodeJS.Timeout | null = null;
      const requestTermination = (error: Error, force = false) => {
        if (settled || terminationError) return;
        terminationError = error;
        clearTimeout(timer);
        void terminateDownloadProcessTree(child, force);
        if (!force) {
          forceTimer = setTimeout(() => {
            if (activeDownloadChildren.has(child)) void terminateDownloadProcessTree(child, true);
          }, 5_000);
          forceTimer.unref?.();
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        requestTermination(new Error("媒体探测超时"));
      }, timeoutMs);
      timer.unref?.();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        activeDownloadChildren.delete(child);
        if (error) reject(error); else resolve();
      };
      child.stdout.on("data", (chunk) => {
        if (outputLimitExceeded) return;
        stdoutBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        if (stdoutBytes > MAX_BBDOWN_PROBE_OUTPUT_BYTES && !outputLimitExceeded) {
          outputLimitExceeded = true;
          const error = withDownloadErrorMetadata(new Error("BBDown媒体探测输出异常，已停止读取"), {
            code: "BBDOWN_PROBE_OUTPUT_TOO_LARGE",
          });
          requestTermination(error, true);
          return;
        }
        stdoutOutput += redactSensitiveOutput(String(chunk), sensitive);
      });
      child.stderr.on("data", () => { /* Drain diagnostics; structured output is stdout-only. */ });
      child.once("error", (error) => finish(terminationError || error));
      child.once("close", (code) => {
        if (terminationError) {
          finish(terminationError);
          return;
        }
        if (code === 0) finish();
        else finish(new Error(interactiveFailureSummary(stdoutOutput) || `BBDown 探测失败（退出码 ${code ?? "unknown"}）`));
      });
    });
  } finally {
    await credential.cleanup().catch(error => console.warn(`[Probe] credential cleanup failed: ${safeErrorSummary(error)}`));
    await fs.promises.rm(probeDir, { recursive: true, force: true }).catch(error => console.warn(`[Probe] temporary directory cleanup failed: ${safeErrorSummary(error)}`));
  }
  const parsed = parseBBDownProbeOutput(stdoutOutput, bvid);
  if (parsed.kind !== "ok") {
    throw Object.assign(new Error(parsed.kind === "empty"
      ? "当前 BBDown 不支持结构化媒体探测，请先更新 BBDown"
      : `BBDown返回的媒体探测数据无效（${parsed.reason}，第${parsed.line}条）`), {
      code: parsed.kind === "empty" ? "BBDOWN_PROBE_UNSUPPORTED" : "BBDOWN_PROBE_INVALID",
      parseResult: parsed,
    });
  }
  const pages = parsed.pages;
  if (options.pagesOnly) validateInteractiveInventory(stdoutOutput, pages);
  validateInteractiveProbeCoverage(stdoutOutput, pages);
  return { bvid, pages, source: "bbdown" };
}

export function interactivePageSetHash(pages: BBDownProbePage[]) {
  return createHash("sha256").update(pages.map((page) => page.cid).join(",")).digest("hex");
}

export function validateInteractiveProbeCoverage(output: string, pages: BBDownProbePage[]) {
  const expected = output.split(/\r?\n/).filter((line) => line.startsWith("BFB_INTERACTIVE_EXPECTED:"));
  if (expected.length > 0) {
    if (expected.length !== 1) throw new Error("互动剧情探测返回多份片段清单，无法确认完整性");
    validateInteractiveInventory(expected[0].replace("BFB_INTERACTIVE_EXPECTED:", "BFB_PAGES_COMPLETE:"), pages);
  }
}

export function validateInteractiveInventory(output: string, pages: BBDownProbePage[]) {
  const markers = output.split(/\r?\n/).filter((line) => line.startsWith("BFB_PAGES_COMPLETE:"));
  if (pages.length === 0 || pages.length > 500 || markers.length !== 1
    || markers[0].slice("BFB_PAGES_COMPLETE:".length).trim() !== interactivePageSetHash(pages)
    || pages.some((page, index) => page.pageIndex !== index + 1
      || !/^[1-9]\d*$/.test(page.cid) || !Number.isSafeInteger(Number(page.cid)))) {
    const error = withDownloadErrorMetadata(new Error("互动视频片段清单不完整或工具不支持，已停止下载；请更新 BBDown 后重试"), {
      code: "BBDOWN_INTERACTIVE_INCOMPLETE",
      downloadFailureCategory: "tool",
    });
    throw error;
  }
}

function interactiveFailureSummary(output: string) {
  const code = output.split(/\r?\n/).map(parseBBDownSignal).find((signal) => signal?.startsWith("INTERACTIVE_"));
  if (!code) return undefined;
  const descriptions: Record<string, string> = {
    INTERACTIVE_CHANGED: "互动视频片段清单发生变化，请重新探测后重试",
    INTERACTIVE_AUTH: "互动剧情接口需要有效账号权限，请检查登录状态",
    INTERACTIVE_RATE_LIMIT: "互动剧情接口暂时限制访问，请稍后重试",
    INTERACTIVE_TIMEOUT: "互动剧情解析超时，尚未取得完整片段清单",
    INTERACTIVE_LIMIT: "互动剧情超过安全遍历上限，尚未取得完整片段清单",
    INTERACTIVE_HTTP_ERROR: "互动剧情接口请求失败，不能据此判断视频失效",
    INTERACTIVE_INCOMPLETE: "互动剧情返回不完整，尚未取得完整片段清单",
  };
  return descriptions[code] || "互动剧情解析失败，尚未取得完整片段清单";
}

export function parseBBDownSignal(line: string): string | undefined {
  const body = line.trim().replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] - /, "");
  if (/^BFB_SIGNAL:APP_NO_VIDEO_INFO: [^\r\n]+$/.test(body)) return "APP_NO_VIDEO_INFO";
  return /^BFB_SIGNAL:([A-Z_]+(?::(?:WEB|APP))?)$/.exec(body)?.[1];
}

export interface TaskkillProcess {
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null) => void): unknown;
}
export type TaskkillSpawn = (command: string, args: string[], options: {windowsHide: boolean}) => TaskkillProcess;

export async function runWindowsTaskkill(
  pid: number,
  force: boolean,
  options: { timeoutMs?: number; spawnImpl?: TaskkillSpawn } = {}
): Promise<WindowsTaskkillResult> {
  const args = ["/PID", String(pid), "/T"];
  if (force) args.push("/F");
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 3_000);
  return new Promise((resolve) => {
    let killer: TaskkillProcess;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (result: WindowsTaskkillResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      killer = spawnImpl("taskkill", args, { windowsHide: true });
    } catch (error) {
      finish({ ok: false, timedOut: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    timer = setTimeout(() => {
      try { killer.kill("SIGKILL"); } catch (error) { console.debug('[BBDown] taskkill helper already exited during timeout cleanup', error); }
      finish({ ok: false, timedOut: true });
    }, timeoutMs);
    killer.once("error", (error) => finish({ ok: false, timedOut: false, error: error.message }));
    killer.once("close", (code) => finish({ ok: code === 0, timedOut: false, code }));
  });
}

async function terminateDownloadProcessTree(child: ReturnType<typeof spawn>, force: boolean) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return;
    } catch {
      try { child.kill(force ? "SIGKILL" : "SIGTERM"); } catch (error) { console.debug('[BBDown] child already exited after group termination failed', error); }
      return;
    }
  }
  const result = await runWindowsTaskkill(child.pid, force);
  if (result.ok) return;
  try { child.kill(force ? "SIGKILL" : "SIGTERM"); } catch (error) { console.debug('[BBDown] child already exited after taskkill fallback', error); }
  const reason = result.timedOut ? "timed out" : result.error ? "failed to start" : `exited with code ${result.code ?? "unknown"}`;
  console.warn(`[BBDown] taskkill ${reason} for process ${child.pid}; used direct-process fallback`);
}

export async function downloadWithBBDown(
  bvid: string,
  cookie: BiliCookie,
  config: AppConfig,
  options: {
    downloadDir?: string;
    recoverySourceDir?: string;
    kind?: DownloadSessionKind;
    onPrepared?: (downloadDir: string, manifest: DownloadSessionManifest) => void;
    pageSnapshot?: VideoPageSnapshotResult;
    command?: string;
    commandArgsPrefix?: string[];
    acquireTransport?: () => Promise<DownloadTransport>;
    qualityUpgrade?: DownloadSessionManifest["qualityUpgrade"];
    apiModeOverride?: BBDownApiMode;
    onApiReady?: (mode: BBDownApiMode) => void;
    accessRecheck?: (cookie: BiliCookie, bvid: string) => Promise<VideoPageSnapshotResult>;
    /** Only strict retries set this. The normal BBDown preference remains best-effort. */
    expectedEncoding?: BBDownEncoding;
    /** Only exact-quality retries set this. Normal quality preferences remain best-effort. */
    expectedQuality?: string;
  } = {}
): Promise<DownloadResult> {
  if (shutdownRequested) throw new Error("Application is shutting down");
  const downloadDir = options.downloadDir || path.join(tempDir, bvid);
  const snapshot = options.pageSnapshot || await getVideoPageSnapshot(cookie, bvid);
  const snapshotAvailability = snapshot.availability
    || (snapshot.available ? "available" : "unavailable");
  if (snapshot.access?.classification === "charging_restricted") {
    throw new ChargingRestrictedError(bvid, Number(cookie.DedeUserID || 0), snapshot.access);
  }
  const effectiveApiMode: BBDownApiMode = options.apiModeOverride || config.bbdownApiMode || "web";
  const sessionConfig: AppConfig = { ...config, bbdownApiMode: effectiveApiMode };
  const previousSession = readDownloadSession(downloadDir);
  const sourceSession = options.recoverySourceDir ? readDownloadSession(options.recoverySourceDir) : { kind: 'missing' as const };
  const sourcePages = sourceSession.kind === 'valid' && sourceSession.manifest.bvid === bvid
    && sourceSession.manifest.configFingerprint === buildDownloadConfigFingerprint(sessionConfig, Number(cookie.DedeUserID || 0))
    ? sourceSession.manifest.pages : [];
  let effectivePages = snapshot.pages.length > 0
    ? snapshot.pages
    : previousSession.kind === "valid" ? previousSession.manifest.pages : sourcePages;
  let interactiveDigest: string | undefined;
  if (snapshot.interactive && snapshotAvailability === "available") {
    const inventory = await probeMediaWithBBDown(bvid, cookie, config, {
      pagesOnly: true,
      command: options.command,
      commandArgsPrefix: options.commandArgsPrefix,
      workingRoot: path.dirname(downloadDir),
      timeoutMs: 110_000,
    });
    interactiveDigest = interactivePageSetHash(inventory.pages);
    effectivePages = inventory.pages.map((page) => ({
      index: page.pageIndex, cid: Number(page.cid), title: page.pageTitle,
      duration: page.durationSeconds || 0,
      publishedAt: page.publishedAt ? page.publishedAt * 1000 : snapshot.publishedAt,
    }));
  }
  if (effectivePages.length === 0 && snapshotAvailability === "unknown") {
    const metadataError = withDownloadErrorMetadata(new Error("Unable to resolve the current video page list; retrying later"), {
      deferToNextCycle: true,
      downloadFailureCategory: "transient",
    });
    throw metadataError;
  }
  if (effectivePages.length === 0 && snapshotAvailability === "unavailable") {
    throw createSourceUnavailableError(snapshot.availabilityReason);
  }
  await fs.promises.mkdir(downloadDir, { recursive: true });
  if (options.recoverySourceDir && options.recoverySourceDir !== downloadDir) {
    await reuseVerifiedRecoveryOutputs(options.recoverySourceDir, downloadDir, bvid, effectivePages,
      buildDownloadConfigFingerprint(sessionConfig, Number(cookie.DedeUserID || 0)));
  }
  const prepared = await prepareDownloadSession({
    downloadDir,
    bvid,
    accountUid: Number(cookie.DedeUserID || 0),
    config: sessionConfig,
    kind: options.kind || "backup",
    pages: effectivePages,
    publishedAt: snapshot.publishedAt,
    unavailable: snapshotAvailability === "unavailable",
    qualityUpgrade: options.qualityUpgrade,
    deferCompleteStatus: Boolean(options.expectedEncoding || options.expectedQuality),
  });
  options.onPrepared?.(downloadDir, prepared.manifest);
  const legacyCover = findLegacyCover(downloadDir);
  if (legacyCover) {
    void cacheLocalCover(bvid, legacyCover).catch((error) => {
      console.warn(`[CoverCache] Failed to import legacy cover ${bvid}: ${safeErrorSummary(error)}`);
    });
  }

  if (snapshotAvailability === "unavailable" && prepared.manifest.outputs.length > 0) {
    if (prepared.manifest.status !== "complete") {
      markDownloadSessionStatus(downloadDir, "partial", "Video is unavailable; preserving verified local pages.");
    }
    return {
      downloadDir,
      files: currentSessionFiles(downloadDir),
      recoveredPages: prepared.recoveredPages,
      totalPages: prepared.manifest.pages.length,
      partial: true,
      sourceUnavailable: true,
      availabilityReason: snapshot.availabilityReason,
    };
  }
  if (prepared.missingPages.length === 0 && prepared.manifest.outputs.length > 0) {
    if (options.expectedEncoding) {
      const assessment = assessStrictEncoding(downloadDir, options.expectedEncoding);
      if (assessment.status !== "matched") {
        const error = createStrictEncodingValidationError(assessment);
        markDownloadSessionStatus(downloadDir, "failed", error.message);
        throw error;
      }
    }
    if (options.expectedQuality) {
      const assessment = assessStrictQuality(downloadDir, options.expectedQuality);
      if (assessment.status !== "matched") {
        const error = new StrictQualityValidationError(assessment);
        markDownloadSessionStatus(downloadDir, "failed", error.message);
        throw error;
      }
    }
    if (options.expectedEncoding || options.expectedQuality) markDownloadSessionStatus(downloadDir, "complete");
    return {
      downloadDir,
      files: currentSessionFiles(downloadDir),
      recoveredPages: prepared.recoveredPages,
      totalPages: prepared.manifest.pages.length,
      partial: prepared.manifest.status === "partial",
    };
  }
  if (options.expectedEncoding && prepared.manifest.outputs.length > 0 && snapshotAvailability === "unavailable") {
    const assessment = assessStrictEncoding(downloadDir, options.expectedEncoding);
    const error = createStrictEncodingValidationError(assessment);
    markDownloadSessionStatus(downloadDir, "failed", error.message);
    throw error;
  }
  if (options.expectedQuality && prepared.manifest.outputs.length > 0 && snapshotAvailability === "unavailable") {
    const assessment = assessStrictQuality(downloadDir, options.expectedQuality);
    const error = new StrictQualityValidationError(assessment);
    markDownloadSessionStatus(downloadDir, "failed", error.message);
    throw error;
  }
  if (snapshotAvailability === "unavailable") throw createSourceUnavailableError(snapshot.availabilityReason);

  const url = `https://www.bilibili.com/video/${bvid}`;
  const cookieString = buildCookieString(cookie);
  const filePattern = config.filenameTemplate || "<videoTitle>-<bvid>";
  const needsAppToken = effectiveApiMode === "app";
  const appAccessToken = needsAppToken ? String(cookie.accessToken || "") : "";
  const appBuvid = needsAppToken ? String(cookie.appBuvid || "") : "";
  if (needsAppToken && !appAccessToken) {
    const error = withDownloadErrorMetadata(new Error("APP 接口需要 access token。请重新扫码登录后再启用该模式。"), {
      permanent: true,
      code: "BBDOWN_APP_TOKEN_MISSING",
      downloadFailureCategory: "account",
    });
    throw error;
  }

  const credentialConfig = await createBBDownCredentialConfig(cookieString, appAccessToken, appBuvid);
  try {
    const args = [
      url,
      "--config-file",
      credentialConfig.configPath,
      "--work-dir",
      downloadDir,
      "-F",
      filePattern,
      "-M",
      `${filePattern}_P<pageNumberWithZero>`,
      "--use-aria2c",
      "--aria2c-args",
      ARIA2_DOWNLOAD_ARGS.join(' '),
    ];

    const selectedPages = buildSelectPageArgument(prepared.missingPages);
    if (interactiveDigest) args.push("--bfb-page-set-sha256", interactiveDigest);
    if (selectedPages) args.push("--select-page", selectedPages);

    args.push(...buildBBDownTrackSelectionArgs(config, {
      quality: options.expectedQuality,
      encoding: options.expectedEncoding,
    }));
    if (config.perVideoDelaySeconds > 0) {
      args.push("--delay-per-page", String(config.perVideoDelaySeconds));
    }
    if (needsAppToken) {
      args.push("-app");
    }

    const command = options.command || process.env.BBDOWN_PATH || "BBDown";
    const commandArgsPrefix = options.commandArgsPrefix || [];
    let appFallbackActive = false;
    const selectedPageFallback = (commandArgs: string[]) => {
      const optionIndex = commandArgs.lastIndexOf("--select-page");
      const selected = optionIndex >= 0 ? String(commandArgs[optionIndex + 1] || "") : "";
      if (/^\d+$/.test(selected)) return Number(selected);
      return prepared.manifest.pages.length === 1 ? prepared.manifest.pages[0].index : undefined;
    };
    const persistSelectedStream = (stream: BBDownSelectedVideoSelection) => {
      try {
        recordDownloadSelectedStream(downloadDir, stream);
      } catch (error) {
        console.warn(`[BBDown] Failed to persist selected stream ${bvid}: ${safeErrorSummary(error)}`);
      }
    };
    const runBBDown = async (commandArgs: string[]) => {
      const runMode: BBDownApiMode = appFallbackActive ? "web" : effectiveApiMode;
      const runArgs = runMode === "web" && effectiveApiMode === "app"
        ? commandArgs.filter((arg) => arg !== "-app")
        : commandArgs;
      try {
        await runCommand(
          command,
          [...commandArgsPrefix, ...runArgs],
          downloadDir,
          bvid,
          credentialConfig.sensitiveValues,
          {
            effectiveApiMode: runMode,
            acquireTransport: options.acquireTransport ?? (!options.command ? () => downloadTransport.acquire() : undefined),
            onApiReady: options.onApiReady,
            accountUid: String(cookie.DedeUserID || ""),
            defaultPageIndex: selectedPageFallback(runArgs),
            onSelectedStream: persistSelectedStream,
            strictEncoding: options.expectedEncoding,
            strictQuality: options.expectedQuality,
          }
        );
      } catch (error) {
        const details = errorRecord(error);
        if (runMode !== "app" || !details.appNoVideoInfo) throw error;
        appFallbackActive = true;
        logManager.push({
          timestamp: new Date().toISOString(),
          type: "download",
          level: "warn",
          summary: `APP 接口未返回播放信息，当前视频改用网页接口 ${bvid}`,
          raw: `APP play response had no video info; retrying ${bvid} once with Web API`,
          bvid,
          simpleVisible: true,
          debugVisible: true,
        });
        await runCommand(
          command,
          [...commandArgsPrefix, ...commandArgs.filter((arg) => arg !== "-app")],
          downloadDir,
          bvid,
          credentialConfig.sensitiveValues,
          {
            effectiveApiMode: "web",
            acquireTransport: options.acquireTransport ?? (!options.command ? () => downloadTransport.acquire() : undefined),
            onApiReady: options.onApiReady,
            accountUid: String(cookie.DedeUserID || ""),
            defaultPageIndex: selectedPageFallback(commandArgs),
            onSelectedStream: persistSelectedStream,
            strictEncoding: options.expectedEncoding,
            strictQuality: options.expectedQuality,
          }
        );
      }
    };

    let retriedWithTruncate = false;
    const invalidArtifactsBeforeRun = await listInvalidArtifacts(downloadDir);
    markDownloadSessionStatus(downloadDir, "downloading");
    try {
      await runBBDown(args);
    } catch (error) {
      if (!Boolean(errorRecord(error).filenameTooLong)) {
        await preserveInterruptedDownload(downloadDir, error);
        throw error;
      }

      retriedWithTruncate = true;
      const safeTitle = await fetchSafeVideoTitle(bvid, cookieString);
      const fallbackBase = buildFallbackFilePattern(safeTitle, bvid);
      const retryArgs = replaceFilePatternArgs(args, fallbackBase);
      const afterFailure = await refreshDownloadSessionOutputs(downloadDir);
      const retryPages = buildSelectPageArgument(afterFailure.missingPages);
      replaceOptionValue(retryArgs, "--select-page", retryPages);

      logManager.push({
        timestamp: new Date().toISOString(),
        type: "download",
        level: "warn",
        summary: `文件名过长，自动截断后重试 ${bvid}`,
        raw: `File name too long; retry with truncated title: ${fallbackBase}`,
        bvid,
        simpleVisible: true,
        debugVisible: true,
      });

      try {
        await runBBDown(retryArgs);
      } catch (retryError) {
        await preserveInterruptedDownload(downloadDir, retryError);
        throw retryError;
      }
    }

    const refreshed = await refreshDownloadSessionOutputs(downloadDir, {
      deferCompleteStatus: Boolean(options.expectedEncoding || options.expectedQuality),
    });
    if (refreshed.missingPages.length > 0) {
      const latestSnapshot = await (options.accessRecheck || getVideoPageSnapshot)(cookie, bvid).catch(error => {
        console.warn(`[Download] access recheck failed for ${bvid}: ${safeErrorSummary(error)}`);
        return undefined; // Unknown access keeps the incomplete download failed below.
      });
      if (latestSnapshot?.access?.classification === "charging_restricted") {
        await cleanupNewInvalidArtifacts(downloadDir, invalidArtifactsBeforeRun);
        throw new ChargingRestrictedError(bvid, Number(cookie.DedeUserID || 0), latestSnapshot.access);
      }
      const latestAvailability = latestSnapshot?.availability
        || (latestSnapshot?.available === true ? "available" : latestSnapshot ? "unavailable" : "unknown");
      if (latestAvailability === "unavailable") {
        await cleanupNewInvalidArtifacts(downloadDir, invalidArtifactsBeforeRun);
        if (refreshed.manifest.outputs.length > 0) {
          markDownloadSessionStatus(downloadDir, "partial", "Video became unavailable; preserving verified local pages.");
          return {
            downloadDir,
            files: currentSessionFiles(downloadDir),
            recoveredPages: refreshed.manifest.outputs.length,
            totalPages: refreshed.manifest.pages.length,
            partial: true,
            sourceUnavailable: true,
            availabilityReason: latestSnapshot?.availabilityReason,
          };
        }
        throw createSourceUnavailableError(latestSnapshot?.availabilityReason);
      }
      const err = new Error(`BBDown did not complete all pages; remaining ${refreshed.missingPages.length}`);
      withDownloadErrorMetadata(err, {
        deferToNextCycle: true,
        downloadFailureCategory: "transient",
      });
      markDownloadSessionStatus(downloadDir, "failed", err.message);
      throw err;
    }
    if (options.expectedEncoding) {
      const assessment = assessStrictEncoding(downloadDir, options.expectedEncoding, refreshed.manifest.outputs.map((file) => file.relativePath));
      if (assessment.status !== "matched") {
        const error = createStrictEncodingValidationError(assessment);
        markDownloadSessionStatus(downloadDir, "failed", error.message);
        throw error;
      }
    }
    if (options.expectedQuality) {
      const assessment = assessStrictQuality(downloadDir, options.expectedQuality, refreshed.manifest.outputs.map((file) => file.relativePath));
      if (assessment.status !== "matched") {
        const error = new StrictQualityValidationError(assessment);
        markDownloadSessionStatus(downloadDir, "failed", error.message);
        throw error;
      }
    }
    const mediaFiles = refreshed.manifest.outputs;
    logManager.push({
      timestamp: new Date().toISOString(),
      type: "download",
      level: "info",
      summary: `下载完成 ${bvid}${retriedWithTruncate ? "（已自动截断标题）" : ""}`,
      raw: `BBDown produced and verified ${mediaFiles.length} media file(s)`,
      bvid,
      simpleVisible: true,
    });

    markDownloadSessionStatus(downloadDir, "complete");
    return {
      downloadDir,
      files: mediaFiles.map((file) => file.relativePath),
      recoveredPages: prepared.recoveredPages,
      totalPages: refreshed.manifest.pages.length,
      partial: false,
    };
  } finally {
    await credentialConfig.cleanup();
  }
}

function createSourceUnavailableError(reason?: VideoPageSnapshotResult["availabilityReason"]) {
  return withDownloadErrorMetadata(new Error("Video is unavailable and no verified local pages can be recovered"), {
    permanent: true,
    code: "BILI_VIDEO_UNAVAILABLE",
    downloadFailureCategory: "source_unavailable",
    availabilityReason: reason || "api_not_found",
  });
}

async function preserveInterruptedDownload(downloadDir: string, error: unknown) {
  const refreshed = await refreshDownloadSessionOutputs(downloadDir);
  const details = errorRecord(error);
  const issue = details.aria2RecoveryIssue as Aria2TrackRecoveryIssue | undefined;
  if (issue && refreshed?.missingPages.some((page) => page.index === issue.pageIndex)) {
    const moved = await quarantineBrokenAria2Track(downloadDir, issue);
    if (moved > 0) {
      logManager.push({
        timestamp: new Date().toISOString(),
        type: "download",
        level: "warn",
        summary: `续传数据不兼容，已重置 P${issue.pageIndex}${issue.track === "video" ? "视频" : "音频"}轨道`,
        raw: `Quarantined ${moved} incompatible aria2 artifact(s); reason=${issue.reason}`,
        simpleVisible: true,
        debugVisible: true,
      });
    }
  }
  markDownloadSessionStatus(downloadDir, "failed", sanitizeDownloadDiagnosticText(String(details.message || error)).slice(0, 1000));
}

export function normalizeEncodingPriority(value: string) {
  const map: Record<string, string> = {
    HEVC: "hevc",
    AVC: "avc",
    AV1: "av1",
  };
  return map[value] || value.toLowerCase();
}

export function normalizeQualityPriority(value: string) {
  const map: Record<string, string> = {
    "8K": "8K \u8d85\u9ad8\u6e05",
    "\u675c\u6bd4\u89c6\u754c": "\u675c\u6bd4\u89c6\u754c",
    "HDR": "HDR \u771f\u5f69",
    "4K": "4K \u8d85\u6e05",
    "1080P60": "1080P \u9ad8\u5e27\u7387",
    "1080P+": "1080P \u9ad8\u7801\u7387",
    "1080P": "1080P \u9ad8\u6e05",
    "720P60": "720P \u9ad8\u5e27\u7387",
    "720P": "720P \u9ad8\u6e05",
    "480P": "480P \u6e05\u6670",
    "360P": "360P \u6d41\u7545",
  };
  return map[value] || value;
}

export function buildEncodingPriority(config: AppConfig) {
  const priorities: string[] = [];
  if (config.bbdownDolby) {
    priorities.push("eac3");
  }
  if (config.bbdownHiRes) {
    priorities.push("flac");
  }
  const videoPriority = config.bbdownEncoding
    ? [config.bbdownEncoding]
    : (Array.isArray(config.bbdownEncodingPriority) && config.bbdownEncodingPriority.length > 0
      ? config.bbdownEncodingPriority
      : DEFAULT_BBDOWN_ENCODING_PRIORITY);
  for (const encoding of videoPriority) priorities.push(normalizeEncodingPriority(String(encoding)));
  return [...new Set(priorities)].join(",");
}

export function buildDfnPriority(config: AppConfig) {
  const priorities: string[] = [];
  if (config.bbdownQuality) {
    priorities.push(normalizeQualityPriority(config.bbdownQuality));
  }
  if (priorities.length === 0) {
    return "";
  }
  const deduped = [...new Set(priorities)];
  return deduped.join(",");
}

function replaceOptionValue(args: string[], option: string, value: string) {
  const index = args.findIndex((item) => item === option);
  if (!value) {
    if (index >= 0) args.splice(index, 2);
    return;
  }
  if (index >= 0 && index + 1 < args.length) {
    args[index + 1] = value;
  } else {
    args.push(option, value);
  }
}

async function createBBDownCredentialConfig(cookieString: string, appAccessToken: string, appBuvid: string) {
  const configDir = await createBBDownCredentialDirectory();
  const configPath = path.join(configDir, "BBDown.config");
  const lines: string[] = [];
  if (cookieString) {
    lines.push(`--cookie ${sanitizeCredentialLine(cookieString)}`);
  }
  if (appAccessToken) {
    lines.push(`--access-token ${sanitizeCredentialLine(appAccessToken)}`);
  }
  if (appBuvid) {
    lines.push(`--app-buvid ${sanitizeCredentialLine(appBuvid)}`);
  }
  await fs.promises.writeFile(configPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.promises.chmod(configPath, 0o600);
  return {
    configPath,
    sensitiveValues: [cookieString, appAccessToken, appBuvid].filter((value) => value.length > 0),
    cleanup: () => fs.promises.rm(configDir, { recursive: true, force: true }),
  };
}

function sanitizeCredentialLine(value: string) {
  return value.replace(/[\r\n\0]/g, " ");
}

export function sanitizeDownloadDiagnosticText(value: string, sensitiveValues: string[] = []) {
  let output = value;
  for (const sensitiveValue of sensitiveValues) {
    output = output.split(sensitiveValue).join("[REDACTED]");
    const sanitized = sanitizeCredentialLine(sensitiveValue);
    if (sanitized !== sensitiveValue) {
      output = output.split(sanitized).join("[REDACTED]");
    }
  }
  output = output.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      parsed.username = "";
      parsed.password = "";
      if (parsed.search) parsed.search = "?REDACTED";
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return "[REDACTED_URL]";
    }
  });
  return output
    .replace(/((?:authorization|cookie|token|sessionkey|sessdata|password|secret|sign|access_key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/[\0]/g, "");
}

function redactSensitiveOutput(value: string, sensitiveValues: string[]) {
  return sanitizeDownloadDiagnosticText(value, sensitiveValues);
}

function aria2FailureReason(text: string): Aria2TrackRecoveryIssue["reason"] | null {
  if (/(?:^\s*|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|response(?:\s*code)?|code)\s*[:=]?\s*)416\b|range\s+not\s+satisfiable|cannot\s+resume|resume\s+(?:is\s+)?not\s+supported/im.test(text)) {
    return "range";
  } else if (/length\s+(?:changed|mismatch|different)|size\s+mismatch|remote\s+file\s+size\s+changed/i.test(text)) {
    return "length";
  } else if (/(?:control|\.aria2)\s+file.*(?:corrupt|invalid|damaged)|(?:corrupt|invalid|damaged).*(?:control|\.aria2)\s+file/i.test(text)) {
    return "control";
  }
  return null;
}

export function detectAria2TrackRecoveryIssue(output: string): Aria2TrackRecoveryIssue | null {
  const text = String(output || "");
  const reason = aria2FailureReason(text);
  if (!reason) return null;
  let pageIndex = 0;
  let track: Aria2TrackRecoveryIssue["track"] | undefined;
  for (const match of text.matchAll(/(?:开始下载|download(?:ing)?)\s*P(\d+)\s*(视频|音频|video|audio)/gi)) {
    pageIndex = Number(match[1]);
    track = /音频|audio/i.test(match[2]) ? "audio" : "video";
  }
  return pageIndex > 0 && track ? { pageIndex, track, reason } : null;
}

function attachAria2RecoveryIssue(error: Error, issue: Aria2TrackRecoveryIssue | null) {
  if (issue) withDownloadErrorMetadata(error, { aria2RecoveryIssue: issue });
  return error;
}

function isFilenameTooLongError(message: string) {
  const text = String(message || "");
  return /File name too long|filename too long|ENAMETOOLONG/i.test(text);
}

function sanitizeTitleForPattern(value: string) {
  return value
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "");
}

function truncateUtf8ByBytes(value: string, maxBytes: number) {
  if (!value) return "";
  const normalized = value.normalize("NFC");
  let bytes = 0;
  let out = "";
  for (const ch of normalized) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

function buildFallbackFilePattern(safeTitle: string, bvid: string) {
  const title = safeTitle || bvid;
  const truncated = truncateUtf8ByBytes(title, 72) || bvid;
  return sanitizeTitleForPattern(`${truncated}-${bvid}`);
}

function replaceFilePatternArgs(args: string[], fallbackBase: string) {
  const next = [...args];
  const fIndex = next.findIndex((item) => item === "-F");
  if (fIndex >= 0 && fIndex + 1 < next.length) {
    next[fIndex + 1] = fallbackBase;
  } else {
    next.push("-F", fallbackBase);
  }
  const mIndex = next.findIndex((item) => item === "-M");
  if (mIndex >= 0 && mIndex + 1 < next.length) {
    next[mIndex + 1] = `${fallbackBase}_P<pageNumberWithZero>`;
  } else {
    next.push("-M", `${fallbackBase}_P<pageNumberWithZero>`);
  }
  return next;
}

async function fetchSafeVideoTitle(bvid: string, cookieString: string) {
  try {
    const response = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: {
        Cookie: cookieString,
        Referer: "https://www.bilibili.com/",
        "User-Agent": "Mozilla/5.0",
      },
    });
    if (!response.ok) return bvid;
    const data = errorRecord(await response.json());
    const title = errorRecord(data.data).title;
    return sanitizeTitleForPattern(typeof title === "string" ? title : bvid);
  } catch {
    return bvid;
  }
}

export function classifyBBDownFailure(output: string): {
  line: string;
  category: "source_unavailable" | "transient" | "tool";
  deferToNextCycle: boolean;
} | null {
  const interactive = interactiveFailureSummary(output);
  if (interactive) return { line: interactive, category: "tool", deferToNextCycle: false };
  for (const line of output.split(/\r?\n/).map((item) => item.trim())) {
    if (!line) continue;
    if (line.includes("解析此分P失败")) {
      return { line, category: "transient", deferToNextCycle: true };
    }
    if (line.includes("Arg_KeyNotFound") || line.includes("未找到此 EP/SS")) {
      return { line, category: "tool", deferToNextCycle: false };
    }
    if (line.includes("视频不存在") ||
      line.includes("稿件不可见") ||
      line.includes("已失效") ||
      line.includes("资源不可用")
    ) {
      return { line, category: "source_unavailable", deferToNextCycle: false };
    }
  }
  return null;
}

const OUTPUT_LIMIT = 64 * 1024;
type OutputChannel = "stdout" | "stderr";

/** Classify complete lines before trimming diagnostic history. */
export function createDownloadDiagnostics() {
  const tails = { stdout: "", stderr: "" };
  let firstStderr = "";
  const failures: Partial<Record<OutputChannel, ReturnType<typeof classifyBBDownFailure>>> = {};
  const interactive: Partial<Record<OutputChannel, string>> = {};
  let filenameError: string | undefined;
  let track: Pick<Aria2TrackRecoveryIssue, "pageIndex" | "track"> | undefined;
  let issue: Aria2TrackRecoveryIssue | null = null;
  let pendingReason: Aria2TrackRecoveryIssue["reason"] | null = null;
  function record(channel: OutputChannel, line: string) {
    if (!line) return;
    if (channel === "stderr" && !firstStderr) firstStderr = line.slice(0, 1000);
    tails[channel] += line + "\n";
    if (tails[channel].length > OUTPUT_LIMIT) tails[channel] = tails[channel].slice(-OUTPUT_LIMIT / 2);
    if (!filenameError && isFilenameTooLongError(line)) filenameError = line.slice(0, 1000);
    if (line.includes("BFB_SIGNAL:INTERACTIVE_")) interactive[channel] ??= interactiveFailureSummary(line);
    if (!failures[channel]) {
      const failure = classifyBBDownFailure(line);
      if (failure) failures[channel] = { ...failure, line: failure.line.slice(0, 4000) };
    }
    if (!issue) {
      const match = /(?:开始下载|download(?:ing)?)\s*P(\d+)\s*(视频|音频|video|audio)/i.exec(line);
      if (match && Number(match[1]) > 0) track = { pageIndex: Number(match[1]), track: /音频|audio/i.test(match[2]) ? "audio" : "video" };
      pendingReason ??= aria2FailureReason(line);
      if (track && pendingReason) issue = { ...track, reason: pendingReason };
    }
  }
  return {
    record, tail: (channel: OutputChannel) => tails[channel],
    detail() {
      const tail = (tails.stderr || tails.stdout).slice(-4000);
      return firstStderr && !tail.includes(firstStderr) ? firstStderr + "\n" + tail.slice(-2999) : tail;
    },
    filenameError: () => filenameError, issue: () => issue,
    failure(): ReturnType<typeof classifyBBDownFailure> {
      const line = interactive.stdout || interactive.stderr;
      return line ? { line, category: "tool", deferToNextCycle: false } : failures.stdout || failures.stderr || null;
    },
  };
}

async function runDebugProbe(
  command: string,
  bvid: string,
  baseArgs: string[],
  cwd: string,
  sensitiveValues: string[],
  accountUid: string,
  timeoutMs = DEBUG_PROBE_TIMEOUT_MS,
) {
  const debugLogPath = createDebugLogPath(bvid);
  const args = [...baseArgs, "--debug", "--only-show-info"];
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    activeDownloadChildren.set(child, String(accountUid || ""));
    let out = "";
    let settled = false;
    let truncated = false;
    let timer: NodeJS.Timeout | null = null;
    const append = (chunk: unknown) => {
      if (out.length >= DEBUG_PROBE_OUTPUT_LIMIT) {
        truncated = true;
        return;
      }
      const text = String(chunk);
      const remaining = DEBUG_PROBE_OUTPUT_LIMIT - out.length;
      out += text.slice(0, remaining);
      if (text.length > remaining) truncated = true;
    };
    child.stdout.on("data", (chunk) => {
      append(chunk);
    });
    child.stderr.on("data", (chunk) => {
      append(chunk);
    });
    const persist = async (content: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeDownloadChildren.delete(child);
      try {
        const suffix = truncated ? "\n[debug probe output truncated]" : "";
        await writeDebugLogAtomic(debugLogPath, redactSensitiveOutput(`${content}${suffix}`, sensitiveValues));
        resolve(debugLogPath);
      } catch (error) {
        reject(error);
      }
    };
    child.on("close", () => { void persist(out); });
    child.on("error", (error) => {
      append(`\n[debug probe error] ${safeErrorSummary(error)}`);
      void persist(out);
    });
    timer = setTimeout(() => {
      void (async () => {
        await terminateDownloadProcessTree(child, false);
        if (activeDownloadChildren.has(child)) await terminateDownloadProcessTree(child, true);
        append("\n[debug probe timeout]");
        await persist(out);
      })();
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  bvid: string,
  sensitiveValues: string[],
  options: {
    acquireTransport?: () => Promise<DownloadTransport>;
    effectiveApiMode: BBDownApiMode;
    onApiReady?: (mode: BBDownApiMode) => void;
    accountUid?: string;
    defaultPageIndex?: number;
    onSelectedStream?: (stream: BBDownSelectedVideoSelection) => void;
    strictEncoding?: BBDownEncoding;
    strictQuality?: string;
  }
) {
  const run = { accountUid: String(options.accountUid || ''), cancelled: false };
  activeDownloadRuns.add(run);
  let transport: DownloadTransport | undefined;
  try {
    transport = await options.acquireTransport?.();
    if (run.cancelled || shutdownRequested) throw new Error('Download cancelled before transport start');
    const commandArgs = transport ? args.filter((_value, index) => args[index] !== '--aria2c-args' && args[index - 1] !== '--aria2c-args')
      .concat('--aria2c-rpc-config', transport.configPath) : args;
    await runDownloadCommand(command, commandArgs, cwd, bvid, sensitiveValues, options, transport);
  } finally {
    try { await transport?.release(); }
    finally { activeDownloadRuns.delete(run); }
  }
}

function runDownloadCommand(
  command: string, args: string[], cwd: string, bvid: string, sensitiveValues: string[],
  options: {
    effectiveApiMode: BBDownApiMode;
    onApiReady?: (mode: BBDownApiMode) => void;
    accountUid?: string;
    defaultPageIndex?: number;
    onSelectedStream?: (stream: BBDownSelectedVideoSelection) => void;
    strictEncoding?: BBDownEncoding;
    strictQuality?: string;
  }, transport?: DownloadTransport,
) {
  return new Promise<void>((resolve, reject) => {
    if (shutdownRequested) {
      reject(new Error("Application is shutting down"));
      return;
    }
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    activeDownloadChildren.set(child, String(options.accountUid || ""));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const commandStartedAt = Date.now();
    let watchdogTimer: NodeJS.Timeout | null = null;
    let settled = false;
    const diagnostics = createDownloadDiagnostics();
    let stdoutPending = "";
    let stderrPending = "";
    let riskSignalSeen = false;
    let appNoVideoInfoSeen = false;
    let readySignalSeen = false;
    let stopError: Error | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    const selectionTracker = createBBDownSelectionTracker(options.defaultPageIndex);

    const rawSimpleHiddenPatterns = [
      /^BBDown version/i,
      /^遇到问题请首先到以下地址查阅有无相关信息[:：]?$/i,
      /^https:\/\/github\.com\/nilaoda\/BBDown\/issues$/i,
      /检测账号登录/,
      /获取aid/,
      /获取视频信息/,
      /发布时间/,
      /UP主页/,
      /^P\d+:/,
      /共计\s*\d+\s*个分P/,
      /开始解析P\d+/,
      /共计\d+条视频流/,
      /共计\d+条音频流/,
      /^\d+\.\s*\[/,
      /已选择的流/,
      /尝试将视频流强制替换/,
      /尝试将音频流强制替换/,
      /合并视频分片/,
      /合并音频分片/,
      /开始下载P\d+音频/,
      /开始合并音视频/,
      /清理分片/,
      /下载P\d+完毕/,
      /清理临时文件/,
      /跳过下载AI字幕/,
    ];

    const shouldHideInSimple = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      return rawSimpleHiddenPatterns.some((pattern) => pattern.test(trimmed));
    };

    const cleanupWatchdog = () => {
      progressSampler.stop();
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const cleanupStopTimer = () => {
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
    };

    const stopDownload = (error: Error) => {
      if (settled || stopError) return;
      stopError = error;
      cleanupWatchdog();
      void terminateDownloadProcessTree(child, false);
      forceTimer = setTimeout(() => {
        if (activeDownloadChildren.has(child)) void terminateDownloadProcessTree(child, true);
      }, 5_000);
      forceTimer.unref?.();
    };

    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupWatchdog();
      cleanupStopTimer();
      reject(error);
    };

    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      cleanupWatchdog();
      cleanupStopTimer();
      resolve();
    };

    const progressSampler = createDownloadProgressSampler({
      readSize: () => transport ? transport.progressBytes() : readDownloadDirectorySize(cwd),
      activeTransfer: transport?.activeTransfer,
      minimumBytesPerSecond: transport?.minimumProgressRate,
      windowMs: transport?.progressWindowMs,
      now: Date.now, startedAt: commandStartedAt,
      onSamplingFailure: error => console.warn(`[Download] progress sampling failed: ${safeErrorSummary(error)}`),
      onLowSpeed: ({ bytesPerSecond, seconds, runtimeMs, stalled }) => {
        if (settled || stopError) return;
        const message = stalled ? "下载传输连续 5 分钟没有进度" : "下载长时间低速或没有进度";
        logManager.push({
          timestamp: new Date().toISOString(), type: "download", level: "warn",
          summary: `${message}，正在停止本次下载 ${bvid}`,
          raw: `Low speed watchdog: ${(bytesPerSecond / 1024).toFixed(2)}KB/s for ${Math.round(seconds)}s after ${Math.round(runtimeMs / 1000)}s`,
          bvid, simpleVisible: true, debugVisible: true,
        });
        stopDownload(withDownloadErrorMetadata(new Error(`${message}，自动重试`), {
          downloadFailureCategory: "transient",
        }));
      },
    });

    const startWatchdog = () => {
      const sample = () => { void progressSampler.sample().catch(error => console.warn(`[Download] progress watchdog failed: ${safeErrorSummary(error)}`)); };
      sample();
      watchdogTimer = setInterval(() => {
        sample();
      }, downloadProgressPolicy.sampleIntervalMs);
    };

    const consumeSignal = (line: string) => {
      const signal = parseBBDownSignal(line);
      if (signal === "RISK_V_VOUCHER") {
        riskSignalSeen = true;
        return true;
      }
      if (signal === "APP_NO_VIDEO_INFO") {
        appNoVideoInfoSeen = true;
        return true;
      }
      const ready = /^PLAYURL_READY:(WEB|APP)$/.exec(signal || "");
      if (ready) {
        if (!readySignalSeen) {
          readySignalSeen = true;
          options.onApiReady?.(ready[1].toLowerCase() as BBDownApiMode);
        }
        return true;
      }
      return false;
    };

    const flushStdoutBuffer = (force = false) => {
      if (settled || stopError) {
        stdoutPending = "";
        return;
      }
      const combined = stdoutPending;
      const normalized = combined.replace(/\r/g, "\n");
      const lines = normalized.split("\n");
      if (!force) {
        stdoutPending = lines.pop() || "";
        if (stdoutPending.length > OUTPUT_LIMIT) {
          diagnostics.record("stdout", stdoutPending);
          stdoutPending = stdoutPending.slice(-OUTPUT_LIMIT / 2);
        }
      } else {
        stdoutPending = "";
      }

      if (lines.length === 0) {
        return;
      }

      const visibleLines = lines.filter((line) => !consumeSignal(line));
      if (visibleLines.length === 0) return;
      for (const line of visibleLines) {
        diagnostics.record("stdout", line);
        const observation = selectionTracker.consumeWithDiagnostics(line);
        if (!observation) continue;
        options.onSelectedStream?.(observation.selection);
        const actual = normalizeActualCodec(observation.diagnostics.codec);
        if (options.strictEncoding && actual && actual !== options.strictEncoding) {
          const error = createStrictEncodingValidationError({
            status: "mismatch",
            requestedEncoding: options.strictEncoding,
            actualEncodings: [actual],
            encodingMismatch: true,
            verifiedPages: 0,
            totalPages: 0,
            mismatchedFiles: [],
            unknownFiles: [],
            summary: `请求 ${options.strictEncoding}，BBDown已选择 ${actual}；下载已停止，未上传候选，也未执行归档替换。`,
          }, "selected_stream");
          stopDownload(error);
          return;
        }
        const actualQuality = normalizeBilibiliQualityLabel(observation.selection.bilibiliQuality);
        const requestedQuality = normalizeBilibiliQualityLabel(options.strictQuality);
        if (requestedQuality && actualQuality && actualQuality !== requestedQuality) {
          const error = new StrictQualityValidationError({
            status: "mismatch",
            requestedQuality,
            actualQualities: [actualQuality],
            qualityMismatch: true,
            verifiedPages: 0,
            totalPages: 0,
            mismatchedFiles: [],
            unknownFiles: [],
            summary: `请求 ${requestedQuality}，BBDown已选择 ${actualQuality}；下载已停止，未上传候选，也未执行归档替换。`,
          }, "selected_stream");
          stopDownload(error);
          return;
        }
      }
      if (settled) return;
      const visibleText = visibleLines.join("\n");
      process.stdout.write(`${visibleText}\n`);
      const parsed = parseBBDownOutput(visibleText, bvid);
      for (const entry of parsed.entries) {
        logManager.push(entry);
      }

      for (const rawLine of parsed.unmatched) {
        const line = rawLine.trim();
        if (!line) continue;
        logManager.push({
          timestamp: new Date().toISOString(),
          type: "download",
          level: "info",
          summary: line,
          raw: line,
          bvid,
          simpleVisible: !shouldHideInSimple(line),
        });
      }
    };

    const flushStderrBuffer = (force = false) => {
      if (settled || stopError) {
        stderrPending = "";
        return;
      }
      const normalized = stderrPending.replace(/\r/g, "\n");
      const lines = normalized.split("\n");
      if (!force) {
        stderrPending = lines.pop() || "";
        if (stderrPending.length > OUTPUT_LIMIT) {
          diagnostics.record("stderr", stderrPending);
          stderrPending = stderrPending.slice(-OUTPUT_LIMIT / 2);
        }
      } else {
        stderrPending = "";
      }
      for (const rawLine of lines) {
        if (consumeSignal(rawLine)) continue;
        const line = rawLine.trim();
        if (!line) continue;
        diagnostics.record("stderr", line);
        process.stderr.write(`${line}\n`);
        logManager.push({
          timestamp: new Date().toISOString(),
          type: "download",
          level: "error",
          summary: `[错误] ${line}`,
          raw: line,
          bvid,
        });
      }
    };

    child.stdout.on("data", (chunk) => {
      const text = redactSensitiveOutput(chunk.toString(), sensitiveValues);
      stdoutPending += text;
      flushStdoutBuffer(false);
    });

    child.stderr.on("data", (chunk) => {
      const text = redactSensitiveOutput(chunk.toString(), sensitiveValues);
      stderrPending += text;
      flushStderrBuffer(false);
    });

    startWatchdog();

    child.on("error", (error) => {
      activeDownloadChildren.delete(child);
      rejectOnce(stopError || error);
    });

    child.on("close", (code) => {
      activeDownloadChildren.delete(child);
      flushStdoutBuffer(true);
      flushStderrBuffer(true);
      cleanupWatchdog();
      if (stopError) {
        rejectOnce(stopError);
        return;
      }
      if (riskSignalSeen) {
        const err = withDownloadErrorMetadata(new Error("B站播放接口触发风控，下载将在冷却后自动恢复"), {
          biliRiskControl: true,
          deferToNextCycle: true,
          apiMode: options.effectiveApiMode,
          downloadFailureCategory: "transient",
        });
        rejectOnce(err);
        return;
      }
      if (appNoVideoInfoSeen) {
        const err = withDownloadErrorMetadata(new Error("APP 播放接口未返回视频信息"), {
          appNoVideoInfo: true,
          apiMode: options.effectiveApiMode,
          downloadFailureCategory: "transient",
        });
        rejectOnce(err);
        return;
      }
      const filenameError = diagnostics.filenameError();
      if (filenameError) {
        const err = new Error(`BBDown output filename too long: ${sanitizeDownloadDiagnosticText(filenameError)}`);
        withDownloadErrorMetadata(err, {
          filenameTooLong: true,
          downloadFailureCategory: "tool",
        });
        rejectOnce(err);
        return;
      }

      const failure = diagnostics.failure();
      if (failure) {
        const finalizeFailure = (finalLine: string) => {
          const err = attachAria2RecoveryIssue(new Error(`BBDown reported failure: ${finalLine}`), diagnostics.issue());
          const permanent = failure.category === "source_unavailable";
          withDownloadErrorMetadata(err, {
            permanent,
            deferToNextCycle: failure.deferToNextCycle,
            downloadFailureCategory: failure.category,
            ...(permanent ? { code: "BILI_VIDEO_UNAVAILABLE" } : {}),
          });
          logManager.push({
            timestamp: new Date().toISOString(),
            type: "download",
            level: "error",
            summary: `下载失败 ${bvid}: ${finalLine}`,
            raw: finalLine,
            bvid,
            simpleVisible: true,
            debugVisible: true,
          });
          rejectOnce(err);
        };

        if (!failure.deferToNextCycle) {
          finalizeFailure(failure.line);
          return;
        }

        runDebugProbe(command, bvid, args, cwd, sensitiveValues, String(options.accountUid || ""))
          .then((debugLogPath) => {
            const finalLine = `${failure.line} (debug: ${debugLogPath})`;
            logManager.push({
              timestamp: new Date().toISOString(),
              type: "download",
              level: "warn",
              summary: `Debug 日志已保存: ${path.basename(debugLogPath)}`,
              raw: `Debug log saved: ${debugLogPath}`,
              bvid,
              simpleVisible: false,
              debugVisible: true,
            });
            finalizeFailure(finalLine);
          })
          .catch((probeError) => {
            const finalLine = `${failure.line} [debug probe failed: ${errorRecord(probeError).message || probeError}]`;
            finalizeFailure(finalLine);
          });
        return;
      }

      if (code === 0) {
        resolveOnce();
        return;
      }

      const detail = diagnostics.detail() || `Command failed with code ${code}`;
      rejectOnce(attachAria2RecoveryIssue(new Error(sanitizeDownloadDiagnosticText(detail).slice(-4000)), diagnostics.issue()));
    });
  });
}
