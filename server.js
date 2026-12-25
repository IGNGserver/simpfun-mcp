#!/usr/bin/env node
/**
 * simpfun-mcp — SimpFun (simpfun.cn) MCP server.
 *
 * 由 shenbimicro233/dsh-simpfun-helper 改造而来：保留原插件的 API 语义、脱敏与
 * 结果渲染，去掉 DSH 宿主依赖（ctx.tools / ctx.credentials / 审批门 / 后台任务），
 * 换成 MCP 工具 + 本地凭据文件。
 *
 * 传输：默认 stdio；设置 MCP_TRANSPORT=http 时启用 Streamable HTTP（PORT，默认 19301）。
 * 只读开关：SIMPFUN_MCP_READONLY=1 禁用所有变更类操作（action / sftp 写 / terminal exec）。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

import { createApiClient } from './lib/api-client.js';
import { createCtx, readToken, credentials } from './lib/store.js';
import { authState, authGuidance } from './lib/auth-state.js';
import { normalizeResult } from './lib/normalize.js';
import { maskSecrets, safeText } from './lib/safe-text.js';
import {
  renderAccount, renderInstances, renderDetail, renderFileList, renderFileWindow, isProbablyBinary, windowLines, WINDOW_MAX_CHARS,
} from './lib/read-format.js';
import { ACTION_REGISTRY, ACTION_OPERATION_IDS } from './lib/actions.js';
import { assertInstanceId } from './lib/validate.js';
import { renderTaskList, renderTotalQueue, renderScheduleList } from './lib/tasks.js';
import { runTerminalOutcome } from './lib/terminal.js';
import { web } from './lib/web.js';
import {
  fetchOnlineIndex, searchOnlineIndex, readOnlineDoc, DEFAULT_DOCS_ONLINE_INDEX_URL,
} from './lib/docs-online.js';
import { runSftp, normalizeRemotePath, DEFAULT_READ_MAX_BYTES } from './lib/sftp.js';
import { renderDiagnostics } from './lib/diagnostics-render.js';
import { mutateApiToken, API_TOKEN_KEY } from './lib/credentials.js';

const READONLY = process.env.SIMPFUN_MCP_READONLY === '1';
const BASE_URL = process.env.SIMPFUN_API_BASE || 'https://api.simpfun.cn';
const DOCS_BASE = process.env.SIMPFUN_DOCS_BASE || DEFAULT_DOCS_ONLINE_INDEX_URL;
const REQUEST_TIMEOUT_MS = Number(process.env.SIMPFUN_REQUEST_TIMEOUT_MS) || 30000;

const ctx = createCtx();
const api = createApiClient({
  baseUrl: BASE_URL,
  timeoutMs: REQUEST_TIMEOUT_MS,
  getToken: readToken,
});

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function text(value) {
  return { content: [{ type: 'text', text: String(value) }] };
}

function fail(value) {
  return { content: [{ type: 'text', text: String(value) }], isError: true };
}

/** 登录态预检：返回引导文案或 null。 */
async function gate() {
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  return null;
}

function readonlyGuard() {
  return READONLY ? '当前 MCP 服务器以只读模式运行（SIMPFUN_MCP_READONLY=1），该变更操作已拒绝。' : null;
}

/** 包装 handler：异常统一转为 MCP 文本错误。 */
function handle(fn) {
  return async (args, extra) => {
    try {
      const result = await fn(args, extra);
      if (result && typeof result === 'object' && result.content) return result;
      return text(result);
    } catch (error) {
      return fail(safeText(error, { limit: 1000, fallback: '操作失败' }));
    }
  };
}

// ---------------------------------------------------------------------------
// 账号 / 登录
// ---------------------------------------------------------------------------

