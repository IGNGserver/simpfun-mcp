/**
 * 共享安全校验助手（SFTP 网关与 simpfun_action 审批链共用）：
 * assertInstanceId 实例 id 白名单；sanitizeApprovalText 审批框文本清洗（防不可信内容诱导误批准）；
 * checkLocalPath 本地路径白名单校验（realpath 解析，防穿越/符号链接逃逸）。
 */

import { realpath, stat, lstat } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';

/** 实例 id 白名单：1–16 位纯数字（serverid 实际形态；杜绝 ../、编码偏移与命令行元字符）。 */
const INSTANCE_ID_RE = /^\d{1,16}$/;

/** 校验实例 id（serverid）：1–16 位纯数字；通过返回去空白原串，否则 null。 */
export function assertInstanceId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return INSTANCE_ID_RE.test(trimmed) ? trimmed : null;
}

/** 清洗审批框文本：CR/LF 折叠为「；」、剥 C0/C1 控制字符、压缩空白、限长截断；非字符串先 String() 化。 */
export function sanitizeApprovalText(text, maxLen = 120) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  out = out.replace(/\r\n|\r|\n/g, '；');
  // eslint-disable-next-line no-control-regex -- 有意剥离控制字符
  out = out.replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  if (out.length > maxLen) out = out.slice(0, maxLen) + '…';
  return out;
}

/** 去掉 Windows 扩展路径前缀（realpath 可能返回 \\?\ 形态），便于前缀比较。 */
function stripWin32Prefix(p) {
  return process.platform === 'win32' && p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

/** 前缀比较键（Windows 下盘符大小写不敏感）。 */
export function pathKey(p) {
  const clean = stripWin32Prefix(p);
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

/** 目录键补尾分隔符，防止 "C:\Users\foo2" 被根 "C:\Users\foo" 误判为内部。 */
function dirKey(p) {
  const key = pathKey(p);
  return key.endsWith(sep) || key.endsWith('/') ? key : key + sep;
}

/** 解析最近存在的真实祖先目录并拼回剩余段；ELOOP 等非 ENOENT 错误直接拒绝返回 null。 */
async function resolveReal(target) {
  let current = target;
  const suffix = [];
  for (;;) {
    try {
      const real = await realpath(current);
      if (suffix.length) {
        const info = await stat(real);
        if (!info.isDirectory()) return null;
      }
      return suffix.length ? join(real, ...suffix) : real;
    } catch (err) {
      const code = err && err.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = parse(current).dir;
      if (parent === current) return null;
      suffix.unshift(parse(current).base);
      current = parent;
    }
  }
}

/** 解析绝对本地路径；可要求存在（upload 允许目录）、可拒绝已有目录作为下载目标。 */
export async function resolveLocalPath(localPath, options = {}) {
  const mustExist = options.mustExist === true;
  const rejectDirectory = options.rejectDirectory === true;
  const allowDirectory = options.allowDirectory === true;
  if (typeof localPath !== 'string' || localPath.trim() === '') {
    return { ok: false, message: '本地路径不能为空。' };
  }
  if (localPath.includes('\u0000')) {
    return { ok: false, message: '本地路径包含非法空字节。' };
  }
  if (!isAbsolute(localPath) && !localPath.startsWith('\\\\') && !localPath.startsWith('//')) {
    return { ok: false, message: `本地路径必须是绝对路径：${sanitizeApprovalText(localPath, 200)}` };
  }
  const target = resolve(localPath);
  let linkInfo;
  try {
    linkInfo = await lstat(target);
  } catch (err) {
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return { ok: false, message: `本地路径无法访问：${sanitizeApprovalText(localPath, 200)}` };
    }
  }
  const real = await resolveReal(target);
  if (!real) {
    return { ok: false, message: `本地路径无法定位（目录不存在或不可达）：${sanitizeApprovalText(localPath, 200)}` };
  }
  let info;
  try {
    info = await stat(real);
  } catch (err) {
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return { ok: false, message: `本地路径无法访问：${sanitizeApprovalText(localPath, 200)}` };
    }
    if (mustExist) {
      return { ok: false, message: `本地文件不存在：${sanitizeApprovalText(localPath, 200)}` };
    }
    if (linkInfo?.isSymbolicLink()) {
      return { ok: false, message: `本地符号链接目标无法定位：${sanitizeApprovalText(localPath, 200)}` };
    }
  }
  if (mustExist && info && !info.isFile()) {
    if (allowDirectory && info.isDirectory()) {
      const directoryResult = { ok: true, resolved: real, exists: true, isDirectory: true };
      return directoryResult;
    }
    return { ok: false, message: '本地路径不是文件。' };
  }
  if (rejectDirectory && info && !info.isFile()) return { ok: false, message: '下载目标已存在但不是普通文件。' };
  const result = { ok: true, resolved: real, exists: Boolean(info) };
  if (info && info.isFile()) {
    result.sizeBytes = info.size;
    if (mustExist) result.sizeMB = info.size / 1048576;
  }
  if (info && info.isDirectory()) result.isDirectory = true;
  return result;
}

/**
 * 本地路径白名单校验：解析目标后检查其真实路径是否位于任一配置根目录内。
 */
export async function checkLocalPath(localPath, roots, options = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return { ok: false, message: '本地文件白名单为空：请在插件配置 localFileRoots 配置允许的根目录，或恢复默认（工作区/桌面/下载）。' };
  }
  const resolved = await resolveLocalPath(localPath, options);
  if (!resolved.ok) return resolved;
  const targetKey = dirKey(stripWin32Prefix(resolved.resolved));
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim() === '') continue;
    const realRoot = await resolveReal(resolve(root));
    if (!realRoot) continue;
    const rootKey = dirKey(stripWin32Prefix(realRoot));
    if (targetKey.startsWith(rootKey)) return resolved;
  }
  return {
    ok: false,
    reason: 'outside-roots',
    message: `本地路径不在允许的目录白名单内：${sanitizeApprovalText(resolved.resolved, 200)}\n`
      + '允许的根目录：' + roots.map((root) => sanitizeApprovalText(root, 80)).join('；')
      + '（可在插件配置 localFileRoots 调整）。下载/上传仅限这些目录内的文件。',
  };
}
