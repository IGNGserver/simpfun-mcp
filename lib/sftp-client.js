/**
 * SFTP 客户端（ssh2-sftp-client）。
 */

import Client from 'ssh2-sftp-client';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname } from 'node:path';
import { classifySftpError } from './errors.js';
import { reportFailure } from './error-boundaries.js';
import { maskCredentialText as maskCredentialTextSafe, maskSecrets, safeGet, safeText } from './safe-text.js';
import { recordSftpEvent } from './diagnostics.js';

/** 输出文本上限（字节字符数），超限截断并附提示（与 runTool limit 16384 对齐）。 */
export const SFTP_OUTPUT_LIMIT = 16384;

/** read 读回内存上限：128KB / 1000 行（超限提示改用 download；KB 值可经 sftpReadMaxKB 配置调整）。 */
export const DEFAULT_READ_MAX_BYTES = 128 * 1024;
export const DEFAULT_READ_MAX_LINES = 1000;

/** list 单次展示条目上限。 */
export const DEFAULT_LIST_LIMIT = 200;

/** 单文件上传并行 WRITE 请求数默认值（与 ssh2 fastPut 默认一致）。 */
export const DEFAULT_UPLOAD_WRITE_CONCURRENCY = 64;

/** 单文件上传 WRITE 块大小默认值（与 ssh2 fastPut 默认一致）。 */
export const DEFAULT_UPLOAD_CHUNK_SIZE_BYTES = 32768;

/** WRITE 块大小下限：过小的块只会放大协议往返开销。 */
export const MIN_UPLOAD_CHUNK_SIZE_BYTES = 1024;

/** 单文件并行 WRITE 请求数上限：限制最坏内存占用并降低远端限流风险。 */
export const MAX_UPLOAD_WRITE_CONCURRENCY = 256;

/** WRITE 块大小上限：限制最坏内存占用并降低远端兼容性风险。 */
export const MAX_UPLOAD_CHUNK_SIZE_BYTES = 1024 * 1024;

/** 并行写入缓冲上限：即使用户同时调高并发与块大小，也避免内存失控。 */
export const MAX_UPLOAD_BUFFER_BYTES = 64 * 1024 * 1024;

/** 单文件下载并行 READ 请求数默认值（经 sftpDownloadReadConcurrency 配置调整；8 路 × 32KB in-flight ≈ 12.8MB/s 理论值，FileZilla 同款流水线）。 */
export const DEFAULT_DOWNLOAD_READ_CONCURRENCY = 8;

/** 单文件下载并行 READ 请求数上限（sftpDownloadReadConcurrency 夹取上界）：限制最坏内存占用并降低远端限流风险。 */
export const MAX_DOWNLOAD_READ_CONCURRENCY = 32;

/** 单个 SFTP READ 请求的块大小：直接按 32KB 分片（服务端 maxDataLen 通常 32KB，ssh2 read 内部同值截断）。 */
const DOWNLOAD_READ_CHUNK_BYTES = 32768;

/** 连接被拒/认证失败特征（命中后强制刷新凭据重试一次）。 */
export const REFUSED_RE = /connection refused|econnrefused|authentication|auth fail|permission denied/i;

/** 缺省客户端工厂：生产代码走真实 ssh2-sftp-client；测试注入 fake 工厂。 */
export function defaultClientFactory() {
  return new Client('sftp', {});
}

/** 由凭据四元组构造连接参数（port 归一为数字；四元组只进本对象）。 */
export function buildConnectOptions(credential) {
  const port = Number(credential.port);
  return {
    host: credential.ip,
    port: Number.isFinite(port) && port > 0 ? port : 22,
    username: credential.user_name,
    password: credential.password,
    keepaliveInterval: 30000, // SSH keepalive 间隔 30s
    keepaliveCountMax: 3, // keepalive 连续 3 次无响应判死
  };
}

/** 供网关在免审批只读展开段复用的取消检查（与操作层同一语义）。 */
export function ensureNotAborted(signal) {
  if (signal && signal.aborted) {
    const err = new Error('SFTP 操作已取消（收到中止信号）');
    err.aborted = true;
    throw err;
  }
}

/** 尽力关闭客户端（幂等；失败静默——连接已由 finally 兜底）。 */
export async function closeClient(client) {
  if (!client || typeof client.end !== 'function') return;
  try {
    if (client instanceof Client && !client.sftp) client.client.destroy();
    await client.end();
  } catch {
    // 连接已断/已关闭：无需处理
  }
}

/** 让操作与中止信号竞速：abort 时立刻关闭底层连接并抛 aborted 错误。 */
export function raceAbort(promise, signal, onAbort) {
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      if (onAbort) {
        try { Promise.resolve(onAbort()).catch(() => {}); } catch { /* 中止清理失败已终结。 */ }
      }
      const err = new Error('SFTP 操作已取消（收到中止信号）');
      err.aborted = true;
      reject(err);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        reject(err);
      },
    );
  });
}

/**
 * 四元组零外泄兜底：把凭据四元组的任一字段值从文本中替换为 ***。
 * maskSecrets 只覆盖常见形态（sftp:// URL、password 字段），此处直接按值擦除。
 */
export function maskCredentialText(text, credential) {
  return maskCredentialTextSafe(text, credential);
}

/** 有界脱敏文本（超过上限截断并附提示）。 */
function boundText(text) {
  if (text.length <= SFTP_OUTPUT_LIMIT) return text;
  return text.slice(0, SFTP_OUTPUT_LIMIT) + `\n（输出已截断至 ${Math.round(SFTP_OUTPUT_LIMIT / 1024)}KB）`;
}

function isDirectoryEntry(entry) {
  if (!entry) return false;
  if (typeof entry.isDirectory === 'function') return entry.isDirectory();
  if (entry.type === 'd' || entry.type === 'directory') return true;
  return entry.isDirectory === true;
}

/** 读取 Stats 上的布尔标志（容忍方法形态与布尔属性形态；ssh2 Stats 两种都存在）。 */
function statFlag(info, flag) {
  if (!info) return undefined;
  const value = typeof info[flag] === 'function' ? info[flag]() : info[flag];
  return value === true;
}

/** 只接受类型明确且互斥的普通文件和目录（网关判定下载项是否为远程目录时复用）。 */
export function remoteType(info) {
  const invalid = ['isSymbolicLink', 'isSocket', 'isFIFO', 'isBlockDevice', 'isCharacterDevice'];
  if (invalid.some((flag) => statFlag(info, flag))) return null;
  const file = statFlag(info, 'isFile');
  const directory = statFlag(info, 'isDirectory');
  if (file === directory) return null;
  const kind = info.mode & 0o170000;
  if (kind && kind !== (file ? 0o100000 : 0o040000)) return null;
  if (info.type !== undefined && !(file ? ['-', 'file'] : ['d', 'directory']).includes(info.type)) return null;
  return file ? 'file' : 'directory';
}

/** 断连后可安全重试一次的只读操作（无副作用）。 */
const RETRYABLE_OPERATIONS = new Set(['list', 'read', 'stat']);

/** 返回独立分类后的错误投影，不修改或保留原异常。 */
export function operationError(cause, sent = false) {
  const failure = classifySftpError(cause, sent);
  const err = new Error(failure.message);
  if (failure.upstreamCode !== undefined) err.code = failure.upstreamCode;
  if (failure.aborted) err.aborted = true;
  if (failure.unknown) err.unknown = true;
  if (failure.disconnected) err.disconnected = true;
  if (failure.refused) err.refused = true;
  if (safeGet(cause, 'sizeMismatch') === true) err.sizeMismatch = true;
  return err;
}

