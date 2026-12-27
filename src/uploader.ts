import { createUploadReuse } from './upload-reuse.js';
import { knownCode } from './failure-diagnosis.js';
import type { TransferSessionRepository } from './repositories/transfer-sessions.js';
import { sanitizeSegment, joinRemotePath } from "./utils.js";
import { UploadLayout } from "./config.js";

export interface UploadContext {
  destination: string;
  layout: UploadLayout;
  userName: string;
  folderName: string;
}

export function resolveRemotePath(context: UploadContext) {
  const userSegment = sanitizeSegment(context.userName) || "user";
  const folderSegment = sanitizeSegment(context.folderName) || "favorites";

  switch (context.layout) {
    case "user-folder-video":
      return joinRemotePath(context.destination, userSegment, folderSegment);
    case "folder-video":
      return joinRemotePath(context.destination, folderSegment);
    case "video-only":
    default:
      return joinRemotePath(context.destination);
  }
}

import type { WebDAVClient } from "webdav";
import fs from "node:fs";
import { uploadBandwidth } from './transfer-bandwidth.js';
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from 'node:stream';
import { contentProofForFile, type UploadContentProof, type UploadFileContentRead } from './upload-content-proof.js';
import { createRemoteContentReader, type RemoteContentReader } from './remote-content-inspection.js';
import { AppConfig } from "./config.js";
import { logManager } from "./logger.js";
import { redactRemotePathForDisplay } from "./diagnostics.js";
import { type RemoteFileQualityProfile, type RemoteFileRecord, type UploadFileMetadata } from "./state.js";
import {
  captureUploadResponseBody,
  classifyUploadError,
  extractRemoteErrorCode,
  extractSafeUploadResponseHeaders,
  isSingleFileSizeLimitError,
  REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE,
  sanitizeUploadText,
  UploadOperationError,
} from "./upload-health.js";
import type { TransferSessionFileRecord, TransferSessionPhase } from "./repositories/transfer-sessions.js";
import {
  asRemoteOperationsClient,
  createRemoteReplacementRunner,
  type RemoteReplacementRunner,
  type RemoteOperationsClient,
} from "./remote-operations.js";
import {
  decideUploadGroupPreflight,
  UploadPreflightConflictError,
  type ExistingArchiveProof,
  type UploadGroupPreflightDecision,
  type UploadIntent,
} from "./upload-preflight.js";
import {
  createRemoteFileResolver,
  ensureRemoteDirectory,
  isLikelyEncodedFilename,
  isRemoteNotFoundError as isResolvedRemoteNotFoundError,
  RemoteFileResolutionConflictError,
  normalizeRemoteDirectoryEntry,
  normalizeObservedRemoteAccessPath,
  normalizeRemoteLookupPath,
  remoteLookupDirname,
  type RemoteFileResolver,
  type RemoteFailureInfo,
  type RemoteDirectoryClient,
} from "./remote-file-resolver.js";
import { buildDavClient as buildSharedDavClient, getRemoteBackendProfile, type RemoteBackendProfile } from "./remote-storage.js";
import { prepareOpenListUpload, withUploadPath } from "./openlist-upload.js";
import { isRemotePathWithin, normalizeRemotePath, remoteBasename, remoteDirname } from "./remote-path.js";
import { SkippedPreviewCollector } from "./preview-summary.js";

type UploadError = Error & Record<string, unknown>;

function errorRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
}

function withUploadErrorMetadata<T extends Error>(error: T, metadata: Record<string, unknown>): T & UploadError {
  Object.assign(error, metadata);
  return error as T & UploadError;
}

export const buildDavClient = buildSharedDavClient;

export async function ensureRemoteDir(client: RemoteDirectoryClient, remotePath: string, profile?: RemoteBackendProfile) {
  await ensureRemoteDirectory(client, remotePath, profile);
}

export interface UploadResult {
  remotePath: string;
  files: RemoteFileRecord[];
  allVerified: boolean;
  disposition?: "uploaded" | "resumed_current_session" | "retained_existing_archive" | "conflict_candidate";
  retainedProof?: ExistingArchiveProof;
  conflictCandidate?: {
    id: string;
    originalRemotePath: string;
    candidateRemotePath: string;
    reasonCode: string;
    reasonSummary: string;
    existingArchiveProof?: ExistingArchiveProof;
  };
  sessionId?: string;
  sessionGeneration?: number;
  phase?: TransferSessionPhase;
  pendingChecks?: Array<{
    remoteFile: string;
    expectedSize: number;
    finalFile: string;
    localRelativePath: string;
  }>;
}

export class UploadStartLimiter {
  private tail: Promise<void> = Promise.resolve();
  private nextStartAt = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (delayMs: number) => Promise<void> = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs))
  ) {}

  async wait(intervalMs: number) {
    const normalizedInterval = Math.max(0, Math.floor(intervalMs));
    if (normalizedInterval === 0) return;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.tail;
    this.tail = turn;
    await previous;
    try {
      const delayMs = Math.max(0, this.nextStartAt - this.now());
      if (delayMs > 0) await this.sleep(delayMs);
      this.nextStartAt = this.now() + normalizedInterval;
    } finally {
      release();
    }
  }
}

const sharedUploadStartLimiter = new UploadStartLimiter();

function buildRemoteFileQualityProfile(config: AppConfig): RemoteFileQualityProfile {
  return {
    quality: String(config.bbdownQuality || ""),
    encoding: String(config.bbdownEncoding || ""),
    hiRes: Boolean(config.bbdownHiRes),
    dolby: Boolean(config.bbdownDolby),
  };
}

const MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".flv": "video/x-flv",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".ass": "text/x-ssa",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".json": "application/json",
  ".xml": "application/xml",
  ".txt": "text/plain",
};

export function detectUploadMimeType(filePath: string) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

export function buildUploadHeaders(filePath: string, stat: fs.Stats, includeExtendedTimestamps = true) {
  const modifiedSeconds = Math.max(0, Math.floor(stat.mtimeMs / 1000));
  const headers: Record<string, string> = {
    "Content-Length": String(stat.size),
    "Content-Type": detectUploadMimeType(filePath),
  };
  if (includeExtendedTimestamps) {
    headers["X-OC-Mtime"] = String(modifiedSeconds);
    headers["X-OC-Ctime"] = String(modifiedSeconds);
  }
  return headers;
}

export function hasFourByteCharacters(value: string) {
  return Array.from(value).some((character) => Buffer.byteLength(character, "utf-8") === 4);
}

function stripFourByteCharacters(value: string) {
  return Array.from(value)
    .filter((character) => Buffer.byteLength(character, "utf-8") !== 4)
    .join("");
}

function stripUnsafeRemoteNameCharacters(value: string) {
  return Array.from(value)
    .filter((character) => {
      const codePoint = character.codePointAt(0) || 0;
      return codePoint !== 0 && codePoint !== 0x7f && !(codePoint >= 0 && codePoint <= 0x1f);
    })
    .join("")
    .replace(/[\\/]+/g, "_")
    .replace(/[<>:\"|?*]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "");
}

function truncateUtf8(value: string, maxBytes: number) {
  let result = "";
  for (const character of value) {
    if (Buffer.byteLength(result + character, "utf8") > maxBytes) break;
    result += character;
  }
  return result;
}

export function needsCompatibilityName(fileName: string) {
  const value = String(fileName || "");
  return hasFourByteCharacters(value)
    || value.normalize("NFC") !== value
    || /[\u0000-\u001f\u007f]/.test(value)
    || /[\\/<>:\"|?*]/.test(value)
    || Buffer.byteLength(value, "utf8") > 220;
}

export function buildCompatibilityUploadName(fileName: string, reservedNames: ReadonlySet<string> = new Set()) {
  if (!needsCompatibilityName(fileName)) return undefined;
  const normalizedName = String(fileName).normalize("NFC");
  const extension = path.extname(normalizedName);
  const stem = extension ? normalizedName.slice(0, -extension.length) : normalizedName;
  const safeStem = stripUnsafeRemoteNameCharacters(stripFourByteCharacters(stem)) || "file";
  const safeExtension = stripUnsafeRemoteNameCharacters(stripFourByteCharacters(extension));
  const readable = safeStem + safeExtension;
  if (hasFourByteCharacters(stem) && /(?:^|[^a-zA-Z0-9])BV[a-zA-Z0-9]{10}(?![a-zA-Z0-9])/.test(safeStem)
    && Buffer.byteLength(readable, "utf8") <= 220 && !reservedNames.has(readable)) {
    return readable;
  }
  const digest = crypto.createHash("sha256").update(normalizedName, "utf8").digest("hex").slice(0, 10);
  const suffix = `-${digest}`;
  const stemLimit = Math.max(1, 220 - Buffer.byteLength(safeExtension, "utf8") - Buffer.byteLength(suffix, "utf8"));
  const baseCandidate = `${truncateUtf8(safeStem, stemLimit)}${suffix}${safeExtension}`;
  if (!reservedNames.has(baseCandidate)) return baseCandidate;

  let collisionIndex = 2;
  let candidate = `${truncateUtf8(safeStem, Math.max(1, 220 - Buffer.byteLength(safeExtension, "utf8") - Buffer.byteLength(`-${digest}-${collisionIndex}`, "utf8")))}-${digest}-${collisionIndex}${safeExtension}`;
  while (reservedNames.has(candidate)) {
    collisionIndex += 1;
    candidate = `${truncateUtf8(safeStem, Math.max(1, 220 - Buffer.byteLength(safeExtension, "utf8") - Buffer.byteLength(`-${digest}-${collisionIndex}`, "utf8")))}-${digest}-${collisionIndex}${safeExtension}`;
  }
  return candidate;
}

async function toUploadOperationError(error: unknown, remotePath: string) {
  await captureUploadResponseBody(error);
  return error instanceof UploadOperationError
    ? error
    : new UploadOperationError(classifyUploadError(error, remotePath));
}

export async function verifyUploadedFile(
  client: RemoteDirectoryClient,
  remoteFile: string,
  expectedSize: number,
  delaysMs: number[] = [0, 500, 1500],
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
) {
  let lastSize: number | undefined;
  let lastError: unknown;
  for (const delayMs of delaysMs) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const observed = await resolver.inspect(remoteFile, { fallback: "always" });
      lastSize = observed.size;
      if (observed.status === "exists" && !observed.directory && Number.isFinite(lastSize) && lastSize === expectedSize) {
        return;
      }
      const mismatch = withUploadErrorMetadata(new Error(
        observed.status === "unknown"
          ? "Remote upload visibility could not be confirmed"
          : observed.directory
          ? "Remote upload target is a directory"
          : `Remote size mismatch: expected ${expectedSize}, received ${Number.isFinite(lastSize) ? lastSize : "unknown"}`
      ), {
        status: observed.status === "missing"
          ? 404
          : observed.failure?.status || (observed.failure?.category === "transient" ? 503 : 409),
        ...(observed.failure ? {
          remoteFailure: observed.failure,
          retryAfterMs: observed.failure.retryAfterMs,
        } : {}),
      });
      lastError = mismatch;
    } catch (error) {
      lastError = error;
    }
  }
  const lastDetails = errorRecord(lastError);
  const verificationError = withUploadErrorMetadata(new Error(
    `Remote upload verification failed for ${remoteFile}: ${String(lastDetails.message || "file not visible")}`
  ), {
    status: Number(lastDetails.status || 0) || (isRemoteNotFoundError(lastError) ? 404 : 409),
    remoteFailure: lastDetails.remoteFailure,
    retryAfterMs: lastDetails.retryAfterMs,
    cause: lastError,
  });
  throw new UploadOperationError(classifyUploadError(verificationError, remoteFile));
}

async function inspectExpectedRemoteFile(
  client: RemoteDirectoryClient,
  remoteFile: string,
  expectedSize: number,
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
  fallback: "risk_only" | "always" = "risk_only",
) {
  const observed = await resolver.inspect(remoteFile, { fallback });
  if (observed.status === "missing") return "missing" as const;
  if (observed.directory) {
    const directoryConflict = withUploadErrorMetadata(new Error("Remote upload target is a directory"), { status: 409 });
    throw directoryConflict;
  }
  if (observed.status === "unknown") {
    throw new UploadPreflightConflictError(
      "UPLOAD_REMOTE_STATE_UNKNOWN",
      "远端上传目标状态无法确认，系统没有重复上传或覆盖未知文件",
    );
  }
  if (Number.isFinite(observed.size) && observed.size === expectedSize) return "verified" as const;
  const mismatch = withUploadErrorMetadata(new Error(`Remote size conflict: expected ${expectedSize}, received ${Number.isFinite(observed.size) ? observed.size : "unknown"}`), { status: 409 });
  throw mismatch;
}

async function inspectRemoteFile(
  client: RemoteDirectoryClient,
  remoteFile: string,
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
  fallback: "risk_only" | "always" = "risk_only",
) {
  const observed = await resolver.inspect(remoteFile, { fallback });
  if (observed.status === "missing") return { status: "missing" as const, directory: false, path: observed.path };
  if (observed.status === "unknown") {
    return {
      status: "unknown" as const,
      size: observed.size,
      directory: observed.directory,
      path: observed.path,
      failure: observed.failure,
    };
  }
  return {
    status: "exists" as const,
    size: observed.size,
    directory: observed.directory,
    path: observed.path,
  };
}

function uploadStatus(error: unknown) {
  const details = errorRecord(error);
  const response = errorRecord(details.response);
  return Number(details.status || details.statusCode || response.status || 0);
}

function carryUploadResponseEvidence(target: Record<string, unknown>, sources: readonly unknown[]) {
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    const sourceDetails = errorRecord(source);
    const remoteErrorCode = extractRemoteErrorCode(sourceDetails);
    if (remoteErrorCode && !target.remoteErrorCode) target.remoteErrorCode = remoteErrorCode;
    const responseHeaders = extractSafeUploadResponseHeaders(sourceDetails);
    if (responseHeaders) {
      target.headers = { ...errorRecord(target.headers), ...responseHeaders };
    }
    const responseBody = sourceDetails.responseBody
      ?? sourceDetails.body
      ?? errorRecord(sourceDetails.response).body;
    if (!target.responseBody && (typeof responseBody === "string" || Buffer.isBuffer(responseBody))) {
      target.responseBody = responseBody;
    }
  }
}

