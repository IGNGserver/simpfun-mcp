/**
 * 业务信封规范化：HTTP 成功但 body 为 {code: 非 200 整数, msg} 时视为业务失败
 * （成败判定解析 body 的 code/msg，不只看 HTTP 状态码）。
 * 只读工具与 simpfun_action 拿到请求结果后先过本函数再解读。
 */

import { safeGet, safeText } from './safe-text.js';

/** 规范化一次 API 调用结果：HTTP 层失败原样透传；HTTP 200 + 业务信封 → kind 'business' 失败；其余原样返回。 */
export function normalizeResult(result) {
  if (safeGet(result, 'ok') !== true) return result;
  const data = safeGet(result, 'data');
  const code = safeGet(data, 'code');
  if (data && typeof data === 'object' && typeof code === 'number' && code !== 200) {
    const rawMsg = safeGet(data, 'msg');
    return {
      ok: false,
      kind: 'business',
      status: result.status,
      code,
      msg: safeText(rawMsg, { fallback: '' }) || '业务失败（服务端未给出说明）',
    };
  }
  return result;
}
