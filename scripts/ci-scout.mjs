import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

// docker/scout-action v1.28.0, release asset docker-scout-action_linux_amd64.
export const revision = '4bbf17a9da65a7b5497361bb407e88cc9548f69c';
const asset = 'repos/docker/scout-action/releases/assets/680211168';
const checksum = 'b78bf7d95f4b955dabd17293a0acf38d380fd2c5f3ea5b57bd6a8cb9dbc2959f';
const delays = [15_000, 30_000, 60_000];

async function matches(file, expected) {
  const info = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!info?.isFile()) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === expected;
}

function fetchAsset(fd) {
  if (!process.env.GH_TOKEN) throw new Error('Scout download requires GH_TOKEN');
  const result = childProcess.spawnSync('gh', ['api', '-H', 'Accept: application/octet-stream', asset], {
    timeout: 90_000, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8',
  });
  if (result.status === 0 && !result.error) return;
  // Never print raw gh output: redirected release URLs may contain signed parameters.
  const status = result.stderr?.match(/HTTP (\d{3})\b/)?.[1];
  const code = status || result.error?.code || 'transport error';
  const retry = status ? /^(403|408|429|5\d\d)$/.test(status)
    : code === 'ETIMEDOUT' || /timeout|connection reset|unexpected EOF|temporary failure|TLS handshake/i.test(result.stderr ?? '');
  if (!retry) throw new Error('Scout download failed: ' + code);
  return code;
}

export async function prepareScout(cache, target, expected = checksum, wait = sleep) {
  const cached = await matches(cache, expected);
  if (!cached) {
    const temporary = cache + '.' + randomUUID();
    try {
      for (let i = 0; ; i++) {
        const fd = fs.openSync(temporary, i === 0 ? 'wx' : 'w', 0o600);
        let failure;
        try {failure = fetchAsset(fd);} finally {fs.closeSync(fd);}
        if (!failure) break;
        if (i === delays.length) throw new Error('Scout download failed after retries: ' + failure);
        console.warn('Scout download failed (%s), retrying in %ds', failure, delays[i] / 1000);
        await wait(delays[i]);
      }
      if (!await matches(temporary, expected)) throw new Error('Scout download SHA256 mismatch');
      fs.renameSync(temporary, cache);
    } finally {fs.rmSync(temporary, {force: true});}
  }
  // The official action chmods and executes this file instead of downloading anonymously.
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.copyFileSync(cache, target, fs.constants.COPYFILE_EXCL);
  return cached ? 'cache' : 'download';
}

export async function installScout(temp, expected = checksum) {
  const action = path.resolve(temp, '../_actions/docker/scout-action', revision);
  if (!fs.existsSync(path.join(action, 'index.js'))) throw new Error('Pinned Scout action directory not found');
  return prepareScout(path.join(temp, 'bfb-scout'), path.join(action, 'dist/docker-scout-action_linux_amd64'), expected);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const temp = process.env.RUNNER_TEMP;
  if (!temp || process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Expected Linux x64 Actions runner');
  const source = await installScout(temp);
  console.log('Verified Scout binary from ' + source);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, 'source=' + source + '\n');
}