/** 在发送前复核取消状态，区分变更请求与只读预检的断连。 */
async function mutateRemote(signal, send) {
  ensureNotAborted(signal);
  try {
    return await raceAbort(send(), signal);
  } catch (err) {
    throw operationError(err, true);
  }
}

/** 下载预检只返回普通文件的非负整数字节数。 */
export async function statDownloadSize(client, remote) {
  let info;
  try {
    info = await client.stat(remote);
  } catch (err) {
    throw operationError(err);
  }
  if (remoteType(info) !== 'file') throw new Error(`下载仅支持普通文件：${remote}`);
  if (!Number.isSafeInteger(info.size) || info.size < 0) throw new Error(`远程文件大小非法：${remote}`);
  return info.size;
}

/** list 原始条目的形态判定：兼容 ssh2-sftp-client 的 type 字符串与布尔/方法形态。 */
function walkEntryType(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const type = typeof entry.type === 'string' ? entry.type : undefined;
  const flag = (name) => (typeof entry[name] === 'function' ? entry[name]() : entry[name]) === true;
  if (flag('isDirectory') || type === 'd' || type === 'directory') return 'directory';
  if (flag('isSymbolicLink') || type === 'l' || type === 'symlink' || type === 'link') return 'symlink';
  if (flag('isFile') || type === '-' || type === 'file') return 'file';
  return null;
}

/**
 * 远程目录树 BFS 展开（免审批只读 readdir，与 list/stat 同级）：每目录一次 client.list 往返，
 * 不做并发遍历。目录项继续入队；普通文件收集为 { rel, size }；符号链接与非常规文件记为跳过项
 * （不跟随、不静默丢弃）。条目数超过 cap 直接拒绝；signal 触发即刻取消。
 * 返回 { files, skipped }；连接生命周期由调用方管理。
 */
export async function remoteWalk(client, remoteDir, { cap, signal } = {}) {
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new Error('目录树展开上限无效：sftpWalkCap 需 ≥1。');
  }
  const files = [];
  const skipped = [];
  const queue = [{ abs: remoteDir, rel: '' }];
  let head = 0;
  let visited = 0;
  while (head < queue.length) {
    ensureNotAborted(signal);
    const { abs, rel } = queue[head++];
    let entries;
    try {
      entries = await raceAbort(client.list(abs), signal);
    } catch (err) {
      throw operationError(err);
    }
    if (!Array.isArray(entries)) throw new Error(`远程目录 ${abs} 的列表不可读（服务端未返回条目）。`);
    for (const entry of entries) {
      ensureNotAborted(signal);
      visited += 1;
      if (visited > cap) {
        throw new Error(`目录树超过展开上限（>${cap} 项）：请缩小目录范围。`);
      }
      const name = String((entry && entry.name) ?? '');
      const child = rel ? `${rel}/${name}` : name;
      // 反斜杠与控制字符会让本地/远程拼接逃逸出展开根或污染审批卡，直接拒绝（对齐上传清单校验）。
      if (!name || name === '.' || name === '..' || name.includes('/') || /[\x00-\x1f\x7f\\]/.test(name)) {
        throw new Error(`清单项 ${child} 的远程名称非法（空名、"." 或 ".." 段、反斜杠或控制字符）；请改名后重试。`);
      }
      const kind = walkEntryType(entry);
      if (kind === 'directory') {
        const base = abs.endsWith('/') ? abs.slice(0, -1) : abs;
        queue.push({ abs: `${base}/${name}`, rel: child });
        continue;
      }
      if (kind === 'symlink') {
        skipped.push({ rel: child, note: '符号链接不下载' });
        continue;
      }
      if (kind !== 'file') {
        skipped.push({ rel: child, note: '非常规文件不下载' });
        continue;
      }
      const size = entry && entry.size;
      files.push({ rel: child, size: Number.isSafeInteger(size) && size >= 0 ? size : 0 });
    }
  }
  return { files, skipped };
}

/** mode 渲染为 '0o' + 3 位以上八进制（如 0o755、0o4755）。 */
function octalMode(mode) {
  return `0o${(mode & 0o7777).toString(8).padStart(3, '0')}`;
}

/** 有界错误摘要（完整脱敏在 runSftpOperation 出口统一做）。 */
function shortErr(err) {
  return safeText(err, { limit: 160 });
}

