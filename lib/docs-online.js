/**
 * 在线文档源：经 DSH web 缝抓取 llms.txt 索引与单页 Markdown，每次查询重新请求。
 * 基地址仅 HTTPS；单页路径必须在当前索引白名单内；外部 Markdown 只做文本清洗。
 */

import { readVolatile } from './config.js';
import { maskSecrets, safeGet, safeText } from './safe-text.js';
import { createFailure, throwIfAborted } from './errors.js';

/** 默认在线维基索引地址（完整 HTTPS URL，即索引文档本身）。 */
export const DEFAULT_DOCS_ONLINE_INDEX_URL = 'https://legacy.simpdoc.top/llms.txt';
/** 搜索默认/上限。 */
const SEARCH_LIMIT_DEFAULT = 5;
const SEARCH_LIMIT_MAX = 10;

/** 允许的索引相对路径：仅 docs/ 下的 Markdown，ASCII 受限字符集。 */
const ONLINE_RELATIVE_PATH_RE = /^[A-Za-z0-9_\-./]+\.md$/;

/** 在线文档模块结构化错误：message 形如 `SIMPFUN_<CODE> — <中文说明>`；detail 另存短文案，不输出内部 stack。 */
export class DocsOnlineError extends Error {
  /** 构造结构化错误：code 自动加 SIMPFUN_ 前缀，detail 为人读中文说明。 */
  constructor(code, detail) {
    const failure = createFailure({ code: 'SIMPFUN_' + safeText(code, { limit: 80 }), domain: 'docs', category: 'docs', message: detail });
    super(failure.code + ' — ' + failure.message);
    this.name = 'DocsOnlineError';
    this.code = failure.code;
    this.detail = failure.message;
  }
}

/** Compatibility helper. Documents are fetched without a cache. */
export function clearOnlineCaches() {}

/** 读取当前毫秒时间；now 可注入测试值。 */
function nowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

/** 读取配置字段：getter→值→volatile 快照，缺省回退 fallback。 */
export function readDocsToolValue(value, fallback) {
  const raw = typeof value === 'function' ? value() : value;
  const snapshot = readVolatile(raw);
  return snapshot === undefined || snapshot === null ? fallback : snapshot;
}

/** 校验在线维基索引地址：配置值即索引文档 URL，原样使用、不自动改写、不猜测形态；
 *  返回 { indexUrl, pageBase }——indexUrl 为配置值本身，pageBase 为其所在目录（单页 llms.mdx 前缀）。 */
function resolveOnlineSource(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const candidate = raw || DEFAULT_DOCS_ONLINE_INDEX_URL;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new DocsOnlineError('BASE_INVALID', '在线维基索引地址不是合法 URL');
  }
  if (url.protocol !== 'https:' || !url.hostname) {
    throw new DocsOnlineError('BASE_INVALID', '在线维基索引地址必须使用 HTTPS');
  }
  if (url.username || url.password) {
    throw new DocsOnlineError('BASE_INVALID', '在线维基索引地址不得包含凭据');
  }
  if (candidate.includes('\u0000')) {
    throw new DocsOnlineError('BASE_INVALID', '在线维基索引地址包含空字节');
  }
  const dirPart = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
  const pageBase = url.origin + dirPart.replace(/\/+$/, '');
  return { indexUrl: candidate, pageBase };
}

/** 判断是否 DSH web 缝错误（WebError 或 WEB_ 前缀 code）。 */
function isWebSeamError(err) {
  return Boolean(err)
    && typeof err === 'object'
    && (safeGet(err, 'name') === 'WebError' || (typeof safeGet(err, 'code') === 'string' && safeGet(err, 'code').startsWith('WEB_')));
}

/** 把 web 缝异常收敛为面向模型的中文结构化错误；不输出内部 stack 或原始异常细节。 */
export function webErrorToDocsOnlineError(err) {
  if (err instanceof DocsOnlineError) return err;
  if (isWebSeamError(err)) {
    const code = safeText(safeGet(err, 'code') || 'WEB_UNKNOWN', { limit: 80, singleLine: true });
    const TABLE = {
      WEB_PROVIDER_UNAVAILABLE: '未安装可用的网页抓取 provider（web 能力缝无可用后端）',
      WEB_PROVIDER_CONFIGURED_MISSING: '配置的抓取 provider 未挂载',
      WEB_PROVIDER_CONFIGURED_UNAVAILABLE: '配置的抓取 provider 不可用',
      WEB_PROVIDER_ERROR: '网络请求失败（连接/DNS/TLS）',
      WEB_FETCH_TIMEOUT: '网页抓取超时',
      WEB_REDIRECT_BLOCKED: '重定向到跨域地址，已拒绝',
      WEB_FETCH_TOO_LARGE: '响应超过抓取大小上限',
      WEB_UNSUPPORTED_CONTENT_TYPE: '响应内容类型不受支持',
      WEB_INVALID_URL: '文档地址不合法',
      WEB_BLOCKED_URL: '文档地址被拒绝',
      WEB_ABORTED: '请求已取消',
    };
    const detail = Object.hasOwn(TABLE, code) ? TABLE[code] : `网页抓取失败（${code}）`;
    return new DocsOnlineError('WEB_FAILED', detail);
  }
  return new DocsOnlineError('UNAVAILABLE', '网络请求失败');
}

