/**
 * 简幻欢 API HTTP 客户端：零依赖、可注入 fetchImpl；HTTP 层不抛异常，统一返回规范化结果。
 * 返回值 msg/rawText 一律先过 maskSecrets（data 不脱敏，登录等业务需要 token 原值）。
 */

import { safeText } from './safe-text.js';
import { runDetached } from './error-boundaries.js';
export { maskSecrets } from './safe-text.js';

const DEFAULT_TIMEOUT_MS = 30000;
const RAW_TEXT_LIMIT = 200;

const HTML_FALLBACK_MSG = '服务端返回 HTML（疑似维护或网关错误）';
const NETWORK_FALLBACK_MSG = '网络请求失败';
const CANCELLED_MSG = '请求已取消';
const BODY_READ_FAIL_MSG = '响应读取失败';

function failure(kind, status, code, msg, secrets = []) {
  return { ok: false, kind, status, code, msg: safeText(msg, { secrets }) };
}

function looksLikeHtml(text) {
  return text.trimStart().startsWith('<');
}

function parseBody(text) {
  const trimmed = text.trim();
  if (!trimmed) return { parsed: false, body: null };
  try {
    return { parsed: true, body: JSON.parse(trimmed) };
  } catch {
    return { parsed: false, body: null };
  }
}

function bodyFields(body) {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    return {
      msg: typeof body.msg === 'string' ? body.msg : undefined,
      code: typeof body.code === 'number' ? body.code : undefined,
    };
  }
  return { msg: undefined, code: undefined };
}

/** 创建简幻欢 API 客户端：timeoutMs 支持数字或 getter（每次请求读一次快照）；getToken 异步取 token。 */
export function createApiClient({ baseUrl = 'https://api.simpfun.cn', timeoutMs = DEFAULT_TIMEOUT_MS, getToken, onAuthFailure, fetchImpl } = {}) {
  const doFetch = fetchImpl ?? (globalThis.fetch ? globalThis.fetch.bind(globalThis) : undefined);
  const root = baseUrl.replace(/\/+$/, '');

  // volatile 合规：timeoutMs 支持数字或 getter；每次请求开始读取一次快照，
  // 同一次请求内使用同一快照，不跨请求复用旧值。
  const readTimeoutMs = () => (typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs);

  function buildUrl(path, query) {
    const url = root + (path.startsWith('/') ? path : '/' + path);
    if (query == null) return url;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      params.append(key, String(value));
    }
    const qs = params.toString();
    if (!qs) return url;
    return url + (url.includes('?') ? '&' : '?') + qs;
  }

  function buildMultipart(fields) {
    const boundary = '----sfa' + Math.random().toString(16).slice(2) + Date.now().toString(16);
    const chunks = [];
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      const safeName = String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      chunks.push('--' + boundary + '\r\nContent-Disposition: form-data; name="' + safeName + '"\r\n\r\n' + String(value) + '\r\n');
    }
    chunks.push('--' + boundary + '--\r\n');
    return { body: chunks.join(''), contentType: 'multipart/form-data; boundary=' + boundary };
  }

  function buildUrlencoded(fields) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      params.append(String(name), String(value));
    }
    return { body: params.toString(), contentType: 'application/x-www-form-urlencoded' };
  }

  /**
   * 发起 HTTP 请求并规范化结果：表单默认 urlencoded，formEncoding 为 'multipart' 时
   * 走 multipart；失败按 kind 分类（network/timeout/server/auth-invalid/auth-blocked/http）。
   */
  async function request(method, path, opts = {}) {
    const { query, form, formEncoding = 'urlencoded', signal } = opts;
    const timeoutSnapshot = readTimeoutMs();
    const url = buildUrl(path, query);
    const headers = {};
    const secrets = [];
    let body;
    if (form != null) {
      const built = formEncoding === 'multipart' ? buildMultipart(form) : buildUrlencoded(form);
      headers['Content-Type'] = built.contentType;
      body = built.body;
      for (const key of ['password', 'passwd', 'token', 'secret', 'username', 'user_name']) {
        if (typeof form[key] === 'string' && form[key] !== '') secrets.push(form[key]);
      }
    }
    if (typeof getToken === 'function') {
      let token;
      try {
        token = await getToken();
      } catch {
        token = undefined;
      }
      if (token) {
        headers['Authorization'] = String(token);
        secrets.push(headers['Authorization']);
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let timer;
    if (timeoutSnapshot > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutSnapshot);
    }

    let res;
    try {
      if (!doFetch) throw new Error('fetch 不可用');
      res = await doFetch(url, { method, headers, body, signal: controller.signal });
    } catch (err) {
      if (timedOut) return failure('timeout', 0, undefined, '请求超时（' + timeoutSnapshot + 'ms）');
      if (externallyAborted) return failure('network', 0, 'ABORTED', CANCELLED_MSG);
      const detail = safeText(err, { secrets, limit: 400, fallback: '' });
      return failure('network', 0, undefined, NETWORK_FALLBACK_MSG + (detail ? '（' + detail + '）' : ''), secrets);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }

    let text;
    try {
      text = await res.text();
    } catch {
      if (timedOut) return failure('timeout', res.status ?? 0, undefined, '请求超时（' + timeoutSnapshot + 'ms）');
      if (externallyAborted) return failure('network', res.status ?? 0, 'ABORTED', CANCELLED_MSG);
      return failure('network', res.status ?? 0, undefined, BODY_READ_FAIL_MSG);
    }

    const status = res.status;
    const html = looksLikeHtml(text);
    const { parsed, body: parsedBody } = parseBody(text);
    const { msg: bodyMsg, code: bodyCode } = bodyFields(parsedBody);

    let result;
    if (html) {
      result = failure('server', status, bodyCode, bodyMsg || HTML_FALLBACK_MSG, secrets);
    } else if (status >= 200 && status < 300) {
      result = { ok: true, status, data: parsed ? parsedBody : null };
      if (!parsed) result.rawText = safeText(text, { limit: RAW_TEXT_LIMIT, secrets });
    } else if (status >= 500) {
      result = failure('server', status, bodyCode, bodyMsg || '服务端错误（HTTP ' + status + '）', secrets);
    } else if (status === 401) {
      if (bodyMsg && bodyMsg.includes('未登录')) {
        result = failure('auth-invalid', status, bodyCode, bodyMsg, secrets);
      } else {
        result = failure('auth-blocked', status, bodyCode, bodyMsg || '请求被拒绝（HTTP 401）', secrets);
      }
    } else if (status === 403 && bodyMsg && bodyMsg.includes('账号验证失败')) {
      result = failure('auth-invalid', status, bodyCode, bodyMsg, secrets);
    } else {
      result = failure('http', status, bodyCode, bodyMsg || 'HTTP ' + status + ' 请求失败', secrets);
    }

    if (status === 429) result.retryAfter = res.headers?.get?.('retry-after') ?? null;

    if (!result.ok && (result.kind === 'auth-invalid' || result.kind === 'auth-blocked') && typeof onAuthFailure === 'function') {
      void runDetached(() => onAuthFailure(result), { operation: 'api-auth-failure', domain: 'auth', secrets });
    }
    return result;
  }

  /** GET 便捷方法。 */
  function get(path, opts) {
    return request('GET', path, opts);
  }

  /** POST multipart/form-data 便捷方法。 */
  function postForm(path, fields, opts = {}) {
    return request('POST', path, { ...opts, form: fields, formEncoding: 'multipart' });
  }

  return { request, get, postForm };
}