async function verify405WrittenFile(
  client: RemoteDirectoryClient,
  remoteFile: string,
  expectedSize: number,
  delaysMs: number[],
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
  initialErrors: unknown[] = [],
) {
  let lastError: unknown;
  let sawMissing = false;
  let allParentsVisible = true;
  for (const delayMs of delaysMs.length > 0 ? delaysMs : [0]) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      const observed = await resolver.inspect(remoteFile, { fallback: "always" });
      const remoteSize = observed.size;
      if (observed.status === "exists" && !observed.directory && Number.isFinite(remoteSize) && remoteSize === expectedSize) {
        return "verified" as const;
      }
      if (observed.status === "missing") {
        sawMissing = true;
        if (observed.parentStatus !== "visible") allParentsVisible = false;
      }
      const mismatch = withUploadErrorMetadata(new Error(
        observed.directory
          ? "Remote upload target is a directory"
          : `Remote size conflict: expected ${expectedSize}, received ${Number.isFinite(remoteSize) ? remoteSize : "unknown"}`
      ), { status: observed.status === "missing" ? 404 : 409 });
      throw mismatch;
    } catch (error) {
      if (isRemoteNotFoundError(error)) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  const notVisible = withUploadErrorMetadata(new Error(
    `Remote upload verification failed after 405 response: ${String(errorRecord(lastError).message || "file not visible")}`
  ), { status: 405 });
  // The provider's useful 405 evidence belongs to the original PUT error.
  // Carry only the already-captured body, safe error code and whitelisted
  // headers to the post-verification error; never copy raw response headers.
  carryUploadResponseEvidence(notVisible, initialErrors);
  const sizeLimit = initialErrors.some((error) => isSingleFileSizeLimitError(error));
  if (sizeLimit) {
    notVisible.code = REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE;
  } else if (sawMissing && allParentsVisible) {
    // OpenList/Tianyi may collapse a provider-side write rejection into a
    // generic 405. This is only evidence that the target is still absent
    // while its parent is visible; it is deliberately not called a size
    // limit because the provider did not say so.
    notVisible.remoteWriteEvidence = "target_missing_parent_visible";
    notVisible.remoteWriteStatus = 405;
    notVisible.remoteParentStatus = "visible";
  }
  throw notVisible;
}

async function confirmRemoteMissing(resolver: RemoteFileResolver, remoteFile: string, requireVisibleParent = false) {
  // A rejected PUT can be reported after a provider has accepted the body.
  // Require a short bounded window of consistent absence before retrying with
  // different headers; otherwise leave the upload awaiting verification.
  for (const delayMs of [0, 250, 750]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    resolver.invalidatePath(remoteFile);
    const observed = await resolver.inspect(remoteFile, { fallback: "always" });
    if (observed.status !== "missing" || (requireVisibleParent && observed.parentStatus !== "visible")) return false;
  }
  return true;
}

async function verifyOrAwaitRemoteVisibility(
  client: RemoteDirectoryClient,
  remoteFile: string,
  expectedSize: number,
  delaysMs: number[],
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
) {
  try {
    await verifyUploadedFile(client, remoteFile, expectedSize, delaysMs, resolver);
    return "verified" as const;
  } catch (error) {
    const details = errorRecord(error);
    const uploadFailure = errorRecord(details.uploadFailure);
    if (Number(uploadFailure.status || details.status || 0) === 404) {
      return "awaiting_verification" as const;
    }
    if (isRemoteNotFoundError(details.cause || error)
      || isRemoteNotFoundError(uploadFailure.summary || error)) {
      return "awaiting_verification" as const;
    }
    const summary = String(details.message || error || "");
    if (/404|not found|object not found/i.test(summary)) {
      return "awaiting_verification" as const;
    }
    throw error;
  }
}

interface PreparedUploadEntry {
  relativePath: string;
  name: string;
  localFile: string;
  remoteFile: string;
  stat: fs.Stats;
}

async function inspectLocalUploadPath(localRoot: string, localFile: string) {
  const root = path.resolve(localRoot);
  const target = path.resolve(localFile);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error("本地上传路径超出下载目录");
  }
  const rootInfo = await fs.promises.lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("本地上传根目录不是可信目录");
  }
  const relative = path.relative(root, target);
  const segments = relative ? relative.split(path.sep) : [];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await fs.promises.lstat(current);
    if (info.isSymbolicLink()) throw new Error("本地上传路径不能包含软链接或junction");
    if (current !== target && !info.isDirectory()) throw new Error("本地上传父路径不是目录");
    if (current === target) {
      if (!info.isFile() || info.size <= 0) throw new Error("本地上传文件为空或无效");
      return info;
    }
  }
  throw new Error("本地上传目标不是文件");
}

async function openVerifiedLocalUpload(localRoot: string, localFile: string, expectedSize: number) {
  const before = await inspectLocalUploadPath(localRoot, localFile);
  const handle = await fs.promises.open(localFile, "r");
  try {
    const opened = await handle.stat();
    const identityMatches = !Number.isFinite(Number(before.ino)) || !Number.isFinite(Number(opened.ino))
      || (before.dev === opened.dev && before.ino === opened.ino);
    if (!identityMatches || !opened.isFile() || opened.size !== expectedSize) {
      throw Object.assign(new Error("本地上传文件在校验后发生变化"), {
        code: "LOCAL_UPLOAD_CHANGED",
        status: 422,
      });
    }
    // Keep ownership of the descriptor here. The upload stream must not close
    // the handle before the post-transfer fstat below runs.
    return { handle, stream: handle.createReadStream({ autoClose: false }), stat: opened };
  } catch (error) {
    await handle.close().catch((closeError) => {
      console.warn(`[Uploader] failed to close file after open error: ${String(closeError)}`);
    });
    throw error;
  }
}

async function assertLocalUploadUnchanged(
  opened: { handle: { stat(): Promise<fs.Stats> }; stat: fs.Stats },
  expectedSize: number,
) {
  const after = await opened.handle.stat();
  const identityMatches = !Number.isFinite(Number(opened.stat.ino)) || !Number.isFinite(Number(after.ino))
    || (opened.stat.dev === after.dev && opened.stat.ino === after.ino);
  const metadataMatches = after.isFile()
    && after.size === expectedSize
    && after.size === opened.stat.size
    && after.mtimeMs === opened.stat.mtimeMs
    && after.ctimeMs === opened.stat.ctimeMs;
  if (!identityMatches || !metadataMatches) {
    throw Object.assign(new Error("本地上传文件在传输完成后发生变化"), {
      code: "LOCAL_UPLOAD_CHANGED_AFTER_TRANSFER",
      status: 422,
    });
  }
}

// Only a failed PUT can trigger this fallback, never a failed preflight or verification.
class CompatibleNameRetry extends UploadOperationError {}

function putAndVerifyLocalFile(...args: Parameters<typeof transferLocalFile>) {
  const [config, , , , remoteFile] = args;
  return withUploadPath(config, remoteFile, () => transferLocalFile(...args));
}