/** 把在线失败压缩为中文短文案；不输出内部 stack 或原始异常。 */
export function shortOnlineFailureReason(err) {
  if (safeGet(err, 'name') === 'DocsOnlineError') return safeText(safeGet(err, 'detail'));
  if (isWebSeamError(err)) return webErrorToDocsOnlineError(err).detail;
  return '网络请求失败';
}

/** 经 ctx.web.fetch 抓取一段文本（GET-only、无凭据；超时/上限/重定向由 provider 负责）。 */
async function webFetchText(web, url, { signal } = {}) {
  throwIfAborted(signal);
  if (!web || typeof web.fetch !== 'function') {
    throw new DocsOnlineError('WEB_SERVICE_UNAVAILABLE', 'DSH web 服务未挂载，无法访问在线文档；请检查安装是否包含 @deepseek-ai/dsh-web 及其抓取 provider');
  }
  let result;
  try {
    result = await web.fetch({ url }, signal);
  } catch (err) {
    throwIfAborted(signal);
    throw webErrorToDocsOnlineError(err);
  }
  const status = Number(result?.statusCode ?? 0);
  if (status < 200 || status >= 300) {
    throw new DocsOnlineError('HTTP_FAILED', `在线文档请求失败（HTTP ${status || '未知'}）`);
  }
  const body = result?.body;
  const text = typeof body?.content === 'string' ? body.content : '';
  return {
    text,
    url: typeof result?.url === 'string' && result.url ? result.url : url,
    truncated: result?.truncated === true,
  };
}

/** 从 llms.txt 解析页面条目（支持嵌套列表树与标题 section）；只保留 title/path/section，重复 path 取首次。 */
export function parseOnlineIndex(text) {
  if (typeof text !== 'string') {
    throw new DocsOnlineError('INDEX_PARSE', '在线索引内容不是文本');
  }
  const entries = [];
  const seen = new Set();
  const categories = [];
  let headingSection = '';
  let headingSeen = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) continue;

    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) {
      headingSection = heading[1].trim() || '未分类';
      headingSeen = true;
      categories.length = 0;
      continue;
    }

    const bullet = line.match(/^([ \t]*)-\s+(.+)$/);
    if (!bullet) continue;
    const depth = bullet[1].replace(/\t/g, '  ').length;
    const content = bullet[2].trim();
    const link = content.match(/\[([^\]\n]+)\]\(([^)\n]+)\)/);
    if (!link) {
      const label = content.trim();
      if (label) {
        categories[depth] = label;
        categories.splice(depth + 1);
      }
      continue;
    }

    const title = link[1].trim();
    const href = link[2].trim();
    const path = normalizeIndexPath(href);
    if (path) {
      const section = nearestCategory(categories, depth) || (headingSeen ? headingSection : '未分类');
      if (!seen.has(path)) {
        seen.add(path);
        entries.push({ title: title || path, path, section });
      }
      continue;
    }
    // 真实 llms.txt 用 llms-full.txt 作为分类树入口；站内非 .md 链接按分类处理，
    // 绝对外链不纳入分类语义（也不抓取）。
    if (title && !/^[a-z][a-z0-9+.-]*:\/\//i.test(href)) {
      categories[depth] = title;
      categories.splice(depth + 1);
    }
  }

  if (!entries.length) {
    throw new DocsOnlineError('INDEX_PARSE', '在线索引没有可用页面条目');
  }
  return entries;
}

/** 取最近的上级分类（深度更小、最近一次出现）。 */
function nearestCategory(categories, depth) {
  for (let i = depth - 1; i >= 0; i -= 1) {
    if (typeof categories[i] === 'string' && categories[i]) return categories[i];
  }
  return '';
}

