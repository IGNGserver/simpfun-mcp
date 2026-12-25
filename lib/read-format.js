/**
 * 只读结果渲染纯函数集，无任何 IO：成功数据渲染为中文文本，失败值映射为中文文案。
 * 对字段缺失/双形态保持容忍，缺块跳过、不抛异常；本模块不脱敏（tools 层统一过 maskSecrets）。
 */

import { authGuidance } from './auth-state.js';
import { failureFromApiResult, toToolError, throwIfAborted } from './errors.js';
import { safeGet, safeText } from './safe-text.js';

/** 行窗口默认字符上限（32KB）。 */
export const WINDOW_MAX_CHARS = 32768;

/** 文件/文本窗口默认行数上限。 */
export const WINDOW_DEFAULT_LIMIT = 200;

/** 字节数 → 人类可读字符串（B 不带小数，以上 1 位小数）；非有限数返回 '-'。 */
export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  if (i === 0) return `${n} B`;
  return `${value.toFixed(1)} ${units[i]}`;
}

/** 超长字符串截断：超过 n 字符截为前 n 字符加 '…'；非字符串原样返回。 */
export function capChars(s, n) {
  if (typeof s !== 'string') return s;
  if (s.length <= n) return s;
  return s.slice(0, n) + '…';
}

/** 折叠连续空白（含换行）为单个空格。 */
function collapseSpaces(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** 行窗口：取文本第 offset 行起 limit 行，行首带绝对行号；超长截断并提示上下余行。 */
export function windowLines(text, { offset = 1, limit = WINDOW_DEFAULT_LIMIT, maxChars = WINDOW_MAX_CHARS } = {}) {
  if (typeof text !== 'string' || text === '') return '';
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const total = lines.length;
  const start = Number.isFinite(offset) ? Math.floor(offset) : 1;
  const startLine = start >= 1 ? start : 1;
  const rawLimit = Number.isFinite(limit) ? Math.floor(limit) : WINDOW_DEFAULT_LIMIT;
  const lineLimit = rawLimit >= 1 ? rawLimit : WINDOW_DEFAULT_LIMIT;
  if (startLine > total) {
    return `（超出范围：内容共 ${total} 行，请求从第 ${startLine} 行开始）`;
  }
  const end = Math.min(startLine - 1 + lineLimit, total);
  const out = [];
  let used = 0;
  for (let i = startLine - 1; i < end; i += 1) {
    const rendered = `${i + 1}: ${lines[i]}`;
    used += rendered.length;
    if (used > maxChars) break;
    out.push(rendered);
  }
  const parts = [...out];
  if (out.length < end - (startLine - 1)) {
    parts.push(`…（内容较长，已按 ${maxChars} 字符上限截断）`);
  }
  const below = total - end;
  if (below > 0) {
    parts.push(`…（共 ${total} 行，下方还有 ${below} 行；可增大 offset/limit 查看剩余行）`);
  }
  const above = startLine - 1;
  if (above > 0) {
    parts.push(`…（上方还有 ${above} 行；可调小 offset 查看上文）`);
  }
  return parts.join('\n');
}

/** 猜测内容是否为二进制：含 NUL 或控制字符占比 > 0.3 返回 true。 */
export function isProbablyBinary(content) {
  if (typeof content !== 'string') return false;
  let total = 0;
  let bad = 0;
  for (const ch of content) {
    const cp = ch.codePointAt(0);
    total += 1;
    if (cp === 0) return true;
    if ((cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) || cp === 127 || (cp >= 128 && cp <= 159)) {
      bad += 1;
    }
  }
  if (total === 0) return false;
  return bad / total > 0.3;
}

/** 渲染实例概要列表；cpu/ram/disk 为无单位字符串，按核/GB 标注单位。 */
export function renderInstances(list, { max = 50 } = {}) {
  if (!Array.isArray(list)) return '未获取到实例列表（服务端返回为空）。';
  if (list.length === 0) return '当前账号暂无实例。';
  const header = `共 ${list.length} 个实例${list.length > max ? `（仅显示前 ${max} 个）` : ''}：`;
  // 实例状态码说明只在列表头出现一次（api-ins-list：state 无枚举文档，通常 0 为正常），不再逐行重复。
  const stateNote = '（实例状态码：文档未提供枚举，通常 0 为正常；运行状态详情可用 simpfun_instance 查看。）';
  const rows = [];
  for (const ins of list.slice(0, max)) {
    if (ins === null || typeof ins !== 'object') continue;
    const segs = [`id ${ins.id != null ? ins.id : '（未知）'}`];
    segs.push(`名称: ${typeof ins.name === 'string' && ins.name ? ins.name : '（未命名）'}`);
    if (ins.state != null) segs.push(`实例状态码: ${ins.state}`);
    if (ins.cpu != null) segs.push(`CPU: ${ins.cpu} 核`);
    if (ins.ram != null) segs.push(`内存: ${ins.ram} GB`);
    if (ins.disk != null) segs.push(`磁盘: ${ins.disk} GB`);
    if (ins.create_time != null) segs.push(`创建: ${ins.create_time}`);
    if (ins.last_paid_time != null) segs.push(`最近付费: ${ins.last_paid_time}`);
    rows.push('- ' + segs.join('｜'));
  }
  return [header, stateNote, ...rows].join('\n');
}

/** SFTP 列表渲染默认分页上限（与 sftp-client 的 DEFAULT_LIST_LIMIT 保持一致；工具层夹取后传入）。 */
const RENDER_LIST_DEFAULT_LIMIT = 200;

/** 条目修改时间：modifyTime（毫秒）→ ISO；兼容 modified_at 字符串形态。 */
function formatEntryMtime(entry) {
  const ms = entry && (entry.modifyTime ?? entry.mtime);
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  if (typeof entry?.modified_at === 'string' && entry.modified_at !== '') return entry.modified_at;
  return null;
}

/** 渲染 SFTP readdir 条目列表：类型/大小/修改时间（无内容类型列）；offset 起始索引 + limit 分页。 */
export function renderFileList(list, { offset = 0, limit = RENDER_LIST_DEFAULT_LIMIT } = {}) {
  if (!Array.isArray(list)) return '未获取到文件列表（服务端返回为空）。';
  const entries = list.filter((entry) => entry !== null && typeof entry === 'object');
  if (entries.length === 0) return '目录为空。';
  const start = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  const pageLimit = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), RENDER_LIST_DEFAULT_LIMIT) : RENDER_LIST_DEFAULT_LIMIT;
  if (start >= entries.length) {
    return `共 ${entries.length} 项；请求从第 ${start + 1} 项起超出范围（offset 从 0 起，可用 offset 翻页）。`;
  }
  const page = entries.slice(start, start + pageLimit);
  const note = start > 0 || page.length < entries.length
    ? `（第 ${start + 1}–${start + page.length} 项；可用 offset 翻页）` : '';
  const rows = [];
  for (const entry of page) {
    const name = entry.name != null ? String(entry.name) : '（未命名）';
    const isDir = entry.file === false || entry.type === 'd' || entry.isDirectory === true;
    const isLink = entry.type === 'l' || entry.isSymbolicLink === true;
    const typeLabel = isDir ? '目录' : isLink ? '符号链接' : '文件';
    const segs = [name, `类型: ${typeLabel}`];
    if (!isDir && entry.size != null) segs.push(`大小: ${formatBytes(entry.size)}`);
    const mtime = formatEntryMtime(entry);
    if (mtime) segs.push(`修改: ${mtime}`);
    rows.push('- ' + segs.join('｜'));
  }
  return [`共 ${entries.length} 项${note}：`, ...rows].join('\n');
}