function formatSize(size) {
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1048576).toFixed(1)}MB`;
}

/** 进度行节流发射器：至少 500ms 一次；force 跳过节流；文本先脱敏。 */
function makeProgressReporter(onProgress, credential) {
  if (typeof onProgress !== 'function') return null;
  let lastEmit = 0;
  const safe = (line) => {
    try {
      Promise.resolve(onProgress(maskSecrets(maskCredentialText(safeText(line, { limit: 8192 }), credential)))).catch(() => {});
    } catch {
      // 观察者失败不影响传输本身
    }
  };
  return {
    line(line, force = false) {
      const now = Date.now();
      if (!force && now - lastEmit < 500) return;
      lastEmit = now;
      safe(line);
    },
  };
}

/** 上传流逐字节计数器：回调接收累计字节数。 */
class CountTransform extends Transform {
  constructor(onTick) {
    super();
    this.sent = 0;
    this.onTick = onTick;
  }

  _transform(chunk, _encoding, callback) {
    try {
      this.sent += chunk.length;
      if (typeof this.onTick === 'function') this.onTick(this.sent);
      callback(null, chunk);
    } catch (error) { callback(operationError(error)); }
  }
}

/** 将源读取错误传递给接收计数流的客户端。 */
function countUpload(source, onTick, credential) {
  const counter = new CountTransform(onTick);
  source.on('error', error => {
    try { counter.destroy(operationError(error)); } catch { /* 迟到源流错误已消费。 */ }
  });
  counter.on('error', error => noteSwallowedStreamError(error, 'upload-count', credential));
  return source.pipe(counter);
}

/** 本地文件大小：优先取传入值，否则 stat；都失败返回 null。 */
async function resolveLocalSize(sizeBytes, local) {
  if (Number.isFinite(sizeBytes)) return sizeBytes;
  try {
    const info = await stat(local);
    return Number.isFinite(info && info.size) ? info.size : null;
  } catch {
    return null;
  }
}

/** 归一化正整数值：非法/低于下限回默认，超过上限按上限夹取。 */
function normalizePositiveInteger(value, fallback, min, max = Number.POSITIVE_INFINITY) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(Math.floor(num), max);
}

/** 底层 SFTP open → Promise（保持方法调用形式，避免 this 丢失）。 */
function sftpOpen(sftp, path, flags) {
  return new Promise((resolve, reject) => {
    sftp.open(path, flags, (err, handle) => (err ? reject(err) : resolve(handle)));
  });
}

/** 底层 SFTP write → Promise。 */
function sftpWrite(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.write(handle, buffer, offset, length, position, (err, bytes) => {
      if (err) reject(err);
      else resolve(bytes);
    });
  });
}

/** 底层 SFTP close → Promise；清理失败不掩盖主错误。 */
function sftpClose(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err) => (err ? reject(err) : resolve()));
  });
}

/** 底层 SFTP read → Promise；返回 { bytesRead, buffer }（ssh2 回调第 2/3 参）。 */
function sftpRead(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.read(handle, buffer, offset, length, position, (err, bytesRead, buf) => {
      if (err) reject(err);
      else resolve({ bytesRead, buffer: buf ?? buffer });
    });
  });
}

/** 底层 SFTP fstat → Promise；用于校验恢复/最终写入结果。 */
function sftpFstat(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.fstat(handle, (err, stats) => (err ? reject(err) : resolve(stats)));
  });
}

/** 底层 SFTP fsetstat → Promise；用于关闭句柄前恢复远端文件长度。 */
function sftpFsetstat(sftp, handle, attrs) {
  return new Promise((resolve, reject) => {
    sftp.fsetstat(handle, attrs, (err) => (err ? reject(err) : resolve()));
  });
}

/** 判断底层客户端是否具备安全并行续传所需的全部 API。 */
function supportsParallelResume(client) {
  const sftp = client && client.sftp;
  return Boolean(
    sftp
    && typeof sftp.open === 'function'
    && typeof sftp.write === 'function'
    && typeof sftp.close === 'function'
    && typeof sftp.fstat === 'function'
    && typeof sftp.fsetstat === 'function',
  );
}

/** 判断底层客户端是否具备并行分片下载所需的全部 API（open/read/close 回调形态）。 */
function supportsParallelDownload(client) {
  const sftp = client && client.sftp;
  return Boolean(
    sftp
    && typeof sftp.open === 'function'
    && typeof sftp.read === 'function'
    && typeof sftp.close === 'function',
  );
}

/** 渲染 list 结果（目录加 / 后缀区分、文件带大小；有界）。 */
function formatListing(remote, entries, limit) {
  const head = `远程目录 ${remote} 列表：`;
  if (!Array.isArray(entries) || entries.length === 0) {
    return `${head}\n（空目录或无可列出内容）`;
  }
  const shown = entries.slice(0, limit).map((entry) => {
    const name = String((entry && entry.name) ?? '');
    if (isDirectoryEntry(entry)) return `${name}/`;
    const sizeNote = formatSize(entry && entry.size);
    return sizeNote ? `${name}（${sizeNote}）` : name;
  });
  const truncNote = entries.length > limit
    ? `\n（仅显示前 ${limit} 项，共 ${entries.length} 项；如需完整列表请缩小目录范围）`
    : '';
  return boundText(`${head}\n${shown.join('\n')}${truncNote}`);
}

/** 渲染 stat 元数据（类型/大小/mode/uid/gid/修改时间；缺失字段如实标注未知，绝不编造）。 */
function formatStat(remote, info) {
  if (!info) {
    return `远程文件 ${remote} 元数据不可读（服务端未返回信息）。`;
  }
  const type = statFlag(info, 'isDirectory') ? '目录'
    : statFlag(info, 'isFile') ? '文件'
      : statFlag(info, 'isSymbolicLink') ? '符号链接' : '其他';
  const mode = Number.isFinite(info.mode) ? octalMode(info.mode) : '未知';
  const uid = Number.isFinite(info.uid) ? String(info.uid) : '未知';
  const gid = Number.isFinite(info.gid) ? String(info.gid) : '未知';
  const sizeNote = formatSize(info.size) || (Number.isFinite(info.size) ? `${info.size} B` : '未知');
  const mtime = Number.isFinite(info.modifyTime) && info.modifyTime > 0
    ? new Date(info.modifyTime).toISOString()
    : '未知';
  return boundText(
    `远程文件 ${remote} 元数据：类型 ${type}，大小 ${sizeNote}，mode ${mode}，uid ${uid}，gid ${gid}，修改时间 ${mtime}。`,
  );
}

/** 读取远程文件内容（限流收集；超限返回改用 download 的建议文案）。 */
async function readRemoteFile(client, remote, readMaxBytes, readMaxLines, credential) {
  const guard = attachStreamErrorGuard(remoteStream(client, remote), 'read', credential);
  let stream;
  try { stream = await Promise.race([guard.opened, guard.failed]); }
  catch (error) { guard.settle(); throw error; }
  const chunks = [];
  let total = 0;
  let oversize = false;
  const consume = (async () => {
    for await (const chunk of stream) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += part.length;
      if (total > readMaxBytes) {
        oversize = true;
        if (typeof stream.destroy === 'function') stream.destroy();
        break;
      }
      chunks.push(part);
    }
    if (oversize) {
      return `远程文件 ${remote} 超过读取上限（>${formatSize(readMaxBytes)}）：请改用 download 操作保存到本地路径查看。`;
    }
    const content = Buffer.concat(chunks).toString('utf8');
    // 行数统计：split 末尾若因行尾换行产生空段，不计入行数（1000 行文本文件不应误判超限）。
    let lineCount = content.split(/\r?\n/).length;
    if (content.endsWith('\n')) lineCount -= 1;
    if (lineCount > readMaxLines) {
      return `远程文件 ${remote} 超过读取上限（当前 ${lineCount} 行，上限 ${readMaxLines} 行）：请改用 download 操作保存到本地路径查看。`;
    }
    return `远程文件 ${remote} 内容：\n${maskSecrets(content)}`;
  })();
  // race 两个输入都已挂处理器：流错误会同时进入 consume 与兜底，不会悬挂。
  try { return await Promise.race([consume, guard.failed]); }
  finally { guard.settle(); }
}

/**
 * 流式读取远程文件的行窗口：跳过前 offset-1 行，收满 limit 行或超过 maxBytes 即断流销毁，不拉全量。
 * 流自然结束时 totalLines 为全文件行数；断流销毁后不再统计总行数。
 * 返回 { lines, startLine, totalLines, reachedEnd, hitLineLimit }；超 maxBytes 返回 oversize 建议文案。
 */
export async function readRemoteFileWindow(client, remote, { offset = 1, limit = DEFAULT_READ_MAX_LINES, maxBytes = DEFAULT_READ_MAX_BYTES, credential } = {}) {
  const startLine = Number.isFinite(offset) && offset >= 1 ? Math.floor(offset) : 1;
  const lineLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_READ_MAX_LINES;
  const guard = attachStreamErrorGuard(remoteStream(client, remote), 'read', credential);
  let stream;
  try { stream = await Promise.race([guard.opened, guard.failed]); }
  catch (error) { guard.settle(); throw error; }
  const consume = (async () => {
    const lines = [];
    let pending = null;
    let totalBytes = 0;
    let currentLine = 0;
    let reachedEnd = false;
    let hitLineLimit = false;
    let oversize = false;
    for await (const chunk of stream) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += part.length;
      if (totalBytes > maxBytes) {
        oversize = true;
        if (typeof stream.destroy === 'function') stream.destroy();
        break;
      }
      const buf = pending ? Buffer.concat([pending, part]) : part;
      let start = 0;
      for (;;) {
        const idx = buf.indexOf(0x0a, start);
        if (idx < 0) {
          pending = buf.subarray(start);
          break;
        }
        let end = idx;
        if (end > start && buf[end - 1] === 0x0d) end -= 1;
        const text = buf.subarray(start, end).toString('utf8');
        start = idx + 1;
        currentLine += 1;
        if (currentLine >= startLine) {
          lines.push(maskSecrets(maskCredentialText(text, credential)));
          if (lines.length >= lineLimit) {
            hitLineLimit = true;
            if (typeof stream.destroy === 'function') stream.destroy();
            break;
          }
        }
      }
      if (oversize || hitLineLimit) break;
    }
    if (oversize) {
      return {
        ok: true,
        oversize: true,
        message: maskSecrets(maskCredentialText(`远程文件 ${remote} 超过读取上限（>${formatSize(maxBytes)}）：请改用 download 操作保存到本地路径查看。`, credential)),
      };
    }
    if (!hitLineLimit) {
      if (pending && pending.length) {
        currentLine += 1;
        if (currentLine >= startLine) lines.push(maskSecrets(maskCredentialText(pending.toString('utf8'), credential)));
      }
      reachedEnd = true;
    }
    return { ok: true, oversize: false, lines, startLine, totalLines: reachedEnd ? currentLine : null, reachedEnd, hitLineLimit };
  })();
  // race 两个输入都已挂处理器：流错误会同时进入 consume 与兜底，不会悬挂。
  try { return await Promise.race([consume, guard.failed]); }
  finally { guard.settle(); }
}

/** edit 读回上限（与 write 的 1MB 上限对齐：读回结果必须仍能走 write 写回）。 */
const EDIT_READ_MAX_BYTES = 1048576;

/** edit 用全文读回（无行数上限，字节数受 EDIT_READ_MAX_BYTES 约束）；超限返回改用 download 的建议。 */
async function readRemoteTextForEdit(client, remote, credential) {
  const guard = attachStreamErrorGuard(remoteStream(client, remote), 'edit-read', credential);
  let stream;
  try { stream = await Promise.race([guard.opened, guard.failed]); }
  catch (error) { guard.settle(); throw error; }
  const consume = (async () => {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += part.length;
      if (total > EDIT_READ_MAX_BYTES) {
        if (typeof stream.destroy === 'function') stream.destroy();
        return {
          ok: false,
          message: `远程文件 ${remote} 超过 edit 读回上限（>1MB）：请改用 download 下载到本地编辑后再 upload 回传。`,
        };
      }
      chunks.push(part);
    }
    return { ok: true, content: Buffer.concat(chunks).toString('utf8') };
  })();
  // race 两个输入都已挂处理器：流错误会同时进入 consume 与兜底，不会悬挂。
  try { return await Promise.race([consume, guard.failed]); }
  finally { guard.settle(); }
}

/** 非重叠出现次数（与替换语义一致；oldString 由网关保证非空字符串）。 */
function countOccurrences(text, needle) {
  if (needle === '') return 0;
  return text.split(needle).length - 1;
}

/** 并行写入本地尾部；失败/取消时先在原句柄恢复远端长度，再交给调用方串行回退。 */
async function parallelUploadRange(client, spec, start) {
  const sftp = client && client.sftp;
  if (!supportsParallelResume(client)) {
    throw new Error('当前 SFTP 客户端不支持安全并行续传。');
  }
  const { local, remote, signal, credential } = spec;
  ensureNotAborted(signal);
  const localSize = await resolveLocalSize(spec.sizeBytes, local);
  if (!Number.isFinite(localSize) || start < 0 || start > localSize) {
    throw new Error(`无法安全续传：本地大小或远端偏移非法（远端 ${formatSize(start)} / 本地 ${formatSize(localSize)}）。`);
  }
  const totalBytes = localSize - start;
  const concurrency = normalizePositiveInteger(
    spec.uploadWriteConcurrency,
    DEFAULT_UPLOAD_WRITE_CONCURRENCY,
    1,
    MAX_UPLOAD_WRITE_CONCURRENCY,
  );
  const chunkSize = normalizePositiveInteger(
    spec.uploadChunkSizeBytes,
    DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
    MIN_UPLOAD_CHUNK_SIZE_BYTES,
    MAX_UPLOAD_CHUNK_SIZE_BYTES,
  );
  const bufferedChunkLimit = Math.max(1, Math.floor(MAX_UPLOAD_BUFFER_BYTES / chunkSize));
  const activeCount = totalBytes === 0
    ? 0
    : Math.max(1, Math.min(concurrency, Math.ceil(totalBytes / chunkSize), bufferedChunkLimit));
  if (activeCount === 0) return;

  const progress = makeProgressReporter(spec.onProgress, credential);
  const resumeNote = `（续传自 ${formatSize(start)}）`;
  spec.onBytes?.(start);
  if (progress) progress.line(`上传 ${formatSize(start)}/${formatSize(localSize)}${resumeNote}`, true);

  const buffer = Buffer.allocUnsafe(activeCount * chunkSize);
  const localFile = await open(local, 'r');
  let remoteHandle;
  let remoteTouched = false;
  let failed = false;
  let firstError;
  let settled = false;
  let active = 0;
  let nextOffset = 0;
  let completedBytes = 0;
  let settle;
  const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const settleDone = (error) => {
    if (settled) return;
    settled = true;
    if (error) settle.reject(error);
    else settle.resolve();
  };

  const restoreRemoteRange = async (error) => {
    if (remoteHandle === undefined || !remoteTouched) return error;
    if (operationError(error).disconnected) {
      error.unknown = true;
      return error;
    }
    if (error.unknown) return error;
    let restoreError;
    try {
      await sftpFsetstat(sftp, remoteHandle, { size: start });
      const restored = await sftpFstat(sftp, remoteHandle);
      if (!restored || !Number.isFinite(restored.size) || restored.size !== start) {
        throw new Error(`恢复后远端大小校验失败（期望 ${formatSize(start)}，实际 ${formatSize(restored && restored.size)}）`);
      }
      return error;
    } catch (err) {
      restoreError = err;
      const cancelled = Boolean(error?.aborted || signal?.aborted);
      const failure = new Error(
        `并行续传${cancelled ? '已取消' : '失败'}，且无法把远端恢复到 ${formatSize(start)}；远端文件可能已有空洞，请改用覆盖上传（resume:false）。（原因：${shortErr(error)}；恢复失败：${shortErr(restoreError)}）`,
      );
      failure.unknown = true;
      if (operationError(restoreError).disconnected) failure.disconnected = true;
      failure.aborted = cancelled;
      return failure;
    }
  };

  const finishTask = (slot, error) => {
    active -= 1;
    if (error && (!firstError || operationError(error).disconnected)) firstError = error;
    if (firstError) {
      failed = true;
      if (active === 0) settleDone(firstError);
      return;
    }
    if (nextOffset < totalBytes) dispatch(slot);
    if (active === 0) settleDone();
  };

  const dispatch = (slot) => {
    if (failed || signal?.aborted || nextOffset >= totalBytes) return;
    const offset = nextOffset;
    const length = Math.min(chunkSize, totalBytes - offset);
    nextOffset += length;
    active += 1;
    void (async () => {
      try {
        ensureNotAborted(signal);
        const read = await localFile.read(buffer, slot * chunkSize, length, start + offset);
        if (read.bytesRead !== length) {
          throw new Error(`本地源读取不完整（期望 ${length} 字节，实际 ${read.bytesRead} 字节）。`);
        }
        ensureNotAborted(signal);
        if (failed) return finishTask(slot);
        remoteTouched = true;
        const chunk = buffer.subarray(slot * chunkSize, slot * chunkSize + length);
        const written = await sftpWrite(sftp, remoteHandle, chunk, 0, length, start + offset);
        if (written !== length) {
          throw new Error(`远端写入不完整（期望 ${length} 字节，实际 ${written} 字节）。`);
        }
        completedBytes += length;
        spec.onBytes?.(start + completedBytes);
        if (progress) progress.line(`上传 ${formatSize(start + completedBytes)}/${formatSize(localSize)}${resumeNote}`);
        finishTask(slot);
      } catch (err) {
        finishTask(slot, err);
      }
    })();
  };

  try {
    ensureNotAborted(signal);
    remoteHandle = await sftpOpen(sftp, remote, 'r+');
    ensureNotAborted(signal);
    for (let slot = 0; slot < activeCount; slot += 1) dispatch(slot);
    if (active === 0) settleDone();
    await done;
    ensureNotAborted(signal);
    let finalInfo;
    try {
      finalInfo = await sftpFstat(sftp, remoteHandle);
      if (!Number.isSafeInteger(finalInfo?.size) || finalInfo.size < 0) throw new Error('无法确认远端续传结果大小。');
    } catch (cause) {
      const err = operationError(cause);
      err.unknown = true;
      throw err;
    }
    if (finalInfo.size !== localSize) {
      throw new Error(`远端并行续传结果大小校验失败（期望 ${formatSize(localSize)}，实际 ${formatSize(finalInfo && finalInfo.size)}）`);
    }
    ensureNotAborted(signal);
    return finalInfo;
  } catch (error) {
    firstError = await restoreRemoteRange(operationError(error));
    throw firstError;
  } finally {
    try { await localFile.close(); } catch { /* 本地句柄尽力关闭 */ }
    if (remoteHandle !== undefined && !firstError?.disconnected) {
      try {
        await sftpClose(sftp, remoteHandle);
      } catch (cause) {
        const err = operationError(cause, remoteTouched);
        if (!firstError || err.disconnected) {
          if (remoteTouched) err.unknown = true;
          throw err;
        }
      }
    }
  }
}

/** 校验覆盖上传后的远端大小；大小不一致按失败处理，不能把坏文件报告为成功。 */
async function verifyRemoteUploadSize(client, remote, expected, signal) {
  let info;
  try {
    info = await raceAbort(client.stat(remote), signal);
    if (!Number.isSafeInteger(info?.size) || info.size < 0) throw new Error('无法确认远端上传结果大小。');
  } catch (cause) {
    const err = operationError(cause);
    err.unknown = true;
    throw err;
  }
  if (info.size !== expected) {
    const err = new Error(`远端上传结果大小校验失败（期望 ${formatSize(expected)}，实际 ${formatSize(info.size)}）`);
    err.sizeMismatch = true;
    throw err;
  }
  return info;
}

/** 复用已连接的客户端执行单项操作，连接生命周期由调用方管理。 */
export async function runClientOperation(client, spec) {
  ensureNotAborted(spec.signal);
  try {
    const text = await executeClientOperation(client, spec);
    if (typeof text !== 'string') return text; // 结构化结果（read 行窗口/rawList 条目）由调用方渲染
    return boundText(maskSecrets(maskCredentialText(text, spec.credential)));
  } catch (err) {
    throw operationError(err);
  }
}

async function executeClientOperation(client, spec) {
  const { operation, remote, toRemote, local, content, sizeMB, mode, oldString, newString, replaceAll } = spec;
  switch (operation) {
    case 'list': {
      const entries = await client.list(remote);
      return spec.rawList ? entries : formatListing(remote, entries, spec.listLimit ?? DEFAULT_LIST_LIMIT);
    }
    case 'read':
      return spec.window
        ? readRemoteFileWindow(client, remote, { ...spec.window, credential: spec.credential })
        : readRemoteFile(client, remote, spec.readMaxBytes ?? DEFAULT_READ_MAX_BYTES, spec.readMaxLines ?? DEFAULT_READ_MAX_LINES, spec.credential);
    case 'stat':
      return formatStat(remote, await client.stat(remote));
    case 'edit': {
      const read = await readRemoteTextForEdit(client, remote, spec.credential);
      if (!read.ok) throw new Error(read.message);
      const occurrences = countOccurrences(read.content, oldString);
      if (occurrences === 0) {
        throw new Error(`远程文件 ${remote} 中未找到待替换文本（出现 0 次），未做任何修改`);
      }
      if (occurrences > 1 && !replaceAll) {
        throw new Error(`待替换文本在 ${remote} 中出现 ${occurrences} 次（默认仅允许唯一匹配）；如需全部替换请传 replaceAll: true。未做任何修改`);
      }
      // 逐处拼接替换：String.replace 的字符串模式会解释 newString 中的 $ 语义，必须避开。
      let next;
      if (replaceAll) {
        next = read.content.split(oldString).join(newString);
      } else {
        const idx = read.content.indexOf(oldString);
        next = read.content.slice(0, idx) + newString + read.content.slice(idx + oldString.length);
      }
      const payload = Buffer.from(next, 'utf8');
      await mutateRemote(spec.signal, () => client.put(payload, remote));
      return boundText(`已编辑远程文件 ${remote}（替换 ${replaceAll ? `全部 ${occurrences} 处` : '1 处'}），新内容 ${payload.length} 字节。`);
    }
    case 'write': {
      const payload = Buffer.from(content, 'utf8');
      await mutateRemote(spec.signal, () => client.put(payload, remote));
      return boundText(`已写入远程文件 ${remote}（${payload.length} 字节）。`);
    }
    case 'chmod': {
      await mutateRemote(spec.signal, () => client.chmod(remote, mode));
      let confirmNote = '';
      try {
        const info = await client.stat(remote);
        if (info && Number.isFinite(info.mode)) confirmNote = `（已确认 mode ${octalMode(info.mode)}）`;
      } catch {
        // 确认读取失败不影响 chmod 本身已生效。
      }
      return `已修改远程文件 ${remote} 权限为 ${octalMode(mode)}${confirmNote}。`;
    }
    case 'mkdir':
      await mutateRemote(spec.signal, () => client.mkdir(remote, true));
      return `已创建远程目录 ${remote}。`;
    case 'delete': {
      const type = remoteType(await raceAbort(client.lstat(remote), spec.signal));
      if (!type) throw new Error(`拒绝删除链接、特殊文件或类型不明的目标：${remote}`);
      await mutateRemote(spec.signal, () => type === 'directory' ? client.rmdir(remote, false) : client.delete(remote));
      return `已删除远程文件/目录 ${remote}。`;
    }
    case 'rename':
      await mutateRemote(spec.signal, () => client.rename(remote, toRemote));
      return `已重命名 ${remote} → ${toRemote}。`;
    case 'upload': {
      const progress = makeProgressReporter(spec.onProgress, spec.credential);
      const localSize = await resolveLocalSize(spec.sizeBytes, local);
      ensureNotAborted(spec.signal);
      let verified;
      const writeConcurrency = normalizePositiveInteger(
        spec.uploadWriteConcurrency,
        DEFAULT_UPLOAD_WRITE_CONCURRENCY,
        1,
        MAX_UPLOAD_WRITE_CONCURRENCY,
      );
      const chunkSize = normalizePositiveInteger(
        spec.uploadChunkSizeBytes,
        DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
        MIN_UPLOAD_CHUNK_SIZE_BYTES,
        MAX_UPLOAD_CHUNK_SIZE_BYTES,
      );
      if (spec.resume === true) {
        let remoteInfo;
        try {
          remoteInfo = await raceAbort(client.stat(remote), spec.signal);
          if (!Number.isSafeInteger(remoteInfo?.size) || remoteInfo.size < 0 || statFlag(remoteInfo, 'isDirectory')) {
            throw new Error(`无法确认远端续传文件大小：${remote}`);
          }
        } catch (err) {
          if (operationError(err).disconnected || ![2, 'ENOENT'].includes(err.code) && !/no such file|not found/i.test(err.message)) throw err;
        }
        ensureNotAborted(spec.signal);
        if (remoteInfo && Number.isFinite(remoteInfo.size) && localSize !== null) {
          if (remoteInfo.size === localSize) {
            return boundText(`远端 ${remote} 已存在等长文件（${formatSize(localSize)}），按续传语义跳过上传；未修改权限。`);
          }
          if (remoteInfo.size < localSize) {
            const start = remoteInfo.size;
            const resumeNote = `（续传自 ${formatSize(start)}）`;
            let compatibilityNote = '';
            let usedParallel = false;
            if (supportsParallelResume(client)) {
              usedParallel = true;
              try {
                verified = await parallelUploadRange(client, spec, start);
              } catch (parallelError) {
                if (operationError(parallelError).disconnected || parallelError.unknown) throw parallelError;
                if (parallelError?.aborted || spec.signal?.aborted) throw parallelError;
                compatibilityNote = '\n并行续传失败，已恢复远端长度并回退串行兼容模式。';
              }
            }
            if (!usedParallel || compatibilityNote) {
              ensureNotAborted(spec.signal);
              const source = createReadStream(local, { start });
              const counted = progress || spec.onBytes ? countUpload(source, sent => {
                spec.onBytes?.(start + sent);
                progress?.line(`上传 ${formatSize(start + sent)}/${formatSize(localSize)}${resumeNote}`);
              }, spec.credential) : source;
              try {
                await mutateRemote(spec.signal, () => client.append(counted, remote));
              } finally {
                if (counted !== source) counted.destroy();
                source.destroy();
              }
              verified = await verifyRemoteUploadSize(client, remote, localSize, spec.signal);
            }
            if (progress) progress.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}${resumeNote}`, true);
            ensureNotAborted(spec.signal);
            return boundText(`已续传 ${local} → ${remote}（追加 ${formatSize(localSize - start)}）。${compatibilityNote}\n未修改权限。`);
          }
          throw new Error(`远端 ${remote} 大小 ${formatSize(remoteInfo.size)} 大于本地 ${formatSize(localSize)}：resume 续传必然拼接出错误内容，请改为覆盖上传（resume:false）。`);
        }
      }

      let compatibilityNote = '';
      let needSerialFallback = !Number.isFinite(localSize) || localSize <= 0 || typeof client.fastPut !== 'function';
      if (!needSerialFallback) {
        try {
          await mutateRemote(spec.signal, () => client.fastPut(local, remote, {
            concurrency: writeConcurrency,
            chunkSize,
            step: (total, _chunk, totalSize) => {
              spec.onBytes?.(total);
              if (progress) progress.line(`上传 ${formatSize(total)}/${formatSize(totalSize ?? localSize)}`);
            },
          }));
          verified = await verifyRemoteUploadSize(client, remote, localSize, spec.signal);
          if (progress) progress.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}`, true);
        } catch (fastPutError) {
          if (fastPutError.unknown || fastPutError.aborted || spec.signal?.aborted) throw fastPutError;
          if (!fastPutError.sizeMismatch && fastPutError.code !== 8 && !/unsupported|not supported|not implemented/i.test(fastPutError.message)) throw fastPutError;
          needSerialFallback = true;
          compatibilityNote = '\nfastPut 并行上传失败，已回退串行兼容模式。';
        }
      }
      if (needSerialFallback) {
        ensureNotAborted(spec.signal);
        if ((progress || spec.onBytes) && Number.isFinite(localSize) && localSize > 0) {
          const source = createReadStream(local);
          const counter = countUpload(source, sent => {
            spec.onBytes?.(sent);
            progress?.line(`上传 ${formatSize(sent)}/${formatSize(localSize)}`);
          }, spec.credential);
          try {
            await mutateRemote(spec.signal, () => client.put(counter, remote));
          } finally {
            counter.destroy();
            source.destroy();
          }
          progress?.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}`, true);
        } else {
          await mutateRemote(spec.signal, () => client.put(local, remote));
        }
        if (Number.isFinite(localSize)) {
          verified = await verifyRemoteUploadSize(client, remote, localSize, spec.signal);
        }
      }
      ensureNotAborted(spec.signal);
      return `已上传 ${local} → ${remote}（约 ${Math.round((sizeMB ?? 0) * 10) / 10}MB）。${compatibilityNote}\n未修改权限。`;
    }
    case 'download':
      return downloadToLocal(client, spec);
    default:
      throw new Error(`不支持的操作 ${String(operation)}`);
  }
}

