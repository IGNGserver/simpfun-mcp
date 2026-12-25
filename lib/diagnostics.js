/**
 * SFTP 操作诊断环形缓冲：记录最近操作的时间/操作/实例/结果类别/耗时/脱敏摘要，
 * 供 simpfun_status 的诊断模式导出；只在内存保存，绝不写入凭据或文件内容。
 */

import { readFileSync } from 'node:fs';
import { safeGet, safeText } from './safe-text.js';

/** 环形缓冲上限。 */
const MAX_EVENTS = 50;

/** 单条摘要字符上限。 */
const MAX_MESSAGE_CHARS = 160;

const OUTCOMES = new Set(['ok', 'failed', 'aborted', 'refused', 'unknown']);
const ERROR_CLASSES = new Set(['disconnect', 'refused', 'aborted', 'other']);

let events = [];

let pluginVersion = '';
try {
  pluginVersion = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '');
} catch {
  // package.json 不可读时按未知处理
}

/** 插件版本标签（不可得为未知）。 */
export function pluginVersionLabel() {
  return pluginVersion || '未知';
}

/** 记录一条操作事件：入口统一截断，字段非法回退保守值。 */
export function recordSftpEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  const record = {
    time: new Date().toISOString(),
    operation: safeText(safeGet(event, 'operation'), { limit: 32, singleLine: true, fallback: '' }) || '未知操作',
    instanceId: safeText(safeGet(event, 'instanceId'), { limit: 20, singleLine: true, fallback: '' }),
    outcome: OUTCOMES.has(safeGet(event, 'outcome')) ? safeGet(event, 'outcome') : 'other',
    durationMs: Number.isFinite(safeGet(event, 'durationMs')) && safeGet(event, 'durationMs') >= 0 ? Math.round(safeGet(event, 'durationMs')) : null,
    errorClass: ERROR_CLASSES.has(safeGet(event, 'errorClass')) ? safeGet(event, 'errorClass') : null,
    message: typeof safeGet(event, 'message') === 'string' ? safeText(safeGet(event, 'message'), { limit: MAX_MESSAGE_CHARS, singleLine: true, fallback: '' }) : '',
    pluginVersion: pluginVersion || '未知',
    code: /^SIMPFUN_[A-Z0-9_]{1,80}$/.test(safeText(safeGet(event, 'code'), { limit: 100, fallback: '' }))
      ? safeText(safeGet(event, 'code'), { limit: 100 }) : '',
    aborted: safeGet(event, 'aborted') === true || safeGet(event, 'outcome') === 'aborted',
    unknown: safeGet(event, 'unknown') === true || safeGet(event, 'outcome') === 'unknown',
    disconnected: safeGet(event, 'disconnected') === true || safeGet(event, 'errorClass') === 'disconnect',
    refused: safeGet(event, 'refused') === true || safeGet(event, 'outcome') === 'refused',
  };
  if (record.unknown) record.outcome = 'unknown';
  events.push(record);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  return { ...record };
}

/** 当前全部事件（时间升序副本）。 */
export function listSftpEvents() {
  return events.map(event => ({ ...event }));
}

/** 清空缓冲（仅测试使用）。 */
export function resetSftpEvents() {
  events = [];
}

/** 统计时间窗口内的连接类失败（disconnected/refused）；不足 2 次返回 null。 */
export function recentConnectionFailures(windowMs = 120000) {
  const floor = Date.now() - windowMs;
  let count = 0;
  for (const event of events) {
    const at = Date.parse(event.time);
    if (!Number.isFinite(at) || at < floor) continue;
    if (event.disconnected || event.refused) count += 1;
  }
  if (count < 2) return null;
  return { count, windowMs };
}

/** 汇总快速断连线索与结果未知记录。 */
export function summarizeSftpEvents() {
  const fastDisconnects = events.filter((event) =>
    event.disconnected
    && event.durationMs !== null && event.durationMs < 10000);
  const unknownCount = events.filter((event) => event.unknown).length;
  const lines = [];
  if (fastDisconnects.length >= 2) {
    lines.push(`发现多次快速断连线索（${fastDisconnects.length} 次，均在操作发起后 10 秒内断连）：请检查实例 SFTP 服务和连接状态。仅凭断连记录不能确认进程级异常逃逸，也不能证明所有故障已修复。`);
  }
  if (unknownCount > 0) {
    lines.push(`存在 ${unknownCount} 条结果未知记录：变更类操作断连后请先核对远端再决定是否重试。`);
  }
  if (lines.length === 0) {
    lines.push(events.length === 0 ? '近期无 SFTP 操作记录。' : '未命中已知问题签名。');
  }
  return lines;
}