/**
 * 渲染 SFTP 流式行窗口（readRemoteFileWindow 产物）：绝对行号 + 字符上限 + 上下余行提示。
 * reachedEnd 时 totalLines 为全文件行数（下方余行精确）；hitLineLimit 表示断流后下方行数未知。
 */
export function renderFileWindow(lines, { startLine = 1, limit = WINDOW_DEFAULT_LIMIT, maxChars = WINDOW_MAX_CHARS, totalLines = null, reachedEnd = false, hitLineLimit = false } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    if (reachedEnd && Number.isFinite(totalLines)) {
      return `（请求第 ${startLine} 行起超出文件末尾：文件共 ${totalLines} 行）`;
    }
    return `（请求第 ${startLine} 行起未读到内容；可能已超出文件末尾，可调小 offset 重试）`;
  }
  const out = [];
  let used = 0;
  let last = startLine - 1;
  let capped = false;
  for (const raw of lines) {
    last += 1;
    const rendered = `${last}: ${typeof raw === 'string' ? raw : String(raw)}`;
    used += rendered.length;
    if (used > maxChars) {
      capped = true;
      break;
    }
    out.push(rendered);
  }
  if (capped) out.push(`…（内容较长，已按 ${maxChars} 字符上限截断）`);
  if (hitLineLimit) {
    out.push(`…（文件较长，已读取到第 ${last} 行；可能还有更多行，可增大 offset 查看）`);
  } else if (reachedEnd && Number.isFinite(totalLines) && totalLines > last) {
    out.push(`…（共 ${totalLines} 行，下方还有 ${totalLines - last} 行；可增大 offset/limit 查看剩余行）`);
  }
  if (startLine > 1) {
    out.push(`…（上方还有 ${startLine - 1} 行；可调小 offset 查看上文）`);
  }
  return out.join('\n');
}