/** 执行一次 SFTP 操作：连接 → 单操作 → 归还/关闭；失败结果已脱敏且有界（refused/aborted 标记由网关消费）。 */
async function runSftpOperationOnce(spec) {
  const clientFactory = spec.clientFactory ?? defaultClientFactory;
  const connectionPool = spec.pool; // 可选空闲连接池：注入后复用/归还连接，未注入保持每次新建
  let client;
  let handle = null; // 池句柄 { release, discard }；成功路径归还，失败路径按分类处置
  let connected = false;
  try {
    ensureNotAborted(spec.signal);
    if (connectionPool) {
      // 仅当调用方显式注入工厂时覆盖池创建时的工厂（未注入时由池自行决定）。
      handle = await connectionPool.acquire(spec.instanceId, spec.credential, spec.signal, spec.clientFactory);
      client = handle.client;
    } else {
      client = clientFactory();
      await raceAbort(client.connect(buildConnectOptions(spec.credential)), spec.signal);
    }
    connected = true;
    const work = runClientOperation(client, spec);
    const text = ['list', 'read', 'stat'].includes(spec.operation) ? await raceAbort(work, spec.signal) : await work;
    return { ok: true, text };
  } catch (err) {
    const classified = classifySftpError(err);
    const aborted = Boolean(spec.signal?.aborted || classified.aborted);
    const raw = safeText(err, { limit: Number.MAX_SAFE_INTEGER });
    const detail = maskSecrets(maskCredentialText(raw, spec.credential)).slice(0, 600);
    const refused = !connected && REFUSED_RE.test(raw);
    const unknown = classified.unknown;
    const category = unknown ? 'unknown' : aborted ? 'aborted' : refused ? 'refused' : classified.category;
    const failure = { ...classified, aborted, refused, category, code: `SIMPFUN_SFTP_${category === 'internal' ? 'FAILED' : category.toUpperCase()}`, message: detail };
    const facts = { failure, disconnected: failure.disconnected, ...(aborted && { aborted }), ...(unknown && { unknown }), ...(refused && { refused }) };
    if (handle) {
      // 失败连接处置：aborted/unknown/disconnected 永不回池直接关闭；明确业务失败归还但优先回收。
      if (unknown || aborted || failure.disconnected) handle.discard();
      else handle.release(false);
      handle = null;
      client = null; // 已处置：finally 不再重复关闭
    }
    if (unknown) return { ok: false, ...facts, message: `SFTP 操作结果未知，请先核对远端：${detail}` };
    if (aborted) return { ok: false, ...facts, message: 'SFTP 操作已取消（收到中止信号），未完成。' };
    if (refused) return { ok: false, ...facts, message: `SFTP 连接被拒绝或认证失败：${detail}` };
    return { ok: false, ...facts, message: `SFTP 操作失败：${detail}` };
  } finally {
    // 成功路径归还（挂空闲回收计时）；失败路径已在 catch 处置；acquire 未发生/失败时按非池语义关闭。
    if (handle) handle.release(true);
    else await closeClient(client);
  }
}

