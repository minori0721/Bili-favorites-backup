import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from 'node:crypto';
import { dataDir } from "./paths.js";
import { JsonFileDecodeError, readJsonFileDecoded, writeJsonFile } from "./storage.js";
import { sanitizeDiagnosticText } from "./diagnostics.js";
import { normalizeBilibiliQualityLabel } from "./media-metadata.js";
import { isRecord } from "./shared/api/value.js";

export interface LogEntry {
  timestamp: string;
  type: "download" | "upload" | "system";
  level: "info" | "warn" | "error";
  /** Human-friendly one-liner, e.g. "正在下载《XXX》 1080P HEVC" */
  summary: string;
  /** Raw terminal output lines that produced this entry */
  raw: string;
  bvid?: string;
  /** Whether this line should be shown in simple mode (default true). */
  simpleVisible?: boolean;
  /** Whether this line should be shown in debug mode (default false). */
  debugVisible?: boolean;
}

const MAX_LOG_ENTRIES = 500;
const progressLine = /^下载[:：]\s*\d+(?:\.\d+)?\s*(?:bytes?|[KMGT]?i?B)\s*\/\s*\d+(?:\.\d+)?\s*(?:bytes?|[KMGT]?i?B)\s*\(\d+(?:\.\d+)?%\)\s*-\s*(\d+(?:\.\d+)?)\s*(?:bytes?|[KMGT]?i?B)\/s$/i;
export const logsPath = path.join(dataDir, "logs.json");
const logTypes = ["download", "upload", "system"] as const;
const logLevels = ["info", "warn", "error"] as const;

function isLogType(value: unknown): value is LogEntry["type"] {
  return typeof value === "string" && logTypes.some(type => type === value);
}

function isLogLevel(value: unknown): value is LogEntry["level"] {
  return typeof value === "string" && logLevels.some(level => level === value);
}

export function decodeStoredLogEntries(value: unknown): LogEntry[] {
  if (!Array.isArray(value)) throw new Error("Stored logs must be an array");
  return value.map((item, index) => {
    if (!isRecord(item) || typeof item.timestamp !== "string"
      || !isLogType(item.type) || !isLogLevel(item.level)
      || typeof item.summary !== "string" || typeof item.raw !== "string"
      || (item.bvid !== undefined && typeof item.bvid !== "string")
      || (item.simpleVisible !== undefined && typeof item.simpleVisible !== "boolean")
      || (item.debugVisible !== undefined && typeof item.debugVisible !== "boolean")) {
      throw new Error(`Invalid stored log entry at index ${index}`);
    }
    return {
      timestamp: item.timestamp,
      type: item.type,
      level: item.level,
      summary: item.summary,
      raw: item.raw,
      ...(typeof item.bvid === "string" ? { bvid: item.bvid } : {}),
      ...(typeof item.simpleVisible === "boolean" ? { simpleVisible: item.simpleVisible } : {}),
      ...(typeof item.debugVisible === "boolean" ? { debugVisible: item.debugVisible } : {}),
    };
  });
}

interface StoredLogReadResult {
  entries: LogEntry[];
  degraded: boolean;
  persistenceAllowed: boolean;
}

function readStoredLogEntries(filePath: string): StoredLogReadResult {
  try {
    return { entries: readJsonFileDecoded(filePath, [], decodeStoredLogEntries), degraded: false, persistenceAllowed: true };
  } catch (error) {
    const message = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 500);
    console.warn(`[Logger] persisted log history is unavailable; continuing with an empty in-memory log: ${message}`);
    return { entries: [], degraded: true, persistenceAllowed: error instanceof JsonFileDecodeError && error.preservedAt !== null };
  }
}

export class LogManager extends EventEmitter {
  private entries: LogEntry[];
  private persistTimer: NodeJS.Timeout | null = null;
  private readonly filePath: string;
  private persistenceAllowed: boolean;
  private epoch = 0;
  private dirty = false;
  private suspended = 0;
  private pending: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private closed = false;
  private readonly lastProgress = new Map<string, { at: number; stalled?: string }>();

  constructor(filePath = logsPath) {
    super();
    this.filePath = filePath;
    const stored = readStoredLogEntries(this.filePath);
    this.entries = this.sanitizeEntries(stored.entries);
    this.persistenceAllowed = stored.persistenceAllowed;
  }