/** unix 秒 → 'YYYY-MM-DD HH:mm:ss UTC'；非有限数返回 null。 */
function formatUnixSeconds(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const d = new Date(n * 1000);
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** 是/否渲染：true→'是'，false→'否'，其余 null。 */
function yesNo(v) {
  if (typeof v !== 'boolean') return null;
  return v ? '是' : '否';
}

/** 已知英文状态枚举 → 中文（附原值）；未知值原样返回，不虚构解释。 */
function detailStatusLabel(v) {
  const known = /** @type {Record<string, string>} */ ({
    online: '在线',
    running: '运行中',
    restart: '重启中',
    stopped: '已停止',
    offline: '离线',
  });
  const label = typeof v === 'string' ? known[v] : undefined;
  return label != null ? `${label}（${v}）` : v;
}

/** 实例状态码统一文案：附「0 通常为正常」说明（仅单值语境；实例列表用 renderInstances 头部一次性说明）。 */
function instanceStateSuffix(v) {
  return `${v}（0 通常为正常）`;
}

/** 渲染账号信息；公告仅 show 为 true 时渲染，标题/正文各截 200 字。 */
export function renderAccount(info) {
  if (info === null || typeof info !== 'object') return '未获取到账号信息（服务端返回为空）。';
  const lines = [];
  if (info.id != null) lines.push(`UID: ${info.id}`);
  if (info.username != null) lines.push(`用户名: ${info.username}`);
  if (info.point != null) lines.push(`积分: ${info.point}`);
  if (info.diamond != null) lines.push(`钻石: ${info.diamond}`);
  const verified = yesNo(info.verified);
  if (verified != null) lines.push(`账号已验证: ${verified}`);
  const isPro = yesNo(info.is_pro);
  if (isPro != null) lines.push(`Pro 会员: ${isPro}`);
  const proValid = yesNo(info.pro_valid);
  if (proValid != null) lines.push(`Pro 充值达标: ${proValid}`);
  const isDev = yesNo(info.is_dev);
  if (isDev != null) lines.push(`开发者账号: ${isDev}`);
  if (info.qq === null) lines.push('QQ: （未绑定）');
  else if (info.qq != null) lines.push(`QQ: ${info.qq}`);
  if (info.pd != null) lines.push(`频道: ${info.pd}`);
  const created = formatUnixSeconds(info.create_time);
  if (created) lines.push(`创建时间: ${created}`);
  const ann = info.announcement;
  if (ann !== null && typeof ann === 'object' && ann.show === true) {
    const title = typeof ann.title === 'string' ? ann.title.trim() : '';
    if (title) lines.push(`【公告】${capChars(title, 200)}`);
    if (typeof ann.text === 'string' && ann.text.trim() !== '') {
      lines.push(capChars(collapseSpaces(ann.text), 200));
    }
  }
  if (lines.length === 0) return '未获取到账号信息（服务端返回为空）。';
  return lines.join('\n');
}

/** 渲染实例详情：逐块渲染基本信息/规格/资源占用/游戏信息/地址/端口/钻石/流量，缺块跳过。 */
export function renderDetail(data) {
  if (data === null || typeof data !== 'object') return '未获取到实例详情（服务端返回为空）。';
  const sections = [];

  const base = [];
  if (data.id != null) base.push(`id: ${data.id}`);
  if (data.name != null) base.push(`名称: ${data.name}`);
  if (data.status != null) base.push(`运行状态: ${detailStatusLabel(data.status)}`);
  if (data.state != null) base.push(`实例状态码: ${instanceStateSuffix(data.state)}`);
  const suspended = yesNo(data.is_suspended);
  if (suspended != null) base.push(`已暂停: ${suspended}`);
  const haveTask = yesNo(data.have_task);
  if (haveTask != null) base.push(`当前有任务: ${haveTask}`);
  const devMode = yesNo(data.dev_mode);
  if (devMode != null) base.push(`开发模式: ${devMode}`);
  const shortage = yesNo(data.shortage);
  if (shortage != null) {
    base.push(shortage === '是'
      ? '节点资源紧张: 是（当前节点剩余资源少；此时关机，重新开机可能因节点无空闲资源而失败，请谨慎关机）'
      : '节点资源紧张: 否');
  }
  const isPro = yesNo(data.is_pro);
  if (isPro != null) base.push(`Pro 实例: ${isPro}`);
  if (base.length) sections.push(base.join('\n'));

  const spec = [];
  if (data.cpu != null) spec.push(`CPU: ${data.cpu} 核`);
  if (data.ram != null) spec.push(`内存: ${data.ram} GB`);
  if (data.disk != null) spec.push(`磁盘: ${data.disk} GB`);
  if (data.point != null) spec.push(`积分费用（实例所需）: ${data.point}`);
  if (data.area_grade != null) spec.push(`套餐: ${data.area_grade}`);
  if (data.create_time != null) spec.push(`创建时间: ${data.create_time}`);
  if (data.last_paid_time != null) spec.push(`最近付费: ${data.last_paid_time}`);
  if (data.uuid != null) spec.push(`实例标识: ${data.uuid}`);
  if (data.shop_id != null) spec.push(`商店 ID: ${data.shop_id}`);
  if (spec.length) sections.push(spec.join('\n'));

  const u = data.utilization;
  if (u !== null && typeof u === 'object') {
    const rows = [];
    if (u.cpu_absolute != null) rows.push(`  CPU 使用率: ${u.cpu_absolute}%`);
    if (u.memory_bytes != null) rows.push(`  内存占用: ${formatBytes(u.memory_bytes)}`);
    if (u.disk_bytes != null) rows.push(`  磁盘占用: ${formatBytes(u.disk_bytes)}`);
    if (u.network_rx_bytes != null) rows.push(`  网络接收: ${formatBytes(u.network_rx_bytes)}`);
    if (u.network_tx_bytes != null) rows.push(`  网络发送: ${formatBytes(u.network_tx_bytes)}`);
    if (u.uptime != null) rows.push(`  已运行: ${u.uptime} 秒`);
    if (rows.length) sections.push(['资源占用：', ...rows].join('\n'));
  }

  const g = data.game_info;
  if (g !== null && typeof g === 'object') {
    const rows = [];
    if (g.game_name != null) rows.push(`  游戏: ${g.game_name}`);
    if (g.kind_name != null) rows.push(`  类型: ${g.kind_name}`);
    if (g.version_name != null) rows.push(`  版本: ${g.version_name}`);
    if (g.game_id != null) rows.push(`  游戏 ID: ${g.game_id}`);
    if (g.kind_id != null) rows.push(`  类型 ID: ${g.kind_id}`);
    if (g.version_id != null) rows.push(`  版本 ID: ${g.version_id}`);
    if (g.custom_id != null) rows.push(`  自定义 ID: ${g.custom_id}`);
    if (g.custom_version_id != null) rows.push(`  自定义版本 ID: ${g.custom_version_id}`);
    if (g.custom != null) {
      rows.push(typeof g.custom === 'boolean'
        ? `  自定义镜像: ${yesNo(g.custom)}`
        : `  自定义内容: ${g.custom}`);
    }
    if (g.description != null) rows.push(`  描述: ${capChars(String(g.description), 200)}`);
    if (g.link != null) rows.push(`  链接: ${g.link}`);
    if (rows.length) sections.push(['游戏信息：', ...rows].join('\n'));
  }

  const da = data.default_allocation;
  if (da !== null && typeof da === 'object' && (da.ip != null || da.port != null)) {
    const ip = da.ip != null ? da.ip : '';
    const port = da.port != null ? da.port : '';
    sections.push(`默认地址: ${ip}:${port}`);
  }

  if (Array.isArray(data.allocations) && data.allocations.length > 0) {
    const rows = ['端口分配（simpfun_set_main_port 使用对应 id 作为 port_id）：'];
    for (const a of data.allocations) {
      if (a === null || typeof a !== 'object') continue;
      const segs = [`id ${a.id != null ? a.id : '（未知）'}`];
      const ip = a.ip != null ? a.ip : '';
      const port = a.port != null ? a.port : '';
      segs.push(`${ip}:${port}`);
      if (a.is_default === true) segs.push('主端口');
      rows.push('  - ' + segs.join('｜'));
    }
    if (rows.length > 1) sections.push(rows.join('\n'));
  }

  const d = data.diamond;
  if (d !== null && typeof d === 'object') {
    const rows = [];
    if (d.left != null) rows.push(`  钻石余量: ${d.left}`);
    if (d.diamond_plan_id != null) rows.push(`  钻石套餐 ID: ${d.diamond_plan_id}`);
    if (d.diamond_plan_discount != null) rows.push(`  钻石套餐折扣: ${d.diamond_plan_discount}`);
    if (d.diamond_plan_valid_time != null) rows.push(`  钻石套餐有效期: ${d.diamond_plan_valid_time}`);
    if (rows.length) sections.push(['钻石信息：', ...rows].join('\n'));
  }

  const t = data.traffic;
  if (t !== null && typeof t === 'object') {
    const rows = [];
    if (t.plan != null) rows.push(`  流量方案编号: ${t.plan}`);
    if (t.remain_bytes != null) rows.push(`  剩余流量: ${formatBytes(t.remain_bytes)}`);
    if (t.multiplier != null) rows.push(`  流量倍率: ${t.multiplier}`);
    const autoReset = yesNo(t.auto_reset);
    if (autoReset != null) rows.push(`  自动重置: ${autoReset}`);
    if (t.cd != null) rows.push(`  距下次流量刷新（秒）: ${t.cd}`);
    if (t.more_traffic != null) {
      rows.push(typeof t.more_traffic === 'boolean'
        ? `  启用单线（BGP 之外）: ${yesNo(t.more_traffic)}`
        : `  附加流量（字节）: ${formatBytes(t.more_traffic)}`);
    }
    if (t.more_traffic_updated_at != null) rows.push(`  附加流量更新时间: ${t.more_traffic_updated_at}`);
    if (t.more_traffic_next_change_at != null) rows.push(`  附加流量下次变更: ${t.more_traffic_next_change_at}`);
    if (rows.length) sections.push(['流量信息：', ...rows].join('\n'));
  }

  if (sections.length === 0) return '实例详情为空（服务端未返回有效字段）。';
  return sections.join('\n');
}

/** 把失败值渲染为中文文案：凭据引导、任务队列与 402 专项文案，其余结构化错误。 */
export function renderApiFailure(result, state) {
  const failure = failureFromApiResult(result);
  result = { kind: failure.category, status: failure.status, code: failure.upstreamCode, msg: failure.message };
  if (result.kind === 'auth-invalid') {
    return safeText(authGuidance({ state: 'invalid', username: safeText(safeGet(state, 'username'), { fallback: '' }), statusDetail: safeGet(state, 'statusDetail') }));
  }
  if (result.kind === 'auth-blocked') {
    return authGuidance({ ...state, state: 'blocked' });
  }
  if ((result.kind === 'business' || result.kind === 'http') && typeof result.msg === 'string' && result.msg.includes('任务队列')) {
    return `${result.msg}——请稍后重试；如刚提交过任务，可先用 simpfun_instance 查看 have_task 状态。`;
  }
  if (result.kind === 'http' && result.status === 402) {
    const detail = result.msg != null ? result.msg : '（服务端未给出说明）';
    return `积分不足：账号积分低于本次操作所需。服务端返回：${detail}。可先用 simpfun_account 查看积分余额。`;
  }
  if (result.kind === 'business') {
    // 信封请求状态码（HTTP 200 + 响应体 code ≠ 200）：服务端已受理并拒绝请求；
    // 文案只表述"请求状态码"，不并列 HTTP 传输状态，避免"HTTP 200 为何失败"的困惑。
    const detail = result.msg != null ? result.msg : '（服务端未给出说明）';
    const code = result.code != null ? result.code : '未知';
    return `服务端拒绝（请求状态码 ${code}）：${detail}`;
  }
  // HTTP 传输层失败（network/timeout/server/http）：HTTP 状态属于传输层，文案不再并列信封 code。
  const kindLabels = {
    network: '网络错误',
    timeout: '请求超时',
    server: '服务端错误',
    http: 'HTTP 错误',
  };
  const label = kindLabels[result.kind] || '未知错误';
  const status = result.status != null ? `，HTTP ${result.status}` : '';
  const msg = result.msg != null ? result.msg : '（无详细信息）';
  return `请求失败（${label}${status}）：${msg}`;
}

/** 在工具执行出口抛出 API 真实失败，纯渲染函数继续返回文案。 */
export function throwApiFailure(result, state, signal) {
  throwIfAborted(signal);
  const failure = failureFromApiResult(result);
  const error = toToolError(failure, { message: renderApiFailure(result, state) });
  if (failure.aborted) error.name = 'AbortError';
  throw error;
}