/** 只读操作遇断连自动换新连接重试一次；结果写入诊断环形缓冲（消息已脱敏）。 */
export async function runSftpOperation(spec) {
  const startedAt = Date.now();
  let result = await runSftpOperationOnce(spec);
  let retried = false;
  if (
    result.disconnected === true && !result.ok && !result.aborted && !result.refused && !result.unknown
    && RETRYABLE_OPERATIONS.has(spec.operation) && !spec.signal?.aborted && !spec.disableReadRetry
  ) {
    retried = true;
    result = await runSftpOperationOnce(spec);
    if (!result.ok && result.disconnected && !result.aborted && !result.refused && !result.unknown) {
      result.message += '（已自动重试一次仍失败：多为实例 SFTP 服务瞬时断连，请稍后重试）';
    }
  }
  try {
    recordSftpEvent({
      operation: retried ? `${spec.operation}（重试后）` : spec.operation,
      instanceId: spec.instanceId,
      outcome: result.ok ? 'ok' : result.unknown ? 'unknown' : result.aborted ? 'aborted' : result.refused ? 'refused' : 'failed',
      durationMs: Date.now() - startedAt,
      errorClass: result.ok ? null : result.aborted ? 'aborted' : result.refused ? 'refused' : result.disconnected ? 'disconnect' : 'other',
      message: result.message ?? '',
      code: result.failure?.code,
      aborted: result.aborted === true, unknown: result.unknown === true,
      disconnected: result.disconnected === true, refused: result.refused === true,
    });
  } catch {
    // 诊断失败不影响操作结果
  }
  return result;
}

