import { createHash } from 'node:crypto';
import type { AppConfig } from './config.js';

// Provider messages may include URLs, cookies, or signed query strings. Only
// return catalog values, never a substring supplied by a remote service.
const signals = {
  quota: ['网盘今日流量已达上限', '等待额度恢复后继续上传，调整上传速度不会重置额度。',
    'UserDayFlowOverLimited DailyFlowLimitExceeded'],
  flow: ['网盘流量受限', '请检查网盘流量额度，恢复时间以网盘提示为准。', 'UserFlowOverLimited'],
  rate: ['请求过于频繁', '等限流解除后继续。频繁出现时可降低并发或增大文件上传间隔。',
    'RequestTooFrequently TooManyRequests userRateLimitExceeded rateLimitExceeded SlowDown Throttled'],
  concurrency: ['并发请求过多', '减少同时进行的上传，稍后继续。', 'ExceedMaxConcurrency'],
  capacity: ['存储空间不足', '检查网盘剩余容量和 OpenList 临时目录，释放空间后再继续。',
    'InsufficientStorage NoEnoughSpace ExceedCapacityForbidden storageQuotaExceeded quotaLimitReached insufficient_space'],
  size: ['单个文件过大', '检查网盘单文件限制和分片配置，也可选择更低画质。', 'EntityTooLarge FileSizeExceeded SingleFileSizeOverLimit UploadSingleFileOverLimited SingleFileOverLimit'],
  proxy: ['上传请求过大', '检查反向代理和存储服务的请求大小限制，再复核文件。', 'RequestEntityTooLarge'],
  login: ['存储登录失效', '核对 BFB 的存储账号和登录状态，恢复后重新检查。', ''],
  grant: ['网盘授权失效', '在 OpenList 或 AList 的对应挂载中重新授权，再检查远端。',
    'InvalidSessionKey InvalidAuthenticationToken InvalidAccessToken AccessTokenExpired RefreshTokenExpired invalid_grant AuthenticationExpired'],
  permission: ['无法访问目标目录', '检查存储账号的目录权限和挂载的写入权限。', 'AccessDenied insufficientFilePermissions AuthorizationPermissionMismatch'],
  name: ['网盘不接受文件名', '检查文件名中的特殊字符或命名模板，保留已完成的分 P。', 'EmojiArgumentError InvalidFileName InvalidName'],
  length: ['文件路径过长', '缩短存储路径或命名模板，再检查实际文件名。', 'KeyTooLongError PathTooLong'],
  path: ['找不到目标目录', '检查挂载是否在线、根目录 ID 和归档路径是否正确。', 'NoSuchBucket ForbiddenDriveNotValid NotFound.FileId StorageNotFound'],
  network: ['连接中断或超时', '连接恢复后先检查远端，避免重复上传。', ''],
  service: ['存储服务暂时异常', '检查存储服务与网关状态，恢复后先确认文件是否已写入。', 'ServiceUnavailable InternalError'],
  session: ['上传会话已过期', '先确认远端文件是否存在，缺失时再建立新的上传。', 'NoSuchUpload UploadIdExpired'],
  visibility: ['等待确认上传结果', '网盘已接受上传，等待文件可见，暂不重复提交。', ''],
  conflict: ['远端文件存在冲突', '核对两个版本后再决定是否采用候选。', ''],
  local: ['本地文件不可用', '检查本地文件和下载目录，必要时重新下载。', ''],
  local_permission: ['本地目录无法读写', '检查 BFB 的下载目录、挂载读写权限和运行用户。', ''],
  unsupported: ['存储不支持当前复核方式', '检查存储接口和挂载配置后重新复核。', ''],
  disk: ['本地磁盘空间不足', '检查 BFB 数据目录及下载缓存所在磁盘，释放空间后重试。', ''],
  unavailable: ['视频暂不可用', '等待来源恢复后复核。', ''],
  account: ['需要可用的 B 站账号', '检查账号登录状态和视频访问权限。', ''],
  tool: ['下载或媒体处理失败', '检查下载工具及媒体处理工具。', ''],
  unknown: ['上传结果需要复核', '暂时无法确定失败原因。请先检查远端，必要时复制诊断信息。', ''],
} as const;
export type FailureCause = keyof typeof signals;
export const causeLabel = (cause: FailureCause) => signals[cause][0];
export const causeAdvice = (cause: FailureCause) => signals[cause][1];
const codes = new Map<string, {code: string; cause: FailureCause}>();
for (const [key, [, , names]] of Object.entries(signals)) {
  for (const code of names.split(' ').filter(Boolean)) codes.set(code.toLowerCase(), {code, cause: key as FailureCause});
}
for (const code of ['baidu:111','baidu:-6','baidu:20016','baidu:20017','quark:11001','quark:14001','pikpak:4126','139:expired','115:expired','123:401']) {
  codes.set(code, {code, cause: 'grant'});
}
codes.set('123:429', {code:'123:429', cause:'rate'});

