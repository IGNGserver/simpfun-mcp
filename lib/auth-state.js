/**
 * 登录态预检（auth gate）：只读工具与 simpfun_action 共用的凭据状态门。
 * 只做"读记录 → 判状态 → 给引导文案"，不发网络请求；主动探测由 src/validator.js 负责。
 */

import { readApiTokenRecord } from './credentials.js';
import { safeGet, safeText } from './safe-text.js';

/** 凭据失效的结构化错误码（工具结果中出现） */
export const SIMPFUN_TOKEN_INVALID = 'SIMPFUN_TOKEN_INVALID';

const LOGIN_RECOVERY_GUIDANCE = '请调用 simpfun_login 工具登录后重试';

/** 读取当前登录态：无凭据记录为 'absent'，其余取记录 payload.status（缺省 'unknown'）。 */
export async function authState(ctx) {
  let record;
  try {
    record = await readApiTokenRecord(ctx);
  } catch {
    return {
      state: 'invalid',
      username: null,
      uid: null,
      statusDetail: 'unavailable',
      lastCheckedAt: null,
    };
  }
  const payload = safeGet(record, 'payload');
  const token = safeGet(payload, 'token');
  if (!payload || !token) {
    return { state: 'absent', username: null, uid: null, statusDetail: null, lastCheckedAt: null };
  }
  const secrets = [token];
  const text = key => typeof safeGet(payload, key) === 'string' ? safeText(safeGet(payload, key), { secrets }) : null;
  const state = text('status') ?? 'unknown';
  return {
    state,
    username: text('username'),
    uid: typeof safeGet(payload, 'uid') === 'number' ? safeGet(payload, 'uid') : text('uid'),
    statusDetail: text('statusDetail'),
    lastCheckedAt: text('lastCheckedAt'),
  };
}

/**
 * 按状态生成中文引导文案（返回 null 表示无需引导，直接执行）。
 * 文案永不包含 token 任何形式。
 */
export function authGuidance(state) {
  switch (state.state) {
    case 'valid':
      return null;
    case 'absent':
      return `尚未登录简幻欢账号，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
    case 'invalid':
      if (state.statusDetail === 'unavailable') {
        return `无法读取简幻欢凭据状态，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
      }
      return `${SIMPFUN_TOKEN_INVALID}：简幻欢凭据已失效${state.username ? `（账号 ${state.username}）` : ''}，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
    case 'blocked':
      return '当前网络/运营商被简幻欢访问策略限制（白名单）：请更换网络环境，或按平台提示在微信小程序完成认证后重试。';
    default:
      return '凭据状态未知（可能已过期）：将尝试本次调用；若返回未登录，请在侧栏「简幻欢」主页登录后重试。';
  }
}