/** 打开远端流，兼容通过 get 提供流的客户端。 */
function remoteStream(client, remote, start = 0) {
  const options = start > 0 ? { start } : undefined;
  if (typeof client.createReadStream === 'function') return client.createReadStream(remote, options);
  return client.get(remote, undefined, options && { readStreamOptions: options });
}

/** 迟到/无消费方的流错误：脱敏记一条日志后吞掉，绝不成为进程级事件。 */
function noteSwallowedStreamError(err, where, credential) {
  try {
    const detail = maskSecrets(maskCredentialText(safeText(err, { limit: Number.MAX_SAFE_INTEGER }), credential)).slice(0, 200);
    const failure = { ...classifySftpError(err), message: `迟到流错误已兜底：${detail}` };
    recordSftpEvent({
      ...failure,
      operation: where,
      outcome: 'failed',
      errorClass: failure.disconnected ? 'disconnect' : 'other',
      durationMs: null,
      message: `迟到流错误已兜底：${detail}`,
    });
    reportFailure(failure, { operation: where });
  } catch {
    // 诊断失败不影响调用
  }
}

/**
 * 给将要打开的裸流挂常驻 error 兜底：操作期首个错误经 failed 上抛为操作失败，
 * settle() 后到达的迟到错误记录后吞掉；监听者不移除（流随连接关闭回收）。
 */
