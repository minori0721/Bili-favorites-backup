import { diagnose, knownCode, providerCode } from './failure-diagnosis.js';
import { safeErrorSummary, sanitizeDiagnosticText } from "./diagnostics.js";

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function isAsyncBody(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === 'object' && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === 'function';
}

export type UploadFailureCategory =
  | "auth"
  | "deterministic"
  | "rate_limit"
  | "transient"
  | "server"
  | "unknown";

export type RemoteWriteEvidence = "target_missing_parent_visible";

export interface UploadFailureInfo {
  category: UploadFailureCategory;
  status?: number;
  code?: string;
  remoteErrorCode?: string;
  responseHeaders?: Record<string, string>;
  responseSnippet?: string;
  summary: string;
  remotePath: string;
  retryable: boolean;
  fingerprint: string;
  retryAfterMs?: number;
  remoteWriteEvidence?: RemoteWriteEvidence;
  remoteWriteStatus?: number;
  remoteParentStatus?: "visible" | "missing" | "unknown";
}

export interface UploadHealthSnapshot {
  state: "closed" | "open" | "half_open";
  reason?: string;
  category?: UploadFailureCategory;
  consecutiveFailures: number;
  openedAt?: number;
  retryAt?: number;
  probeInFlight: boolean;
  pausedDownloads: boolean;
}

/** The only upload-health shape persisted in the state database. */
export interface PersistedUploadCooldown {
  state: UploadHealthSnapshot["state"];
  reason?: string;
  category?: UploadFailureCategory;
  consecutiveFailures?: number;
  openedAt?: number;
  retryAt?: number;
  probeInFlight?: boolean;
  pausedDownloads?: boolean;
}

export const REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE = "REMOTE_SINGLE_FILE_SIZE_LIMIT";

const SAFE_RESPONSE_HEADERS = [
  "allow",
  "retry-after",
  "content-type",
  "content-length",
  "dav",
  "x-openlist-error-code",
  "x-alist-error-code",
  "x-error-code",
] as const;

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

function stringifyErrorDetail(value: unknown) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf-8");
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return '[unserializable error detail]';
    }
  }
  return value == null ? "" : String(value);
}

export function sanitizeUploadText(value: unknown, maxLength = 500) {
  const text = sanitizeDiagnosticText(stringifyErrorDetail(value), maxLength)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\[redacted\]/gi, "[REDACTED]")
    .trim();
  return text || "Unknown upload error";
}

