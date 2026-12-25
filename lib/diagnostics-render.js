/** 展示本地版本、最近 SFTP 事件与问题线索；不读取网络、凭据或会话日志。 */

import { readFileSync } from 'node:fs';
import { listSftpEvents, pluginVersionLabel, summarizeSftpEvents } from './diagnostics.js';
import { safeText } from './safe-text.js';

const OUTCOME_LABELS = {
  ok: '成功',
  failed: '失败',
  aborted: '已取消',
  refused: '连接被拒',
  unknown: '结果未知',
  other: '其他',
};

const ERROR_CLASS_LABELS = {
  disconnect: '断连',
  refused: '拒绝',
  aborted: '取消',
  other: '其他',
};

/** 读取 DSH 安装目录的版本，不可得时显示未知。 */
function readDshVersion() {
  try {
    const dir = process.env.DSH_INSTALL_DIR;
    if (!dir) return '未知（未提供 DSH_INSTALL_DIR）';
    return safeText(JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')).version, { limit: 100, singleLine: true, fallback: '未知' });
  } catch {
    return '未知（读取失败）';
  }
}

/** 读本包声明的 DSH 兼容范围。 */
function readEnginesRange() {
  try {
    return safeText(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines?.dsh, { limit: 100, singleLine: true, fallback: '未声明' });
  } catch {
    return '未知';
  }
}

/** 渲染环形缓冲事件表，每行一段有界文本。 */
function renderEvents() {
  const events = listSftpEvents();
  if (events.length === 0) return ['（无记录）'];
  return events.map((event) => [
    event.time,
    event.operation,
    event.instanceId === '' ? '' : `实例 ${event.instanceId}`,
    OUTCOME_LABELS[event.outcome] ?? event.outcome,
    event.errorClass ? `类别 ${ERROR_CLASS_LABELS[event.errorClass] ?? event.errorClass}` : '',
    event.durationMs === null ? '' : `耗时 ${event.durationMs}ms`,
    event.code,
    [event.aborted && '已取消', event.unknown && '结果未知', event.disconnected && '断连', event.refused && '连接被拒'].filter(Boolean).join(' / '),
    event.message,
  ].filter((part) => part !== '').join(' · '));
}

/** 返回最多 32768 字符的本地诊断文本。 */
export function renderDiagnostics() {
  return safeText([
    '插件版本：' + pluginVersionLabel(),
    'Node 版本：' + (process.versions.node ?? '未知'),
    'Electron 版本：' + (process.versions.electron ?? '（非 Electron 宿主）'),
    'DSH 版本：' + readDshVersion(),
    '兼容范围（engines.dsh）：' + readEnginesRange(),
    '',
    '最近 SFTP 操作（最多 50 条，时间为 UTC）：',
    ...renderEvents(),
    '',
    ...summarizeSftpEvents(),
  ].join('\n'), { limit: 32768 });
}