/** 校验并归一化索引链接路径：拒绝绝对 URL、反斜杠、`..`、通配符、空字节与非 docs/ 下的路径；合法返回相对路径。 */
export function normalizeIndexPath(value) {
  if (typeof value !== 'string') return '';
  let raw = value.trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return '';
  if (raw.startsWith('/llms.mdx/') || raw.startsWith('llms.mdx/')) {
    raw = raw.replace(/^\/?llms\.mdx\//, '');
  } else if (raw.startsWith('/')) {
    raw = raw.slice(1);
  } else if (raw.startsWith('./')) {
    raw = raw.slice(2);
  }
  if (!ONLINE_RELATIVE_PATH_RE.test(raw)) return '';
  if (raw.includes('..') || raw.includes('\\') || raw.includes('\0') || raw.includes('*') || raw.includes('?')) return '';
  if (!raw.startsWith('docs/')) return '';
  return raw;
}

/** Fetch a fresh index for every query. */
export async function fetchOnlineIndex(web, cfg, { now, signal } = {}) {
  const source = resolveOnlineSource(readDocsToolValue(cfg?.docsOnlineBase, DEFAULT_DOCS_ONLINE_INDEX_URL));
  const response = await webFetchText(web, source.indexUrl, { signal });
  return { entries: parseOnlineIndex(response.text), fetchedAt: new Date(nowMs(now)).toISOString(),
    url: response.url, base: source.pageBase, truncated: response.truncated, source: 'online' };
}

/** CJK 字符（兼容区 + 基本区 + 扩展 A），用于查询二元组分词。 */
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
/** ASCII 字母数字，用于查询小写词分词。 */
const ASCII_WORD_CHAR = /[A-Za-z0-9]/;

/** 字段归一为小写字符串（非字符串按空串参与匹配）。 */
function normField(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/** 查询分词：CJK 连续段切二元组，ASCII/数字段整体小写为词；结果去重、保持出现顺序。 */
export function tokenizeQuery(query) {
  if (typeof query !== 'string') return [];
  const tokens = [];
  let cjkBuf = '';
  let asciiBuf = '';
  const flushCjk = () => {
    if (!cjkBuf) return;
    if (cjkBuf.length === 1) {
      tokens.push(cjkBuf);
    } else {
      for (let i = 0; i + 1 < cjkBuf.length; i++) tokens.push(cjkBuf.slice(i, i + 2));
    }
    cjkBuf = '';
  };
  const flushAscii = () => {
    if (asciiBuf) {
      tokens.push(asciiBuf.toLowerCase());
      asciiBuf = '';
    }
  };
  for (const ch of query) {
    if (CJK_CHAR.test(ch)) {
      flushAscii();
      cjkBuf += ch;
    } else if (ASCII_WORD_CHAR.test(ch)) {
      flushCjk();
      asciiBuf += ch;
    } else {
      flushCjk();
      flushAscii();
    }
  }
  flushCjk();
  flushAscii();
  return [...new Set(tokens)];
}

/** 在线索引条目打分：title 命中 ×3、section 命中 ×2；不使用正文和 tags；同分保持输入顺序。 */
export function scoreIndexEntries(entries, query) {
  if (!Array.isArray(entries)) return [];
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return [];
  const scored = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = normField(entry.title);
    const section = normField(entry.section);
    let score = 0;
    for (const token of tokens) {
      if (title.includes(token)) score += 3;
      if (section.includes(token)) score += 2;
    }
    if (score > 0) scored.push({ entry, score });
  }
  return scored;
}

/** 在线索引条目检索：title+section 打分返回正分条目；可按 section 过滤并限制条数。 */
export function searchOnlineIndex(entries, query, { category, limit = SEARCH_LIMIT_DEFAULT, max = SEARCH_LIMIT_MAX } = {}) {
  const list = Array.isArray(entries) ? entries : entries?.entries;
  if (!Array.isArray(list)) return { results: [], total: 0, truncated: false };
  const pool = category === undefined || category === null || category === ''
    ? list
    : list.filter((entry) => entry?.section === category);
  const scored = scoreIndexEntries(pool, query);
  const cap = clampLimit(max, SEARCH_LIMIT_MAX, 1);
  const count = clampLimit(limit, SEARCH_LIMIT_DEFAULT, 1, cap);
  const results = scored.slice(0, count).map(({ entry, score }) => ({
    title: entry.title,
    path: entry.path,
    section: entry.section,
    score,
  }));
  return { results, total: scored.length, truncated: results.length < scored.length };
}

/** 数值收敛（undefined/null/非法 → fallback；夹入 [min, maxCap]）。 */
function clampLimit(value, fallback, min, maxCap) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const v = Math.floor(n);
  if (v < min) return min;
  if (maxCap !== undefined && v > maxCap) return maxCap;
  return v;
}