async function transferLocalFile(
  config: AppConfig,
  client: UploadClient,
  localRoot: string,
  localFile: string,
  remoteFile: string,
  stat: fs.Stats,
  verificationDelaysMs?: number[],
  beforePut?: () => Promise<void>,
  allowExistingMatch = false,
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
  profile?: RemoteBackendProfile,
  checkpoints?: { contentRead?(md5: string): void; putAccepted?(): void },
) {
  const preflight = await inspectExpectedRemoteFile(client, remoteFile, stat.size, resolver, "risk_only");
  if (preflight === "verified") {
    if (!allowExistingMatch) {
      throw new UploadPreflightConflictError(
        "UPLOAD_UNKNOWN_SAME_SIZE_TARGET",
        "远端目标在PUT前出现同名同大小文件，但缺少可验证的本次上传证明",
      );
    }
    return { verificationStatus: "verified" as const, skippedUpload: true, putAccepted: false };
  }
  const nativePut = config.uploadTransport === "openlist" ? await prepareOpenListUpload(config) : undefined;
  await beforePut?.();
  if (nativePut) {
    resolver.invalidatePath(remoteFile);
    const parent = await resolver.inspect(remoteDirname(remoteFile));
    if (parent.status !== "exists" || !parent.directory) {
      throw new UploadPreflightConflictError("UPLOAD_PARENT_UNKNOWN", "无法确认上传目录，已停止写入");
    }
    if (await inspectExpectedRemoteFile(client, remoteFile, stat.size, resolver) !== "missing") {
      throw new UploadPreflightConflictError("UPLOAD_CONDITIONAL_TARGET_APPEARED", "上传前出现同名文件，已停止写入");
    }
  }
  const putOnce = async (includeExtendedTimestamps: boolean) => {
    const opened = await openVerifiedLocalUpload(localRoot, localFile, stat.size);
    const hash = checkpoints?.contentRead ? crypto.createHash('md5') : undefined;
    let bytes = 0;
    const fingerprint = hash ? new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > stat.size) { done(new Error('Upload content changed while reading')); return; }
        hash.update(chunk);
        if (bytes < stat.size) { done(null, chunk); return; }
        // HTTP may acknowledge Content-Length bytes before the stream emits EOF.
        // Persist the complete fingerprint before releasing the final chunk.
        void (async () => {
          await assertLocalUploadUnchanged(opened, stat.size);
          await assertPathUnchanged(opened.stat);
          checkpoints!.contentRead!(hash.digest('hex'));
        })().then(() => done(null, chunk), done);
      },
      flush(done) { done(bytes === stat.size ? undefined : new Error('Upload content stream was incomplete')); },
    }) : undefined;
    const forwardError = (error: Error) => fingerprint?.destroy(error);
    if (fingerprint) opened.stream.on('error', forwardError);
    const transferStream = uploadBandwidth.wrap(fingerprint || opened.stream);
    try {
      if (fingerprint) opened.stream.pipe(fingerprint);
      const putAccepted = nativePut
        ? await nativePut(remoteFile, transferStream, buildUploadHeaders(localFile, opened.stat, false), opened.stat.mtimeMs)
        : await client.putFileContents(remoteFile, transferStream, {
          contentLength: false,
          overwrite: false,
          headers: buildUploadHeaders(localFile, opened.stat, includeExtendedTimestamps),
        });
      if (putAccepted !== false) checkpoints?.putAccepted?.();
      return { putAccepted, openedStat: opened.stat };
    } finally {
      transferStream.destroy();
      fingerprint?.destroy();
      opened.stream.destroy();
      await opened.handle.close().catch((closeError) => {
        console.warn(`[Uploader] file close failed after upload: ${String(closeError)}`);
      });
    }
  };

  const assertPathUnchanged = async (openedStat: fs.Stats) => {
    const after = await inspectLocalUploadPath(localRoot, localFile);
    const identityMatches = !Number.isFinite(Number(openedStat.ino)) || !Number.isFinite(Number(after.ino))
      || (openedStat.dev === after.dev && openedStat.ino === after.ino);
    if (!identityMatches || !after.isFile() || after.size !== stat.size || after.size !== openedStat.size
      || after.mtimeMs !== openedStat.mtimeMs || after.ctimeMs !== openedStat.ctimeMs) {
      throw Object.assign(new Error("本地上传文件在传输完成后发生变化"), {
        code: "LOCAL_UPLOAD_CHANGED_AFTER_TRANSFER",
        status: 422,
      });
    }
  };

  const includeExtendedTimestamps = profile?.capabilities.extendedUploadHeaders !== "unsupported";
  const verify405 = async (...initialErrors: unknown[]) => {
    for (const initialError of initialErrors) await captureUploadResponseBody(initialError);
    resolver.invalidatePath(remoteFile);
    await verify405WrittenFile(client, remoteFile, stat.size, verificationDelaysMs || [0], resolver, initialErrors);
    await inspectLocalUploadPath(localRoot, localFile);
    return { verificationStatus: "verified" as const, skippedUpload: false, putAccepted: true };
  };
  let putAccepted: unknown;
  let openedStat: fs.Stats;
  try {
    ({ putAccepted, openedStat } = await putOnce(includeExtendedTimestamps));
  } catch (error) {
    if (nativePut) {
      resolver.invalidatePath(remoteFile);
      const failure = (await toUploadOperationError(error, remoteFile)).uploadFailure;
      if (failure.remoteErrorCode === "EmojiArgumentError" && hasFourByteCharacters(path.posix.basename(remoteFile))
        && await confirmRemoteMissing(resolver, remoteFile, true)) throw new CompatibleNameRetry(failure);
      // A failed response can follow a successful cloud write. A visible file
      // without a receipt still needs content proof before it can be adopted.
      if (!failure.remoteErrorCode && (!failure.status || failure.status === 408 || failure.status >= 500)) {
        const observed = await resolver.inspect(remoteFile, { fallback: "risk_only" });
        if (observed.status === "exists") {
          throw new UploadPreflightConflictError("UPLOAD_UNCONFIRMED_TARGET",
            "OpenList 未确认上传，但远端已有同名文件，需核对内容后再继续");
        }
      }
      throw new UploadOperationError({ ...failure, code: failure.code || "OPENLIST_PUT_FAILED" });
    }
    const status = uploadStatus(error);
    if ([400, 405, 413, 422].includes(status)) await captureUploadResponseBody(error);
    if (isSingleFileSizeLimitError(error)) throw error;
    // Removing extended headers cannot resolve an explicit provider rejection.
    if ([400,422].includes(status) && knownCode(extractRemoteErrorCode(error))) throw error;
    if ([400, 422].includes(status) && includeExtendedTimestamps && await confirmRemoteMissing(resolver, remoteFile)) {
      try {
        ({ putAccepted, openedStat } = await putOnce(false));
        if (profile) profile.capabilities.extendedUploadHeaders = "unsupported";
      } catch (fallbackError) {
        if (uploadStatus(fallbackError) === 405) {
          await captureUploadResponseBody(fallbackError);
          return verify405(error, fallbackError);
        }
        throw fallbackError;
      }
    } else if (status === 405) {
      return verify405(error);
    } else if (status === 500 && hasFourByteCharacters(path.posix.basename(remoteFile))) {
      const failure = (await toUploadOperationError(error, remoteFile)).uploadFailure;
      // OpenList WebDAV can return the same 500 for a rejected name and a failed
      // post-write lookup. Never send another copy on ambiguous remote evidence.
      if (failure.category === "server" && failure.retryAfterMs === undefined
        && (failure.remoteErrorCode === "EmojiArgumentError"
          || (!failure.remoteErrorCode && /^Internal Server Error$/i.test(failure.summary.trim())))
        && await confirmRemoteMissing(resolver, remoteFile, true)) {
        throw new CompatibleNameRetry(failure);
      }
      throw new UploadOperationError(failure);
    } else {
      throw error;
    }
  }

  if (putAccepted === false) {
    if (nativePut || !allowExistingMatch) {
      throw new UploadPreflightConflictError(
        "UPLOAD_CONDITIONAL_TARGET_APPEARED",
        "条件PUT发现远端目标已存在，系统没有把未知文件标记为本次上传成功",
      );
    }
    resolver.invalidatePath(remoteFile);
    const verificationStatus = await verifyOrAwaitRemoteVisibility(
      client,
      remoteFile,
      stat.size,
      verificationDelaysMs || [0],
      resolver,
    );
    await assertPathUnchanged(openedStat);
    return { verificationStatus, skippedUpload: true, putAccepted: false };
  }

  resolver.invalidatePath(remoteFile);
  const verificationStatus = await verifyOrAwaitRemoteVisibility(
    client,
    remoteFile,
    stat.size,
    verificationDelaysMs || [0],
    resolver,
  );
  await assertPathUnchanged(openedStat);
  return { verificationStatus, skippedUpload: false, putAccepted: true };
}

function promoteProgressive405ToSessionFailure(error: UploadOperationError, completedFiles: number, totalFiles: number) {
  if (error.uploadFailure.status !== 405
    || completedFiles <= 0
    || error.uploadFailure.code === REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE) return error;
  const info = error.uploadFailure;
  info.category = "transient";
  info.retryable = true;
  info.code = "ALIST_UPLOAD_SESSION_AFTER_PROGRESS";
  info.summary = `WebDAV upload session failed after ${completedFiles}/${totalFiles} completed files: ${info.summary}`;
  info.fingerprint = "transient|405|alist-upload-session-after-progress";
  error.message = info.summary;
  error.permanent = false;
  error.deferToNextCycle = false;
  error.uploadSessionTransient = true;
  error.completedFilesBeforeFailure = completedFiles;
  return error;
}

function shouldRetryWithCompatibilityName(error: UploadOperationError, fileName: string) {
  if (error instanceof CompatibleNameRetry) return true;
  const status = error.uploadFailure.status;
  return error.uploadFailure.code !== REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE
    && error.uploadFailure.code !== "OPENLIST_PUT_FAILED"
    && needsCompatibilityName(fileName)
    && error.uploadFailure.category === "deterministic"
    && status !== undefined
    && [400, 405, 422].includes(status);
}

async function chooseCompatibilityName(error: UploadOperationError, name: string, remotePath: string,
  reserved: ReadonlySet<string>, resolver: RemoteFileResolver) {
  if (!shouldRetryWithCompatibilityName(error, name)) return;
  const candidate = buildCompatibilityUploadName(name, reserved);
  if (!candidate) return;
  const observed = await resolver.inspect(joinRemotePath(remotePath, candidate), { fallback: "always" });
  if (observed.status === "missing") return candidate;
  if (observed.status === "unknown") throw error;
  const alternative = buildCompatibilityUploadName(name, new Set([...reserved, candidate]));
  if (!alternative || (await resolver.inspect(joinRemotePath(remotePath, alternative), { fallback: "always" })).status !== "missing") {
    throw new UploadPreflightConflictError("UPLOAD_UNKNOWN_SAME_SIZE_TARGET", "兼容文件名已被占用，未覆盖远端文件");
  }
  return alternative;
}

export interface UploadClient extends RemoteDirectoryClient {
  putFileContents(path: string, data: import('node:stream').Readable, options?: import('webdav').PutFileContentsOptions): Promise<unknown>;
}

export interface UploadOptions {
  readRemoteContent?: RemoteContentReader;
  candidateProgress?: import('./candidate-progress.js').CandidateProgress;
  onCandidateFile?: (file: import('./candidate-progress.js').CandidateFile) => void;
  assertCurrent?: () => void;
  uploadContentProof?: UploadContentProof;
  onFileContentRead?: (file: UploadFileContentRead) => void;
  deferSessionCompletion?: boolean;
  onPreparedSession?: (session: { id: string; generation: number }) => void;
  /** @deprecated Local cleanup belongs to the committed archive owner, never the transport. */
  cleanupLocal?: boolean;
  client?: UploadClient;
  verificationDelaysMs?: number[];
  log?: Pick<typeof logManager, "push">;
  files?: string[];
  filenameMetadataByPath?: Record<string, UploadFileMetadata>;
  uploadStartLimiter?: Pick<UploadStartLimiter, 'wait'>;
  transferSessionStore?: TransferSessionRepository;
  sessionId?: string;
  sessionGeneration?: number;
  sessionDedupeKey?: string;
  allowReupload?: boolean;
  reuploadAuthorizedFiles?: string[];
  consumeReuploadPermission?: (relativePath: string) => boolean;
  resumeOnly?: boolean;
  bvid?: string;
  userId?: string;
  mediaId?: number;
  historyOnly?: boolean;
  historySnapshotAt?: string;
  uploadIntent?: UploadIntent;
  existingArchiveProof?: ExistingArchiveProof;
  legacyConflictSideEffectsStarted?: boolean;
  conflictArchiveSegment?: string;
  conflictArchiveRoot?: string;
  conflictArchiveOldFiles?: RemoteFileRecord[];
  conflictArchiveVerifiedPaths?: string[];
  conflictArchiveRunner?: RemoteReplacementRunner;
  onConflictArchiveTargetVerified?: (file: { name: string; oldPath: string; archivedPath: string; size?: number }) => void | Promise<void>;
  onConflictArchived?: (archive: {
    archivePath: string;
    files: Array<{ name: string; oldPath: string; archivedPath: string; size?: number }>;
  }) => void | Promise<void>;
}