function sanitizeResponseSnippet(value: unknown, remotePath: string) {
  const raw = stringifyErrorDetail(value).replace(/https?:\/\/[^\s"'<>]+/gi, "<remote-url>");
  const text = sanitizeUploadText(raw, 240)
    .replace(String(remotePath || ""), "<remote>")
    .replace(/<remote:[^>]+>/gi, "<remote>");
  return text === "Unknown upload error" ? undefined : text;
}

function headerValue(headers: unknown, name: string) {
  const values = fields(headers);
  if (typeof values.get === 'function') {
    const result: unknown = values.get.call(headers, name);
    return result;
  }
  const key = Object.keys(values).find(candidate => candidate.toLowerCase() === name.toLowerCase());
  return key ? values[key] : undefined;
}

function responseHeaders(input: unknown) {
  const error = fields(input);
  return fields(error.response).headers || error?.headers;
}

function safeHeaderValue(value: unknown) {
  const text = sanitizeDiagnosticText(stringifyErrorDetail(value), 180)
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return text || undefined;
}

export function extractSafeUploadResponseHeaders(input: unknown) {
  const error = fields(input);
  const headers = responseHeaders(error);
  const result: Record<string, string> = {};
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = safeHeaderValue(headerValue(headers, name));
    if (value) result[name] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function isSafeProviderCode(value: unknown) {
  if (knownCode(value)) return true;
  const code = String(value || "").trim();
  return /^[A-Za-z][A-Za-z0-9_.-]{1,80}$/.test(code)
    && !NETWORK_CODES.has(code.toUpperCase());
}

export function extractRemoteErrorCode(input: unknown) {
  const error = fields(input);
  const headers = responseHeaders(error);
  const headerCode = ["x-openlist-error-code", "x-alist-error-code", "x-error-code"]
    .map((name) => headerValue(headers, name))
    .find((value) => isSafeProviderCode(value));
  const carriedCode = [error?.remoteErrorCode, error?.providerErrorCode, error?.errorCode]
    .find((value) => isSafeProviderCode(value));
  const explicit = knownCode(headerCode) || knownCode(carriedCode);
  if (explicit && diagnose({remoteErrorCode:explicit}) !== 'service') return explicit;
  const body = error.responseBody ?? error.body ?? fields(error.response).body;
  const nested = typeof body === 'string' || Buffer.isBuffer(body) ? providerCode(body.toString()) : undefined;
  const fallback = headerCode ?? carriedCode;
  return nested || explicit || (fallback ? String(fallback).trim().slice(0, 81) : undefined);
}

function uploadErrorDetails(input: unknown) {
  const error = fields(input);
  return [
    error?.code,
    fields(error.cause).code,
    error?.responseBody,
    error?.body,
    fields(error.response).body,
    error?.data,
    extractRemoteErrorCode(error),
    error?.message,
  ].map(stringifyErrorDetail).filter(Boolean).join(" ");
}

export function isSingleFileSizeLimitError(input: unknown) {
  const error = fields(input);
  const remoteErrorCode = knownCode(extractRemoteErrorCode(error));
  if (remoteErrorCode) return diagnose({remoteErrorCode}) === 'size';
  const detail = uploadErrorDetails(error);
  return new RegExp([
    REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE,
    "SingleFileSizeOverLimit",
    "UploadSingleFileOverLimited",
    "SingleFileOverLimit",
    "single[^\\n]{0,80}file[^\\n]{0,80}(size|over)[^\\n]{0,80}limit",
    "file[^\\n]{0,80}size[^\\n]{0,80}(exceed|over|limit)",
    "upload[^\\n]{0,80}file (?:is )?too large",
  ].join("|"), "i").test(detail);
}

export async function captureUploadResponseBody<T>(error: T, maxBytes = 4096): Promise<T> {
  const source = fields(error);
  if (typeof source.responseBody === 'string' || Buffer.isBuffer(source.responseBody)) return error;
  const body = fields(source.response).body;
  if (!isAsyncBody(body)) return error;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) throw new Error('Unsupported upload error response chunk');
      const buffer = Buffer.from(chunk);
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      chunks.push(buffer.subarray(0, remaining));
      total += Math.min(buffer.length, remaining);
      if (total >= maxBytes) break;
    }
    if (chunks.length > 0) source.responseBody = Buffer.concat(chunks).toString('utf-8');
  } catch (captureError) {
    // Diagnostic enrichment is optional; preserve the original operational error.
    console.warn(`[UploadDiagnostics] Response body capture failed: ${safeErrorSummary(captureError)}`);
  }
  return error;
}