function attachStreamErrorGuard(opening, where, credential) {
  const guard = { settled: false };
  let fail;
  guard.failed = new Promise((_, reject) => { fail = reject; });
  // 防悬挂：拒绝始终视为已处理，真正的消费方自行 await guard.failed。
  guard.failed.catch(() => {});
  const handle = (err) => {
    if (guard.settled) {
      noteSwallowedStreamError(err, where, credential);
      return;
    }
    try { fail(operationError(err)); }
    catch { fail(new Error('SFTP 流发生异常')); }
  };
  const attach = (stream) => {
    try {
      if (stream && typeof stream.on === 'function') stream.on('error', handle);
    } catch (err) { handle(err); }
  };
  if (opening && typeof opening.on === 'function') {
    guard.opened = opening;
    attach(opening);
  } else {
    guard.opened = Promise.resolve(opening);
    guard.opened.then(attach, handle).catch(handle);
  }
  guard.settle = () => { guard.settled = true; };
  return guard;
}

function checkTempFile(info, expected) {
  if (!info.isFile() || info.nlink !== 1 || (expected && (info.dev !== expected.dev || info.ino !== expected.ino))) {
    throw new Error('下载临时文件是链接、非常规文件或已被替换，拒绝写入。');
  }
}

/** 续传只打开常规文件；新建时排他打开，复核句柄与当前路径后才允许截断或写入。 */
async function openDownloadTemp(temp, resume) {
  let previous;
  try {
    previous = await lstat(temp);
    checkTempFile(previous);
    if (!resume) throw new Error('下载临时文件已存在，请核对后移走，或确认内容匹配后使用续传。');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (previous ? 0 : constants.O_CREAT | constants.O_EXCL);
  const file = await open(temp, flags, 0o600);
  try {
    const info = await file.stat();
    checkTempFile(info, previous);
    checkTempFile(await lstat(temp), info);
    return { file, info };
  } catch (err) {
    await file.close();
    throw err;
  }
}

/** 并行 READ 分片下载：[start, size) 按 32KB 切片 N 路在途，乱序 pwrite 绝对偏移（续传不触碰既有 temp 前缀）；单 READ 不足未到预检边界在同一槽续读，到边界仍不满或读到 0 视为 EOF 且 total 按实际字节计，任一分片失败/取消即停止领取并等在途收尾抛首个错误。 */
async function parallelDownloadChunks(sftp, spec) {
  const { handle, file, start, size, signal, count } = spec;
  ensureNotAborted(signal);
  const concurrency = normalizePositiveInteger(
    spec.concurrency,
    DEFAULT_DOWNLOAD_READ_CONCURRENCY,
    1,
    MAX_DOWNLOAD_READ_CONCURRENCY,
  );
  const totalBytes = Math.max(0, size - start);
  const activeCount = totalBytes === 0
    ? 0
    : Math.max(1, Math.min(concurrency, Math.ceil(totalBytes / DOWNLOAD_READ_CHUNK_BYTES)));
  if (activeCount === 0) return;

  let active = 0;
  let nextOffset = 0;
  let eof = false;
  let failed = false;
  let firstError;
  let settled = false;
  let settle;
  const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const settleDone = (error) => {
    if (settled) return;
    settled = true;
    if (error) settle.reject(error);
    else settle.resolve();
  };

  const finishTask = (error) => {
    active -= 1;
    if (error && !firstError) firstError = error;
    if (firstError) {
      failed = true;
      if (active === 0) settleDone(firstError);
      return;
    }
    if (!eof && nextOffset < totalBytes) dispatch();
    if (active === 0) settleDone();
  };

  const dispatch = () => {
    if (failed || eof || signal?.aborted || nextOffset >= totalBytes) return;
    const offset = nextOffset;
    const length = Math.min(DOWNLOAD_READ_CHUNK_BYTES, totalBytes - offset);
    nextOffset += length;
    active += 1;
    void (async () => {
      try {
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        let pos = start + offset;
        while (filled < length) {
          ensureNotAborted(signal);
          const read = await raceAbort(sftpRead(sftp, handle, buffer, filled, length - filled, pos), signal);
          const bytesRead = Number(read && read.bytesRead);
          if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > length - filled) {
            throw new Error(`远端读取长度异常（期望至多 ${length - filled} 字节，实际 ${String(read && read.bytesRead)} 字节）。`);
          }
          if (bytesRead === 0) { eof = true; break; }
          filled += bytesRead;
          pos += bytesRead;
          if (filled < length && pos >= size) { eof = true; break; }
        }
        if (filled > 0) {
          if (failed) return finishTask();
          count(filled);
          if (failed || signal?.aborted) return finishTask();
          const written = await file.write(buffer, 0, filled, start + offset);
          if (!written || written.bytesWritten !== filled) {
            throw new Error(`本地写入不完整（期望 ${filled} 字节，实际 ${String(written && written.bytesWritten)} 字节）。`);
          }
        }
        finishTask();
      } catch (err) {
        finishTask(err);
      }
    })();
  };

  for (let slot = 0; slot < activeCount; slot += 1) dispatch();
  if (active === 0) settleDone();
  await done;
  ensureNotAborted(signal);
}