async function uploadWithAListDirect(
  localDir: string,
  remotePath: string,
  config: AppConfig,
  options: UploadOptions = {}
): Promise<UploadResult> {
  const client = options.client || buildDavClient(config);
  const profile = getRemoteBackendProfile(config);
  const resolver = createRemoteFileResolver(client, profile);
  const logger = options.log || logManager;
  const transportLabel = config.uploadTransport === "openlist" ? "OpenList" : "WebDAV";
  const uploadedFiles: RemoteFileRecord[] = [];
  const qualityProfile = buildRemoteFileQualityProfile(config);
  const uploadStartLimiter = options.uploadStartLimiter || sharedUploadStartLimiter;
  const beforePut = () => uploadStartLimiter.wait(Number(config.uploadFileIntervalSeconds || 0) * 1000);

  const localRoot = path.resolve(localDir);
  const uploadEntries = options.files
    ? options.files.map((relativePath) => ({ relativePath, name: path.basename(relativePath) }))
    : (await fs.promises.readdir(localDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => ({ relativePath: entry.name, name: entry.name }));
  const receipts = new Map(options.candidateProgress?.files.map(file=>[file.relativePath,file]));
  const preparedEntries: PreparedUploadEntry[] = [];
  for (const entry of uploadEntries) {
    const localFile = path.resolve(localDir, entry.relativePath);
    if (localFile !== localRoot && !localFile.startsWith(`${localRoot}${path.sep}`)) {
      const localError = withUploadErrorMetadata(new Error(`Local upload path escapes the download directory: ${entry.relativePath}`), { status: 422 });
      throw new UploadOperationError(classifyUploadError(localError, remotePath));
    }
    const receipt = receipts.get(entry.relativePath);
    if (receipt) entry.name = receipt.name;
    const remoteFile = remotePath.replace(/\/$/, "") + "/" + entry.name;
    let stat: fs.Stats;
    try {
      stat = await inspectLocalUploadPath(localRoot, localFile);
    } catch (error) {
      const localError = withUploadErrorMetadata(new Error(`Local upload file is empty or invalid: ${localFile}`), {
        status: 422,
        cause: error,
      });
      throw new UploadOperationError(classifyUploadError(localError, remoteFile));
    }
    if (receipt && receipt.size !== stat.size) throw new Error('候选文件大小已变化');
    preparedEntries.push({ ...entry, localFile, remoteFile, stat });
  }

  const reuse = createUploadReuse(config, options.assertCurrent, options.readRemoteContent);
  const canRead = !options.client || !!options.readRemoteContent;
  let groupDecision: UploadGroupPreflightDecision;
  try {
    groupDecision = await preflightUploadGroup(
      client,
      preparedEntries.map((entry) => ({
        remoteFile: entry.remoteFile,
        expectedSize: entry.stat.size,
        currentSessionPutAccepted: receipts.has(entry.relativePath),
        confirmContent: canRead ? () => reuse.match(entry.localFile, entry.stat, entry.remoteFile) : undefined,
      })),
      options,
      resolver,
    );
    options.assertCurrent?.();
    if (options.candidateProgress && new Set(preparedEntries.map(e=>e.remoteFile)).size !== preparedEntries.length) {
      throw new Error('候选文件名重复');
    }
    if (groupDecision.kind === "retain_existing") {
      logger.push({
        timestamp: new Date().toISOString(),
        type: "upload",
        level: "info",
        summary: "检测到完整旧归档，已保留旧版并跳过本次上传",
        raw: `[${transportLabel}] Retained existing archive proof files=${groupDecision.proof.files.length} strength=${groupDecision.proofStrength}`,
        simpleVisible: true,
      });
      return {
        remotePath: groupDecision.proof.remotePath,
        files: groupDecision.proof.files.map((file) => ({ ...file })),
        allVerified: true,
        disposition: "retained_existing_archive",
        retainedProof: groupDecision.proof,
      };
    }
    await ensureRemoteDir(client, remotePath, profile);
  } catch (error) {
    throw await toUploadOperationError(error, remotePath);
  }

  const acceptedExistingPaths = new Set(groupDecision.acceptedExistingPaths);
  const uploadIntent = options.uploadIntent || (options.historyOnly ? "history_upload" : "normal_backup");

  const reservedRemoteNames = new Set(uploadEntries.map((entry) => entry.name));
  for (const entry of preparedEntries) {
      const localFile = entry.localFile;
      // Join using posix style for webdav
      const originalRemoteFile = entry.remoteFile;
      const stat = entry.stat;
      const sizeKB = (stat.size / 1024).toFixed(1);
      console.log(`[${transportLabel}] Uploading ${entry.name} to ${redactRemotePathForDisplay(originalRemoteFile)} (${stat.size} bytes)`);
      
      logger.push({
        timestamp: new Date().toISOString(),
        type: "upload",
        level: "info",
        summary: `正在上传: ${entry.name} (${sizeKB} KB) → ${remotePath}`,
        raw: `[${transportLabel}] Uploading ${entry.name} to ${redactRemotePathForDisplay(originalRemoteFile)} (${stat.size} bytes)`,
        simpleVisible: true,
      });

      const checkpoint = (name: string, state: 'accepted'|'verified') =>
        options.onCandidateFile?.({relativePath:entry.relativePath, name, size:stat.size, state});
      const guardPut = async () => {
        if (receipts.has(entry.relativePath)) throw Object.assign(new Error('已收到上传回执，等待候选文件可见'), {status:503});
        await beforePut();
        options.assertCurrent?.();
      };
      let uploadedName = entry.name;
      let uploadedRemoteFile = originalRemoteFile;
      let transferResult: Awaited<ReturnType<typeof putAndVerifyLocalFile>>;
      try {
        transferResult = await putAndVerifyLocalFile(
          config,
          client,
          localRoot,
          localFile,
          originalRemoteFile,
          stat,
          options.verificationDelaysMs,
          guardPut,
          options.candidateProgress ? receipts.has(entry.relativePath)
            : uploadIntent !== "normal_backup" || acceptedExistingPaths.has(originalRemoteFile.replace(/\\/g, "/")),
          resolver,
          profile,
          {putAccepted:()=>checkpoint(entry.name,'accepted')},
        );
      } catch (error) {
        const uploadError = await toUploadOperationError(error, originalRemoteFile);
        const compatibilityName = await chooseCompatibilityName(uploadError, entry.name, remotePath, reservedRemoteNames, resolver);
        if (!compatibilityName) {
          promoteProgressive405ToSessionFailure(uploadError, uploadedFiles.length, preparedEntries.length);
          const info = uploadError.uploadFailure;
          console.error(`[${transportLabel}] Upload failed status=${info.status || "unknown"} category=${info.category} path=${redactRemotePathForDisplay(originalRemoteFile)}: ${info.summary}`);
          logger.push({
            timestamp: new Date().toISOString(),
            type: "upload",
            level: "error",
            summary: `上传失败: ${entry.name} - ${info.summary}`,
            raw: `[${transportLabel}] Failed status=${info.status || "unknown"} category=${info.category} retryable=${info.retryable} path=${redactRemotePathForDisplay(originalRemoteFile)}: ${info.summary}`,
            simpleVisible: true,
          });
          throw uploadError;
        }

        uploadedName = compatibilityName;
        uploadedRemoteFile = remotePath.replace(/\/$/, "") + "/" + compatibilityName;
        console.warn(`[${transportLabel}] Retrying with compatible remote name ${entry.name} -> ${compatibilityName}`);
        logger.push({
          timestamp: new Date().toISOString(),
          type: "upload",
          level: "warn",
          summary: `文件名兼容重试: ${entry.name} → ${compatibilityName}`,
          raw: `[${transportLabel}] Retrying with compatible remote name ${entry.name} -> ${compatibilityName}`,
          simpleVisible: true,
        });
        try {
          transferResult = await putAndVerifyLocalFile(
            config,
            client,
            localRoot,
            localFile,
            uploadedRemoteFile,
            stat,
            options.verificationDelaysMs,
            guardPut,
            false,
            resolver,
            profile,
            {putAccepted:()=>checkpoint(uploadedName,'accepted')},
          );
        } catch (compatibilityError) {
          const finalError = await toUploadOperationError(compatibilityError, uploadedRemoteFile);
          promoteProgressive405ToSessionFailure(finalError, uploadedFiles.length, preparedEntries.length);
          const info = finalError.uploadFailure;
          console.error(`[${transportLabel}] Compatible-name upload failed status=${info.status || "unknown"} category=${info.category} path=${redactRemotePathForDisplay(uploadedRemoteFile)}: ${info.summary}`);
          logger.push({
            timestamp: new Date().toISOString(),
            type: "upload",
            level: "error",
            summary: `兼容文件名上传失败: ${compatibilityName} - ${info.summary}`,
            raw: `[${transportLabel}] Compatible-name upload failed status=${info.status || "unknown"} category=${info.category} retryable=${info.retryable} path=${redactRemotePathForDisplay(uploadedRemoteFile)}: ${info.summary}`,
            simpleVisible: true,
          });
          throw finalError;
        }
      }

      options.assertCurrent?.();
      if (transferResult.verificationStatus === 'verified' && (transferResult.putAccepted || receipts.get(entry.relativePath)?.state === 'accepted')) {
        checkpoint(uploadedName,'verified');
      }
      reservedRemoteNames.add(uploadedName);
      const awaitingVerification = transferResult.verificationStatus === "awaiting_verification";
      logger.push({
        timestamp: new Date().toISOString(),
        type: "upload",
        level: "info",
        summary: awaitingVerification
          ? `上传已接受，等待远端确认: ${entry.name}`
          : (transferResult.skippedUpload
            ? `远端文件已存在，跳过重复上传: ${entry.name}`
            : (uploadedName === entry.name ? `上传完成: ${entry.name}` : `上传完成: ${entry.name}（远端 ${uploadedName}）`)),
        raw: awaitingVerification
          ? `[${transportLabel}] PUT accepted; awaiting remote visibility for ${uploadedName}`
          : `[${transportLabel}] Upload verified for ${entry.name} as ${uploadedName}${transferResult.skippedUpload ? " (preflight)" : ""}`,
        simpleVisible: true,
      });

      const uploadMetadata = options.filenameMetadataByPath?.[entry.relativePath.replace(/\\/g, "/")];
      const { mediaMetadata, ...filenameMetadata } = uploadMetadata || {};
      uploadedFiles.push({
        name: uploadedName,
        path: uploadedRemoteFile,
        size: stat.size,
        qualityProfile,
        mediaMetadata,
        localRelativePath: entry.relativePath,
        filenameMetadata: uploadMetadata ? filenameMetadata : undefined,
        verificationStatus: transferResult.verificationStatus,
        putCompletedAt: transferResult.putAccepted ? new Date().toISOString() : undefined,
        verifyAttempts: transferResult.verificationStatus === "verified" ? 1 : 0,
        nextVerifyAt: transferResult.verificationStatus === "awaiting_verification"
          ? new Date(Date.now() + 2_000).toISOString()
          : undefined,
      });
  }

  if (uploadedFiles.length === 0) {
    const emptyError = withUploadErrorMetadata(new Error(`Local upload directory contains no files: ${localDir}`), { status: 422 });
    throw new UploadOperationError(classifyUploadError(emptyError, remotePath));
  }

  await reuse.verify();
  const allVerified = uploadedFiles.every((file) => file.verificationStatus === "verified");
  return {
    remotePath,
    files: uploadedFiles,
    allVerified,
    disposition: groupDecision.kind === "resume_current_session" ? "resumed_current_session" : "uploaded",
  };
}

interface TransactionalPreparedEntry {
  relativePath: string;
  localFile: string;
  stat: fs.Stats;
  sessionFile: TransferSessionFileRecord;
}

function transferFileRecord(
  entry: Pick<TransactionalPreparedEntry, "relativePath" | "sessionFile"> & { stat: Pick<fs.Stats, "size"> },
  config: AppConfig,
  metadata?: UploadFileMetadata,
  status: RemoteFileRecord["verificationStatus"] = "awaiting_verification",
): RemoteFileRecord {
  return {
    name: entry.sessionFile.name,
    path: entry.sessionFile.finalPath,
    size: entry.stat.size,
    qualityProfile: buildRemoteFileQualityProfile(config),
    mediaMetadata: metadata?.mediaMetadata,
    localRelativePath: entry.relativePath,
    filenameMetadata: metadata ? (() => {
      const { mediaMetadata: _mediaMetadata, ...filenameMetadata } = metadata;
      return filenameMetadata;
    })() : undefined,
    verificationStatus: status,
    putCompletedAt: entry.sessionFile.putAcceptedAt ? new Date(entry.sessionFile.putAcceptedAt).toISOString() : undefined,
    verifyAttempts: entry.sessionFile.attempts,
    nextVerifyAt: status === "awaiting_verification" ? new Date(Date.now() + 2_000).toISOString() : undefined,
    lastError: entry.sessionFile.lastError,
  };
}

async function inspectPathForExpectedSize(
  client: RemoteDirectoryClient,
  remotePath: string,
  expectedSize: number,
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
) {
  const result = await inspectRemoteFile(client, remotePath, resolver, "always");
  if (result.status === "missing") return result;
  if (result.status === "unknown") {
    const unknown = withUploadErrorMetadata(new Error("远端上传目标状态无法确认"), { status: 409 });
    throw unknown;
  }
  if (result.directory) {
    const directoryConflict = withUploadErrorMetadata(new Error("Remote upload target is a directory"), { status: 409 });
    throw directoryConflict;
  }
  if (result.size !== expectedSize) {
    const mismatch = withUploadErrorMetadata(new Error(`Remote size conflict: expected ${expectedSize}, received ${result.size ?? "unknown"}`), { status: 409 });
    throw mismatch;
  }
  return result;
}

async function preflightUploadGroup(
  client: RemoteDirectoryClient,
  entries: Array<{ remoteFile: string; expectedSize: number; currentSessionPutAccepted: boolean; confirmContent?: () => Promise<boolean> }>,
  options: UploadOptions,
  resolver: RemoteFileResolver = createRemoteFileResolver(client),
) {
  const intent = options.uploadIntent || (options.historyOnly ? "history_upload" : "normal_backup");
  const inspectTarget = async (remoteFile: string, fallback: 'always' | 'risk_only') => {
    const observed = await inspectRemoteFile(client, remoteFile, resolver, fallback);
    if (observed.status === 'unknown' && observed.failure
      && ['transient', 'permission'].includes(observed.failure.category)) {
      throw withUploadErrorMetadata(new Error('远端上传目标暂时无法核验'), {
        status: observed.failure.status ?? (observed.failure.category === 'permission' ? 403 : 503),
        remoteFailure: observed.failure, retryAfterMs: observed.failure.retryAfterMs,
      });
    }
    return observed;
  };
  const existingArchiveObservations = [];
  if (intent === "normal_backup" && options.existingArchiveProof) {
    for (const file of options.existingArchiveProof.files) {
      const observed = await inspectTarget(file.path, 'always');
      const { path: _observedPath, ...observation } = observed;
      existingArchiveObservations.push({ path: file.path, ...observation });
    }
  }
  const targets = [];
  for (const entry of entries) {
    const observed = await inspectTarget(entry.remoteFile, 'risk_only');
    if (options.candidateProgress && observed.status === 'missing' && entry.currentSessionPutAccepted) {
      throw Object.assign(new Error('已收到上传回执，等待候选文件可见'), {status:503});
    }
    if (options.candidateProgress && observed.status === 'exists' && !entry.currentSessionPutAccepted) {
      throw new UploadPreflightConflictError('UPLOAD_UNKNOWN_SAME_SIZE_TARGET','候选目录有未确认的文件，请复核后继续');
    }
    const currentSessionContentVerified = intent === 'normal_backup' && !options.existingArchiveProof
      && !entry.currentSessionPutAccepted && observed.status === 'exists' && !observed.directory
      && observed.size === entry.expectedSize && entry.confirmContent
      ? await entry.confirmContent() : false;
    targets.push({
      path: entry.remoteFile,
      expectedSize: entry.expectedSize,
      currentSessionPutAccepted: entry.currentSessionPutAccepted,
      currentSessionContentVerified,
      observed: { ...observed, path: entry.remoteFile },
    });
  }
  return decideUploadGroupPreflight({
    intent,
    existingArchiveProof: options.existingArchiveProof,
    existingArchiveObservations,
    targets,
    legacyConflictSideEffectsStarted: options.legacyConflictSideEffectsStarted,
  });
}

async function uploadWithTransferSession(
  localDir: string,
  remotePath: string,
  config: AppConfig,
  options: UploadOptions,
): Promise<UploadResult> {
  const store = options.transferSessionStore!;
  const client = options.client || buildDavClient(config);
  const profile = getRemoteBackendProfile(config);
  const resolver = createRemoteFileResolver(client, profile);
  const bvid = String(options.bvid || "");
  if (!bvid && !options.sessionId) throw new Error("Transactional upload requires a BVID or session id");
  const previousSession = options.sessionId ? store.get(options.sessionId) : null;
  let contentReader: RemoteContentReader | undefined;
  const assertSessionCurrent = (sessionId: string, generation: number) => {
    options.assertCurrent?.();
    const current = store.assertGeneration(sessionId, generation);
    if (current.phase === 'superseded') throw new Error('Upload session was superseded during content verification');
    return current;
  };
  const confirmContent = async (file: TransferSessionFileRecord) => {
    const session = assertSessionCurrent(file.sessionId, file.generation);
    const expected = contentProofForFile(options.uploadContentProof, session, file);
    if (!expected) return false;
    contentReader ??= createRemoteContentReader(config);
    const remote = await contentReader(file.finalPath);
    assertSessionCurrent(session.id, session.generation);
    const current = store.getFile(session.id, file.relativePath, session.generation);
    if (!current || current.finalPath !== file.finalPath || current.expectedSize !== file.expectedSize) {
      throw new Error('Upload file identity changed during content verification');
    }
    return remote !== null && remote.size === expected.size && remote.md5 === expected.md5;
  };
  if (previousSession && options.resumeOnly && !options.allowReupload && !options.reuploadAuthorizedFiles?.length) {
    const session = store.assertGeneration(previousSession.id, options.sessionGeneration);
    if (session.allowReupload) store.updateSession(session.id, { allowReupload: false }, session.generation);
    const recorded = store.listFiles(session.id, session.generation);
    if (recorded.length === 0) throw new Error("Upload session has no current-generation files");
    const finalFiles: RemoteFileRecord[] = [];
    const pendingChecks: UploadResult["pendingChecks"] = [];
    for (const file of recorded) {
      let observed: Awaited<ReturnType<typeof inspectPathForExpectedSize>>;
      try {
        observed = await inspectPathForExpectedSize(client, file.finalPath, file.expectedSize, resolver);
        if (observed.status === "exists" && !file.putAcceptedAt && !await confirmContent(file)) {
          throw new UploadPreflightConflictError("UPLOAD_UNKNOWN_SAME_SIZE_TARGET", "远端同大小文件缺少本次PUT证明，不能确认上传成功");
        }
      } catch (error) {
        assertSessionCurrent(session.id, session.generation);
        throw await toUploadOperationError(error, file.finalPath);
      }
      assertSessionCurrent(session.id, session.generation);
      const verified = observed.status === "exists";
      store.updateFile(session.id, file.relativePath, {
        status: verified ? "verified" : "awaiting_remote",
        verifiedAt: verified ? Date.now() : null,
        nextCheckAt: verified ? null : Date.now() + 2_000,
        lastError: verified ? null : file.putAcceptedAt ? "等待远端确认，未重复上传"
          : file.lastError || "上传结果未确认，未重复上传",
      }, session.generation);
      finalFiles.push(transferFileRecord({ relativePath: file.relativePath, stat: { size: file.expectedSize }, sessionFile: store.getFile(session.id, file.relativePath, session.generation)! }, config, options.filenameMetadataByPath?.[file.relativePath], verified ? "verified" : "awaiting_verification"));
      if (!verified) pendingChecks.push({ remoteFile: file.finalPath, finalFile: file.finalPath, expectedSize: file.expectedSize, localRelativePath: file.relativePath });
    }
    const allVerified = pendingChecks.length === 0;
    const phase = allVerified && !options.deferSessionCompletion ? "completed" : "awaiting_remote";
    store.updateSession(session.id, { phase, completedAt: phase === "completed" ? Date.now() : null }, session.generation);
    return { remotePath: session.remotePath, files: finalFiles, allVerified, sessionId: session.id, sessionGeneration: session.generation, phase, pendingChecks };
  }
  const localRoot = path.resolve(localDir);
  const requestedFiles = options.files || (previousSession ? store.listFiles(previousSession.id, options.sessionGeneration).map((file) => file.relativePath) : []);
  const uploadEntries = requestedFiles.length > 0
    ? requestedFiles.map((relativePath) => ({ relativePath, name: path.basename(relativePath) }))
    : (await fs.promises.readdir(localDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => ({ relativePath: entry.name, name: entry.name }));
  const validatedEntries: Array<{ relativePath: string; name: string; localFile: string; stat: fs.Stats }> = [];
  for (const entry of uploadEntries) {
    const localFile = path.resolve(localDir, entry.relativePath);
    let stat: fs.Stats;
    try {
      if (localFile === localRoot || !localFile.startsWith(`${localRoot}${path.sep}`)) throw new Error("Unsafe local path");
      stat = await inspectLocalUploadPath(localRoot, localFile);
      if (!stat.isFile() || stat.size <= 0) throw new Error("Invalid local output");
    } catch (cause) {
      const error = withUploadErrorMetadata(new Error(`Local upload file is missing or invalid: ${entry.relativePath}`), {
        status: 422,
        cause,
      });
      throw new UploadOperationError(classifyUploadError(error, remotePath));
    }
    validatedEntries.push({ ...entry, localFile, stat });
  }
  if (validatedEntries.length === 0) {
    const error = withUploadErrorMetadata(new Error("Local upload directory contains no files"), { status: 422 });
    throw new UploadOperationError(classifyUploadError(error, remotePath));
  }
  const session = store.ensurePrepared({
    sessionId: options.sessionId,
    dedupeKey: options.sessionDedupeKey || `upload:${options.userId || "video"}:${options.mediaId || 0}:${bvid}:${remotePath}:${options.historySnapshotAt || "main"}`,
    bvid,
    userId: options.userId,
    mediaId: options.mediaId,
    localDir,
    remotePath,
    historyOnly: options.historyOnly,
    historySnapshotAt: options.historySnapshotAt,
    expectedGeneration: options.sessionGeneration,
  }, validatedEntries.map((entry) => ({ relativePath: entry.relativePath, name: entry.name, expectedSize: entry.stat.size })), options.onPreparedSession);
  const sessionGeneration = session.generation;
  // Re-upload permission belongs to individual files on the leased upload
  // job. The old session-wide flag is cleared and never used as authority.
  if (session.allowReupload) {
    store.updateSession(session.id, { allowReupload: false }, sessionGeneration);
  }
  const legacyAllowReupload = options.allowReupload === true;
  const reuploadAuthorizedFiles = new Set(
    (options.reuploadAuthorizedFiles || []).map((value) => String(value || "").replace(/\\/g, "/"))
  );

  const preparedEntries: TransactionalPreparedEntry[] = validatedEntries.map((entry) => ({
    ...entry, sessionFile: store.getFile(session.id, entry.relativePath, sessionGeneration)!,
  }));

  const reuse = createUploadReuse(config, options.assertCurrent, options.readRemoteContent);
  const canRead = !options.client || !!options.readRemoteContent;
  let groupDecision: UploadGroupPreflightDecision;
  try {
    groupDecision = await preflightUploadGroup(
      client,
      preparedEntries.map((entry) => ({
        remoteFile: entry.sessionFile.finalPath,
        expectedSize: entry.stat.size,
        currentSessionPutAccepted: Boolean(entry.sessionFile.putAcceptedAt),
        confirmContent: () => options.uploadContentProof || !canRead || options.resumeOnly
          ? confirmContent(entry.sessionFile)
          : reuse.match(entry.localFile, entry.stat, entry.sessionFile.finalPath),
      })),
      options,
      resolver,
    );
    assertSessionCurrent(session.id, sessionGeneration);
    if (groupDecision.kind === "retain_existing") {
      store.supersede(session.id, sessionGeneration);
      return {
        remotePath: groupDecision.proof.remotePath,
        files: groupDecision.proof.files.map((file) => ({ ...file })),
        allVerified: true,
        sessionId: session.id,
        sessionGeneration,
        phase: "superseded",
        disposition: "retained_existing_archive",
        retainedProof: groupDecision.proof,
      };
    }
    await ensureRemoteDir(client, remotePath, profile);
  } catch (error) {
    assertSessionCurrent(session.id, sessionGeneration);
    store.updateSession(session.id, { phase: "failed", lastError: sanitizeUploadText(String(errorRecord(error).message || error)) }, sessionGeneration);
    throw await toUploadOperationError(error, remotePath);
  }

  const uploadStartLimiter = options.uploadStartLimiter || sharedUploadStartLimiter;
  const beforePut = () => uploadStartLimiter.wait(Number(config.uploadFileIntervalSeconds || 0) * 1000);
  const verificationDelays = options.verificationDelaysMs || [0, 500, 1500];
  const uploadIntent = options.uploadIntent || (options.historyOnly ? "history_upload" : "normal_backup");
  const acceptedExistingPaths = new Set(groupDecision.acceptedExistingPaths);
  const finalFiles: RemoteFileRecord[] = [];
  const pendingChecks: UploadResult["pendingChecks"] = [];
  const reservedRemoteNames = new Set(preparedEntries.map((entry) => entry.sessionFile.name));
  store.updateSession(session.id, { phase: "uploading", lastError: null }, sessionGeneration);

  for (const prepared of preparedEntries) {
    const entry = prepared;
    let sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration) || entry.sessionFile;
    const metadata = options.filenameMetadataByPath?.[entry.relativePath.replace(/\\/g, "/")];
    try {
      let finalResult: Awaited<ReturnType<typeof inspectRemoteFile>>;
      finalResult = await inspectPathForExpectedSize(client, sessionFile.finalPath, entry.stat.size, resolver);
      if (finalResult.status === "exists") {
        const normalizedFinalPath = sessionFile.finalPath.replace(/\\/g, "/");
        if (uploadIntent === "normal_backup"
          && !sessionFile.putAcceptedAt
          && !acceptedExistingPaths.has(normalizedFinalPath)
          && !await confirmContent(sessionFile)) {
          throw new UploadPreflightConflictError(
            "UPLOAD_UNKNOWN_SAME_SIZE_TARGET",
            "远端目标在整组预检后出现同名同大小文件，但缺少本次Session的PUT证明",
          );
        }
        assertSessionCurrent(session.id, sessionGeneration);
        store.updateFile(session.id, entry.relativePath, {
          status: "verified",
          verifiedAt: Date.now(),
          lastError: null,
          nextCheckAt: null,
        }, sessionGeneration);
        sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
        finalFiles.push(transferFileRecord({ ...entry, sessionFile }, config, metadata, "verified"));
        continue;
      }

      const hasPriorPut = Boolean(sessionFile.putAcceptedAt);
      const hasReuploadAuthorization = legacyAllowReupload || reuploadAuthorizedFiles.has(entry.relativePath.replace(/\\/g, "/"));
      const mayPut = (!options.resumeOnly && !hasPriorPut) || hasReuploadAuthorization;
      if (!mayPut) {
        const now = Date.now();
        store.updateFile(session.id, entry.relativePath, {
          status: "awaiting_remote",
          nextCheckAt: now + 2_000,
          lastError: hasPriorPut
            ? "PUT 已接受，但正式文件暂不可见；未自动重复上传"
            : "仅确认模式未执行PUT，等待正式文件可见",
        }, sessionGeneration);
        sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
        finalFiles.push(transferFileRecord({ ...entry, sessionFile }, config, metadata));
        pendingChecks.push({ remoteFile: sessionFile.finalPath, expectedSize: entry.stat.size, finalFile: sessionFile.finalPath, localRelativePath: entry.relativePath });
        continue;
      }

      store.updateFile(session.id, entry.relativePath, {
        status: "uploading",
        attempts: sessionFile.attempts + 1,
        lastError: null,
      }, sessionGeneration);
      let reuploadPermissionConsumed = false;
      const beforeAuthorizedPut = async () => {
        if (options.resumeOnly && !reuploadPermissionConsumed) {
          const granted = legacyAllowReupload
            || Boolean(options.consumeReuploadPermission?.(entry.relativePath.replace(/\\/g, "/")));
          if (!granted) {
            const permissionError = withUploadErrorMetadata(new Error("Re-upload permission is no longer available for this file"), {
              status: 409,
              code: "UPLOAD_REUPLOAD_PERMISSION_MISSING",
            });
            throw permissionError;
          }
          reuploadPermissionConsumed = true;
        }
        await beforePut();
      };
      let transfer: Awaited<ReturnType<typeof putAndVerifyLocalFile>>;
      const checkpoints = {
        contentRead: options.onFileContentRead ? (md5: string) => {
          assertSessionCurrent(session.id, sessionGeneration);
          options.onFileContentRead!({ sessionId: session.id, generation: sessionGeneration,
            relativePath: entry.relativePath, finalPath: sessionFile.finalPath, size: entry.stat.size, md5 });
        } : undefined,
        putAccepted: () => {
          assertSessionCurrent(session.id, sessionGeneration);
          if (!store.updateFile(session.id, entry.relativePath, { putAcceptedAt: Date.now() }, sessionGeneration)) {
            throw new Error('Upload file disappeared before PUT checkpoint');
          }
        },
      };
      try {
        transfer = await putAndVerifyLocalFile(
          config,
          client,
          localRoot,
          entry.localFile,
          sessionFile.finalPath,
          entry.stat,
          verificationDelays,
          beforeAuthorizedPut,
           uploadIntent !== "normal_backup"
             || Boolean(sessionFile.putAcceptedAt)
             || acceptedExistingPaths.has(sessionFile.finalPath.replace(/\\/g, "/")),
           resolver,
           profile,
           checkpoints,
        );
      } catch (error) {
        assertSessionCurrent(session.id, sessionGeneration);
        const uploadError = await toUploadOperationError(error, sessionFile.finalPath);
        assertSessionCurrent(session.id, sessionGeneration);
        const compatibilityName = await chooseCompatibilityName(uploadError, sessionFile.name, session.remotePath, reservedRemoteNames, resolver);
        if (!compatibilityName) throw uploadError;
        const compatibilityPath = joinRemotePath(session.remotePath, compatibilityName);
        assertSessionCurrent(session.id, sessionGeneration);
        store.updateFile(session.id, entry.relativePath, {
          name: compatibilityName,
          stagingPath: compatibilityPath,
          finalPath: compatibilityPath,
          putAcceptedAt: null,
          verifiedAt: null,
          status: "uploading",
        }, sessionGeneration);
        sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
        reservedRemoteNames.add(compatibilityName);
        try {
          transfer = await putAndVerifyLocalFile(
            config,
            client,
            localRoot,
            entry.localFile,
            compatibilityPath,
            entry.stat,
            verificationDelays,
            beforeAuthorizedPut,
           false,
           resolver,
           profile,
           checkpoints,
          );
        } catch (compatibilityError) {
          throw await toUploadOperationError(compatibilityError, compatibilityPath);
        }
      }
      assertSessionCurrent(session.id, sessionGeneration);
      sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
      if (transfer.verificationStatus === "awaiting_verification") {
        const now = Date.now();
        store.updateFile(session.id, entry.relativePath, {
          status: "awaiting_remote",
          putAcceptedAt: sessionFile.putAcceptedAt || (transfer.putAccepted ? now : undefined),
          nextCheckAt: now + 2_000,
          lastError: transfer.putAccepted
            ? "PUT 已接受，等待正式文件可见"
            : "远端已有目标，等待正式文件可见",
        }, sessionGeneration);
        sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
        finalFiles.push(transferFileRecord({ ...entry, sessionFile }, config, metadata));
        pendingChecks.push({ remoteFile: sessionFile.finalPath, expectedSize: entry.stat.size, finalFile: sessionFile.finalPath, localRelativePath: entry.relativePath });
        continue;
      }
      store.updateFile(session.id, entry.relativePath, {
        status: "verified",
        putAcceptedAt: sessionFile.putAcceptedAt || (transfer.putAccepted ? Date.now() : undefined),
        verifiedAt: Date.now(),
        nextCheckAt: null,
        lastError: null,
      }, sessionGeneration);
      sessionFile = store.getFile(session.id, entry.relativePath, sessionGeneration)!;
      finalFiles.push(transferFileRecord({ ...entry, sessionFile }, config, metadata, "verified"));
    } catch (error) {
      assertSessionCurrent(session.id, sessionGeneration);
      store.updateFile(session.id, entry.relativePath, {
        status: "failed",
        lastError: sanitizeUploadText(String(errorRecord(error).message || error)),
        nextCheckAt: null,
      }, sessionGeneration);
      store.updateSession(session.id, { phase: "failed", lastError: sanitizeUploadText(String(errorRecord(error).message || error)) }, sessionGeneration);
      throw await toUploadOperationError(error, entry.sessionFile.finalPath);
    }
  }

  await reuse.verify();
  assertSessionCurrent(session.id, sessionGeneration);
  const allVerified = finalFiles.length === preparedEntries.length && finalFiles.every((file) => file.verificationStatus === "verified");
  const phase: TransferSessionPhase = allVerified && !options.deferSessionCompletion
    ? "completed"
    : "awaiting_remote";
  store.updateSession(session.id, { phase, completedAt: phase === "completed" ? Date.now() : null, lastError: allVerified ? null : "等待远端确认" }, sessionGeneration);
  return {
    remotePath,
    files: finalFiles,
    allVerified,
    sessionId: session.id,
    sessionGeneration,
    phase,
    pendingChecks,
    disposition: groupDecision.kind === "resume_current_session" ? "resumed_current_session" : "uploaded",
  };
}

export async function uploadWithAList(localDir: string, remotePath: string, config: AppConfig, options: UploadOptions = {}) {
  if (!options.transferSessionStore) return uploadWithAListDirect(localDir, remotePath, config, options);
  return uploadWithTransferSession(localDir, remotePath, config, options);
}

export async function resumeUploadSession(
  config: AppConfig,
  transferSessionStore: TransferSessionRepository,
  sessionId: string,
  options: Omit<UploadOptions, "transferSessionStore" | "sessionId"> = {},
) {
  const session = transferSessionStore.get(sessionId);
  if (!session) throw new Error("Upload session does not exist");
  return uploadWithTransferSession(session.localDir, session.remotePath, config, {
    ...options,
    transferSessionStore,
    sessionId,
    sessionGeneration: options.sessionGeneration,
    bvid: session.bvid,
    userId: session.userId,
    mediaId: session.mediaId,
    historyOnly: session.historyOnly,
    historySnapshotAt: session.historySnapshotAt,
    allowReupload: options.allowReupload === true,
    resumeOnly: options.resumeOnly !== false,
    files: options.files || transferSessionStore.listFiles(sessionId, session.generation).map((file) => file.relativePath),
  });
}

export async function verifyRemoteFiles(
  config: AppConfig,
  files: RemoteFileRecord[]
): Promise<{ ok: boolean; missing: string[]; unknown: string[]; failures: Record<string, RemoteFailureInfo>; retryAfterMs?: number }> {
  if (files.length === 0) {
    return { ok: false, missing: ["<no uploaded files recorded>"], unknown: [], failures: {} };
  }
  const client = buildDavClient(config);
  const resolver = createRemoteFileResolver(client, getRemoteBackendProfile(config));
  const missing: string[] = [];
  const unknown: string[] = [];
  const failures: Record<string, RemoteFailureInfo> = {};
  let retryAfterMs: number | undefined;
  for (const file of files) {
    try {
      const observed = await resolver.inspect(file.path, { fallback: "always" });
      if (observed.status === "unknown") {
        unknown.push(file.path);
        if (observed.failure) {
          failures[file.path] = observed.failure;
          if (observed.failure.retryAfterMs !== undefined) {
            retryAfterMs = Math.max(retryAfterMs || 0, observed.failure.retryAfterMs);
          }
        }
        continue;
      }
      if (observed.status !== "exists"
        || observed.directory
        || (typeof file.size === "number" && (!Number.isFinite(observed.size) || observed.size !== file.size))) {
        missing.push(file.path);
      }
    } catch (error) {
      if (error instanceof RemoteFileResolutionConflictError) throw error;
      unknown.push(file.path);
    }
  }
  return {
    ok: missing.length === 0 && unknown.length === 0,
    missing,
    unknown,
    failures,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

export async function inspectRemoteFileSize(
  config: AppConfig,
  remotePath: string,
  expectedSize: number
): Promise<{
  status: "verified" | "missing" | "mismatch" | "unknown";
  remoteSize?: number;
  parentStatus?: "visible" | "missing" | "unknown";
  failure?: RemoteFailureInfo;
}> {
  const client = buildDavClient(config);
  const resolver = createRemoteFileResolver(client, getRemoteBackendProfile(config));
  const observed = await resolver.inspect(remotePath, { fallback: "always" });
  if (observed.status === "missing") return { status: "missing", parentStatus: observed.parentStatus };
  if (observed.status === "unknown") return { status: "unknown", parentStatus: observed.parentStatus, failure: observed.failure };
  if (!observed.directory && Number.isFinite(observed.size) && observed.size === expectedSize) {
    return { status: "verified", remoteSize: observed.size, parentStatus: observed.parentStatus };
  }
  return {
    status: "mismatch",
    remoteSize: Number.isFinite(observed.size) ? observed.size : undefined,
    parentStatus: observed.parentStatus,
  };
}

/** Batch rename files on remote storage via WebDAV MOVE */
export interface RemoteListedFile {
  name: string;
  accessPath: string;
  accessDir: string;
  strictPath?: string;
  strictDir?: string;
  size?: number;
}

export interface RemoteDirectoryListingClient {
  getDirectoryContents(path: string): Promise<unknown>;
}

export interface RenameRemoteItem {
  bvid?: string;
  oldPath: string;
  newPath: string;
  expectedSize?: number;
  /** Access spelling observed by the server for escaped WebDAV names. */
  sourceAccessPath?: string;
}

/** List remote directory contents */
export async function listRemoteDir(config: AppConfig, remotePath: string): Promise<string[]> {
  const client = buildDavClient(config);
  const items = await client.getDirectoryContents(remotePath) as unknown;
  if (!Array.isArray(items)) throw new Error("远端目录响应格式无效");
  const names: string[] = [];
  for (const item of items) {
    try {
      const normalized = normalizeRemoteDirectoryEntry(remotePath, item);
      if (normalized.type === "file" && normalized.name) names.push(normalized.name);
    } catch (error) {
      console.debug('[WebDAV] ignored a malformed unrelated directory entry', error);
    }
  }
  return names;
}

export async function listRemoteFilesRecursive(
  config: AppConfig,
  rootPath: string,
  options: {
    maxDepth?: number;
    maxFiles?: number;
    maxEntries?: number;
    maxDirectories?: number;
    concurrency?: number;
    skippedLimit?: number;
  } = {},
  clientOverride?: RemoteDirectoryListingClient
): Promise<{
  files: RemoteListedFile[];
  skipped: Array<{ path: string; reason: string }>;
  skippedTotal: number;
  skippedByReason: Record<string, number>;
  complete: boolean;
  scannedEntries: number;
  scannedDirectories: number;
}> {
  const client = clientOverride || buildDavClient(config);
  const root = normalizeRemotePath(rootPath, { allowTrailingSlash: true });
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 4));
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? 2000));
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? Math.max(10_000, Math.min(500_000, maxFiles * 5))));
  const maxDirectories = Math.max(1, Math.floor(options.maxDirectories ?? Math.max(1_000, Math.min(50_000, maxFiles))));
  const files: RemoteListedFile[] = [];
  const skipped = new SkippedPreviewCollector<{ path: string; reason: string }>(options.skippedLimit);
  let complete = true;
  const videoExt = /\.(mp4|mkv|flv|mov|m4v)$/i;
  const tempExt = /\.(part|tmp|download)$/i;
  let scannedEntries = 0;
  let scannedDirectories = 1;
  let entryLimitReported = false;
  let directoryLimitReported = false;
  const visitedDirectories = new Set<string>([normalizeRemoteLookupPath(root)]);

  function markEntryLimit(dir: string) {
    complete = false;
    if (!entryLimitReported) {
      skipped.add({ path: dir, reason: `扫描条目数量超过上限 ${maxEntries}` });
      entryLimitReported = true;
    }
  }

  function markDirectoryLimit(dir: string) {
    complete = false;
    if (!directoryLimitReported) {
      skipped.add({ path: dir, reason: `扫描目录数量超过上限 ${maxDirectories}` });
      directoryLimitReported = true;
    }
  }

  type DirectoryTask = { dir: string; depth: number };

  async function readDirectory(dir: string) {
    try {
      const items = await client.getDirectoryContents(dir) as unknown;
      if (!Array.isArray(items)) throw new Error("远端目录响应格式无效");
      return items;
    } catch (error) {
      complete = false;
      skipped.add({ path: dir, reason: `远端目录读取失败：${String(errorRecord(error).message || error)}` });
      return null;
    }
  }

  function processDirectoryItems(dir: string, depth: number, items: unknown[]) {
    const children: DirectoryTask[] = [];
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      if (scannedEntries >= maxEntries) {
        markEntryLimit(dir);
        return children;
      }
      scannedEntries += 1;
      const item = items[itemIndex];
      let normalized;
      try {
        normalized = normalizeRemoteDirectoryEntry(dir, item);
      } catch (error) {
        complete = false;
        skipped.add({ path: dir, reason: `远端条目解析失败：${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      if (files.length >= maxFiles) {
        complete = false;
        skipped.add({ path: dir, reason: `扫描数量超过上限 ${maxFiles}` });
        return children;
      }
      const itemPath = normalized.path;
      const name = normalized.name;
      if (!name) continue;
      if (normalized.type === "directory") {
        let strictDirectory: string;
        try {
          strictDirectory = normalizeRemotePath(itemPath, { allowTrailingSlash: true });
        } catch {
          complete = false;
          skipped.add({ path: dir, reason: "特殊目录名无法安全映射，已跳过该目录" });
          continue;
        }
        if (depth >= maxDepth) {
          complete = false;
          skipped.add({ path: strictDirectory, reason: `超过最大扫描深度 ${maxDepth}` });
          continue;
        }
        const directoryKey = normalizeRemoteLookupPath(strictDirectory);
        if (visitedDirectories.has(directoryKey)) {
          complete = false;
          skipped.add({ path: strictDirectory, reason: "远端目录重复出现，已跳过重复遍历" });
          continue;
        }
        if (scannedDirectories >= maxDirectories) {
          markDirectoryLimit(strictDirectory);
          continue;
        }
        visitedDirectories.add(directoryKey);
        scannedDirectories += 1;
        if (scannedDirectories >= maxDirectories) markDirectoryLimit(strictDirectory);
        children.push({ dir: itemPath, depth: depth + 1 });
        continue;
      }
      if (!videoExt.test(name)) {
        skipped.add({ path: itemPath, reason: "不是支持的视频文件" });
        continue;
      }
      if (tempExt.test(name)) {
        skipped.add({ path: itemPath, reason: "临时下载文件" });
        continue;
      }
      let strictPath: string | undefined;
      try {
        strictPath = normalizeRemotePath(itemPath);
      } catch {
        strictPath = undefined;
      }
      files.push({
        name,
        accessPath: itemPath,
        accessDir: remoteLookupDirname(itemPath),
        ...(strictPath ? { strictPath, strictDir: remoteDirname(strictPath) } : {}),
        size: normalized.size,
      });
    }
    if (scannedEntries >= maxEntries) markEntryLimit(dir);
    return children;
  }

  async function walk(dir: string, depth: number) {
    if (files.length >= maxFiles || scannedEntries >= maxEntries) {
      complete = false;
      return;
    }
    const items = await readDirectory(dir);
    if (!items) return;
    const children = processDirectoryItems(dir, depth, items);
    for (const child of children) await walk(child.dir, child.depth);
  }

  async function walkConcurrent() {
    const concurrency = Math.max(2, Math.min(8, Math.floor(options.concurrency || 2)));
    let frontier: DirectoryTask[] = [{ dir: root, depth: 0 }];
    while (frontier.length > 0 && files.length < maxFiles && scannedEntries < maxEntries) {
      const next: DirectoryTask[] = [];
      for (let offset = 0; offset < frontier.length && files.length < maxFiles; offset += concurrency) {
        const batch = frontier.slice(offset, offset + concurrency);
        const results = await Promise.all(batch.map(async (task) => ({ task, items: await readDirectory(task.dir) })));
        for (const result of results) {
          if (result.items) next.push(...processDirectoryItems(result.task.dir, result.task.depth, result.items));
        }
      }
      frontier = next;
    }
    if (frontier.length > 0 && (files.length >= maxFiles || scannedEntries >= maxEntries)) complete = false;
  }

  if (Number(options.concurrency || 1) > 1) await walkConcurrent();
  else await walk(root, 0);
  return { files, ...skipped.snapshot(), complete, scannedEntries, scannedDirectories };
}

export async function batchRenameRemotePaths(
  config: AppConfig,
  items: RenameRemoteItem[],
  clientOverride?: {
    exists?(path: string): Promise<boolean>;
    stat?(path: string): Promise<unknown>;
    getDirectoryContents?(path: string): Promise<unknown>;
    moveFile(path: string, target: string, options?: Record<string, unknown>): Promise<unknown>;
    copyFile?(path: string, target: string, options?: Record<string, unknown>): Promise<unknown>;
    putFileContents?(path: string, data: unknown, options?: Record<string, unknown>): Promise<unknown>;
    deleteFile?(path: string): Promise<unknown>;
  }
): Promise<{
  success: number;
  failed: number;
  results: Array<{
    oldPath: string;
    newPath: string;
    ok: boolean;
    status: "renamed" | "rolled_back" | "stranded" | "conflict" | "missing";
    actualPath?: string;
    observedPaths: string[];
    error?: string;
  }>;
}> {
  const client = clientOverride || buildDavClient(config);
  const resolver = typeof client.stat === "function"
    && typeof client.getDirectoryContents === "function"
    ? createRemoteFileResolver(client, getRemoteBackendProfile(config))
    : undefined;
  const operationId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const root = normalizeRemotePath(config.alistDest || "/bili-backup/videos", { allowTrailingSlash: true });
  const prepared = items.map((item, index) => {
    const oldPath = normalizeRemotePath(item.oldPath);
    const newPath = normalizeRemotePath(item.newPath);
    return {
      oldPath,
      newPath,
      tempPath: `${remoteDirname(oldPath)}/__bfb_rename_${operationId}_${index}_${remoteBasename(oldPath)}`,
      oldSize: undefined as number | undefined,
      sourceAccessPath: item.sourceAccessPath,
      expectedSize: Number.isFinite(item.expectedSize) ? item.expectedSize : undefined,
    };
  });

  const pathExists = async (target: string) => {
    if (resolver) {
      const observed = await resolver.inspect(target, { fallback: "always" });
      if (observed.status === "unknown") throw new Error("远端文件状态无法确认");
      return observed.status === "exists";
    }
    if (typeof client.exists === "function") return Boolean(await client.exists(target));
    if (typeof client.stat === "function") {
      try {
        await client.stat(target);
        return true;
      } catch (error) {
        if (isRemoteNotFoundError(error)) return false;
        throw error;
      }
    }
    throw new Error("WebDAV client does not support remote existence checks");
  };
  const observe = async (item: typeof prepared[number]) => {
    let observedPaths: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      for (const target of [item.oldPath, item.tempPath, item.newPath]) resolver?.invalidatePath(target);
      observedPaths = [];
      for (const target of [item.oldPath, item.tempPath, item.newPath]) {
        if (await pathExists(target)) observedPaths.push(target);
      }
      if (observedPaths.length > 0 || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
    const actualPath = observedPaths.length === 1 ? observedPaths[0] : undefined;
    const status = observedPaths.length > 1
      ? "conflict"
      : (actualPath === item.newPath
        ? "renamed"
        : (actualPath === item.oldPath ? "rolled_back" : (actualPath === item.tempPath ? "stranded" : "missing")));
    return { status, actualPath, observedPaths } as const;
  };

  const sourcePaths = new Set(prepared.map((item) => item.oldPath));
  const preflight = new Map<typeof prepared[number], { status: "rolled_back" | "conflict" | "missing"; error: string }>();
  const duplicateTargets = new Set(prepared.filter((item, index) =>
    prepared.findIndex((other) => other.newPath === item.newPath) !== index
  ).map((item) => item.newPath));
  for (const item of prepared) {
    if (!isRemotePathWithin(root, item.oldPath)
      || !isRemotePathWithin(root, item.newPath)
      || remoteDirname(item.oldPath) !== remoteDirname(item.newPath)) {
      preflight.set(item, { status: "conflict", error: "重命名路径超出当前远端存储目标或跨目录" });
      continue;
    }
    if (duplicateTargets.has(item.newPath)) {
      preflight.set(item, { status: "conflict", error: "批次包含重复目标路径" });
      continue;
    }
    if (resolver) {
      let source;
      try {
        source = isLikelyEncodedFilename(remoteBasename(item.oldPath))
          ? await resolver.inspectUnique(item.oldPath)
          : await resolver.inspect(item.oldPath, { fallback: "always" });
      } catch (error) {
        if (error instanceof RemoteFileResolutionConflictError) {
          preflight.set(item, { status: "conflict", error: "远端源文件存在多个无法唯一确认的名称" });
          continue;
        }
        throw error;
      }
      if (source.status === "missing") {
        preflight.set(item, { status: "missing", error: "源文件不存在" });
        continue;
      }
      if (source.status === "unknown" || source.directory || !Number.isFinite(source.size)) {
        preflight.set(item, { status: "conflict", error: "无法唯一确认源文件类型和大小" });
        continue;
      }
      if (item.expectedSize !== undefined && source.size !== item.expectedSize) {
        preflight.set(item, { status: "conflict", error: "源文件大小与本地证明不一致" });
        continue;
      }
      if (item.sourceAccessPath) {
        try {
          const expectedAccessPath = normalizeObservedRemoteAccessPath(item.oldPath, item.sourceAccessPath);
          if (source.path !== expectedAccessPath) {
            preflight.set(item, { status: "conflict", error: "远端源文件访问路径与预览不一致" });
            continue;
          }
        } catch {
          preflight.set(item, { status: "conflict", error: "远端源文件访问路径不安全" });
          continue;
        }
      }
      item.sourceAccessPath = source.path;
      item.oldSize = source.size;
    } else {
      if (!await pathExists(item.oldPath)) {
        preflight.set(item, { status: "missing", error: "源文件不存在" });
        continue;
      }
      if (typeof client.stat === "function") {
        const stat = errorRecord(await client.stat(item.oldPath));
        const size = Number(stat.size);
        if (!Number.isFinite(size)) {
          preflight.set(item, { status: "conflict", error: "无法确认源文件大小" });
          continue;
        }
        if (item.expectedSize !== undefined && size !== item.expectedSize) {
          preflight.set(item, { status: "conflict", error: "源文件大小与本地证明不一致" });
          continue;
        }
        item.oldSize = size;
      }
    }
    try {
      if (!sourcePaths.has(item.newPath) && await pathExists(item.newPath)) {
        preflight.set(item, { status: "conflict", error: "目标文件已存在" });
        continue;
      }
      if (await pathExists(item.tempPath)) {
        preflight.set(item, { status: "conflict", error: "临时重命名路径已存在" });
      }
    } catch (error) {
      if (error instanceof RemoteFileResolutionConflictError) {
        preflight.set(item, { status: "conflict", error: "远端目标路径存在多个无法唯一确认的名称" });
        continue;
      }
      throw error;
    }
  }
  if (preflight.size > 0) {
    const results = [];
    for (const item of prepared) {
      const issue = preflight.get(item);
      const observed = await observe(item).catch(() => ({
        status: issue?.status || "conflict" as const,
        actualPath: undefined,
        observedPaths: [] as string[],
      }));
      results.push({
        oldPath: item.oldPath,
        newPath: item.newPath,
        ok: false,
        status: issue?.status || "rolled_back",
        actualPath: observed.actualPath,
        observedPaths: observed.observedPaths,
        error: issue?.error || "批次预检查失败，未执行重命名",
      });
    }
    return { success: 0, failed: results.length, results };
  }

  const replacementRunner: RemoteReplacementRunner = clientOverride
    && (typeof clientOverride.copyFile !== "function"
      || typeof clientOverride.putFileContents !== "function"
      || typeof clientOverride.deleteFile !== "function"
      || typeof clientOverride.stat !== "function")
    ? async (_config, oldPath, newPath, _expectedSize, attempt) => {
      const source = attempt?.sourceAccessPath
        ? normalizeObservedRemoteAccessPath(oldPath, attempt.sourceAccessPath)
        : normalizeRemotePath(oldPath);
      await client.moveFile(source, normalizeRemotePath(newPath), { overwrite: false });
    }
    : await createRemoteReplacementRunner(config, {
      client: client as unknown as RemoteOperationsClient,
    });

  const staged: typeof prepared = [];
  const completed: typeof prepared = [];
  let operationError = "";
  try {
    for (const item of prepared) {
      await replacementRunner(config, item.oldPath, item.tempPath, item.oldSize, {
        sourceAccessPath: item.sourceAccessPath,
      });
      resolver?.invalidatePath(item.oldPath);
      resolver?.invalidatePath(item.tempPath);
      staged.push(item);
    }
    for (const item of prepared) {
      await replacementRunner(config, item.tempPath, item.newPath, item.oldSize);
      resolver?.invalidatePath(item.tempPath);
      resolver?.invalidatePath(item.newPath);
      completed.push(item);
    }
  } catch (error) {
    operationError = sanitizeUploadText(String(errorRecord(error).message || error));
    for (const item of [...completed].reverse()) {
      await replacementRunner(config, item.newPath, item.oldPath, item.oldSize).catch((rollbackError) => {
        console.warn(`[Uploader] replacement rollback deferred: ${String(rollbackError)}`);
      });
    }
    for (const item of [...staged].reverse()) {
      if (completed.includes(item)) continue;
        await replacementRunner(config, item.tempPath, item.oldPath, item.oldSize).catch((rollbackError) => {
          console.warn(`[Uploader] staged replacement rollback deferred: ${String(rollbackError)}`);
        });
    }
  }

  const results = [];
  for (const item of prepared) {
    const observed = await observe(item);
    const completedNormally = !operationError && observed.observedPaths.includes(item.newPath);
    const resolvedObservation = completedNormally
      ? { status: "renamed" as const, actualPath: item.newPath, observedPaths: observed.observedPaths }
      : observed;
    const ok = resolvedObservation.status === "renamed";
    const error = ok ? undefined : (operationError || (
      resolvedObservation.status === "rolled_back" ? "重命名失败，已恢复原路径"
        : resolvedObservation.status === "stranded" ? "重命名失败，文件停留在临时路径"
          : resolvedObservation.status === "conflict" ? "远端同时存在多个候选路径"
            : "远端未找到旧路径、临时路径或新路径"
    ));
    results.push({
      oldPath: item.oldPath,
      newPath: item.newPath,
      ok,
      ...resolvedObservation,
      error,
    });
    if (!ok) continue;
    logManager.push({
      timestamp: new Date().toISOString(),
      type: "system",
      level: "info",
      summary: `重命名: ${remoteBasename(item.oldPath)} → ${remoteBasename(item.newPath)}`,
      raw: `[Rename] ${redactRemotePathForDisplay(item.oldPath)} -> ${redactRemotePathForDisplay(item.newPath)}`,
      simpleVisible: true,
    });
  }
  return {
    success: results.filter((item) => item.ok).length,
    failed: results.filter((item) => !item.ok).length,
    results,
  };
}

export async function remotePathExists(config: AppConfig, remotePath: string) {
  const client = buildDavClient(config);
  return client.exists(normalizeRemotePath(remotePath));
}

export async function moveRemoteFile(config: AppConfig, oldPath: string, newPath: string) {
  const client = buildDavClient(config);
  const targetPath = normalizeRemotePath(newPath);
  await ensureRemoteDir(client, remoteDirname(targetPath), getRemoteBackendProfile(config));
  await client.moveFile(normalizeRemotePath(oldPath), targetPath, { overwrite: false });
}

export function isRemoteNotFoundError(error: unknown) {
  return isResolvedRemoteNotFoundError(error);
}

export async function deleteRemoteFiles(
  config: AppConfig,
  files: RemoteFileRecord[]
): Promise<{ success: number; failed: number; results: Array<{ path: string; ok: boolean; error?: string; status?: number; code?: string }> }> {
  const client = buildDavClient(config);
  let success = 0;
  let failed = 0;
  const results: Array<{ path: string; ok: boolean; error?: string; status?: number; code?: string }> = [];

  for (const file of files) {
    const targetPath = normalizeRemotePath(file.path);
    try {
      await client.deleteFile(targetPath);
      success++;
      results.push({ path: targetPath, ok: true });
      logManager.push({
        timestamp: new Date().toISOString(),
        type: "system",
        level: "info",
        summary: `删除旧远端文件: ${remoteBasename(targetPath)}`,
        raw: `[Delete] ${redactRemotePathForDisplay(targetPath)}`,
        simpleVisible: true,
      });
    } catch (error) {
      if (isRemoteNotFoundError(error)) {
        success++;
        results.push({ path: targetPath, ok: true });
        continue;
      }
      failed++;
      const details = errorRecord(error);
      const response = errorRecord(details.response);
      const cause = errorRecord(details.cause);
      const message = sanitizeUploadText(String(details.message || error));
      const status = Number(details.status || response.status || details.statusCode || 0) || undefined;
      const code = String(details.code || cause.code || "") || undefined;
      results.push({ path: targetPath, ok: false, error: message, status, code });
      logManager.push({
        timestamp: new Date().toISOString(),
        type: "system",
        level: "error",
        summary: `删除旧远端文件失败: ${remoteBasename(targetPath)} - ${message}`,
        raw: `[Delete] Failed: ${redactRemotePathForDisplay(targetPath)}: ${message}`,
        simpleVisible: true,
      });
    }
  }

  return { success, failed, results };
}