function extractStatus(input: unknown) {
  const error = fields(input);
  const value = Number(error?.status ?? error?.statusCode ?? fields(error.response).status);
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function extractRetryAfterMs(input: unknown) {
  const error = fields(input);
  const carried = Number(error?.retryAfterMs);
  if (Number.isFinite(carried) && carried >= 0) return carried;
  const headers = fields(error.response).headers || error?.headers;
  const raw = headerValue(headers, 'retry-after');
  if (raw == null) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(String(raw));
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function buildFingerprint(category: UploadFailureCategory, status: number | undefined, code: string | undefined, summary: string, remotePath: string) {
  const normalized = summary
    .replace(remotePath, "<remote>")
    .replace(/BV[0-9A-Za-z]+/g, "<bvid>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\b\d+\b/g, "#")
    .replace(/\/[\w.%-]+(?:\/[\w.%-]+)+/g, "<path>")
    .toLowerCase();
  return `${category}|${status || 0}|${code || ""}|${normalized}`.slice(0, 600);
}

export function classifyUploadError(input: unknown, remotePath: string): UploadFailureInfo {
  const error = fields(input);
  const status = extractStatus(error);
  const strictEncodingFailure = Boolean(error?.encodingValidation)
    || ["BFB_ENCODING_SELECTED_MISMATCH", "BFB_ENCODING_MISMATCH", "BFB_ENCODING_UNVERIFIED"].includes(
      String(error?.code || fields(error.cause).code || "").toUpperCase(),
    );
  const sizeLimit = isSingleFileSizeLimitError(error);
  const remoteErrorCode = extractRemoteErrorCode(error);
  const capturedHeaders = extractSafeUploadResponseHeaders(error);
  const code = strictEncodingFailure
    ? String(error?.code || fields(error.cause).code || "BFB_ENCODING_MISMATCH").toUpperCase()
    : sizeLimit
    ? REMOTE_SINGLE_FILE_SIZE_LIMIT_CODE
    : (String(error?.code || fields(error.cause).code || "").toUpperCase() || undefined);
  const responseDetail = error?.responseBody ?? error?.body ?? fields(error.response).body;
  const usableResponseDetail = typeof responseDetail === "string" || Buffer.isBuffer(responseDetail)
    ? responseDetail
    : undefined;
  const detail = usableResponseDetail ?? error?.data ?? error?.message ?? input;
  const responseSnippet = usableResponseDetail
    ? sanitizeResponseSnippet(usableResponseDetail, remotePath)
    : undefined;
  const remoteWriteEvidence = error?.remoteWriteEvidence || fields(error.cause).remoteWriteEvidence;
  const remoteWriteStatus = Number(error?.remoteWriteStatus ?? fields(error.cause).remoteWriteStatus);
  const remoteParentStatus = error?.remoteParentStatus || fields(error.cause).remoteParentStatus;
  const summary = strictEncodingFailure
    ? sanitizeUploadText(error?.message || "严格编码校验未通过")
    : sizeLimit
    ? "远端拒绝上传：单文件超过存储限制"
    : remoteErrorCode
      ? `远端拒绝写入（${remoteErrorCode}）`
    : sanitizeUploadText(detail);
  const networkLike = Boolean(code && NETWORK_CODES.has(code)) || /ECONNRESET|ETIMEDOUT|timeout|socket hang up|network/i.test(summary);
  let category: UploadFailureCategory = "unknown";
  let retryable = true;

  if (strictEncodingFailure) {
    category = "deterministic";
    retryable = false;
  } else if (sizeLimit) {
    category = "deterministic";
    retryable = false;
  } else if (status === 401 || status === 403) {
    category = "auth";
    retryable = false;
  } else if (status === 429) {
    category = "rate_limit";
  } else if (networkLike || status === 408) {
    category = "transient";
  } else if (status !== undefined && status >= 500) {
    category = "server";
  } else if (status !== undefined && [400, 404, 405, 409, 422].includes(status)) {
    category = "deterministic";
    retryable = false;
  }

  return {
    category,
    status,
    code,
    ...(remoteErrorCode ? { remoteErrorCode } : {}),
    ...(capturedHeaders ? { responseHeaders: capturedHeaders } : {}),
    ...(responseSnippet ? { responseSnippet } : {}),
    summary,
    remotePath,
    retryable,
    fingerprint: buildFingerprint(category, status, code, summary, remotePath),
    retryAfterMs: extractRetryAfterMs(error),
    ...(remoteWriteEvidence === "target_missing_parent_visible" ? { remoteWriteEvidence } : {}),
    ...(Number.isInteger(remoteWriteStatus) && remoteWriteStatus >= 100 && remoteWriteStatus <= 599 ? { remoteWriteStatus } : {}),
    ...((remoteParentStatus === "visible" || remoteParentStatus === "missing" || remoteParentStatus === "unknown") ? { remoteParentStatus } : {}),
  };
}

export class UploadOperationError extends Error {
  uploadFailure: UploadFailureInfo;
  permanent: boolean;
  deferToNextCycle: boolean;
  retryAfterMs?: number;
  uploadSessionTransient?: boolean;
  completedFilesBeforeFailure?: number;

  constructor(info: UploadFailureInfo) {
    super(info.summary);
    this.name = "UploadOperationError";
    this.uploadFailure = info;
    this.permanent = info.category === "auth";
    this.deferToNextCycle = !info.retryable && info.category !== "auth";
    this.retryAfterMs = info.retryAfterMs;
  }
}

interface FailureEvent {
  at: number;
  taskKey: string;
  info: UploadFailureInfo;
}

export class UploadCircuitBreaker {
  private state: UploadHealthSnapshot["state"] = "closed";
  private events: FailureEvent[] = [];
  private consecutiveTransient = 0;
  private openedAt?: number;
  private retryAt?: number;
  private reason?: string;
  private category?: UploadFailureCategory;
  private probeInFlight = false;
  private probeTaskKey?: string;
  private cooldownMs = 60_000;

  restore(snapshot: PersistedUploadCooldown | null | undefined) {
    if (!snapshot || !["open", "half_open"].includes(String(snapshot.state)) || !snapshot.retryAt) return;
    this.state = "open";
    this.openedAt = snapshot.openedAt;
    this.retryAt = snapshot.retryAt;
    this.reason = snapshot.reason;
    this.category = snapshot.category;
    this.consecutiveTransient = Number(snapshot.consecutiveFailures || 0);
    this.probeInFlight = false;
    this.probeTaskKey = undefined;
    this.cooldownMs = Math.max(60_000, Math.min(15 * 60_000, this.retryAt - (this.openedAt || Date.now())));
  }

  allowUploadStart(taskKey: string, now = Date.now()) {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (!this.retryAt || now < this.retryAt) return false;
      this.state = "half_open";
      this.probeInFlight = false;
    }
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    this.probeTaskKey = taskKey;
    return true;
  }

  recordSuccess(taskKey?: string) {
    if (this.state === "open") return false;
    if (this.state === "half_open" && taskKey && taskKey !== this.probeTaskKey) return false;
    this.state = "closed";
    this.events = [];
    this.consecutiveTransient = 0;
    this.openedAt = undefined;
    this.retryAt = undefined;
    this.reason = undefined;
    this.category = undefined;
    this.probeInFlight = false;
    this.probeTaskKey = undefined;
    this.cooldownMs = 60_000;
    return true;
  }

  recordFailure(taskKey: string, info: UploadFailureInfo, now = Date.now()) {
    if (this.state === "half_open") {
      if (!this.probeTaskKey || taskKey === this.probeTaskKey) {
        this.open(info, now, true);
        return true;
      }
      return false;
    }

    this.events.push({ at: now, taskKey, info });
    this.events = this.events.filter((event) => now - event.at <= 120_000);

    if (info.category === "auth") {
      this.open(info, now, false);
      return true;
    }

    if (info.category === "deterministic") {
      const matching = this.events.filter((event) => event.info.fingerprint === info.fingerprint);
      const tasks = new Set(matching.map((event) => event.taskKey));
      if (matching.length >= 3 && tasks.size >= 2) {
        this.open(info, now, false);
        return true;
      }
      this.consecutiveTransient = 0;
      return false;
    }

    if (["transient", "rate_limit", "server", "unknown"].includes(info.category)) {
      this.consecutiveTransient += 1;
      if (this.consecutiveTransient >= 5) {
        this.open(info, now, false);
        return true;
      }
    } else {
      this.consecutiveTransient = 0;
    }
    return false;
  }

  private open(info: UploadFailureInfo, now: number, increaseCooldown: boolean) {
    if (increaseCooldown) {
      this.cooldownMs = Math.min(this.cooldownMs * 2, 15 * 60_000);
    }
    this.state = "open";
    this.openedAt = now;
    this.retryAt = now + this.cooldownMs;
    this.reason = info.summary;
    this.category = info.category;
    this.probeInFlight = false;
    this.probeTaskKey = undefined;
  }

  isDownloadPaused() {
    return this.state !== "closed";
  }

  getRetryAt() {
    return this.retryAt;
  }

  getSnapshot(): UploadHealthSnapshot {
    return {
      state: this.state,
      reason: this.reason,
      category: this.category,
      consecutiveFailures: this.consecutiveTransient || this.events.length,
      openedAt: this.openedAt,
      retryAt: this.retryAt,
      probeInFlight: this.probeInFlight,
      pausedDownloads: this.isDownloadPaused(),
    };
  }
}
