/**
 * 本地凭据存储：把 DSH 插件的 ctx.credentials 接口落到单个 JSON 文件，
 * 使 lib/ 下从 dsh-simpfun-helper 复用的纯模块可以原样工作。
 *
 * 文件：$SIMPFUN_MCP_DATA_DIR/credentials.json（默认 ~/.simpfun-mcp/credentials.json，权限 0600）
 * 结构：{ records: { "<key>": { kind, payload } } }
 */
import { mkdir, readFile, rename, writeFile, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// 容器内（mcphub 挂载 /app/data/simpfun-mcp-data）优先，避免 CLI 与 MCP 服务器读写不同目录。
const DATA_DIR = process.env.SIMPFUN_MCP_DATA_DIR
  || (existsSync('/app/data/simpfun-mcp-data') ? '/app/data/simpfun-mcp-data' : join(homedir(), '.simpfun-mcp'));
const CRED_FILE = join(DATA_DIR, 'credentials.json');

/** 串行化所有读改写，避免并发工具调用互相覆盖。 */
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

async function loadAll() {
  try {
    const raw = await readFile(CRED_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
      return parsed.records;
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.error('[simpfun-mcp] 读取凭据文件失败，按空库处理：', error.message);
    }
  }
  return {};
}

async function saveAll(records) {
  await mkdir(dirname(CRED_FILE), { recursive: true, mode: 0o700 });
  const tmp = CRED_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
  await writeFile(tmp, JSON.stringify({ records }, null, 2), { mode: 0o600 });
  await rename(tmp, CRED_FILE);
  try { await chmod(CRED_FILE, 0o600); } catch { /* 非 POSIX 文件系统忽略。 */ }
}

/** 与 DSH ctx.credentials 同形的存储对象。 */
export const credentials = {
  async readRecord(key) {
    return withLock(async () => {
      const records = await loadAll();
      const record = records[key];
      return record ? { key, ...record } : undefined;
    });
  },

  async modifyRecord(key, mutator) {
    return withLock(async () => {
      const records = await loadAll();
      const current = records[key] ? { key, ...records[key] } : undefined;
      const next = await mutator(current);
      if (next === undefined) return undefined;
      const stored = next && typeof next === 'object' ? next : {};
      records[key] = { kind: stored.kind, payload: stored.payload };
      await saveAll(records);
      return { key, ...records[key] };
    });
  },

  async deleteRecord(key) {
    return withLock(async () => {
      const records = await loadAll();
      const existed = Object.prototype.hasOwnProperty.call(records, key);
      if (existed) {
        delete records[key];
        await saveAll(records);
      }
      return existed;
    });
  },

  async listRecords() {
    return withLock(async () => {
      const records = await loadAll();
      return Object.entries(records).map(([key, record]) => ({ key, ...record }));
    });
  },
};

/** 构造传给复用模块的 ctx（只需要 credentials 一个成员）。 */
export function createCtx() {
  return { credentials };
}

/** 环境变量 SIMPFUN_TOKEN 优先于文件存储（便于容器里只注入令牌）。 */
export async function readToken() {
  const envToken = process.env.SIMPFUN_TOKEN;
  if (envToken && envToken.trim()) return envToken.trim();
  const record = await credentials.readRecord('simpfun-agent/api-token');
  const token = record && record.payload && record.payload.token;
  return typeof token === 'string' && token ? token : undefined;
}

export { DATA_DIR, CRED_FILE };