  push(entry: LogEntry) {
    const sanitizedEntry = this.sanitizeEntry(entry);
    const { bvid, type, level, raw } = sanitizedEntry;
    const line = bvid && type === 'download' && level === 'info' ? stripTimestampPrefix(raw) : '';
    const progress = progressLine.exec(line);
    if (progress && bvid) {
      const at = Date.parse(entry.timestamp);
      const last = this.lastProgress.get(bvid);
      const stalled = Number(progress[1]) === 0 ? line : undefined;
      if (last && at >= last.at && (at - last.at < 10_000 || last.stalled === line)) {
        if (!stalled) last.stalled = undefined;
        this.emit("log", sanitizedEntry);
        return;
      }
      this.lastProgress.set(bvid, { at, stalled });
      if (this.lastProgress.size > MAX_LOG_ENTRIES) this.lastProgress.delete(this.lastProgress.keys().next().value!);
    } else if (bvid && type === 'download') {
      this.lastProgress.delete(bvid);
    }
    this.entries.push(sanitizedEntry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      // Repetitive progress must not evict the only record of a failure.
      let index = this.entries.findIndex(item => item.level === 'info' && item.type === 'download'
        && progressLine.test(stripTimestampPrefix(item.raw)));
      if (index === MAX_LOG_ENTRIES) index = this.entries.findIndex(item => item.level === 'info');
      this.entries.splice(index < 0 ? 0 : index, 1);
      if (index === MAX_LOG_ENTRIES) {
        this.emit("log", sanitizedEntry);
        return;
      }
    }
    this.dirty = true;
    this.schedulePersist();
    this.emit("log", sanitizedEntry);
  }

  getAll(): LogEntry[] {
    return [...this.entries];
  }

  getEntryCount() {
    return this.entries.length;
  }

  reload() {
    this.lastProgress.clear();
    this.cancelPendingCommit();
    this.dirty = false;
    const stored = readStoredLogEntries(this.filePath);
    this.entries = this.sanitizeEntries(stored.entries);
    this.persistenceAllowed = stored.persistenceAllowed;
    return this.getAll();
  }

  clear() {
    this.lastProgress.clear();
    this.cancelPendingCommit();
    this.dirty = false;
    this.entries = [];
    try {
      fs.rmSync(this.filePath, { force: true });
      this.persistenceAllowed = true;
    } catch (error) {
      this.persistenceAllowed = false;
      console.warn('[Logger] failed to remove persisted log file', error);
    }
  }

  flush() {
    this.cancelPendingCommit();
    if (this.suspended) return;
    this.dirty = false;
    this.persist();
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.flush();
    this.removeAllListeners();
    this.closing = this.pending ?? Promise.resolve();
    return this.closing;
  }

  /** Quiesce the old writer before an import can replace its file. */
  async pausePersistence() {
    this.suspended++;
    this.cancelPendingCommit();
    this.dirty = true;
    await this.pending;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.suspended--;
      this.schedulePersist();
    };
  }

  private cancelPendingCommit() {
    this.epoch++;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  private schedulePersist() {
    if (!this.persistenceAllowed || !this.dirty || this.persistTimer || this.pending || this.suspended || this.closed) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.dirty = false;
      const work = this.persistAsync(this.epoch).finally(() => {
        if (this.pending !== work) return;
        this.pending = null;
        this.schedulePersist();
      });
      this.pending = work;
    }, 300);
  }

  private async persistAsync(epoch: number) {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    let handle: fs.promises.FileHandle | undefined;
    let created = false;
    try {
      const contents = JSON.stringify(this.entries, null, 2);
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      let mode = 0o600;
      try { mode = (await fs.promises.stat(this.filePath)).mode & 0o777; }
      catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error; }
      handle = await fs.promises.open(tempPath, 'wx', mode);
      created = true;
      await handle.chmod(mode);
      await handle.writeFile(contents, 'utf8');
      await handle.close();
      handle = undefined;
      if (epoch !== this.epoch || this.suspended || this.closed) return;
      // The epoch check and atomic commit share one turn: clear/reload cannot
      // interleave a rename after they have invalidated this writer.
      fs.renameSync(tempPath, this.filePath);
      created = false;
    } catch (error) {
      if (epoch === this.epoch) this.persistenceFailed(error);
    } finally {
      if (handle) await handle.close().catch(error => console.warn('[Logger] temporary log close failed', error));
      if (created) await fs.promises.rm(tempPath, { force: true }).catch(error => console.warn('[Logger] temporary log cleanup failed', error));
    }
  }

  private persistenceFailed(error: unknown) {
    this.persistenceAllowed = false;
    const message = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 500);
    console.warn(`[Logger] log persistence failed; continuing in memory without overwriting history: ${message}`);
  }

  private persist() {
    if (!this.persistenceAllowed) return;
    try {
      writeJsonFile(this.filePath, this.entries);
    } catch (error) {
      this.persistenceFailed(error);
    }
  }

  private sanitizeEntry(entry: LogEntry): LogEntry {
    return {
      ...entry,
      summary: sanitizeDiagnosticText(entry.summary, 1_000),
      raw: sanitizeDiagnosticText(entry.raw, 2_000),
    };
  }

  private sanitizeEntries(entries: LogEntry[]) {
    return entries.slice(-MAX_LOG_ENTRIES).map((entry) => this.sanitizeEntry(entry));
  }
}

export const logManager = new LogManager();

function stripTimestampPrefix(line: string) {
  return line
    .replace(/^\s*\[\d{4}-\d{2}-\d{2} [^\]]+\]\s*-\s*/, "")
    .trim();
}

export interface BBDownSelectedVideoSelection {
  pageIndex: number;
  bilibiliQuality: string;
}

export interface BBDownSelectedVideoDiagnostics {
  bilibiliQuality: string;
  legacyResolution?: string;
  codec?: string;
  bitrate?: string;
  estimatedSize?: string;
}