/** 按整批预算计入续传前缀与每个数据块，校验完整后原子替换目标。 */
async function downloadToLocal(client, spec) {
  const { remote, local, maxBytes, signal, resume, consumeBytes, validateLocalWrite } = spec;
  const temp = `${local}.simpsftp.part`;
  const progress = makeProgressReporter(spec.onProgress, spec.credential);
  const recheck = async () => {
    ensureNotAborted(signal);
    await validateLocalWrite?.();
    ensureNotAborted(signal);
  };
  await recheck();
  // 大小来源（预检语义在任何写入前完成）：受限下载的批级预检已传入 remoteSize 时直接使用；
  // Full access 无批级 stat，主路径（并行分片可用且具备 fstat）改为 open 后 fstat 取 size——
  // 每文件省 1 次独立 statDownloadSize 往返，fstat 的信息时序与独立 stat 等价或更新（活跃文件
  // 放宽语义不变：读到流 EOF，仅 total < size 失败）；回退路径（fake/异常环境缺 read 或 fstat）
  // 保留独立 stat 语义。普通文件判断与大小合法性在各来源处统一校验。
  const validateSize = (value) => {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`远程文件大小非法：${remote}`);
    if (maxBytes !== undefined && value > maxBytes) {
      throw new Error(`远程文件 ${remote} 大小 ${formatSize(value)} 超过受限传输配额（${formatSize(maxBytes)}）：未写入本地文件。`);
    }
    return value;
  };
  const sftp = client && client.sftp;
  let size = spec.remoteSize;
  let handle = null;
  let streamGuard = null;
  let file = null;
  let info = null;
  // 同步捕获句柄值再置空：微任务回调读闭包变量会拿到 null，sftp.close(null) 抛错被吞且句柄泄漏。
  const closeHandle = () => {
    if (!handle) return Promise.resolve();
    const target = handle;
    handle = null;
    return Promise.resolve().then(() => sftpClose(sftp, target)).catch(() => {});
  };
  try {
    if (size === undefined && supportsParallelDownload(client) && typeof sftp.fstat === 'function') {
      // 主路径：open 后 fstat 取 size（调用方未传 onSize 时仅为省往返；句柄复用于分片读取）。
      handle = await raceAbort(sftpOpen(sftp, remote, 'r'), signal);
      const stats = await raceAbort(sftpFstat(sftp, handle), signal).catch(async (err) => {
        await closeHandle();
        throw operationError(err);
      });
      if (remoteType(stats) !== 'file') {
        await closeHandle();
        throw new Error(`下载仅支持普通文件：${remote}`);
      }
      size = validateSize(stats.size);
      spec.onSize?.(size);
    } else if (size === undefined) {
      size = validateSize(await raceAbort(statDownloadSize(client, remote), signal));
      spec.onSize?.(size);
    }
    // resume 的已完成项跳过（镜像 upload 的等大跳过语义）：本地目标已存在且与远端等长 → 不打开
    // .part、不重传。按长度比对不验证内容前缀（与续传语义一致）。
    if (resume) {
      let localInfo = null;
      try {
        localInfo = await lstat(local);
      } catch {
        localInfo = null;
      }
      if (localInfo && localInfo.isFile() && !localInfo.isSymbolicLink() && localInfo.size === size) {
        ensureNotAborted(signal);
        await recheck();
        return `远端 ${remote} 已有等长本地文件（${formatSize(size)}），按续传语义跳过下载。`;
      }
    }
    await mkdir(dirname(local), { recursive: true });
    await recheck();
    ({ file, info } = await openDownloadTemp(temp, resume));
    const start = resume && info.size <= size ? info.size : 0;
    let total = 0;
    const count = (delta) => {
      ensureNotAborted(signal);
      total += delta;
      try {
        if (consumeBytes?.(delta) === false || total > maxBytes) throw new Error('下载额度不足。');
      } catch (cause) {
        throw new Error(`远程文件 ${remote} 实际传输 ${formatSize(total)} 超过受限传输配额，已中止，本地目标未被改动。`, { cause });
      }
      spec.onBytes?.(total);
      progress?.line(`下载 ${formatSize(total)}/${formatSize(size)}`);
    };
    ensureNotAborted(signal);
    if (start) count(start);
    else if (info.size) await file.truncate(0);
    if (start < size) {
      ensureNotAborted(signal);
      if (supportsParallelDownload(client)) {
        // 主路径：并行 READ 分片（句柄已在 fstat 阶段打开或此处新建；取消/失败在外层 finally close）。
        if (!handle) handle = await raceAbort(sftpOpen(sftp, remote, 'r'), signal);
        await parallelDownloadChunks(sftp, {
          handle, file, start, size, signal, count,
          concurrency: spec.downloadReadConcurrency,
        });
      } else {
        // 回退路径：底层无 open/read/close（fake client/异常环境）时保留既有单流实现。
        streamGuard = attachStreamErrorGuard(remoteStream(client, remote, start), 'download', spec.credential);
        const source = await raceAbort(Promise.race([streamGuard.opened, streamGuard.failed]), signal, () => {
          void Promise.resolve(streamGuard.opened).then(stream => stream?.destroy?.()).catch(() => {});
        });
        const counter = new Transform({
          transform(chunk, _encoding, callback) {
            try { count(chunk.length); } catch (err) { callback(err); return; }
            callback(null, chunk);
          },
        });
        await Promise.race([pipeline(source, counter, file.createWriteStream({ start }), { signal }), streamGuard.failed]);
      }
    }
    await file.close();
    await recheck();
    const completed = await lstat(temp);
    checkTempFile(completed, info);
    // 完整性校验：本地收到的字节必须全部落盘（completed.size 不可能超过 total——临时文件经 checkTempFile 防替换）。
    // 活跃文件（如持续写入的日志）允许下载到流 EOF 时 total 大于预检值；但流提前结束（total < size）仍是传输不完整，必须失败。
    if (completed.size !== total || total < size) throw new Error(`远程文件 ${remote} 下载大小校验失败，未替换目标。`);
    ensureNotAborted(signal);
    await rename(temp, local);
    progress?.line(`下载 ${formatSize(size)}/${formatSize(size)}`, true);
    const note = !resume ? '' : info.size > size ? '，已有临时文件大于远端大小，已重新下载'
      : start > 0 && start === size ? '，由已有临时文件收尾' : start > 0 ? `，续传自 ${formatSize(start)}` : '';
    return `已下载 ${remote} → ${local}（${size - start} 字节${note}）。`;
  } catch (err) {
    if (file) await file.close().catch(() => {});
    // 仅当本次已成功打开临时文件（info 非空）才允许清理：openDownloadTemp 拒绝（已存在非续传
    // 临时文件）与读取前失败时不得触碰既有 .part 或其他文件。
    if (!resume && info) {
      try {
        checkTempFile(await lstat(temp), info);
        await unlink(temp);
      } catch { /* 已被替换或尚未创建临时文件 */ }
    }
    throw err;
  } finally {
    // 操作结果已定：迟到错误不再影响本次调用，交由兜底记录吞掉。
    streamGuard?.settle();
    await closeHandle();
  }
}
