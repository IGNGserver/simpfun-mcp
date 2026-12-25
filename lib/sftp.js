/**
 * 独立 SFTP 封装：复用 dsh-simpfun-helper 的 sftp-client.js（runSftpOperation），
 * 凭据从简幻欢 API 懒获取并缓存 24h，存到本地 credentials.json。
 */
import { runSftpOperation, DEFAULT_READ_MAX_BYTES, DEFAULT_READ_MAX_LINES } from './sftp-client.js';
import { normalizeResult } from './normalize.js';
import { maskSecrets, safeText } from './safe-text.js';
import { readSftpRecord, writeSftpRecord, sftpKey } from './credentials.js';
import { credentials } from './store.js';

export const SFTP_TTL_MS = 24 * 3600 * 1000;

const inflight = new Map();

function isCompleteQuad(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.ip === 'string' && value.ip !== ''
    && (typeof value.port === 'string' || typeof value.port === 'number') && String(value.port) !== ''
    && typeof value.user_name === 'string' && value.user_name !== ''
    && typeof value.password === 'string';
}

/** 获取 SFTP 凭据：本地缓存（24h）→ API /api/ins/{id}/sftp → 写缓存；同一实例并发单飞。 */
export function getSftpCredential(ctx, api, instanceId, signal) {
  const key = String(instanceId);
  const existing = inflight.get(key);
  if (existing) return existing;
  const task = fetchCredential(ctx, api, instanceId, signal).finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

async function fetchCredential(ctx, api, instanceId, signal) {
  try {
    const record = await readSftpRecord(ctx, instanceId);
    const payload = record && record.payload;
    if (isCompleteQuad(payload) && typeof payload.fetchedAt === 'string') {
      const age = Date.now() - Date.parse(payload.fetchedAt);
      if (Number.isFinite(age) && age >= 0 && age < SFTP_TTL_MS) {
        return { ok: true, ip: payload.ip, port: String(payload.port), user_name: payload.user_name, password: payload.password, fromCache: true };
      }
    }
    const result = normalizeResult(await api.get(`/api/ins/${String(instanceId)}/sftp`, signal ? { signal } : undefined));
    if (!result.ok) {
      return { ok: false, msg: maskSecrets(typeof result.msg === 'string' ? result.msg : '获取 SFTP 凭据失败').slice(0, 500) };
    }
    const body = result.data;
    const candidate = body && typeof body === 'object' && isCompleteQuad(body.data) ? body.data : null;
    if (!candidate) return { ok: false, msg: '服务端返回的 SFTP 凭据不完整（ip/port/user_name/password 缺失）' };
    const quad = { ip: candidate.ip, port: String(candidate.port), user_name: candidate.user_name, password: candidate.password };
    await writeSftpRecord(ctx, instanceId, quad);
    return { ok: true, ...quad, fromCache: false };
  } catch (error) {
    return { ok: false, msg: '读取或获取 SFTP 凭据失败：' + safeText(error, { limit: 300 }) };
  }
}

/** 规范化远程路径（与插件网关同规则）：拒绝 ..、NUL；allowGlob 时放行 * ?。 */
export function normalizeRemotePath(userPath, { allowGlob = false } = {}) {
  if (typeof userPath !== 'string') return null;
  if (userPath.includes('\u0000')) return null;
  if (!allowGlob && (userPath.includes('*') || userPath.includes('?'))) return null;
  const trimmed = userPath.trim();
  if (trimmed === '') return '/';
  const rawSegs = trimmed.split('/');
  if (rawSegs.includes('..')) return null;
  const homeLead = trimmed.startsWith('~');
  const bodySegs = (homeLead ? rawSegs.slice(1) : rawSegs).filter((seg) => seg !== '' && seg !== '.');
  if (homeLead) {
    const lead = rawSegs[0];
    if (lead === '~') return bodySegs.length ? '~/' + bodySegs.join('/') : '~';
    return bodySegs.length ? lead + '/' + bodySegs.join('/') : lead;
  }
  return bodySegs.length ? '/' + bodySegs.join('/') : '/';
}

/**
 * 执行一次 SFTP 操作。成功返回 { ok:true, text }；失败返回 { ok:false, msg }。
 * spec: { operation, instanceId, remote, toRemote?, content?, oldString?, newString?, replaceAll?,
 *         local?, resume?, window?, rawList?, uploadWriteConcurrency?, uploadChunkSizeBytes?, signal? }
 */
export async function runSftp(ctx, api, spec) {
  const { operation, instanceId } = spec;
  const cred = await getSftpCredential(ctx, api, instanceId, spec.signal);
  if (!cred.ok) return { ok: false, msg: cred.msg };
  let result = await runSftpOperation({ ...spec, credential: cred });
  if (result && result.refused && !spec.signal?.aborted) {
    try { await credentials.deleteRecord(sftpKey(instanceId)); } catch { /* 忽略缓存清理失败。 */ }
    const refreshed = await getSftpCredential(ctx, api, instanceId, spec.signal);
    if (!refreshed.ok) return { ok: false, msg: refreshed.msg };
    result = await runSftpOperation({ ...spec, credential: refreshed, disableReadRetry: true });
  }
  if (!result || !result.ok) {
    return { ok: false, msg: (result && result.message) || 'SFTP 操作失败。' };
  }
  return { ok: true, text: result.text };
}

export { DEFAULT_READ_MAX_BYTES, DEFAULT_READ_MAX_LINES };
