import { memoryUsers } from './fixtures/memory-users.js';
import {HttpFailure} from './fixtures/http-failure.js';
import { required, readField, readString } from './contract-values.js';
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  buildCompatibilityUploadName,
  needsCompatibilityName,
  ensureRemoteDir,
  uploadWithAList,
  resumeUploadSession,
  verifyUploadedFile,
  inspectRemoteFileSize,
  detectUploadMimeType,
  UploadStartLimiter,
} from "../src/uploader.js";
import { StateDatabase } from "../src/database.js";
import { StateManager } from "../src/state.js";
import { createHeldScheduler } from './fixtures/held-scheduler.js';
import { verificationState } from './fixtures/verification-state.js';
import { TransferSessionStore } from "../src/transfer-session.js";
import { UploadOperationError } from "../src/upload-health.js";
import { UploadTask, UploadVerificationTask } from "../src/tasks.js";
import { createTestDir, removeTestDir, testConfig } from "./helpers.js";
import { createRemoteFileResolver } from "../src/remote-file-resolver.js";
import { configureTransferBandwidth } from '../src/transfer-bandwidth.js';
import { createHash } from 'node:crypto';
import { decodeStoredConfig, normalizeLoadedConfig, parseConfigPatch } from '../src/config.js';
import { withUploadPath } from '../src/openlist-upload.js';
import type { UploadFileContentRead } from '../src/upload-content-proof.js';

const noopLog = { push() {} };

for (const uploadTransport of ['webdav', 'openlist'] as const)
for (const failure of ['none', 'put', 'verify', 'checkpoint'] as const) test(`${uploadTransport} checkpoints reflect stream completion and real PUT acceptance: ${failure}`, async () => {
  const runtime = await createTestDir('upload-fingerprint');
  const database = new StateDatabase(path.join(runtime, 'state.sqlite'));
  const sessions = new TransferSessionStore(database);
  const server = await startWebDavServer({
    failFirstPut: failure === 'put', remoteSizeOffset: failure === 'verify' ? 1 : 0,
    native: {code: failure === 'put' ? 500 : 200, message: failure === 'put' ? 'failed' : 'success'},
  });
  const body = Buffer.alloc(130_000, 37);
  const contents: UploadFileContentRead[] = [];
  let sessionId = '';
  try {
    await fs.promises.writeFile(path.join(runtime, 'v.mp4'), body);
    const upload = () => uploadWithAList(runtime, '/target', testConfig({ alistUrl: server.url, uploadTransport }), {
      transferSessionStore: sessions, files: ['v.mp4'], bvid: 'BVHASH', verificationDelaysMs: [0], log: noopLog,
      onPreparedSession: session => { sessionId = session.id; },
      onFileContentRead: file => {
        contents.push(file);
        assert.equal(sessions.getFile(file.sessionId, file.relativePath, file.generation)?.putAcceptedAt, undefined);
        if (failure === 'checkpoint') throw new Error('checkpoint unavailable');
      },
    });
    if (failure === 'none') assert.equal((await upload()).allVerified, true);
    else await assert.rejects(upload());
    assert.equal(contents.length, 1);
    assert.equal(contents[0].md5, createHash('md5').update(body).digest('hex'));
    assert.equal(contents[0].finalPath, '/target/v.mp4');
    const file = sessions.getFile(sessionId, 'v.mp4');
    assert.ok(file);
    assert.equal(Boolean(file.putAcceptedAt), failure === 'none' || failure === 'verify');
    assert.equal(file.status === 'verified', failure === 'none');
    assert.equal((await fs.promises.stat(path.join(runtime, 'v.mp4'))).size, body.length);
  } finally { await server.close(); database.close(); await removeTestDir(runtime); }
});

for (const uploadTransport of ['webdav', 'openlist'] as const)
test(`configured upload bandwidth limits the real verified ${uploadTransport} upload entry point`, async () => {
  const runtime = await createTestDir('configured-upload-bandwidth');
  const server = await startWebDavServer({native:{code:200,message:'success'}});
  const config = testConfig({ alistUrl: server.url, uploadTransport, uploadLimitMBps: 0.125 });
  const body = Buffer.alloc(128 * 1024, 90);
  try {
    await fs.promises.writeFile(path.join(runtime, 'video.mp4'), body);
    configureTransferBandwidth(config);
    const started = performance.now();
    const result = await uploadWithAList(runtime, '/target', config, {
      cleanupLocal: false, files: ['video.mp4'], uploadIntent: 'history_upload',
      verificationDelaysMs: [0], log: noopLog,
    });
    assert.ok(performance.now() - started >= 800, 'the production PUT must consume the shared allowance');
    assert.equal(server.puts.length, 1);
    assert.equal(result.allVerified, true);
    assert.equal(result.files[0]?.verificationStatus, 'verified');
    assert.equal((await fs.promises.stat(path.join(runtime, 'video.mp4'))).size, body.length);
  } finally {
    configureTransferBandwidth(testConfig());
    await server.close(); await removeTestDir(runtime);
  }
});

test("upload MIME detection covers media subtitles images and JSON", () => {
  assert.equal(detectUploadMimeType("video.mp4"), "video/mp4");
  assert.equal(detectUploadMimeType("audio.m4a"), "audio/mp4");
  assert.equal(detectUploadMimeType("subtitle.ass"), "text/x-ssa");
  assert.equal(detectUploadMimeType("cover.webp"), "image/webp");
  assert.equal(detectUploadMimeType("metadata.json"), "application/json");
  assert.equal(detectUploadMimeType("unknown.bin"), "application/octet-stream");
});

test("remote visibility errors stay unknown instead of becoming a missing-file retry", async () => {
  const error = new HttpFailure("backend busy");
  error.status = 503;
  error.headers = { "retry-after": "11" };
  const client = {
    stat: async () => { throw error; },
    getDirectoryContents: async () => { throw error; },
  };
  await assert.rejects(
    () => verifyUploadedFile(client, "/target/video.mp4", 12, [0], createRemoteFileResolver(client)),
    (caught: unknown) => {
      assert.equal(readField(readField(caught, 'uploadFailure'), 'status'), 503);
      assert.equal(readField(readField(caught, 'uploadFailure'), 'retryAfterMs'), 11_000);
      return true;
    },
  );
});

test("uploads reject symlink files and symlinked parent directories", async (t) => {
  const runtime = await createTestDir("upload-symlink-protection");
  try {
    const realDir = path.join(runtime, "real");
    const realFile = path.join(realDir, "video.mp4");
    await fs.promises.mkdir(realDir, { recursive: true });
    await fs.promises.writeFile(realFile, "safe-content");
    try {
      await fs.promises.symlink(realFile, path.join(runtime, "alias.mp4"), "file");
      await fs.promises.symlink(realDir, path.join(runtime, "linked"), "junction");
    } catch {
      t.skip("当前Windows环境不允许创建测试软链接或junction");
      return;
    }
    for (const relativePath of ["alias.mp4", "linked/video.mp4"]) {
      await assert.rejects(
        () => uploadWithAList(runtime, "/target", testConfig(), {
          cleanupLocal: false,
          files: [relativePath],
          log: noopLog,
        }),
        (error: unknown) => {
          assert.equal(readField(readField(error, 'uploadFailure'), 'status'), 422);
          return true;
        },
      );
    }
  } finally {
    await removeTestDir(runtime);
  }
});

