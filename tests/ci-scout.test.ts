import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {installScout, prepareScout, revision} from '../scripts/ci-scout.mjs';
import {createTestDir, removeTestDir} from './helpers.js';

const binary = 'test scanner';
const digest = createHash('sha256').update(binary).digest('hex');

async function fixture(t: TestContext, responses: string[], token = 'mock-token') {
  const dir = await createTestDir('scout');
  t.after(() => removeTestDir(dir));
  const cache = path.join(dir, 'cache');
  const target = path.join(dir, 'dist', 'scanner');
  const waits: number[] = [];
  t.mock.property(process, 'env', {GH_TOKEN: token});
  const gh = t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], options: {stdio: [string, number, string]}) => {
    assert.equal(command, 'gh');
    assert.deepEqual(args, ['api', '-H', 'Accept: application/octet-stream', 'repos/docker/scout-action/releases/assets/680211168']);
    const response = responses.shift();
    assert.ok(response, 'unexpected download');
    const success = response === 'ok' || response === 'corrupt';
    fs.writeSync(options.stdio[1], response === 'ok' ? binary : 'partial response with trailing bytes');
    return {status: success ? 0 : 1, stderr: 'private URL ' + response,
      error: response === 'timeout' ? {code: 'ETIMEDOUT'} : undefined};
  });
  const run = () => prepareScout(cache, target, digest, async ms => {waits.push(ms);});
  return {dir, cache, target, run, waits, gh};
}

test('verified cache works offline without downloading or using credentials', async t => {
  const f = await fixture(t, [], '');
  fs.writeFileSync(f.cache, binary);
  assert.equal(await f.run(), 'cache');
  assert.equal(fs.readFileSync(f.target, 'utf8'), binary);
  assert.equal(f.gh.mock.callCount(), 0);
});

test('corrupt cache and partial HTTP responses recover, then the repaired cache is reused', async t => {
  const f = await fixture(t, ['HTTP 403', 'HTTP 429', 'HTTP 502', 'ok']);
  fs.writeFileSync(f.cache, 'bad scanner');
  assert.equal(await f.run(), 'download');
  assert.deepEqual(f.waits, [15000, 30000, 60000]);
  assert.equal(fs.readFileSync(f.target, 'utf8'), binary);
  assert.equal(fs.readFileSync(f.cache, 'utf8'), binary);
  fs.unlinkSync(f.target);
  assert.equal(await f.run(), 'cache');
  assert.equal(f.gh.mock.callCount(), 4);
});

for (const error of ['HTTP 403', 'HTTP 408', 'HTTP 503', 'timeout', 'connection reset', 'unexpected EOF']) {
  test('bounded retries leave no executable or partial cache: ' + error, async t => {
    const f = await fixture(t, Array(4).fill(error));
    await assert.rejects(f.run(), /failed after retries/);
    assert.deepEqual(f.waits, [15000, 30000, 60000]);
    assert.deepEqual(fs.readdirSync(f.dir), []);
  });
}

for (const error of ['HTTP 401', 'HTTP 404', 'corrupt']) {
  test('permanent failures stop immediately and do not print response details: ' + error, async t => {
    const f = await fixture(t, [error]);
    await assert.rejects(f.run(), {message: error === 'corrupt' ? 'Scout download SHA256 mismatch' : 'Scout download failed: ' + error.slice(-3)});
    assert.deepEqual(f.waits, []);
    assert.deepEqual(fs.readdirSync(f.dir), []);
  });
}

test('missing token never falls back to anonymous download', async t => {
  const f = await fixture(t, [], '');
  await assert.rejects(f.run(), /requires GH_TOKEN/);
  assert.equal(f.gh.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('checksum failure after transient errors cannot promote a damaged cache', async t => {
  const f = await fixture(t, ['HTTP 503', 'corrupt']);
  fs.writeFileSync(f.cache, 'old version');
  await assert.rejects(f.run(), /SHA256 mismatch/);
  assert.deepEqual(fs.readdirSync(f.dir), ['cache']);
  assert.equal(fs.readFileSync(f.cache, 'utf8'), 'old version');
});

test('an existing action binary is never overwritten silently', async t => {
  const f = await fixture(t, ['ok']);
  fs.mkdirSync(path.dirname(f.target));
  fs.writeFileSync(f.target, 'unexpected');
  await assert.rejects(f.run(), {code: 'EEXIST'});
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'unexpected');
});

test('runner layout drift stops installation before any download', async t => {
  const f = await fixture(t, []);
  await assert.rejects(installScout(path.join(f.dir, '_temp'), digest), /directory not found/);
  assert.equal(f.gh.mock.callCount(), 0);
});

test('only the pinned action receives the binary, and the cache holds no credentials', async t => {
  const f = await fixture(t, ['ok']);
  const temp = path.join(f.dir, '_temp');
  const action = path.join(f.dir, '_actions/docker/scout-action', revision);
  fs.mkdirSync(temp);
  fs.mkdirSync(action, {recursive: true});
  fs.writeFileSync(path.join(action, 'index.js'), '');
  assert.equal(await installScout(temp, digest), 'download');
  assert.deepEqual(fs.readdirSync(temp), ['bfb-scout']);
  assert.equal(fs.readFileSync(path.join(temp, 'bfb-scout'), 'utf8'), binary);
  assert.equal(fs.readFileSync(path.join(action, 'dist/docker-scout-action_linux_amd64'), 'utf8'), binary);
});

test('a valid file from a different release is not reused', async t => {
  const f = await fixture(t, ['ok']);
  fs.writeFileSync(f.cache, 'earlier scanner');
  assert.equal(await f.run(), 'download');
  assert.equal(fs.readFileSync(f.target, 'utf8'), binary);
});

test('both mandatory scan steps use the pinned wrapper after verified installation', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/docker-publish.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = workflow.split('\n  image:\n')[1].split('\n  publish:\n')[0];
  const setup = job.slice(job.indexOf('name: Restore Docker Scout'), job.indexOf('name: Record all candidate'));
  assert.match(setup, /actions\/cache\/restore@v6/);
  assert.equal(setup.split("hashFiles('scripts/ci-scout.mjs')").length - 1, 2);
  assert.match(setup, /GH_TOKEN: \$\{\{ github.token \}\}\n        run: node scripts\/ci-scout.mjs/);
  assert.match(setup, /steps.scout.outputs.source == 'download'/);
  assert.match(setup, /actions\/cache\/save@v6/);
  assert.match(setup, /steps.scout-cache.outputs.cache-primary-key/);
  const scans = job.slice(job.indexOf('name: Record all candidate'), job.indexOf('name: Retain candidate'));
  assert.equal(scans.split('uses: docker/scout-action@' + revision).length - 1, 2);
  assert.equal(scans.split('steps.image.outputs.digest').length - 1, 2);
  assert.match(scans, /sarif-file: work\/candidate-security\/scout.sarif.json/);
  assert.match(scans, /only-fixed: true\s+only-severities: critical,high/);
  assert.match(scans, /exit-code: true/);
  assert.doesNotMatch(scans, /continue-on-error|\bif:|GH_TOKEN/);
});