async function doLogin(username, passwd) {
  const loginClient = createApiClient({ baseUrl: BASE_URL, timeoutMs: REQUEST_TIMEOUT_MS });
  const loginRes = await loginClient.postForm('/api/auth/login', { username, passwd });
  const token = loginRes.ok && loginRes.data && typeof loginRes.data.token === 'string' ? loginRes.data.token : null;
  if (!token) {
    if (loginRes.status === 400) return '账号或密码错误，请检查后重试';
    if (loginRes.status === 401) return '当前运营商/IP 不在简幻欢允许范围，请更换网络或按平台提示用微信小程序认证';
    return '简幻欢服务暂时不可用，请稍后再试';
  }
  const probeClient = createApiClient({ baseUrl: BASE_URL, timeoutMs: REQUEST_TIMEOUT_MS, getToken: async () => token });
  const probe = normalizeResult(await probeClient.get('/api/auth/info'));
  let uid = null;
  let accountName = username;
  let status = 'valid';
  let statusDetail = null;
  let lastCheckedAt = null;
  const info = probe.ok && probe.data && typeof probe.data.info === 'object' && probe.data.info !== null ? probe.data.info : null;
  if (info) {
    uid = info.id ?? null;
    if (typeof info.username === 'string' && info.username) accountName = info.username;
    lastCheckedAt = new Date().toISOString();
  } else {
    status = 'unknown';
    statusDetail = '登录成功，但账号信息校验未通过，已保存登录凭据。';
  }
  await mutateApiToken(ctx, () => ({
    kind: 'grant',
    payload: {
      token, uid, username: accountName, storedAt: new Date().toISOString(), lastCheckedAt, status, statusDetail,
    },
  }));
  return [
    '登录成功。',
    '账号：' + accountName,
    'uid：' + (uid === null ? '（未返回）' : String(uid)),
    '凭据状态：' + (status === 'valid' ? '有效' : '未知（已保存令牌）'),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// MCP 服务器
// ---------------------------------------------------------------------------

const server = new McpServer({ name: 'simpfun', version: '0.1.0' });

server.registerTool('simpfun_login', {
  title: '登录简幻欢',
  description: '使用简幻欢用户名和密码登录，保存 API 令牌到 MCP 服务器本地（~/.simpfun-mcp/credentials.json）。登录后其它工具才能访问账号数据。',
  inputSchema: {
    username: z.string().min(1).describe('简幻欢账号（用户名）'),
    passwd: z.string().min(1).describe('简幻欢密码'),
  },
}, handle(async ({ username, passwd }) => doLogin(username, passwd)));

server.registerTool('simpfun_logout', {
  title: '退出简幻欢登录',
  description: '清除本机保存的简幻欢 API 令牌与 SFTP 凭据缓存。',
  inputSchema: {},
}, handle(async () => {
  await credentials.deleteRecord(API_TOKEN_KEY);
  const all = await credentials.listRecords();
  let removed = 0;
  for (const record of all) {
    if (record.key.startsWith('simpfun-agent/sftp-')) {
      await credentials.deleteRecord(record.key);
      removed += 1;
    }
  }
  return `已退出登录：删除 API 令牌，清理 ${removed} 条 SFTP 凭据缓存。`;
}));

server.registerTool('simpfun_status', {
  title: '简幻欢登录状态',
  description: '查看本地登录状态、账号、UID、凭据校验时间与下一步引导（mode=auth），或导出运行版本与最近 SFTP 诊断（mode=diagnostics）。不发网络请求。',
  inputSchema: {
    mode: z.enum(['auth', 'diagnostics']).optional().describe('auth（默认）或 diagnostics'),
  },
}, handle(async ({ mode = 'auth' } = {}) => {
  if (mode === 'diagnostics') return renderDiagnostics();
  if (mode !== 'auth') return 'mode 必须为 auth 或 diagnostics。';
  const state = await authState(ctx);
  const labels = { valid: '有效', invalid: '已失效', blocked: '受限（白名单）', unknown: '未知（可能已过期）', absent: '未登录' };
  const lines = [
    '登录状态：' + (state.state === 'absent' ? '未登录' : '已登录'),
    '账号：' + (state.username || '（未记录）'),
    'uid：' + (state.uid === null || state.uid === undefined ? '（未记录）' : String(state.uid)),
    '凭据状态：' + (labels[state.state] || state.state),
    '上次校验时间：' + (state.lastCheckedAt || '（从未校验）'),
  ];
  if (state.statusDetail) lines.push('状态详情：' + state.statusDetail);
  const guidance = authGuidance(state);
  if (guidance) lines.push(guidance);
  return lines.join('\n');
}));

server.registerTool('simpfun_account', {
  title: '账号信息',
  description: '读取简幻欢账号详情：UID、用户名、积分、钻石、认证与 Pro 状态、关联 QQ、平台公告。只读。',
  inputSchema: {},
}, handle(async () => {
  const blocked = await gate();
  if (blocked) return blocked;
  const result = normalizeResult(await api.get('/api/auth/info'));
  if (!result.ok) return '请求失败：' + (result.msg || '服务端未给出说明');
  return maskSecrets(renderAccount(result.data && result.data.info));
}));

server.registerTool('simpfun_instances', {
  title: '实例列表',
  description: '列出账号下全部简幻欢实例：ID、名称、状态码、CPU、内存、磁盘、创建与上次付费时间。用返回的 ID 作为其它工具的 instanceId。只读。',
  inputSchema: {},
}, handle(async () => {
  const blocked = await gate();
  if (blocked) return blocked;
  const result = normalizeResult(await api.get('/api/ins/list'));
  if (!result.ok) return '请求失败：' + (result.msg || '服务端未给出说明');
  return maskSecrets(renderInstances(result.data && result.data.list));
}));

server.registerTool('simpfun_instance', {
  title: '实例详情',
  description: '读取单个实例的运行状态、资源用量、游戏信息、默认地址、端口分配（allocation ID 可用于 set_main_port 的 portId）、钻石与流量。只读。',
  inputSchema: {
    instanceId: z.string().min(1).describe('实例 ID（serverid），来自 simpfun_instances'),
  },
}, handle(async ({ instanceId }) => {
  const blocked = await gate();
  if (blocked) return blocked;
  const id = assertInstanceId(instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字。';
  const result = normalizeResult(await api.get('/api/ins/' + encodeURIComponent(id) + '/detail'));
  if (!result.ok) return '请求失败：' + (result.msg || '服务端未给出说明');
  return maskSecrets(renderDetail(result.data && result.data.data));
}));

server.registerTool('simpfun_properties', {
  title: '实例可视化配置',
  description: '读取实例可视化配置原文（编号行窗口），不解析、不修改。只读。',
  inputSchema: {
    instanceId: z.string().min(1).describe('实例 ID（serverid）'),
  },
}, handle(async ({ instanceId }) => {
  const blocked = await gate();
  if (blocked) return blocked;
  const id = assertInstanceId(instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字。';
  const result = normalizeResult(await api.get('/api/ins/' + encodeURIComponent(id) + '/properties'));
  if (!result.ok) return '请求失败：' + (result.msg || '服务端未给出说明');
  const data = result.data && result.data.data;
  if (data === null || data === undefined) return '该实例暂无可视化配置。';
  if (typeof data === 'string') return maskSecrets('可视化配置：\n' + windowLines(maskSecrets(data)));
  let serialized;
  try { serialized = JSON.stringify(data, null, 2); } catch { serialized = String(data); }
  return maskSecrets('可视化配置（返回为非字符串形态，已按 JSON 序列化）：\n' + windowLines(maskSecrets(serialized)));
}));

server.registerTool('simpfun_tasks', {
  title: '任务队列',
  description: 'operation=list 读取实例任务与计数（-2 执行中，-1 等待，0 完成，1 失败）；operation=queue 读取平台总体队列计数。只读。',
  inputSchema: {
    operation: z.enum(['list', 'queue']).describe('list 或 queue'),
    instanceId: z.string().optional().describe('list 必填，queue 省略'),
  },
}, handle(async ({ operation, instanceId }) => {
  const blocked = await gate();
  if (blocked) return blocked;
  let result;
  if (operation === 'queue') {
    result = await api.get('/api/ins/1/tasks', { query: { auth: false } });
  } else {
    if (!instanceId) return 'list 操作需要 instanceId。';
    const id = assertInstanceId(instanceId);
    if (!id) return 'instanceId 非法：只能是 1–16 位数字。';
    result = await api.get('/api/ins/' + encodeURIComponent(id) + '/tasks');
  }
  const normalized = normalizeResult(result);
  if (!normalized.ok) return '请求失败：' + (normalized.msg || '服务端未给出说明');
  return operation === 'queue' ? renderTotalQueue(normalized.data) : renderTaskList(normalized.data);
}));

server.registerTool('simpfun_schedule', {
  title: '计划任务列表',
  description: '列出实例计划任务（只读）：计划 ID、命令或电源动作（<POWER_ON>、<POWER_OFF>、<RESTART>）、UTC 时间与重复间隔（秒）。变更用 simpfun_action 的 schedule_create / schedule_delete。',
  inputSchema: {
    instanceId: z.string().min(1).describe('实例 ID（serverid）'),
  },
}, handle(async ({ instanceId }) => {
  const blocked = await gate();
  if (blocked) return blocked;
  const id = assertInstanceId(instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字。';
  const result = normalizeResult(await api.get('/api/ins/' + encodeURIComponent(id) + '/delaysend'));
  if (!result.ok) return '请求失败：' + (result.msg || '服务端未给出说明');
  return renderScheduleList(result.data);
}));

// ---------------------------------------------------------------------------
// 变更操作（simpfun_action）
// ---------------------------------------------------------------------------

const ACTION_DESCRIPTION = [
  '对简幻欢实例执行变更操作。变更不可自动重试；失败请核对远端状态后再决定是否重发。',
  'power {action: start|stop|restart|kill}（kill 强制关机）。结果以 simpfun_instance 状态与终端日志为准。',
  'traffic_mode {action: set_reset_cd|auto_reset|manual_reset|disable_more_traffic|enable_more_traffic, cd?: 整数分钟}。set_reset_cd 必填 cd。',
  'set_main_port {portId: 整数，来自 simpfun_instance 的 allocations ID}。',
  'rename_instance {name} 与 backup_create {tag}：1–64 个非空字符。',
  'schedule_create {command: ≤200 字符或 <POWER_ON>/<POWER_OFF>/<RESTART>, time: YYYY-MM-DD HH:mm（北京时间 UTC+8）, interval?: 非负重复间隔秒数}。',
  'schedule_delete {planId: 整数，来自 simpfun_schedule}。cancel_task {taskId: 整数，来自 simpfun_tasks}。',
  'reset_sftp_password {} 无参数，新密码不回显，SFTP 工具会自动获取。',
  'fix_permission_and_charset {} 仅修复已出现的权限/文件名乱码问题，不要预防性执行。',
].join('\n');

server.registerTool('simpfun_action', {
  title: '实例变更操作',
  description: ACTION_DESCRIPTION,
  inputSchema: {
    operation: z.enum(ACTION_OPERATION_IDS).describe('变更操作 id'),
    instanceId: z.string().min(1).describe('实例 ID（serverid），1–16 位数字'),
    params: z.record(z.string(), z.any()).optional().describe('操作专属参数'),
  },
}, handle(async ({ operation, instanceId, params }) => {
  const ro = readonlyGuard();
  if (ro) return ro;
  const spec = ACTION_REGISTRY[operation];
  if (!spec) return `不支持的操作类型 ${JSON.stringify(operation)}；可用操作：${ACTION_OPERATION_IDS.join(' / ')}。`;
  const id = assertInstanceId(instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  const validateError = spec.validate(params);
  if (validateError) return '参数校验未通过：' + validateError;
  const blocked = await gate();
  if (blocked) return blocked;
  let raw;
  try {
    raw = await spec.request({ api }, id, params);
  } catch (error) {
    return `请求执行异常：${safeText(error, { limit: 500 })}\n变更结果未知，请核对远端状态后再决定是否重试。`;
  }
  const result = normalizeResult(raw);
  if (!result.ok) {
    const lines = [`操作未成功：${result.msg || '服务端未给出说明'}`];
    if (result.kind === 'auth-invalid') lines.push('简幻欢凭据已失效，请重新登录后重试。');
    if (result.kind === 'network' || result.kind === 'timeout') lines.push('未自动重试；是否重发由你决定。');
    lines.push(`已执行操作：${operation}（实例 ${id}）`);
    return lines.join('\n');
  }
  const serverMsgRaw = result.data && typeof result.data.msg === 'string' ? safeText(result.data.msg.trim()) : '';
  const serverMsg = serverMsgRaw === 'success' ? '创建成功' : serverMsgRaw;
  const lines = [serverMsg || '操作已完成'];
  if (typeof spec.afterSuccess === 'function') {
    try {
      const note = await spec.afterSuccess(ctx, id, params);
      if (note) lines.push(note);
    } catch {
      lines.push('（提示：操作后的本地清理步骤失败，不影响服务端操作结果。）');
    }
  }
  lines.push(`已执行操作：${operation}（实例 ${id}）`);
  return safeText(lines.join('\n'), { limit: 2000 });
}));

// ---------------------------------------------------------------------------
// SFTP
// ---------------------------------------------------------------------------

const SFTP_OPS = ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'upload', 'download'];
const SFTP_WRITE_OPS = new Set(['write', 'edit', 'mkdir', 'delete', 'rename', 'upload']);

const SFTP_DESCRIPTION = [
  '通过进程内 SFTP 管理实例文件。实例 ID 决定目标主机。',
  'list / read / stat 为只读；write 覆盖文本，edit 替换字面量，mkdir 建目录，rename 移动，delete 删除常规文件或空目录，upload/download 在 MCP 服务器本机与实例之间传输。',
  'read 返回带行号的窗口（默认 128 KiB / 1000 行，超限请用 download 或分段）。',
  'remotePath 为 POSIX 路径，禁止 .. 段、NUL；list 可含 * ?（不展开为通配符，仅按字面列目录）。',
  '平台 SFTP 不支持 chmod；权限/乱码问题请用 simpfun_action 的 fix_permission_and_charset。',
  'upload 的 localPath 指向 MCP 服务器所在主机（NAS 容器内）的文件或目录；download 的 localPath 同理。',
].join('\n');

server.registerTool('simpfun_sftp', {
  title: 'SFTP 文件操作',
  description: SFTP_DESCRIPTION,
  inputSchema: {
    operation: z.enum(SFTP_OPS).describe('SFTP 操作'),
    instanceId: z.string().min(1).describe('实例 ID（serverid）'),
    remotePath: z.string().optional().describe('远程 POSIX 路径；list 默认 /'),
    content: z.string().optional().describe('write 必填，文件文本'),
    oldString: z.string().optional().describe('edit 必填，待替换字面量'),
    newString: z.string().optional().describe('edit 替换文本，空串或省略表示删除匹配'),
    replaceAll: z.boolean().optional().describe('edit 是否替换全部匹配（默认 false）'),
    toPath: z.string().optional().describe('rename 目标路径'),
    localPath: z.string().optional().describe('upload 源 / download 目标（MCP 服务器本机路径）'),
    resume: z.boolean().optional().describe('upload/download 断点续传（默认 false）'),
    offset: z.number().int().optional().describe('read 起始行（1-based，默认 1）'),
    limit: z.number().int().optional().describe('read 行数上限 / list 条目上限'),
    background: z.boolean().optional().describe('保留字段；MCP 模式同步执行，忽略'),
  },
}, handle(async (args) => {
  const operation = args.operation;
  const id = assertInstanceId(args.instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  if (!SFTP_OPS.includes(operation)) return `不支持的操作类型 ${JSON.stringify(operation)}；可用操作：${SFTP_OPS.join(' / ')}。`;
  if (READONLY && SFTP_WRITE_OPS.has(operation)) return readonlyGuard();
  const blocked = await gate();
  if (blocked) return blocked;

  const remotePath = args.remotePath;
  if (operation !== 'upload' && operation !== 'download') {
    if (typeof remotePath !== 'string' || remotePath.trim() === '') return `${operation} 操作需要 remotePath。`;
  }
  const remote = remotePath === undefined ? '/' : normalizeRemotePath(remotePath, { allowGlob: operation === 'list' });
  if (remote === null) return '远程路径非法（含 ".." 段、空字节或不允许的通配符）。';

  let spec;
  switch (operation) {
    case 'list': {
      const result = await runSftp(ctx, api, { operation: 'list', instanceId: id, remote, rawList: true });
      if (!result.ok) return result.msg;
      const entries = Array.isArray(result.text) ? result.text : [];
      const offset = Number.isFinite(args.offset) && args.offset >= 0 ? Math.floor(args.offset) : 0;
      const limit = Number.isFinite(args.limit) && args.limit >= 1 ? Math.min(200, Math.floor(args.limit)) : 200;
      return maskSecrets(renderFileList(entries, { offset, limit }));
    }
    case 'read': {
      const offset = Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
      const limit = Number.isFinite(args.limit) ? Math.min(1000, Math.max(1, Math.floor(args.limit))) : 1000;
      const result = await runSftp(ctx, api, { operation: 'read', instanceId: id, remote, window: { offset, limit, maxBytes: DEFAULT_READ_MAX_BYTES } });
      if (!result.ok) return result.msg;
      const win = result.text;
      const header = `文件 ${remote}（请求第 ${offset} 行起，最多 ${limit} 行）：`;
      if (win && win.oversize) return maskSecrets(win.message);
      const lines = win && Array.isArray(win.lines) ? win.lines : [];
      if (lines.length === 0) {
        return maskSecrets(`${header}\n` + renderFileWindow([], { startLine: offset, limit, totalLines: win.totalLines, reachedEnd: win.reachedEnd, hitLineLimit: win.hitLineLimit }));
      }
      const joined = lines.join('\n');
      if (isProbablyBinary(joined)) return '文件疑似二进制，不便直接查看：请改用 simpfun_sftp 的 download 操作取回后再查看。';
      return maskSecrets(`${header}\n` + renderFileWindow(lines, {
        startLine: offset, limit, maxChars: WINDOW_MAX_CHARS,
        totalLines: win.totalLines, reachedEnd: win.reachedEnd, hitLineLimit: win.hitLineLimit,
      }));
    }
    case 'stat':
      spec = { operation: 'stat', instanceId: id, remote };
      break;
    case 'write':
      if (typeof args.content !== 'string') return 'write 操作需要 content。';
      if (args.content.length > 1048576) return 'content 超过 1,048,576 字符上限。';
      spec = { operation: 'write', instanceId: id, remote, content: args.content };
      break;
    case 'edit':
      if (typeof args.oldString !== 'string' || args.oldString === '') return 'edit 操作需要非空 oldString。';
      spec = { operation: 'edit', instanceId: id, remote, oldString: args.oldString, newString: args.newString ?? '', replaceAll: args.replaceAll === true };
      break;
    case 'mkdir':
      spec = { operation: 'mkdir', instanceId: id, remote };
      break;
    case 'delete':
      spec = { operation: 'delete', instanceId: id, remote };
      break;
    case 'rename': {
      if (typeof args.toPath !== 'string' || args.toPath.trim() === '') return 'rename 操作需要 toPath。';
      const toRemote = normalizeRemotePath(args.toPath);
      if (toRemote === null) return 'toPath 非法。';
      spec = { operation: 'rename', instanceId: id, remote, toRemote };
      break;
    }
    case 'upload': {
      if (typeof args.localPath !== 'string' || args.localPath.trim() === '') return 'upload 操作需要 localPath（MCP 服务器本机路径）。';
      if (typeof remotePath !== 'string' || remotePath.trim() === '') return 'upload 操作需要 remotePath。';
      spec = { operation: 'upload', instanceId: id, remote, local: args.localPath, resume: args.resume === true };
      break;
    }
    case 'download': {
      if (typeof args.localPath !== 'string' || args.localPath.trim() === '') return 'download 操作需要 localPath（MCP 服务器本机路径）。';
      if (typeof remotePath !== 'string' || remotePath.trim() === '') return 'download 操作需要 remotePath。';
      spec = { operation: 'download', instanceId: id, remote, local: args.localPath, resume: args.resume === true };
      break;
    }
    default:
      return `不支持的操作类型 ${JSON.stringify(operation)}。`;
  }
  const result = await runSftp(ctx, api, spec);
  if (!result.ok) return result.msg;
  return maskSecrets(typeof result.text === 'string' ? result.text : JSON.stringify(result.text));
}));

// ---------------------------------------------------------------------------
// 终端
// ---------------------------------------------------------------------------

server.registerTool('simpfun_terminal', {
  title: '实例终端（WebSocket 控制台）',
  description: [
    '通过 WebSocket 访问实例服务器控制台。info 查看连接信息（token 不展示），logs 拉取历史输出，exec 发送一条控制台命令（如 Minecraft 的 say / op，不是 shell 命令）。',
    'exec 会改变服务器状态；在 MCP 模式下没有 DSH 审批门，请确认调用方可信。',
  ].join('\n'),
  inputSchema: {
    operation: z.enum(['info', 'logs', 'exec']).describe('info / logs / exec'),
    instanceId: z.string().min(1).describe('实例 ID（serverid）'),
    command: z.string().optional().describe('exec 必填，一条非空命令（≤200 字符，无控制字符）'),
    waitMs: z.number().optional().describe('输出静默窗口（800–8000ms，默认 800）'),
    background: z.boolean().optional().describe('保留字段；MCP 模式同步执行'),
  },
}, handle(async (args) => {
  const mode = args.operation;
  const id = assertInstanceId(args.instanceId);
  if (!id) return 'instanceId 非法：只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  if (mode === 'exec') {
    if (READONLY) return readonlyGuard();
    const command = args.command;
    if (typeof command !== 'string' || command.trim() === '') return 'exec 操作缺少参数 command。';
    if (/[\u0000-\u001F\u007F-\u009F]/.test(command)) return 'command 不能包含换行或控制字符。';
    if (command.length > 200) return `command 长度不能超过 200 个字符（当前 ${command.length} 个）。`;
  }
  const blocked = await gate();
  if (blocked) return blocked;
  const outcome = await runTerminalOutcome({ api }, { ...args, instanceId: id }, mode, {});
  if (outcome.apiFailure) return '请求失败：' + (outcome.apiFailure.msg || '终端请求失败');
  if (!outcome.ok) return outcome.text;
  return outcome.text;
}));

// ---------------------------------------------------------------------------
// 文档
// ---------------------------------------------------------------------------

server.registerTool('simpfun_docs_search', {
  title: '搜索简幻欢维基',
  description: '在线检索简幻欢社区维基索引（llms.txt）的标题、路径、分类与来源。需要全文时用 simpfun_docs_read。',
  inputSchema: {
    query: z.string().min(1).describe('检索关键词，支持中英文'),
    category: z.string().optional().describe('可选：精确分类过滤'),
    limit: z.number().int().optional().describe('返回条数（默认 5，最大 10）'),
  },
}, handle(async ({ query, category, limit }) => {
  const index = await fetchOnlineIndex(web, { docsOnlineBase: DOCS_BASE });
  const searchResult = searchOnlineIndex(index.entries, query, {
    category,
    limit: limit === undefined ? 5 : Math.min(10, Math.max(1, Math.floor(limit))),
    max: 10,
  });
  const lines = ['来源：简幻欢社区维基（CC BY-NC-SA 4.0）', `索引：${index.url}`, '抓取时间：' + index.fetchedAt];
  if (index.truncated) lines.push('注意：索引内容被截断，检索结果可能不完整。');
  lines.push('');
  lines.push(`检索“${query}”${category ? `（分类=${category}）` : ''}：在线维基命中 ${searchResult.total} 条${searchResult.truncated ? `，以下显示前 ${searchResult.results.length} 条` : ''}。`);
  if (!searchResult.results.length) {
    lines.push('在线维基索引未命中；可换更具体的关键词后重试，或去掉 category。');
    return lines.join('\n');
  }
  searchResult.results.forEach((item, i) => {
    lines.push('');
    lines.push(`${i + 1}. [在线维基] ${item.title}（分类：${item.section}）`);
    lines.push(`   页面：${index.base}/llms.mdx/${item.path}`);
    lines.push('   需要全文时用 simpfun_docs_read 获取（slug 可直接使用上方页面路径）。');
  });
  lines.push('');
  lines.push('引用在线维基内容时请注明：简幻欢社区维基（CC BY-NC-SA 4.0）和页面地址。');
  return lines.join('\n');
}));

server.registerTool('simpfun_docs_read', {
  title: '读取简幻欢维基页面',
  description: '按在线索引白名单读取单页维基（返回来源 URL、抓取时间与行号窗口）。',
  inputSchema: {
    slug: z.string().min(1).describe('docs/...md 路径、/llms.mdx/... 路径、完整页面 URL 或标题'),
    offset: z.number().int().optional().describe('起始行（1-based，默认 1）'),
    limit: z.number().int().optional().describe('行数（默认 120，最大 400）'),
  },
}, handle(async ({ slug, offset, limit }) => {
  const page = await readOnlineDoc(web, { docsOnlineBase: DOCS_BASE }, slug);
  const start = Number.isFinite(offset) && offset >= 1 ? Math.floor(offset) : 1;
  const count = Number.isFinite(limit) && limit >= 1 ? Math.min(400, Math.floor(limit)) : 120;
  const body = windowLines(page.text, { offset: start, limit: count, maxChars: WINDOW_MAX_CHARS });
  const lines = ['来源：简幻欢社区维基（CC BY-NC-SA 4.0）', `页面：${page.url}`, '抓取时间：' + page.fetchedAt];
  if (page.truncated) lines.push('注意：页面内容被截断，如需完整内容可稍后重试或分段读取。');
  lines.push('');
  lines.push(body || '（该页面清洗后没有可显示的文本。）');
  return lines.join('\n');
}));

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function startStdio() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[simpfun-mcp] stdio 传输已启动');
}

async function startHttp() {
  const port = Number(process.env.PORT) || 19301;
  const host = process.env.HOST || '0.0.0.0';
  const transports = new Map();

  const httpServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: 'simpfun-mcp' }));
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      const sessionId = req.headers['mcp-session-id'];
      let transport = sessionId ? transports.get(sessionId) : undefined;
      if (req.method === 'POST' && !transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { transports.set(id, transport); },
        });
        transport.onclose = () => { if (transport.sessionId) transports.delete(transport.sessionId); };
        await server.connect(transport);
      }
      if (!transport) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: missing session' }, id: null }));
        return;
      }
      let body;
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      }
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.error('[simpfun-mcp] HTTP 请求处理失败：', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  });

  httpServer.listen(port, host, () => {
    console.error(`[simpfun-mcp] Streamable HTTP 已启动：http://${host}:${port}/mcp`);
  });
}

const mode = (process.env.MCP_TRANSPORT || 'stdio').toLowerCase();
if (mode === 'http') await startHttp();
else await startStdio();