test("upload rechecks the local file after preflight before opening the stream", async () => {
  const runtime = await createTestDir("upload-local-replacement");
  const server = await startWebDavServer();
  try {
    const filePath = path.join(runtime, "video.mp4");
    await fs.promises.writeFile(filePath, "original-size");
    let replaced = false;
    await assert.rejects(
      () => uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["video.mp4"],
        verificationDelaysMs: [0],
        uploadStartLimiter: {
          wait: async () => {
            if (!replaced) {
              replaced = true;
              await fs.promises.writeFile(filePath, "replacement-with-different-size");
            }
          },
        },
        log: noopLog,
      }),
      (error: unknown) => {
        assert.equal(readField(readField(error, 'uploadFailure'), 'status'), 422);
        assert.match(readString(readField(error, 'message')), /本地上传文件在校验后发生变化/);
        return true;
      },
    );
    assert.equal(server.puts.length, 0);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

function xmlEscape(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&apos;", '"': "&quot;" }[char]!));
}

async function startWebDavServer(options: {
  native?: { code: number; message: string; data?: unknown };
  removeParentOnLogin?: boolean;
  abortAfterBytes?: number;
  failFirstPut?: boolean;
  failPutName?: string;
  failPutStatus?: number;
  failPutBody?: string;
  failPutHeaders?: Record<string, string>;
  failMoveName?: string;
  rejectFourByteNames?: boolean;
  rejectExtendedHeaders?: boolean;
  remoteSizeOffset?: number;
  putStatus?: 201 | 204;
  writeBeforePutFailure?: boolean;
  failLookupAfterPut?: boolean;
  visibilityDelayPropfinds?: number;
  existingFiles?: Record<string, Buffer>;
} = {}) {
  const directories = new Set(["/dav"]);
  const files = new Map<string, Buffer>(Object.entries(options.existingFiles || {}));
  const hiddenChecks = new Map<string, number>();
  const puts: Array<{ path: string; headers: http.IncomingHttpHeaders; body: Buffer }> = [];
  const moves: Array<{ oldPath: string; newPath: string }> = [];
  let putCount = 0;
  let failMoveName = options.failMoveName;

  const server = http.createServer(async (req, res) => {
    const requestPath = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname).replace(/\/$/, "") || "/";
    if (requestPath === '/api/auth/login') {
      req.resume();
      if (options.removeParentOnLogin) directories.delete('/dav/target');
      res.end(JSON.stringify({code: 200, data: {token: 'test-only'}}));
      return;
    }
    if (req.method === "MKCOL") {
      directories.add(requestPath);
      res.statusCode = 201;
      res.end();
      return;
    }
    if (req.method === "PROPFIND") {
      if (options.failLookupAfterPut && puts.length) {
        res.writeHead(503).end();
        return;
      }
      const isDirectory = directories.has(requestPath);
      const body = files.get(requestPath);
      const hidden = hiddenChecks.get(requestPath) || 0;
      if (body && hidden > 0) {
        hiddenChecks.set(requestPath, hidden - 1);
        res.statusCode = 404;
        res.end();
        return;
      }
      if (!isDirectory && !body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const size = body ? body.length + Number(options.remoteSizeOffset || 0) : 0;
      const name = path.posix.basename(requestPath) || "dav";
      const resourceType = isDirectory ? "<d:collection/>" : "";
      const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:"><d:response><d:href>${xmlEscape(requestPath)}</d:href><d:propstat><d:prop><d:displayname>${xmlEscape(name)}</d:displayname><d:resourcetype>${resourceType}</d:resourcetype><d:getcontentlength>${size}</d:getcontentlength><d:getcontenttype>application/octet-stream</d:getcontenttype><d:getlastmodified>${new Date().toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      res.statusCode = 207;
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.end(xml);
      return;
    }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      let received = 0;
      try {
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk)); received += chunk.length;
          if (options.abortAfterBytes && received >= options.abortAfterBytes) { req.destroy(); return; }
        }
      } catch { res.destroy(); return; }
      const body = Buffer.concat(chunks);
      puts.push({ path: requestPath, headers: req.headers, body });
      if (requestPath === '/api/fs/put' && options.native) {
        if (options.native.code === 200 || options.writeBeforePutFailure) {
          files.set('/dav' + decodeURIComponent(String(req.headers['file-path'])), body);
        }
        res.end(JSON.stringify(options.native));
        return;
      }
      putCount += 1;
      if (options.failFirstPut && putCount === 1) {
        res.statusCode = 500;
        res.end("temporary failure");
        return;
      }
      if (options.failPutName && requestPath.endsWith(`/${options.failPutName}`)) {
        if (options.writeBeforePutFailure) files.set(requestPath, body);
        res.statusCode = options.failPutStatus || 405;
        for (const [name, value] of Object.entries(options.failPutHeaders || {})) res.setHeader(name, value);
        res.end(options.failPutBody || "Method Not Allowed");
        return;
      }
      if (options.rejectExtendedHeaders && (req.headers["x-oc-mtime"] || req.headers["x-oc-ctime"])) {
        res.statusCode = 422;
        res.end("extended headers are not supported");
        return;
      }
      if (options.rejectFourByteNames && Array.from(requestPath).some((character) => Buffer.byteLength(character, "utf-8") === 4)) {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }
      files.set(requestPath, body);
      if (options.visibilityDelayPropfinds) hiddenChecks.set(requestPath, options.visibilityDelayPropfinds);
      res.statusCode = options.putStatus || 201;
      res.end();
      return;
    }
    if (req.method === "MOVE") {
      const destinationHeader = String(req.headers.destination || "");
      const destinationPath = decodeURIComponent(new URL(destinationHeader, "http://127.0.0.1").pathname).replace(/\/$/, "") || "/";
      if (failMoveName && requestPath.endsWith(`/${failMoveName}`)) {
        res.statusCode = 500;
        res.end("move failed");
        return;
      }
      const body = files.get(requestPath);
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (files.has(destinationPath)) {
        res.statusCode = 412;
        res.end("destination exists");
        return;
      }
      files.set(destinationPath, body);
      files.delete(requestPath);
      moves.push({ oldPath: requestPath, newPath: destinationPath });
      res.statusCode = 201;
      res.end();
      return;
    }
    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`,
    puts,
    moves,
    files,
    setFailMoveName: (value?: string) => { failMoveName = value; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('native upload is opt-in and rejects invalid transport settings', () => {
  assert.equal(normalizeLoadedConfig({}).uploadTransport, 'webdav');
  assert.equal(normalizeLoadedConfig(decodeStoredConfig({uploadTransport:'openlist'})).uploadTransport, 'openlist');
  assert.equal(parseConfigPatch({uploadTransport:'auto'}).ok, false);
});

test('an active destination rejects a second writer across transports and releases after failure', async () => {
  const cfg = testConfig();
  await assert.rejects(withUploadPath(cfg, '/folder/A.mp4', async () => {
    await assert.rejects(withUploadPath({...cfg, alistUrl: cfg.alistUrl + '/dav'}, '/folder/a.mp4', async () => 1), /同一目标/);
    assert.equal(await withUploadPath(cfg, '/folder/B.mp4', async () => 2), 2);
    throw Error('interrupted');
  }), /interrupted/);
  assert.equal(await withUploadPath(cfg, '/folder/A.mp4', async () => 3), 3);
});

for (const mode of ['success','quota','collision','missing parent','async','lost','auth'] as const) {
  test('native upload with DAV verification: ' + mode, async () => {
    const dir = await createTestDir('native-upload');
    const native = mode === 'collision' ? {code:403,message:'file exists'}
      : mode === 'auth' ? {code:401,message:'denied'}
      : mode === 'async' ? {code:200,message:'ok',data:{task:{id:'test'}}}
      : mode === 'lost' ? {code:500,message:'internal server error'}
      : mode === 'success' ? {code:200,message:'success'}
      : {code:500,message:'err_code: UserDayFlowOverLimited ,err_msg: private-detail'};
    const server = await startWebDavServer({native, removeParentOnLogin: mode === 'missing parent', writeBeforePutFailure: mode === 'lost'});
    try {
      const name = '中文 #+%.mp4';
      const bytes = Buffer.alloc(150000, 12);
      await fs.promises.writeFile(path.join(dir,name),bytes);
      const upload = uploadWithAList(dir,'/target',testConfig({alistUrl:server.url+'/dav',uploadTransport:'openlist'}),{log:noopLog,verificationDelaysMs:[0]});
      if (mode === 'success') assert.equal((await upload).allVerified,true);
      else await assert.rejects(upload, error => {
        assert.ok(error instanceof UploadOperationError);
        assert.doesNotMatch(JSON.stringify(error), /private-detail|test-only/);
        if (mode === 'quota') assert.equal(error.uploadFailure.remoteErrorCode,'UserDayFlowOverLimited');
        if (mode === 'collision') assert.equal(error.uploadFailure.status,409);
        if (mode === 'lost') assert.equal(error.uploadFailure.code,'UPLOAD_UNCONFIRMED_TARGET');
        return true;
      });
      assert.equal(server.puts.length,mode === 'missing parent' ? 0 : 1);
      for (const put of server.puts) {
        assert.equal(put.path,'/api/fs/put');
        assert.equal(put.headers.overwrite,'false');
        assert.equal(put.headers['as-task'],'false');
        assert.equal(decodeURIComponent(String(put.headers['file-path'])),'/target/'+name);
        assert.deepEqual(put.body,bytes);
      }
    } finally { await server.close(); await removeTestDir(dir); }
  });
}

test('an interrupted partial upload never creates a complete-file fingerprint or PUT receipt', async () => {
  const runtime = await createTestDir('upload-partial-fingerprint');
  const database = new StateDatabase(path.join(runtime, 'state.sqlite'));
  const sessions = new TransferSessionStore(database);
  const server = await startWebDavServer({ abortAfterBytes: 16_384 });
  let sessionId = '', hashes = 0;
  try {
    await fs.promises.writeFile(path.join(runtime, 'v.mp4'), Buffer.alloc(4 * 1024 * 1024, 37));
    await assert.rejects(uploadWithAList(runtime, '/target', testConfig({ alistUrl: server.url }), {
      transferSessionStore: sessions, files: ['v.mp4'], bvid: 'BVHASH', verificationDelaysMs: [0], log: noopLog,
      onPreparedSession: session => { sessionId = session.id; }, onFileContentRead: () => { hashes++; },
    }));
    assert.equal(hashes, 0);
    assert.equal(sessions.getFile(sessionId, 'v.mp4')?.putAcceptedAt, undefined);
    assert.equal((await fs.promises.stat(path.join(runtime, 'v.mp4'))).size, 4 * 1024 * 1024);
  } finally { await server.close(); database.close(); await removeTestDir(runtime); }
});

test("stream upload sends exact length, MIME and ownCloud timestamps without chunked encoding", async () => {
  const runtime = await createTestDir("upload-headers");
  const server = await startWebDavServer({ putStatus: 204 });
  try {
    const filePath = path.join(runtime, "sample.mp4");
    await fs.promises.writeFile(filePath, Buffer.from("hello-webdav"));
    await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(server.puts.length, 1);
    const put = server.puts[0];
    assert.equal(put.headers["content-length"], String(put.body.length));
    assert.equal(put.headers["transfer-encoding"], undefined);
    assert.equal(put.headers["content-type"], "video/mp4");
    assert.match(String(put.headers["x-oc-mtime"]), /^\d+$/);
    assert.equal(put.headers["x-oc-ctime"], put.headers["x-oc-mtime"]);
    assert.equal(put.body.toString(), "hello-webdav");
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("upload result preserves selected Bilibili quality and actual media metadata", async () => {
  const runtime = await createTestDir("upload-media-metadata");
  const server = await startWebDavServer();
  try {
    await fs.promises.writeFile(path.join(runtime, "sample.mp4"), Buffer.from("media-metadata"));
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
      filenameMetadataByPath: {
        "sample.mp4": {
          pageIndex: 1,
          cid: 501,
          bilibiliQuality: "1080P60",
          dfn: "1080p60",
          videoCodecs: "HEVC",
          mediaMetadata: {
            width: 1080,
            height: 1920,
            duration: 30,
            fps: 60,
            codec: "HEVC",
            source: "ffprobe" as const,
            observedAt: "2026-07-28T00:00:00.000Z",
          },
        },
      },
    });
    assert.deepEqual(result.files[0].filenameMetadata, {
      pageIndex: 1,
      cid: 501,
      bilibiliQuality: "1080P60",
      dfn: "1080p60",
      videoCodecs: "HEVC",
    });
    assert.deepEqual(result.files[0].mediaMetadata, {
      width: 1080,
      height: 1920,
      duration: 30,
      fps: 60,
      codec: "HEVC",
      source: "ffprobe" as const,
      observedAt: "2026-07-28T00:00:00.000Z",
    });
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

for (const delayed of [false, true]) {
  test(`persisted ${delayed ? 'delayed confirmation' : 'ordinary upload'} retains measurements in SQLite`, async () => {
    const runtime = await createTestDir(`upload-metadata-${delayed ? 'delayed' : 'immediate'}`);
    const server = await startWebDavServer({ visibilityDelayPropfinds: delayed ? 3 : 0 });
    const localDir = path.join(runtime, 'temp', 'BVVERIFY');
    await fs.promises.mkdir(localDir, { recursive: true });
    await fs.promises.writeFile(path.join(localDir, 'video.mp4'), Buffer.alloc(12, 1));
    const manager = new StateManager({ statePath: path.join(runtime, 'data', 'state.json'),
      dbPath: path.join(runtime, 'data', 'bfb.sqlite') });
    manager.replaceStateSnapshot(verificationState(localDir));
    const config = testConfig({ alistUrl: server.url, bbdownQuality: '1080P60', bbdownEncoding: 'HEVC' });
    let now = Date.now();
    const { scheduler, jobs, queues } = createHeldScheduler({ get: () => config },
      memoryUsers([]), manager, { now: () => now });
    const mediaMetadata = { width: 1080, height: 1920, duration: 30, fps: 60, codec: 'HEVC',
      source: 'ffprobe' as const, observedAt: new Date(now).toISOString() };
    try {
      jobs.enqueue({ kind: 'upload', dedupeKey: 'upload:measured', bvid: 'BVVERIFY', userId: 'u1', mediaId: 1,
        payload: { localDir, remotePath: '/target', files: ['video.mp4'], filenameMetadataByPath: {
          'video.mp4': { cid: 501, pageIndex: 1, dfn: '1080p60', bilibiliQuality: '1080P60', mediaMetadata },
        } } });
      scheduler.wake();
      const upload = queues.get('upload').getTasks().find(task => task instanceof UploadTask);
      assert.ok(upload instanceof UploadTask);
      await upload.run();
      assert.equal(upload.result?.allVerified, !delayed);
      queues.get('upload').emit('taskCompleted', upload);
      if (delayed) {
        assert.equal(manager.getRelationStatus('u1', 1, 'BVVERIFY')?.backupStatus, 'uploaded');
        now = Date.now() + 3_000;
        scheduler.wake();
        const verification = queues.get('verification').getTasks().find(task => task instanceof UploadVerificationTask);
        assert.ok(verification instanceof UploadVerificationTask);
        await verification.run();
        assert.equal(verification.transferResult?.allVerified, true);
        queues.get('verification').emit('taskCompleted', verification);
      }
      const relation = manager.getRelationStatus('u1', 1, 'BVVERIFY');
      assert.equal(relation?.backupStatus, 'verified');
      assert.deepEqual(relation?.remoteFiles?.[0]?.mediaMetadata, mediaMetadata);
      assert.equal(relation?.remoteFiles?.[0]?.filenameMetadata?.cid, 501);
      assert.equal(server.puts.length, 1, 'confirmation must not upload the body again');
      const rows = manager.getDatabase().db.prepare<[string], {
        actual_width: number | null; actual_height: number | null; actual_duration: number | null; actual_fps: number | null;
        actual_codec: string | null; actual_metadata_source: string | null;
      }>(`SELECT actual_width, actual_height, actual_duration, actual_fps, actual_codec, actual_metadata_source
        FROM remote_files WHERE bvid=? ORDER BY user_id`).all('BVVERIFY');
      assert.equal(rows.length, 2, 'global and favorite projections must retain the same proof');
      for (const row of rows) assert.deepEqual(row, { actual_width: 1080, actual_height: 1920,
        actual_duration: 30, actual_fps: 60, actual_codec: 'HEVC', actual_metadata_source: 'ffprobe' });
    } finally {
      await scheduler.shutdown(1_000, { closeDatabase: false });
      manager.close();
      await server.close();
      await removeTestDir(runtime);
    }
  });
}

for (const kind of ['upload', 'verify_upload'] as const) {
  test(`invalid ${kind} measurements park the real persistent task before transport`, async () => {
    const runtime = await createTestDir(`upload-metadata-invalid-${kind}`);
    const localDir = path.join(runtime, 'temp', 'BVVERIFY');
    await fs.promises.mkdir(localDir, { recursive: true });
    const body = Buffer.alloc(12, 1);
    await fs.promises.writeFile(path.join(localDir, 'video.mp4'), body);
    const manager = new StateManager({ statePath: path.join(runtime, 'data', 'state.json'),
      dbPath: path.join(runtime, 'data', 'bfb.sqlite') });
    manager.replaceStateSnapshot(verificationState(localDir));
    // No HTTP server is started: reaching the transport would fail this contract.
    const { scheduler, jobs, queues } = createHeldScheduler({ get: () => testConfig() },
      memoryUsers([]), manager);
    try {
      const job = jobs.enqueue({ kind, dedupeKey: `invalid:${kind}`, bvid: 'BVVERIFY', userId: 'u1', mediaId: 1,
        payload: { localDir, remotePath: '/target', remoteFile: '/target/video.mp4', expectedSize: body.length,
          files: ['video.mp4'], filenameMetadataByPath: { 'video.mp4': { mediaMetadata: {
            width: 0, height: 1080, source: 'ffprobe', observedAt: new Date().toISOString(),
          } } } } });
      scheduler.wake();
      const parked = required(jobs.findById(job.id));
      assert.equal(parked.status, 'manual_wait');
      assert.equal(parked.payload.awaitingManualRecovery, true);
      assert.match(parked.lastError || '', /mediaMetadata\.width/);
      assert.equal(queues.get('upload').getTasks().length, 0);
      assert.equal(queues.get('verification').getTasks().length, 0);
      assert.deepEqual(await fs.promises.readFile(path.join(localDir, 'video.mp4')), body);
    } finally {
      await scheduler.shutdown(1_000, { closeDatabase: false });
      manager.close();
      await removeTestDir(runtime);
    }
  });
}

test("the global upload limiter spaces concurrent PUT starts", async () => {
  let now = 0;
  const sleeps: number[] = [];
  const limiter = new UploadStartLimiter(
    () => now,
    async (delayMs) => {
      sleeps.push(delayMs);
      await new Promise<void>((resolve) => setImmediate(resolve));
      now += delayMs;
    }
  );
  const starts: number[] = [];
  await Promise.all([1, 2, 3].map(async () => {
    await limiter.wait(10_000);
    starts.push(now);
  }));
  assert.deepEqual(starts, [0, 10_000, 20_000]);
  assert.deepEqual(sleeps, [10_000, 10_000]);
});

test("history upload preflight skips do not consume an upload start slot", async () => {
  const runtime = await createTestDir("upload-limit-preflight");
  const existing = Buffer.from("already-there");
  const server = await startWebDavServer({ existingFiles: { "/dav/target/p01.mp4": existing } });
  const waits: number[] = [];
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), existing);
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "new-file");
    await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url, uploadFileIntervalSeconds: 10 }), {
      cleanupLocal: false,
      files: ["p01.mp4", "p02.mp4"],
      verificationDelaysMs: [0],
      log: noopLog,
      uploadStartLimiter: { wait: async (intervalMs: number) => { waits.push(intervalMs); } } as UploadStartLimiter,
      uploadIntent: "history_upload",
    });
    assert.equal(server.puts.length, 1);
    assert.deepEqual(waits, [10_000]);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 after completed files is treated as a temporary upload session failure", async () => {
  const runtime = await createTestDir("upload-progressive-405");
  const server = await startWebDavServer({ failPutName: "p02.mp4", failPutStatus: 405 });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "first-file");
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "second-file");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4", "p02.mp4"],
        uploadIntent: "history_upload",
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure.status, 405);
        assert.equal(error.uploadFailure.category, "transient");
        assert.equal(error.uploadFailure.retryable, true);
        assert.equal(error.uploadSessionTransient, true);
        assert.equal(error.completedFilesBeforeFailure, 1);
        return true;
      }
    );
    assert.equal(server.puts.length, 2);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a later single-file limit is not rewritten as a transient multipart session error", async () => {
  const runtime = await createTestDir("upload-progressive-size-limit");
  const server = await startWebDavServer({
    failPutName: "p02.mp4",
    failPutStatus: 405,
    failPutBody: '{"code":"SingleFileSizeOverLimit"}',
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "first-file");
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "second-file-too-large");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4", "p02.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
        uploadIntent: "history_upload",
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure?.code, "REMOTE_SINGLE_FILE_SIZE_LIMIT");
        assert.equal(error.uploadSessionTransient, undefined);
        assert.equal(error.uploadFailure?.summary, "远端拒绝上传：单文件超过存储限制");
        return true;
      },
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("history preflight-verified files count as progress before a later 405", async () => {
  const runtime = await createTestDir("upload-resumed-progressive-405");
  const first = Buffer.from("already-uploaded");
  const server = await startWebDavServer({
    existingFiles: { "/dav/target/p01.mp4": first },
    failPutName: "p02.mp4",
    failPutStatus: 405,
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), first);
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "second-file");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4", "p02.mp4"],
        uploadIntent: "history_upload",
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadSessionTransient, true);
        assert.equal(error.completedFilesBeforeFailure, 1);
        return true;
      }
    );
    assert.equal(server.puts.length, 1);
    assert.equal(server.puts[0].path, "/dav/target/p02.mp4");
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 on the first upload file remains deterministic", async () => {
  const runtime = await createTestDir("upload-first-405");
  const server = await startWebDavServer({ failPutName: "p01.mp4", failPutStatus: 405 });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "first-file");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure.category, "deterministic");
        assert.equal(error.uploadSessionTransient, undefined);
        return true;
      }
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 after the remote driver writes the file is accepted after exact verification", async () => {
  const runtime = await createTestDir("upload-405-written");
  const server = await startWebDavServer({
    failPutName: "p01.mp4",
    failPutStatus: 405,
    writeBeforePutFailure: true,
  });
  try {
    const body = "written-before-405";
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), body);
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      files: ["p01.mp4"],
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(result.files[0].verificationStatus, "verified");
    assert.equal(server.files.get("/dav/target/p01.mp4")?.toString(), body);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 with a missing remote file remains a failure", async () => {
  const runtime = await createTestDir("upload-405-missing");
  const server = await startWebDavServer({ failPutName: "p01.mp4", failPutStatus: 405 });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "missing-after-405");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
        uploadIntent: "history_upload",
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure.status, 405);
        assert.equal(error.uploadFailure.category, "deterministic");
        assert.equal(error.uploadFailure.remoteWriteEvidence, "target_missing_parent_visible");
        assert.equal(error.uploadFailure.remoteParentStatus, "visible");
        return true;
      }
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 size-limit response survives post-PUT verification and enters manual recovery classification", async () => {
  const runtime = await createTestDir("upload-405-size-limit");
  const server = await startWebDavServer({
    failPutName: "p01.mp4",
    failPutStatus: 405,
    failPutBody: '{"code":"SingleFileSizeOverLimit","message":"single file too large"}',
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "too-large-for-provider");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure?.code, "REMOTE_SINGLE_FILE_SIZE_LIMIT");
        assert.equal(error.uploadFailure?.summary, "远端拒绝上传：单文件超过存储限制");
        assert.doesNotMatch(error.uploadFailure?.summary || "", /SingleFileSizeOverLimit/);
        return true;
      },
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 provider error survives post-PUT verification with safe evidence", async () => {
  const runtime = await createTestDir("upload-405-provider-evidence");
  const server = await startWebDavServer({
    failPutName: "p01.mp4",
    failPutStatus: 405,
    failPutBody: '{"code":"AccessUserMsgError","message":"provider rejected this write"}',
    failPutHeaders: {
      Allow: "PUT, OPTIONS",
      "Content-Type": "application/json",
      "X-OpenList-Error-Code": "AccessUserMsgError",
    },
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "provider-rejected-file");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure?.status, 405);
        assert.equal(error.uploadFailure?.remoteErrorCode, "AccessUserMsgError");
        assert.equal(error.uploadFailure?.responseHeaders?.allow, "PUT, OPTIONS");
        assert.equal(error.uploadFailure?.responseHeaders?.["content-type"], "application/json");
        assert.match(error.uploadFailure?.responseSnippet || "", /AccessUserMsgError/);
        assert.match(error.uploadFailure?.summary || "", /AccessUserMsgError/);
        assert.equal(error.uploadFailure?.responseHeaders?.authorization, undefined);
        return true;
      },
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 400 size-limit response does not trigger the extended-header fallback PUT", async () => {
  const runtime = await createTestDir("upload-400-size-limit");
  const server = await startWebDavServer({
    failPutName: "p01.mp4",
    failPutStatus: 400,
    failPutBody: '{"code":"SingleFileSizeOverLimit"}',
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "too-large-for-provider");
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.equal(readField(readField(error, 'uploadFailure'), 'code'), "REMOTE_SINGLE_FILE_SIZE_LIMIT");
        assert.equal(readField(readField(error, 'uploadFailure'), 'category'), "deterministic");
        return true;
      },
    );
    assert.equal(server.puts.length, 1);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a 405 with a different remote size is reported as a conflict", async () => {
  const runtime = await createTestDir("upload-405-mismatch");
  const server = await startWebDavServer({
    failPutName: "p01.mp4",
    failPutStatus: 405,
    writeBeforePutFailure: true,
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "remote-size-conflict");
    server.files.set("/dav/target/p01.mp4", Buffer.from("different"));
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4"],
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadOperationError);
        assert.equal(error.uploadFailure.status, 409);
        return true;
      }
    );
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("one size conflict stops the complete direct-upload batch before any PUT", async () => {
  const runtime = await createTestDir("upload-conflict-archive");
  const oldSameSize = Buffer.from("OLD-SAME");
  const newSameSize = Buffer.from("NEW-SAME");
  const oldDifferentSize = Buffer.alloc(32, 1);
  const newDifferentSize = Buffer.alloc(40, 2);
  const server = await startWebDavServer({
    existingFiles: {
      "/dav/target/p01.mp4": oldSameSize,
      "/dav/target/p02.mp4": oldDifferentSize,
    },
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), newSameSize);
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), newDifferentSize);
    await assert.rejects(uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      files: ["p01.mp4", "p02.mp4"],
      conflictArchiveSegment: "20260712T120000000Z",
      verificationDelaysMs: [0],
      log: noopLog,
    }), UploadOperationError);
    assert.equal(server.moves.length, 0);
    assert.equal(server.puts.length, 0);
    assert.deepEqual(server.files.get("/dav/target/p01.mp4"), oldSameSize);
    assert.deepEqual(server.files.get("/dav/target/p02.mp4"), oldDifferentSize);
    assert.equal(fs.existsSync(path.join(runtime, "p01.mp4")), true);
    assert.equal(fs.existsSync(path.join(runtime, "p02.mp4")), true);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a direct-upload conflict can retry after the old target is resolved without MOVE", async () => {
  const runtime = await createTestDir("upload-conflict-retry");
  const server = await startWebDavServer({
    existingFiles: {
      "/dav/target/p01.mp4": Buffer.from("old-one"),
      "/dav/target/p02.mp4": Buffer.from("old-two"),
    },
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "new-one-longer");
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "new-two-longer");
    const options = {
      cleanupLocal: false,
      files: ["p01.mp4", "p02.mp4"],
      conflictArchiveSegment: "20260712T120100000Z",
      verificationDelaysMs: [0],
      log: noopLog,
    };
    await assert.rejects(uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), options), UploadOperationError);
    server.files.delete("/dav/target/p01.mp4");
    server.files.delete("/dav/target/p02.mp4");
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), options);
    assert.equal(result.allVerified, true);
    assert.equal(server.moves.length, 0);
    assert.deepEqual(server.files.get("/dav/target/p01.mp4"), Buffer.from("new-one-longer"));
    assert.deepEqual(server.files.get("/dav/target/p02.mp4"), Buffer.from("new-two-longer"));
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("direct upload succeeds on a backend whose MOVE operation is unavailable", async () => {
  const runtime = await createTestDir("upload-conflict-move-failure");
  const server = await startWebDavServer({
    failMoveName: "p02.mp4",
    existingFiles: {},
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), "new-one-longer");
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), "new-two-longer");
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      files: ["p01.mp4", "p02.mp4"],
      conflictArchiveSegment: "20260712T120200000Z",
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(server.moves.length, 0);
    assert.equal(server.puts.length, 2);
    assert.equal(fs.existsSync(path.join(runtime, "p01.mp4")), true);
    assert.equal(fs.existsSync(path.join(runtime, "p02.mp4")), true);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("same-name same-size normal upload is rejected without proof", async () => {
  const runtime = await createTestDir("upload-preflight");
  const body = Buffer.from("already-remote");
  const server = await startWebDavServer({ existingFiles: { "/dav/target/existing.mp4": body } });
  try {
    await fs.promises.writeFile(path.join(runtime, "existing.mp4"), body);
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["existing.mp4"],
        log: noopLog,
      }),
      (error: unknown) => error instanceof UploadOperationError
        && error.uploadFailure.code === "UPLOAD_UNKNOWN_SAME_SIZE_TARGET",
    );
    assert.equal(server.puts.length, 0);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("ordinary multipart conflict uploads one complete stable candidate without changing official paths", async () => {
  const runtime = await createTestDir("upload-conflict-candidate-group");
  const oldFirst = Buffer.from("OLD-SAME");
  const newFirst = Buffer.from("NEW-SAME");
  const oldSecond = Buffer.from("old-second");
  const newSecond = Buffer.from("new-second-longer");
  const server = await startWebDavServer({
    existingFiles: {
      "/dav/target/p01.mp4": oldFirst,
      "/dav/target/p02.mp4": oldSecond,
    },
  });
  try {
    await fs.promises.writeFile(path.join(runtime, "p01.mp4"), newFirst);
    await fs.promises.writeFile(path.join(runtime, "p02.mp4"), newSecond);
    const buildTask = () => {
      const task = new UploadTask("BVCANDIDATE", runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["p01.mp4", "p02.mp4"],
        conflictCandidateId: "upload-job-1",
        conflictCandidateRemotePath: "/target/_conflicts/upload-job-1",
      });
      task.userId = "u1";
      task.mediaId = 1;
      return task;
    };

    const first = buildTask();
    await first.run();
    assert.equal(first.result?.disposition, "conflict_candidate");
    assert.equal(first.result?.files.length, 2);
    assert.deepEqual(server.files.get("/dav/target/p01.mp4"), oldFirst);
    assert.deepEqual(server.files.get("/dav/target/p02.mp4"), oldSecond);
    assert.deepEqual(server.files.get("/dav/target/_conflicts/upload-job-1/p01.mp4"), newFirst);
    assert.deepEqual(server.files.get("/dav/target/_conflicts/upload-job-1/p02.mp4"), newSecond);
    assert.equal(server.moves.length, 0);
    assert.deepEqual(server.puts.map((entry) => entry.path), [
      "/dav/target/_conflicts/upload-job-1/p01.mp4",
      "/dav/target/_conflicts/upload-job-1/p02.mp4",
    ]);

    const retry = buildTask();
    await retry.run();
    assert.equal(retry.result?.disposition, "conflict_candidate");
    assert.equal(server.puts.length, 2);
    assert.equal(server.moves.length, 0);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("direct PUT rejects an unproven same-size target that appears after preflight", async () => {
  const runtime = await createTestDir("upload-conditional-put");
  try {
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), "same-size");
    let statCalls = 0;
    let putOptions: unknown;
    const client = {
      exists: async () => true,
      createDirectory: async () => undefined,
      stat: async () => {
        statCalls += 1;
        if (statCalls <= 2) {
          const error = new HttpFailure("not found");
          error.status = 404;
          throw error;
        }
        return { size: Buffer.byteLength("same-size") };
      },
      putFileContents: async (_remote: string, _stream: unknown, options: unknown) => {
        putOptions = options;
        return false;
      },
    };
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig(), {
        cleanupLocal: false,
        client,
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => error instanceof UploadOperationError
        && error.uploadFailure.code === "UPLOAD_CONDITIONAL_TARGET_APPEARED",
    );
    assert.equal(readField(putOptions, 'overwrite'), false);
  } finally {
    await removeTestDir(runtime);
  }
});

test("manual re-upload never bypasses a pre-existing size conflict and sends no batch PUT", async () => {
  const runtime = await createTestDir("upload-preexisting-conflict");
  const server = await startWebDavServer({
    existingFiles: { "/dav/target/first.mp4": Buffer.from("old-remote-content") },
  });
  const database = new StateDatabase(":memory:");
  try {
    await fs.promises.writeFile(path.join(runtime, "first.mp4"), "new-content");
    await fs.promises.writeFile(path.join(runtime, "second.mp4"), "second-content");
    const sessions = new TransferSessionStore(database);
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        files: ["first.mp4", "second.mp4"],
        bvid: "BVPREEXISTINGCONFLICT",
        userId: "u1",
        mediaId: 1,
        transferSessionStore: sessions,
        allowReupload: true,
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => readField(readField(error, 'uploadFailure'), 'status') === 409,
    );
    assert.equal(server.puts.length, 0);
    const session = sessions.getByDedupeKey("upload:u1:1:BVPREEXISTINGCONFLICT:/target:main");
    assert.ok(session);
    assert.equal(session.allowReupload, false);
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("conditional PUT does not overwrite a different-size target that appears after preflight", async () => {
  const runtime = await createTestDir("upload-conditional-conflict");
  try {
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), "new-content");
    let statCalls = 0;
    let putCalls = 0;
    const client = {
      exists: async () => true,
      createDirectory: async () => undefined,
      stat: async () => {
        statCalls += 1;
        if (statCalls <= 2) {
          const error = new HttpFailure("not found");
          error.status = 404;
          throw error;
        }
        return { size: 3 };
      },
      putFileContents: async () => {
        putCalls += 1;
        return false;
      },
    };
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig(), {
        cleanupLocal: false,
        client,
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => {
        assert.equal(readField(readField(error, 'uploadFailure'), 'status'), 409);
        return true;
      },
    );
    assert.equal(putCalls, 1);
    assert.equal(fs.existsSync(path.join(runtime, "video.mp4")), true);
  } finally {
    await removeTestDir(runtime);
  }
});

test("accepted PUT can remain awaiting verification until the remote file becomes visible", async () => {
  const runtime = await createTestDir("upload-delayed-visible");
  const server = await startWebDavServer({ visibilityDelayPropfinds: 1 });
  try {
    const body = Buffer.from("delayed-visible");
    await fs.promises.writeFile(path.join(runtime, "delayed.mp4"), body);
    const config = testConfig({ alistUrl: server.url });
    const result = await uploadWithAList(runtime, "/target", config, {
      cleanupLocal: true,
      files: ["delayed.mp4"],
      log: noopLog,
    });
    assert.equal(result.allVerified, false);
    assert.equal(result.files[0].verificationStatus, "awaiting_verification");
    assert.equal(fs.existsSync(path.join(runtime, "delayed.mp4")), true);
    const verified = await inspectRemoteFileSize(config, result.files[0].path, body.length);
    assert.equal(verified.status, "verified");
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("persistent upload sessions PUT only to the final path and never require MOVE", async () => {
  const runtime = await createTestDir("upload-transfer-direct");
  const server = await startWebDavServer({ failMoveName: "video.mp4" });
  const database = new StateDatabase(":memory:");
  try {
    const body = Buffer.from("direct-session");
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), body);
    const sessions = new TransferSessionStore(database);
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      files: ["video.mp4"],
      bvid: "BVDIRECT",
      userId: "u1",
      mediaId: 1,
      transferSessionStore: sessions,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(server.moves.length, 0);
    assert.deepEqual(server.puts.map((put) => put.path), ["/dav/target/video.mp4"]);
    assert.equal(server.puts.some((put) => put.path.includes(".bfb-staging")), false);
    const session = sessions.get(result.sessionId!);
    assert.equal(session?.phase, "completed");
    assert.equal(session?.stagingPath, "/target");
    assert.equal(sessions.listFiles(result.sessionId!)[0].stagingPath, "/target/video.mp4");
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test('resuming a partially uploaded owned session PUTs only the never-started page', async () => {
  const runtime = await createTestDir('partial-owned-upload');
  const first = Buffer.from('first-page'), second = Buffer.from('second-page');
  const server = await startWebDavServer({ existingFiles: { '/dav/target/p1.mp4': first } });
  const database = new StateDatabase(':memory:');
  try {
    await fs.promises.writeFile(path.join(runtime, 'p1.mp4'), first); await fs.promises.writeFile(path.join(runtime, 'p2.mp4'), second);
    const sessions = new TransferSessionStore(database);
    const session = sessions.ensurePrepared({ dedupeKey: 'partial', bvid: 'BVPARTIAL', localDir: runtime, remotePath: '/target' },
      [{ relativePath: 'p1.mp4', name: 'p1.mp4', expectedSize: first.length }, { relativePath: 'p2.mp4', name: 'p2.mp4', expectedSize: second.length }]);
    sessions.updateFile(session.id, 'p1.mp4', { status: 'verified', putAcceptedAt: Date.now(), verifiedAt: Date.now() }, session.generation);
    const result = await uploadWithAList(runtime, '/target', testConfig({ alistUrl: server.url }), {
      files: ['p1.mp4', 'p2.mp4'], cleanupLocal: false, transferSessionStore: sessions, sessionId: session.id,
      sessionGeneration: session.generation, bvid: 'BVPARTIAL', verificationDelaysMs: [0], log: noopLog,
    });
    assert.equal(result.allVerified, true); assert.deepEqual(server.puts.map(put => put.path), ['/dav/target/p2.mp4']);
    assert.equal(sessions.getFile(session.id, 'p1.mp4')?.attempts, 0);
  } finally { database.close(); await server.close(); await removeTestDir(runtime); }
});

test("persistent direct upload keeps the compatible filename fallback without MOVE", async () => {
  const runtime = await createTestDir("upload-transfer-compatible-name");
  const server = await startWebDavServer({ rejectFourByteNames: true, failMoveName: "video.mp4" });
  const database = new StateDatabase(":memory:");
  try {
    const originalName = "video-🍷.mp4";
    await fs.promises.writeFile(path.join(runtime, originalName), Buffer.from("compatible"));
    const sessions = new TransferSessionStore(database);
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      files: [originalName],
      bvid: "BVCOMPATSESSION",
      transferSessionStore: sessions,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(server.moves.length, 0);
    assert.equal(server.puts.length, 2);
    assert.equal(result.files[0].name.includes("🍷"), false);
    assert.equal(sessions.listFiles(result.sessionId!)[0].finalPath, result.files[0].path);
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a later part size conflict reports that path without writing either part again", async () => {
  const runtime = await createTestDir("multi-part-conflict");
  const server = await startWebDavServer();
  const database = new StateDatabase(":memory:");
  try {
    const files = ["p1.mp4", "p2.mp4"];
    for (const name of files) await fs.promises.writeFile(path.join(runtime, name), name);
    const sessions = new TransferSessionStore(database);
    const config = testConfig({ alistUrl: server.url });
    const first = await uploadWithAList(runtime, "/target", config, {
      files, cleanupLocal: false, bvid: "BVPARTS", transferSessionStore: sessions, verificationDelaysMs: [0], log: noopLog,
    });
    server.files.set("/dav/target/p2.mp4", Buffer.from("conflict"));
    await assert.rejects(resumeUploadSession(config, sessions, first.sessionId!, { log: noopLog }),
      (error: unknown) => error instanceof UploadOperationError && error.uploadFailure.remotePath === "/target/p2.mp4");
    assert.equal(server.puts.length, 2);
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("direct upload confirmation does not repeat PUT, while explicit recovery permits one retry", async () => {
  const runtime = await createTestDir("upload-transfer-recovery");
  const server = await startWebDavServer();
  const database = new StateDatabase(":memory:");
  try {
    const body = Buffer.from("recoverable-session");
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), body);
    const sessions = new TransferSessionStore(database);
    const config = testConfig({ alistUrl: server.url });
    const first = await uploadWithAList(runtime, "/target", config, {
      cleanupLocal: false,
      files: ["video.mp4"],
      bvid: "BVRECOVER",
      userId: "u1",
      mediaId: 1,
      transferSessionStore: sessions,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(first.allVerified, true);
    server.files.delete("/dav/target/video.mp4");
    const session = sessions.get(first.sessionId!)!;
    sessions.updateFile(session.id, "video.mp4", {
      status: "awaiting_remote" as const,
      putAcceptedAt: Date.now(),
      verifiedAt: null,
      lastError: "test visibility loss",
    });
    sessions.allowReupload(session.id);
    const confirmation = await resumeUploadSession(config, sessions, session.id, { verificationDelaysMs: [0], log: noopLog });
    assert.equal(confirmation.allVerified, false);
    assert.equal(server.puts.length, 1);
    assert.equal(sessions.get(session.id)?.allowReupload, false);
    let permissionConsumes = 0;
    const retried = await resumeUploadSession(config, sessions, session.id, {
      reuploadAuthorizedFiles: ["video.mp4"],
      consumeReuploadPermission: (relativePath) => {
        assert.equal(relativePath, "video.mp4");
        permissionConsumes += 1;
        return permissionConsumes === 1;
      },
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(retried.allVerified, true);
    assert.equal(server.puts.length, 2);
    assert.equal(permissionConsumes, 1);
    assert.equal(sessions.get(session.id)?.allowReupload, false);
    assert.equal(sessions.get(session.id)?.lastError, undefined);
    assert.ok(sessions.get(session.id)?.completedAt);
    const verifiedFile = sessions.getFile(session.id, "video.mp4");
    assert.equal(verifiedFile?.lastError, undefined);
    assert.equal(verifiedFile?.nextCheckAt, undefined);
    assert.ok(verifiedFile?.verifiedAt);
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a completed transfer session reopens in place when a later upload uses the same dedupe key", async () => {
  const runtime = await createTestDir("upload-transfer-reopen");
  const server = await startWebDavServer();
  const database = new StateDatabase(":memory:");
  try {
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), Buffer.from("reopen-session"));
    const sessions = new TransferSessionStore(database);
    const config = testConfig({ alistUrl: server.url });
    const first = await uploadWithAList(runtime, "/target", config, {
      cleanupLocal: false,
      files: ["video.mp4"],
      bvid: "BVREOPEN",
      userId: "u1",
      mediaId: 1,
      transferSessionStore: sessions,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(first.allVerified, true);
    const sessionId = first.sessionId;
    const firstGeneration = first.sessionGeneration;
    assert.equal(firstGeneration, 1);
    await fs.promises.unlink(path.join(runtime, "video.mp4"));
    await assert.rejects(uploadWithAList(runtime, "/target", config, {
      files: ["video.mp4"], bvid: "BVREOPEN", userId: "u1", mediaId: 1,
      transferSessionStore: sessions, verificationDelaysMs: [0], log: noopLog,
    }), /missing/i);
    assert.equal(sessions.get(sessionId!)?.generation, 1);
    assert.equal(sessions.get(sessionId!)?.phase, "completed");
    assert.equal(sessions.listFiles(sessionId!, 2).length, 0);
    const confirmation = await resumeUploadSession(config, sessions, sessionId!, {
      sessionGeneration: 1, verificationDelaysMs: [0], log: noopLog,
    });
    assert.equal(confirmation.allVerified, true);
    assert.equal(server.puts.length, 1);
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), Buffer.from("reopen-session"));
    server.files.delete("/dav/target/video.mp4");

    const second = await uploadWithAList(runtime, "/target", config, {
      cleanupLocal: false,
      files: ["video.mp4"],
      bvid: "BVREOPEN",
      userId: "u1",
      mediaId: 1,
      transferSessionStore: sessions,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(second.sessionId, sessionId);
    assert.equal(second.sessionGeneration, 2);
    assert.equal(second.allVerified, true);
    assert.equal(server.puts.length, 2);
    assert.equal(sessions.get(sessionId!)?.phase, "completed");
    assert.equal(sessions.listFiles(sessionId!, firstGeneration).length, 1);
    assert.equal(sessions.listFiles(sessionId!, 2).length, 1);
    assert.equal(Number(required((database.db.prepare<unknown[], { "count": number }>("SELECT COUNT(*) AS count FROM transfer_session_files WHERE session_id=?").get(sessionId))).count), 2);
    await assert.rejects(
      () => resumeUploadSession(config, sessions, sessionId!, { sessionGeneration: firstGeneration, verificationDelaysMs: [0], log: noopLog }),
      (error: unknown) => readField(error, 'uploadSessionStale') === true,
    );
    assert.throws(
      () => sessions.updateFile(sessionId!, "video.mp4", { lastError: "stale" }, firstGeneration),
      (error: unknown) => readField(error, 'uploadSessionStale') === true,
    );
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("explicit upload file list excludes session and debug artifacts", async () => {
  const runtime = await createTestDir("upload-allowlist");
  const server = await startWebDavServer();
  try {
    await fs.promises.mkdir(path.join(runtime, "_history"), { recursive: true });
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), "verified-video");
    await fs.promises.writeFile(path.join(runtime, ".bfb-download.json"), "{}");
    await fs.promises.writeFile(path.join(runtime, "debug_1.json"), "{}");
    await fs.promises.writeFile(path.join(runtime, "_history", "old.mp4"), "old-video");
    await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
      files: ["video.mp4"],
    });
    assert.deepEqual(server.puts.map((put) => put.path), ["/dav/target/video.mp4"]);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a failed request can be retried with a fresh full stream", async () => {
  const runtime = await createTestDir("upload-retry");
  const server = await startWebDavServer({ failFirstPut: true });
  try {
    const payload = Buffer.from("fresh-stream-content");
    await fs.promises.writeFile(path.join(runtime, "retry.m4a"), payload);
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false,
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      UploadOperationError
    );
    await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(server.puts.length, 2);
    assert.deepEqual(server.puts[0].body, payload);
    assert.deepEqual(server.puts[1].body, payload);
    assert.equal(fs.existsSync(runtime), true);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a backend that rejects extended upload headers is learned after one safe retry", async () => {
  const runtime = await createTestDir("upload-extended-header-fallback");
  const server = await startWebDavServer({ rejectExtendedHeaders: true });
  try {
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), "header-compatible-video");
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(server.puts.length, 2);
    assert.match(String(server.puts[0].headers["x-oc-mtime"]), /^\d+$/);
    assert.equal(server.puts[1].headers["x-oc-mtime"], undefined);
    assert.equal(server.puts[1].headers["x-oc-ctime"], undefined);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("extended-header fallback refuses a second PUT when remote absence is unknown", async () => {
  const runtime = await createTestDir("upload-extended-header-unknown");
  let statCalls = 0;
  let putCalls = 0;
  try {
    await fs.promises.writeFile(path.join(runtime, "video.mp4"), "header-unknown-video");
    const client = {
      exists: async () => false,
      createDirectory: async () => undefined,
      stat: async () => {
        statCalls += 1;
        if (statCalls <= 2) {
          const missing = new HttpFailure("not found");
          missing.status = 404;
          throw missing;
        }
        const unknown = new HttpFailure("method not allowed");
        unknown.status = 405;
        throw unknown;
      },
      putFileContents: async () => {
        putCalls += 1;
        const rejected = new HttpFailure("extended headers are not supported");
        rejected.status = 422;
        throw rejected;
      },
    };
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig(), {
        cleanupLocal: false,
        client,
        verificationDelaysMs: [0],
        log: noopLog,
      }),
      (error: unknown) => readField(readField(error, 'uploadFailure'), 'status') === 422,
    );
    assert.equal(putCalls, 1);
    assert.ok(statCalls >= 3);
  } finally {
    await removeTestDir(runtime);
  }
});

test("OpenList generic PUT 500 retries only confirmed missing four-byte names and preserves BV identifiers", async t => {
  const examples = [
    ["🐰动物日记🥕-BV1Example01.mp4", "动物日记-BV1Example01.mp4"],
    ["⚡城市夜景😈-BV1Example02.mp4", "⚡城市夜景-BV1Example02.mp4"],
    ["旅行紀錄🤗-BV1Example03.mp4", "旅行紀錄-BV1Example03.mp4"],
    ["星空 ˙˖Ი𐑼⋆-BV1Example04.mp4", "星空 ˙˖Ი⋆-BV1Example04.mp4"],
  ];
  for (const [i, [name, readable]] of examples.entries()) await t.test(name, async () => {
    const runtime = await createTestDir("upload-openlist-500");
    const server = await startWebDavServer({ failPutName: name, failPutStatus: 500, failPutBody: "Internal Server Error" });
    const database = new StateDatabase(":memory:");
    const sessions = new TransferSessionStore(database);
    try {
      await fs.promises.writeFile(path.join(runtime, name), "original");
      assert.equal(buildCompatibilityUploadName(name), readable);
      if (i === 3) server.files.set("/dav/target/" + readable, Buffer.from("existing"));
      const expected = i === 3 ? buildCompatibilityUploadName(name, new Set([readable])) : readable;
      const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false, files: [name], bvid: "BVTEST", transferSessionStore: i ? sessions : undefined,
        verificationDelaysMs: [0], log: noopLog,
      });
      assert.deepEqual(server.puts.map(p => p.path), ["/dav/target/" + name, "/dav/target/" + expected]);
      assert.equal(result.allVerified, true);
      assert.equal(result.files[0].name, expected);
      if (i) assert.equal(sessions.listFiles(result.sessionId!)[0].finalPath, "/target/" + expected);
      if (i === 3) assert.equal(server.files.get("/dav/target/" + readable)?.toString(), "existing");
      assert.equal(await fs.promises.readFile(path.join(runtime, name), "utf8"), "original");
    } finally {
      database.close();
      await server.close();
      await removeTestDir(runtime);
    }
  });
});

test("restart after switching paths never reuses an old PUT receipt or repeats the upload", async () => {
  const runtime = await createTestDir("upload-rename-restart");
  const name = "🐰-BV1Example01.mp4";
  const server = await startWebDavServer();
  const database = new StateDatabase(":memory:");
  const sessions = new TransferSessionStore(database);
  const config = testConfig({ alistUrl: server.url });
  try {
    await fs.promises.writeFile(path.join(runtime, name), "original");
    const result = await uploadWithAList(runtime, "/target", config, {
      cleanupLocal: false, files: [name], bvid: "BV1Example01", transferSessionStore: sessions,
      verificationDelaysMs: [0], log: noopLog,
    });
    const id = result.sessionId!;
    assert.ok(sessions.getFile(id, name)?.putAcceptedAt);
    server.files.clear();
    sessions.updateFile(id, name, { status: "awaiting_remote", verifiedAt: null });
    const rejecting = await startWebDavServer({ failPutName: name, failPutStatus: 500, failPutBody: "Internal Server Error" });
    try {
      const target = testConfig({ alistUrl: rejecting.url });
      let grants = 0;
      await assert.rejects(resumeUploadSession(target, sessions, id, {
        reuploadAuthorizedFiles: [name], consumeReuploadPermission: () => ++grants === 1,
        onFileContentRead: file => { if (file.finalPath !== "/target/" + name) throw new Error("interrupted"); },
        verificationDelaysMs: [0], log: noopLog,
      }));
      assert.equal(grants, 1);
      const switched = sessions.getFile(id, name)!;
      assert.equal(switched.name, buildCompatibilityUploadName(name));
      assert.equal(switched.putAcceptedAt, undefined);
      const count = rejecting.puts.length;
      const check = await resumeUploadSession(target, sessions, id, { log: noopLog });
      assert.equal(check.allVerified, false);
      assert.equal(check.files[0].putCompletedAt, undefined);
      assert.equal(rejecting.puts.length, count);
    } finally {
      await rejecting.close();
    }
  } finally {
    database.close();
    await server.close();
    await removeTestDir(runtime);
  }
});

test("ambiguous, unrelated and already-written PUT failures never trigger a second name", async t => {
  for (const scenario of ["written", "unknown", "ordinary", "quota", "network"]) await t.test(scenario, async () => {
    const runtime = await createTestDir("upload-openlist-no-retry");
    const name = scenario === "ordinary" ? "中文⚡.mp4" : "🐰-BV1Example01.mp4";
    const server = await startWebDavServer({
      failPutName: name, failPutStatus: 500, failPutBody: scenario === "network" ? "upstream timeout" : "Internal Server Error",
      failPutHeaders: scenario === "quota" ? { "x-openlist-error-code": "UserDayFlowOverLimited" } : undefined,
      writeBeforePutFailure: scenario === "written", failLookupAfterPut: scenario === "unknown",
    });
    try {
      await fs.promises.writeFile(path.join(runtime, name), "original");
      await assert.rejects(uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
        cleanupLocal: false, verificationDelaysMs: [0], log: noopLog,
      }));
      assert.equal(server.puts.length, 1);
    } finally {
      await server.close();
      await removeTestDir(runtime);
    }
  });
});

test("a four-byte filename falls back once and records the verified compatible remote path", async () => {
  const runtime = await createTestDir("upload-compatible-name");
  const server = await startWebDavServer({ rejectFourByteNames: true });
  try {
    const originalName = "2026-05-29_15-15-39-谁的🍷 自己来认领-爱拍照的千鹤-BV1XeVa6jEog.mp4";
    const compatibleName = buildCompatibilityUploadName(originalName, new Set([originalName]));
    assert.ok(compatibleName);
    const payload = Buffer.from("compatible-name-content");
    await fs.promises.writeFile(path.join(runtime, originalName), payload);
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
    });

    assert.equal(server.puts.length, 2);
    assert.equal(server.puts[0].path, `/dav/target/${originalName}`);
    assert.equal(server.puts[1].path, `/dav/target/${compatibleName}`);
    assert.deepEqual(server.puts[0].body, payload);
    assert.deepEqual(server.puts[1].body, payload);
    assert.equal(server.puts[1].headers["content-length"], String(payload.length));
    assert.equal(server.puts[1].headers["transfer-encoding"], undefined);
    assert.equal(result.files[0].name, compatibleName);
    assert.equal(result.files[0].path, `/target/${compatibleName}`);
    assert.equal(fs.existsSync(path.join(runtime, originalName)), true);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("a WebDAV backend that accepts four-byte filenames keeps the original name", async () => {
  const runtime = await createTestDir("upload-original-name");
  const server = await startWebDavServer();
  try {
    const originalName = "title-🍷-BV1TEST.mp4";
    await fs.promises.writeFile(path.join(runtime, originalName), "original-name-content");
    const result = await uploadWithAList(runtime, "/target", testConfig({ alistUrl: server.url }), {
      cleanupLocal: false,
      verificationDelaysMs: [0],
      log: noopLog,
    });

    assert.equal(server.puts.length, 1);
    assert.equal(result.files[0].name, originalName);
    assert.equal(result.files[0].path, `/target/${originalName}`);
  } finally {
    await server.close();
    await removeTestDir(runtime);
  }
});

test("history upload confirms an OpenList-escaped existing file without re-uploading it", async () => {
  const runtime = await createTestDir("upload-openlist-escaped-existing");
  const name = "旅谣'米砂'.mp4";
  const body = Buffer.from("already-on-remote");
  let putCalls = 0;
  let listCalls = 0;
  try {
    await fs.promises.writeFile(path.join(runtime, name), body);
    const client = {
      exists: async () => true,
      createDirectory: async () => undefined,
      stat: async () => {
        const error = new HttpFailure("not found");
        error.status = 404;
        throw error;
      },
      getDirectoryContents: async () => {
        listCalls += 1;
        return [{
          filename: `/target/旅谣\\'米砂'.mp4`,
          basename: `旅谣\\'米砂'.mp4`,
          type: "file",
          size: body.length,
        }];
      },
      putFileContents: async () => {
        putCalls += 1;
        return true;
      },
    };
    const result = await uploadWithAList(runtime, "/target", testConfig(), {
      uploadIntent: "history_upload",
      cleanupLocal: false,
      verificationDelaysMs: [0],
      client,
      log: noopLog,
    });
    assert.equal(result.allVerified, true);
    assert.equal(result.files.length, 1);
    assert.equal(putCalls, 0);
    assert.equal(listCalls, 1);
  } finally {
    await removeTestDir(runtime);
  }
});

test("compatible filename generation avoids collisions with existing local names", () => {
  const base = buildCompatibilityUploadName("title-🍷BV1TEST.mp4");
  assert.ok(base);
  const reserved = new Set([base]);
  const collision = buildCompatibilityUploadName("title-🍷BV1TEST.mp4", reserved);
  assert.ok(collision);
  assert.notEqual(collision, base);
  assert.match(collision, /-[0-9a-f]{10}-2\.mp4$/);
  assert.equal(
    buildCompatibilityUploadName("title-🍷BV1TEST.mp4", new Set([base, collision])),
    collision.replace(/-2\.mp4$/, "-3.mp4"),
  );
});

test("compatibility filename detection covers normalization, unsafe characters and long UTF-8 names", () => {
  assert.equal(needsCompatibilityName("plain-video.mp4"), false);
  assert.equal(needsCompatibilityName("e\u0301-video.mp4"), true);
  assert.equal(needsCompatibilityName("bad:name?.mp4"), true);
  assert.equal(needsCompatibilityName(`${"中".repeat(100)}.mp4`), true);
  const alias = buildCompatibilityUploadName("bad:name?.mp4");
  assert.ok(alias);
  assert.equal(Buffer.byteLength(alias!, "utf8") <= 220, true);
  assert.doesNotMatch(alias!, /[:?]/);
});

test("zero-byte and remote-size mismatch failures preserve local files", async () => {
  const zeroDir = await createTestDir("upload-zero");
  try {
    await fs.promises.writeFile(path.join(zeroDir, "empty.mp4"), Buffer.alloc(0));
    const client = {
      exists: async () => true,
      createDirectory: async () => undefined,
      putFileContents: async () => true,
      stat: async () => ({ size: 0 }),
    };
    await assert.rejects(
      uploadWithAList(zeroDir, "/target", testConfig(), { cleanupLocal: false, client, verificationDelaysMs: [0], log: noopLog }),
      UploadOperationError
    );
    assert.equal(fs.existsSync(path.join(zeroDir, "empty.mp4")), true);

    const mismatchDir = await createTestDir("upload-mismatch");
    try {
      await fs.promises.writeFile(path.join(mismatchDir, "bad.mp4"), "12345");
      const mismatchClient = {
        exists: async () => true,
        createDirectory: async () => undefined,
        putFileContents: async () => true,
        stat: async () => ({ size: 4 }),
      };
      await assert.rejects(
        uploadWithAList(mismatchDir, "/target", testConfig(), { cleanupLocal: false, client: mismatchClient, verificationDelaysMs: [0], log: noopLog }),
        UploadOperationError
      );
      assert.equal(fs.existsSync(path.join(mismatchDir, "bad.mp4")), true);
    } finally {
      await removeTestDir(mismatchDir);
    }
  } finally {
    await removeTestDir(zeroDir);
  }
});

test("ensureRemoteDir ignores only a confirmed concurrent create", async () => {
  let existsCalls = 0;
  const concurrentClient = {
    exists: async () => {
      existsCalls += 1;
      return existsCalls >= 2;
    },
    createDirectory: async () => {
      throw new Error("already exists");
    },
  };
  await ensureRemoteDir(concurrentClient, "/one");

  const authClient = {
    exists: async () => {
      const error = new HttpFailure("unauthorized");
      error.status = 401;
      throw error;
    },
    createDirectory: async () => undefined,
  };
  await assert.rejects(ensureRemoteDir(authClient, "/one"), /unauthorized/);
});

test("directory errors are classified before queue retry decisions", async () => {
  const runtime = await createTestDir("upload-directory-errors");
  try {
    await fs.promises.writeFile(path.join(runtime, "sample.mp4"), "content");
    for (const status of [401, 403, 405, 429] as const) {
      const client = {
        exists: async () => false,
        stat: async () => {
          const error = new HttpFailure("missing");
          error.status = 404;
          throw error;
        },
        createDirectory: async () => {
          const error = new HttpFailure(`directory failure ${status}`);
          error.status = status;
          if (status === 429) error.headers = { "retry-after": "7" };
          throw error;
        },
        putFileContents: async () => { throw new Error("unexpected upload"); },
      };
      await assert.rejects(
        uploadWithAList(runtime, "/target", testConfig(), { cleanupLocal: false, client, log: noopLog }),
        (error: unknown) => {
          assert.ok(error instanceof UploadOperationError);
          assert.equal(error.uploadFailure.status, status);
          if (status === 401 || status === 403) assert.equal(error.permanent, true);
          if (status === 405) assert.equal(error.deferToNextCycle, true);
          if (status === 429) assert.equal(error.retryAfterMs, 7_000);
          return true;
        }
      );
    }
    assert.equal(fs.existsSync(path.join(runtime, "sample.mp4")), true);
  } finally {
    await removeTestDir(runtime);
  }
});

test("an empty local directory is rejected and retained", async () => {
  const runtime = await createTestDir("upload-empty-directory");
  try {
    const client = {
      exists: async () => true,
      createDirectory: async () => undefined,
      putFileContents: async () => { throw new Error("unexpected upload"); },
    };
    await assert.rejects(
      uploadWithAList(runtime, "/target", testConfig(), { cleanupLocal: false, client, log: noopLog }),
      UploadOperationError
    );
    assert.equal(fs.existsSync(runtime), true);
  } finally {
    await removeTestDir(runtime);
  }
});

test("verifyUploadedFile retries delayed visibility and rejects mismatched size", async () => {
  let calls = 0;
  const delayed = {
    stat: async () => {
      calls += 1;
      if (calls < 2) throw new Error("not visible");
      return { size: 10 };
    },
  };
  await verifyUploadedFile(delayed, "/file", 10, [0, 0]);
  assert.equal(calls, 2);

  await assert.rejects(
    verifyUploadedFile({ stat: async () => ({ size: 9 }) }, "/file", 10, [0]),
    UploadOperationError
  );
});

for (const status of [400,422]) test('WebDAV '+status+' with nested quota does not resend with fewer headers', async()=>{
  const runtime=await createTestDir('quota-header-retry');
  const server=await startWebDavServer({failPutName:'video.mp4',failPutStatus:status,
    failPutBody:'{"message":"InternalError: UserDayFlowOverLimited"}'});
  try {
    await fs.promises.writeFile(path.join(runtime,'video.mp4'),'payload');
    await assert.rejects(uploadWithAList(runtime,'/target',testConfig({alistUrl:server.url}),{
      cleanupLocal:false,files:['video.mp4'],verificationDelaysMs:[0],log:noopLog,
    }),error=>{
      assert.ok(error instanceof UploadOperationError);
      assert.equal(error.uploadFailure.remoteErrorCode,'UserDayFlowOverLimited');
      return true;
    });
    assert.equal(server.puts.length,1);
  } finally {await server.close();await removeTestDir(runtime);}
});

for (const mode of ['match','missing-hash','different','remote-change','local-change','timeout']) {
  test('ordinary multipart ID-safe reuse: '+mode, async () => {
    const runtime = await createTestDir('upload-reuse');
    const body = Buffer.from('old-part');
    const server = await startWebDavServer({ existingFiles: { '/dav/target/p1.mp4': body } });
    const local = path.join(runtime,'p1.mp4');
    let reads = 0;
    try {
      await fs.promises.writeFile(local,body);
      await fs.promises.writeFile(path.join(runtime,'p2.mp4'),'new-part');
      const work = uploadWithAList(runtime,'/target',testConfig({alistUrl:server.url}),{
        files:['p1.mp4','p2.mp4'], verificationDelaysMs:[0], log:noopLog,
        readRemoteContent: async target => {
          assert.equal(target,'/target/p1.mp4');
          reads++;
          if (mode === 'missing-hash') return null;
          if (mode === 'timeout') throw new Error('timeout');
          if (mode === 'local-change' && reads === 2) await fs.promises.writeFile(local,'NEW-part');
          const changed = mode === 'different' || (mode === 'remote-change' && reads === 2);
          return {size:body.length,md5:createHash('md5').update(changed ? 'NEW-part' : body).digest('hex')};
        },
      });
      if (mode === 'match') assert.ok((await work).allVerified);
      else await assert.rejects(work);
      assert.equal(server.puts.length,['match','remote-change','local-change'].includes(mode)?1:0);
      assert.equal(server.moves.length,0);
    } finally {await server.close();await removeTestDir(runtime);}
  });
}
