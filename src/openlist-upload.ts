import { providerCode } from './failure-diagnosis.js';
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { buildStorageDavUrl } from "./storage-url.js";
import { normalizeRemotePath } from "./remote-path.js";
import { getRemoteBackendProfile, type RemoteStorageConfig } from "./remote-storage.js";

const writing = new Set<string>();
const sessions = new WeakMap<object, { until: number; token: Promise<string> }>();

export async function withUploadPath<T>(config: RemoteStorageConfig, path: string, action: () => Promise<T>) {
  // Keep the same fence when switching transports or credentials mid-upload.
  const key = buildStorageDavUrl(config.alistUrl) + normalizeRemotePath(path).normalize("NFC").toLowerCase();
  if (writing.has(key)) throw Object.assign(new Error("同一目标文件正在上传，请稍后重试"), { status: 429 });
  writing.add(key);
  try { return await action(); } finally { writing.delete(key); }
}

function failure(status: number, message: string, remoteErrorCode?: string) {
  return Object.assign(new Error(message), { status, remoteErrorCode });
}

async function request(config: RemoteStorageConfig, body: Buffer | Readable, headers: Record<string, string>) {
  const login = Buffer.isBuffer(body);
  const url = new URL(buildStorageDavUrl(config.alistUrl));
  url.pathname = url.pathname.replace(/\/dav$/i, login ? "/api/auth/login" : "/api/fs/put");
  // Do not follow redirects, replay a stream, or expose raw provider responses.
  return new Promise<{ token?: string; exists?: boolean }>((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, { method: login ? "POST" : "PUT", headers }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65536) res.destroy(failure(502, "OpenList 响应过大"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        const httpCode = res.statusCode || 502;
        if (httpCode !== 200) {
          const code = !login && /json/i.test(res.headers['content-type'] || '') ? providerCode(Buffer.concat(chunks).toString()) : undefined;
          return reject(failure(httpCode, "OpenList 请求失败 HTTP " + httpCode, code));
        }
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { return reject(failure(502, "OpenList 未返回有效 JSON")); }
        if (result?.code !== 200) {
          const status = Number.isInteger(result?.code) && result.code >= 400 && result.code <= 599 ? result.code : 502;
          const message = String(result?.message || "");
          if (!login && status === 403 && message === "file exists") return resolve({ exists: true });
          const code = login ? undefined : providerCode(message);
          const summary = login ? "OpenList 登录失败，请检查账号和登录方式"
            : status === 403 ? "OpenList 拒绝写入，请检查账号权限"
            : status === 401 ? "OpenList 登录已失效"
            : /storage not found/i.test(message) ? "OpenList 找不到存储挂载"
            : "OpenList 上传未确认，错误码 " + status;
          return reject(failure(status, summary, code));
        }
        if (login && (typeof result.data?.token !== "string" || !result.data.token)) {
          return reject(failure(401, "OpenList 登录未返回有效凭据"));
        }
        if (!login && result.data?.task) return reject(failure(502, "OpenList 返回了异步任务，需复核上传结果"));
        resolve(login ? { token: result.data.token } : {});
      });
    });
    req.on("error", reject);
    req.setTimeout(login ? 15000 : 300000, () => req.destroy(failure(408, "OpenList 请求超时")));
    if (login) req.end(body);
    else {
      const abort = (error: Error) => req.destroy(error);
      body.once("error", abort);
      req.once("close", () => body.off("error", abort));
      body.pipe(req);
    }
  });
}

export async function prepareOpenListUpload(config: RemoteStorageConfig) {
  const profile = getRemoteBackendProfile(config);
  let session = sessions.get(profile);
  if (!session || session.until <= Date.now()) {
    const body = Buffer.from(JSON.stringify({ username: config.alistUsername, password: config.alistPassword }));
    const token = request(config, body, { "Content-Type": "application/json", "Content-Length": String(body.length) })
      .then(result => result.token!);
    session = { until: Date.now() + 15 * 60_000, token };
    sessions.set(profile, session);
  }
  const invalidate = () => { if (sessions.get(profile) === session) sessions.delete(profile); };
  const token = await session.token.catch(error => { invalidate(); throw error; });
  return async (path: string, body: Readable, headers: Record<string, string>, mtimeMs: number) => {
    try {
      const result = await request(config, body, {
        ...headers, Authorization: token, "File-Path": normalizeRemotePath(path).split("/").map(encodeURIComponent).join("/"),
        "Last-Modified": String(Math.floor(mtimeMs)), "As-Task": "false", Overwrite: "false",
      });
      return !result.exists;
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 401) invalidate();
      throw error;
    }
  };
}