export interface BBDownSelectedVideoObservation {
  selection: BBDownSelectedVideoSelection;
  diagnostics: BBDownSelectedVideoDiagnostics;
}

export function parseBBDownSelectedVideoLine(line: string): BBDownSelectedVideoDiagnostics | null {
  const normalized = stripTimestampPrefix(String(line || ""));
  if (!/^\[视频\]\s*\[/.test(normalized)) return null;
  const fields = [...normalized.matchAll(/\[([^\]]*)\]/g)].map((match) => match[1].trim());
  if (fields[0] !== "视频") return null;
  const bilibiliQuality = normalizeBilibiliQualityLabel(fields[1]);
  if (!bilibiliQuality) return null;
  const details = fields.slice(2);
  const legacyResolution = details.find((field) => /^\d{2,5}\s*[x×]\s*\d{2,5}$/i.test(field));
  const codec = details.find((field) => /^(?:AVC1?|HEVC|H\.?26[456]|AV1|VP9|VVC)$/i.test(field));
  const bitrate = details.find((field) => /^\d+(?:\.\d+)?\s*[KMG]?bps$/i.test(field));
  const estimatedSize = details.find((field) => /^~?\s*\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)$/i.test(field));
  return {
    bilibiliQuality,
    ...(legacyResolution ? { legacyResolution } : {}),
    ...(codec ? { codec: codec.toUpperCase() } : {}),
    ...(bitrate ? { bitrate } : {}),
    ...(estimatedSize ? { estimatedSize } : {}),
  };
}

export function createBBDownSelectionTracker(defaultPageIndex?: number) {
  let currentPageIndex = Number.isInteger(defaultPageIndex) && Number(defaultPageIndex) > 0
    ? Number(defaultPageIndex)
    : undefined;
  const consumeWithDiagnostics = (line: string): BBDownSelectedVideoObservation | null => {
    const normalized = stripTimestampPrefix(String(line || ""));
    const pageMatch = /开始解析P0*(\d+)/i.exec(normalized);
    if (pageMatch) currentPageIndex = Number(pageMatch[1]);
    const selected = parseBBDownSelectedVideoLine(normalized);
    if (!selected || !currentPageIndex) return null;
    return {
      selection: { pageIndex: currentPageIndex, bilibiliQuality: selected.bilibiliQuality },
      diagnostics: selected,
    };
  };
  return {
    consume(line: string): BBDownSelectedVideoSelection | null {
      return consumeWithDiagnostics(line)?.selection || null;
    },
    consumeWithDiagnostics,
  };
}

/** Parse structured info from a chunk of BBDown stdout lines */
export function parseBBDownOutput(rawChunk: string, bvid: string): { entries: LogEntry[], unmatched: string[] } {
  const entries: LogEntry[] = [];
  const unmatched: string[] = [];
  const now = () => new Date().toISOString();
  const lines = rawChunk.split("\n").map((l) => l.trim()).filter(Boolean);

  for (const line of lines) {
    const normalized = stripTimestampPrefix(line);

    // Video title
    const titleMatch = normalized.match(/视频标题:\s*(.+)/);
    if (titleMatch) {
      entries.push({
        timestamp: now(), type: "download", level: "info",
        summary: `解析视频: 《${titleMatch[1]}》`, raw: line, bvid,
      });
      continue;
    }

    // Selected stream line: [视频] [4K 超清] [HEVC] [3321 kbps] [~8.92 MB]
    const selectedStream = parseBBDownSelectedVideoLine(normalized);
    if (selectedStream) {
      const details = [
        selectedStream.bilibiliQuality,
        selectedStream.legacyResolution,
        selectedStream.codec,
        selectedStream.bitrate,
      ].filter(Boolean).join(" ");
      entries.push({
        timestamp: now(), type: "download", level: "info",
        summary: `已选画质: ${details}`,
        raw: line, bvid,
      });
      continue;
    }

    // Audio stream
    const audioMatch = normalized.match(/\[音频\]\s*\[([^\]]+)\]\s*\[([^\]]+)\]/);
    if (audioMatch) {
      entries.push({
        timestamp: now(), type: "download", level: "info",
        summary: `已选音频: ${audioMatch[1]} ${audioMatch[2]}`, raw: line, bvid,
      });
      continue;
    }

    // Download start (only keep the video track in simple mode)
    if (normalized.includes("开始下载P")) {
      const pMatch = normalized.match(/开始下载(P\d+)(视频|音频)/);
      if (pMatch && pMatch[2] === "视频") {
        entries.push({
          timestamp: now(), type: "download", level: "info",
          summary: `正在下载 ${pMatch[1]}视频...`,
          raw: line, bvid,
        });
        continue;
      }
    }

    // BBDown may print "任务完成" before a later "解析此分P失败", so the
    // final success line is emitted only after downloader validation.
    if (normalized.includes("任务完成")) {
      continue;
    }

    if (normalized.includes("解析此分P失败")) {
      continue;
    }
    
    unmatched.push(line);
  }

  return { entries, unmatched };
}
