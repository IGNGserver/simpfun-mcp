/** 安全错误事实与显式领域转换。 */

import { safeGet, safeText } from './safe-text.js';

const DISCONNECTED_CODES = new Set([
  6, 7, 'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ENOTCONN', 'ETIMEDOUT',
  'ERR_NOT_CONNECTED', 'ERR_STREAM_PREMATURE_CLOSE',
]);
const DISCONNECTED_MESSAGE = /ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ENOTCONN|ETIMEDOUT|disconnect|connection (?:closed|lost|reset|ended|dropped)|no (?:sftp )?connection|unexpected (?:close|end) event|no response from server|socket hang up|timed? ?out/i;

function identifier(value, fallback, pattern, secrets) {
  if (typeof value !== 'string') return fallback;
  const text = safeText(value, { limit: 100, singleLine: true, secrets });
  return pattern.test(text) ? text : fallback;
}

/** 仅投影安全白名单字段，不保留原异常或 cause。 */
export function createFailure(spec, options = {}) {
  const secrets = safeGet(options, 'secrets');
  const failure = {
    code: identifier(safeGet(spec, 'code'), 'SIMPFUN_INTERNAL_ERROR', /^SIMPFUN_[A-Z0-9_]{1,80}$/, secrets),
    domain: identifier(safeGet(spec, 'domain'), 'internal', /^[a-z][a-z0-9-]{0,39}$/, secrets),
    category: identifier(safeGet(spec, 'category'), 'internal', /^[a-z][a-z0-9-]{0,39}$/, secrets),
    message: safeText(safeGet(spec, 'message'), { secrets }),
    aborted: safeGet(spec, 'aborted') === true,
    unknown: safeGet(spec, 'unknown') === true,
    disconnected: safeGet(spec, 'disconnected') === true,
    refused: safeGet(spec, 'refused') === true,
  };
  const upstreamCode = safeGet(spec, 'upstreamCode');
  if (typeof upstreamCode === 'number' && Number.isFinite(upstreamCode)) failure.upstreamCode = upstreamCode;
  else if (typeof upstreamCode === 'string') failure.upstreamCode = safeText(upstreamCode, { limit: 80, singleLine: true, secrets });
  const status = safeGet(spec, 'status');
  if (Number.isInteger(status) && status >= 0 && status <= 999) failure.status = status;
  const stage = identifier(safeGet(spec, 'stage'), undefined, /^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/, secrets);
  if (stage !== undefined) failure.stage = stage;
  return failure;
}

/** 将未知异常按调用方明确给出的来源转换；默认归 internal。 */
export function failureFromError(error, options = {}) {
  const upstreamCode = safeGet(error, 'code');
  return createFailure({
    code: safeGet(options, 'code'),
    domain: safeGet(options, 'domain'),
    category: safeGet(options, 'category'),
    message: safeGet(options, 'message') ?? error,
    upstreamCode: safeGet(options, 'upstreamCode') ?? upstreamCode,
    status: safeGet(options, 'status') ?? safeGet(error, 'status'),
    stage: safeGet(options, 'stage') ?? safeGet(error, 'stage'),
    aborted: safeGet(options, 'aborted') ?? (safeGet(error, 'aborted') === true || safeGet(error, 'name') === 'AbortError' || upstreamCode === 'ABORT_ERR' || upstreamCode === 'ABORTED'),
    unknown: safeGet(options, 'unknown') ?? safeGet(error, 'unknown'),
    disconnected: safeGet(options, 'disconnected') ?? safeGet(error, 'disconnected'),
    refused: safeGet(options, 'refused') ?? safeGet(error, 'refused'),
  }, options);
}

/** 创建只有安全 message 的新 Error，供宿主工具失败通道消费。 */
export function toToolError(failureOrValue, options = {}) {
  const message = safeGet(options, 'message') ?? safeGet(failureOrValue, 'message') ?? failureOrValue;
  return new Error(safeText(message, {
    limit: safeGet(options, 'limit') ?? 500,
    secrets: safeGet(options, 'secrets'),
    fallback: safeGet(options, 'fallback') ?? '操作失败',
  }));
}

/** 将既有 API Result 的上游状态和错误码转换为独立的安全失败。 */
export function failureFromApiResult(result, options = {}) {
  const kind = safeGet(result, 'kind');
  const categories = {
    network: 'network', timeout: 'timeout', server: 'server', http: 'http',
    business: 'business', 'auth-invalid': 'auth-invalid', 'auth-blocked': 'auth-blocked',
  };
  const aborted = safeGet(result, 'aborted') === true || safeGet(result, 'code') === 'ABORTED';
  const category = aborted ? 'aborted' : typeof kind === 'string' && Object.hasOwn(categories, kind) ? categories[kind] : 'internal';
  return createFailure({
    code: `SIMPFUN_API_${category.replace(/-/g, '_').toUpperCase()}`,
    domain: 'api', category, message: safeGet(result, 'msg'),
    status: safeGet(result, 'status'), upstreamCode: safeGet(result, 'code'),
    aborted, unknown: safeGet(result, 'unknown'),
  }, options);
}

/** 将工具执行中抛出的异常投影为安全 Error，并保留专用取消语义。 */
export async function runTool(work, options = {}) {
  try {
    throwIfAborted(safeGet(options, 'signal'));
    return await work();
  } catch (error) {
    const safe = toToolError(error, options);
    if (safeGet(error, 'name') === 'AbortError' || safeGet(safeGet(options, 'signal'), 'aborted')) safe.name = 'AbortError';
    throw safe;
  }
}

/** 沿用 SFTP 断连分类并独立保留取消与已发出变更的未知结果。 */
export function classifySftpError(error, sent = false) {
  const upstreamCode = safeGet(error, 'code') ?? safeGet(error, 'upstreamCode');
  const message = safeText(error, { limit: 4000 });
  const disconnected = safeGet(error, 'disconnected') === true || DISCONNECTED_CODES.has(upstreamCode) || DISCONNECTED_MESSAGE.test(message);
  const aborted = safeGet(error, 'aborted') === true || safeGet(error, 'name') === 'AbortError' || upstreamCode === 'ABORT_ERR' || upstreamCode === 'ABORTED';
  const unknown = safeGet(error, 'unknown') === true || (sent && (disconnected || aborted));
  const refused = safeGet(error, 'refused') === true || upstreamCode === 'ECONNREFUSED' || /ECONNREFUSED/i.test(message);
  const category = unknown ? 'unknown' : aborted ? 'aborted' : refused ? 'refused' : disconnected ? 'disconnected' : 'internal';
  return createFailure({
    code: `SIMPFUN_SFTP_${category === 'internal' ? 'FAILED' : category.toUpperCase()}`,
    domain: 'sftp', category, message, upstreamCode,
    status: safeGet(error, 'status'), stage: safeGet(error, 'stage'),
    aborted, unknown, disconnected, refused,
  });
}

/** 取消时抛出不带原始 reason 的专用取消异常。 */
export function throwIfAborted(signal) {
  if (!safeGet(signal, 'aborted')) return;
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  throw error;
}