export function providerCode(message: string): string | undefined {
  const source = message.slice(0, 8192)
    .replace(/\b(?:filename|file name|path)\b["']?\s*[:=]?\s*(?:"[^"]*"|'[^']*'|[^,;\n]*?(?=\s+(?:error|cause|code|reason)\s*[:=]|[,;\n]|$))/gi,' ')
    .replace(/https?:\/\/\S+|\S*[\\/]\S*/gi, ' ');
  const baidu = /(?:pan\.baidu\.com|baidu_netdisk|百度网盘)/i.test(source) && /\berrno["']?\s*[:=]\s*(-?\d+)\b/i.exec(source);
  if (baidu && codes.has('baidu:' + baidu[1])) return codes.get('baidu:' + baidu[1])?.code;
  if (/quark_open|夸克开放/i.test(source)) {
    if (/\berrno["']?\s*[:=]\s*11001\b/i.test(source)) return 'quark:11001';
    if (/\berrno["']?\s*[:=]\s*14001\b/i.test(source) && /access_token/i.test(source)) return 'quark:14001';
  }
  if (/pikpak/i.test(source) && /ErrorCode:\s*4126\b/i.test(source)) return 'pikpak:4126';
  if (/123_open|123pan|123云盘/i.test(source)) {
    const match = /\bcode["']?\s*[:=]\s*(401|429)\b/i.exec(source);
    if (match) return '123:' + match[1];
  }
  if (/yun\.139\.com|139yun|移动云盘/i.test(source) && /authorization has expired/i.test(source)) return '139:expired';
  if (/\b115[_ ]?open\b|115网盘/i.test(source) && /(?:refresh[_ ]?token|授权).{0,20}(?:expired|invalid|失效)/i.test(source)) return '115:expired';
  if (/\b(?:uploadid expired|upload id expired)\b/i.test(source)) return 'UploadIdExpired';
  if (/\bstorage not found\b/i.test(source)) return 'StorageNotFound';

  if (/\b(?:authentication expired|authorization has expired|failed to refresh token)\b/i.test(source)) return 'AuthenticationExpired';
  // Never interpret a path component, file name or query parameter as a code.
  let fallback: string | undefined;
  for (const match of source.matchAll(/(?:^|[\s,:{"])([a-z][a-z0-9_.-]{2,80})(?=$|[\s,:}"])/gi)) {
    const code = codes.get(match[1].toLowerCase());
    if (!code) continue;
    if (code.cause !== 'service') return code.code;
    fallback = code.code;
  }
  return /\btoo many requests\b/i.test(source) ? 'TooManyRequests' : fallback;
}

export function knownCode(value: unknown) {
  return typeof value === 'string' ? codes.get(value.toLowerCase())?.code : undefined;
}

export function diagnose(input: {remoteErrorCode?: unknown; code?: unknown; status?: unknown; category?: unknown; kind?: unknown; summary?: unknown}): FailureCause {
  const signal = knownCode(input.remoteErrorCode);
  if (signal) return codes.get(signal.toLowerCase())!.cause;
  const message = typeof input.summary === 'string' ? input.summary.slice(0, 1000) : '';
  const reason = String(input.code || '');
  if (reason === 'REMOTE_SINGLE_FILE_SIZE_LIMIT') return 'size';
  if (reason === 'ENOSPC' || /\bENOSPC\b/.test(message)) return 'disk';
  if (reason === 'ENAMETOOLONG' || /\bENAMETOOLONG\b/.test(message)) return 'length';
  if (['EACCES','EROFS','EPERM'].includes(reason)) return 'local_permission';
  if (['ECONNRESET','ETIMEDOUT','ECONNREFUSED','ENOTFOUND'].includes(reason)) return 'network';
  if (reason === 'ENOENT' || reason.startsWith('LOCAL_UPLOAD_')) return 'local';
  switch (input.kind) {
    case 'local_file_missing': case 'local_file_changed': return 'local';
    case 'remote_size_limit': return 'size';
    case 'remote_size_conflict': case 'unknown_same_size': case 'conflict_candidate_ready': return 'conflict';
    case 'remote_visibility_timeout': case 'remote_visibility_stalled': return 'visibility';
    case 'remote_unsupported': return 'unsupported';
    case 'remote_permission': return 'permission';
    case 'remote_connection': return 'network';
    case 'recovery_source_wait': case 'access_probe': return 'unavailable';
    case 'download_tool_failure': return 'tool';
    case 'download_account_required': return 'account';
  }
  switch (input.status) {
    case 401: return 'login';
    case 403: return 'permission';
    case 408: case 504: return 'network';
    case 413: return 'proxy';
    case 429: return 'rate';
    case 502: case 503: return 'service';
    case 507: return 'capacity';
  }
  if (input.category === 'account') return 'account';
  if (input.category === 'tool') return 'tool';
  if (input.category === 'transient' || /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND)\b/.test(message)) return 'network';
  if (input.category === 'rate_limit') return 'rate';
  if (input.category === 'auth') return 'login';
  return 'unknown';
}

// Keep the latest read result separate from the last failed write.
export function inspectionCause(review: {operation?:unknown; failureCategory?:unknown; inspectionStatus?:unknown;
  remoteStatus?:unknown; localStatus?:unknown; kind?:unknown}, candidate=false): FailureCause | undefined {
  if (candidate && review.remoteStatus === 'mismatch') return 'conflict';
  if (review.operation === 'inspect' && review.failureCategory) {
    if (review.failureCategory === 'permission') return review.inspectionStatus === 401 ? 'login' : 'permission';
    if (review.failureCategory === 'unsupported') return 'unsupported';
    if (review.failureCategory === 'transient') return 'network';
    return 'unknown';
  }
  if (candidate && review.operation === 'inspect' && review.remoteStatus === 'missing') return 'visibility';
  if (candidate && ['missing','changed'].includes(String(review.localStatus))) return 'local';
  if (['remote_permission','remote_connection','remote_unsupported','remote_unknown'].includes(String(review.kind))) {
    return diagnose({kind:review.kind});
  }
}

export function needsUploadRepair(cause: FailureCause) {
  return ['capacity','disk','local_permission','grant','login','permission','proxy','path','name','length','flow','size'].includes(cause);
}

export function readCause(value: unknown): FailureCause | undefined {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(signals, value) ? value as FailureCause : undefined;
}

export function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}

export function storageIdentity(config: Pick<AppConfig,'alistUrl'|'alistUsername'|'uploadTransport'>) {
  return fingerprint(config.alistUrl, config.alistUsername, config.uploadTransport || 'webdav');
}