/**
 * 把 docs_read 输入解析为索引白名单内的单页路径：支持相对路径、/llms.mdx 前缀、
 * 完整 URL（只取 pathname）与精确标题；实际抓取始终使用配置的 docsOnlineBase，不直接访问传入 URL。
 */
export function resolveOnlineDocPath(entries, docId) {
  const list = Array.isArray(entries) ? entries : entries?.entries;
  if (!Array.isArray(list)) {
    throw new DocsOnlineError('PAGE_NOT_FOUND', '在线索引不可用，无法解析单页路径');
  }
  const raw = typeof docId === 'string' ? docId.trim() : '';
  if (!raw) {
    throw new DocsOnlineError('PAGE_PATH_INVALID', '缺少在线文档路径或标题');
  }
  let candidate = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // 绝对 URL：取 pathname 交由下方白名单流程处理；解析失败保留原串走标题回退。
    try {
      candidate = new URL(candidate).pathname;
    } catch {
      // 保留原串
    }
  }
  if (candidate.startsWith('/llms.mdx/') || candidate.startsWith('llms.mdx/')) {
    candidate = candidate.replace(/^\/?llms\.mdx\//, '');
  } else if (candidate.startsWith('/')) {
    candidate = candidate.slice(1);
  } else if (candidate.startsWith('./')) {
    candidate = candidate.slice(2);
  }

  if (candidate.includes('..') || candidate.includes(String.fromCharCode(92)) || candidate.includes(String.fromCharCode(0)) || candidate.includes('*') || candidate.includes('?')) {
    throw new DocsOnlineError('PAGE_PATH_INVALID', '在线文档路径包含不安全字符');
  }
  if (ONLINE_RELATIVE_PATH_RE.test(candidate)) {
    if (candidate.includes('..') || candidate.includes('\\') || candidate.includes('\0') || candidate.includes('*') || candidate.includes('?')) {
      throw new DocsOnlineError('PAGE_PATH_INVALID', '在线文档路径包含不安全字符');
    }
    if (!candidate.startsWith('docs/')) {
      throw new DocsOnlineError('PAGE_PATH_INVALID', '在线文档路径必须位于 docs/ 下');
    }
    const hit = list.find((entry) => entry?.path === candidate);
    if (!hit) {
      throw new DocsOnlineError('PAGE_NOT_ALLOWED', `在线文档路径不在当前索引白名单：${candidate}`);
    }
    return hit;
  }

  const titleHit = list.find((entry) => entry?.title === raw);
  if (!titleHit) {
    throw new DocsOnlineError('PAGE_NOT_FOUND', `在线索引未找到文档“${raw}”`);
  }
  return titleHit;
}

/** 清洗外部 Markdown：剥离纯图片行、Callout 容器标记与 Callout 标签噪声。 */
function cleanOnlineDocText(text) {
  if (typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^\s*(?:[-*+]\s+)?!\[[^\]]*\]\([^)]*\)\s*$/.test(line)) return false;
    if (/^\s*<\/?CalloutContainer\b[^>]*>\s*$/.test(line)) return false;
    if (/^\s*(?:危险|信息|提示|警告|注意|说明)\]\s*$/.test(line)) return false;
    if (/^\s*>\s*\[!(?:NOTE|TIP|INFO|WARNING|DANGER|QUESTION|EXAMPLE|FAQ|CAUTION)\]\s*$/i.test(line)) return false;
    return true;
  });
  return maskSecrets(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim());
}

/** Validate against a fresh index before fetching the page. */
export async function readOnlineDoc(web, cfg, docId, { now, signal } = {}) {
  const source = resolveOnlineSource(readDocsToolValue(cfg?.docsOnlineBase, DEFAULT_DOCS_ONLINE_INDEX_URL));
  const index = await fetchOnlineIndex(web, cfg, { now, signal });
  const resolved = resolveOnlineDocPath(index.entries, docId);
  const response = await webFetchText(web, source.pageBase + '/llms.mdx/' + resolved.path, { signal });
  return { ...resolved, text: cleanOnlineDocText(response.text), url: response.url,
    fetchedAt: new Date(nowMs(now)).toISOString(), truncated: response.truncated, source: 'online' };
}
