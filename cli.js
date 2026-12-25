#!/usr/bin/env node
/**
 * simpfun-mcp 管理 CLI：
 *   node cli.js login     交互式输入简幻欢账号密码，登录并把令牌写入凭据文件
 *   node cli.js status    查看本地登录状态
 *   node cli.js logout    清除令牌与 SFTP 凭据缓存
 *   node cli.js whoami    用当前令牌请求 /api/auth/info 验证
 */
import readline from 'node:readline';
import { createApiClient } from './lib/api-client.js';
import { createCtx, credentials } from './lib/store.js';
import { authState } from './lib/auth-state.js';
import { mutateApiToken, API_TOKEN_KEY } from './lib/credentials.js';
import { normalizeResult } from './lib/normalize.js';

const BASE_URL = process.env.SIMPFUN_API_BASE || 'https://api.simpfun.cn';
const TIMEOUT = Number(process.env.SIMPFUN_REQUEST_TIMEOUT_MS) || 30000;
const ctx = createCtx();

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
}

/** 隐藏回显读取密码；非 TTY 时退回普通读取。 */
function askSecret(question) {
  if (!process.stdin.isTTY) return ask(question);
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else if (ch >= ' ') {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function login() {
  const username = await ask('简幻欢账号（用户名）: ');
  if (!username) { console.error('账号不能为空'); process.exit(1); }
  const passwd = await askSecret('简幻欢密码（不回显）: ');
  if (!passwd) { console.error('密码不能为空'); process.exit(1); }

  const loginClient = createApiClient({ baseUrl: BASE_URL, timeoutMs: TIMEOUT });
  const res = await loginClient.postForm('/api/auth/login', { username, passwd });
  const token = res.ok && res.data && typeof res.data.token === 'string' ? res.data.token : null;
  if (!token) {
    if (res.status === 400) console.error('登录失败：账号或密码错误');
    else if (res.status === 401) console.error('登录失败：当前运营商/IP 不在简幻欢允许范围，请更换网络或用微信小程序认证');
    else console.error('登录失败：简幻欢服务暂时不可用（' + (res.msg || res.kind || res.status) + '）');
    process.exit(1);
  }
  const probeClient = createApiClient({ baseUrl: BASE_URL, timeoutMs: TIMEOUT, getToken: async () => token });
  const probe = normalizeResult(await probeClient.get('/api/auth/info'));
  const info = probe.ok && probe.data && probe.data.info && typeof probe.data.info === 'object' ? probe.data.info : null;
  const payload = {
    token,
    uid: info ? (info.id ?? null) : null,
    username: info && typeof info.username === 'string' && info.username ? info.username : username,
    storedAt: new Date().toISOString(),
    lastCheckedAt: info ? new Date().toISOString() : null,
    status: info ? 'valid' : 'unknown',
    statusDetail: info ? null : '登录成功，但账号信息校验未通过，已保存登录凭据。',
  };
  await mutateApiToken(ctx, () => ({ kind: 'grant', payload }));
  console.log(`登录成功：${payload.username}（uid ${payload.uid ?? '未返回'}）`);
}

async function status() {
  const state = await authState(ctx);
  console.log(JSON.stringify(state, null, 2));
}

async function logout() {
  await credentials.deleteRecord(API_TOKEN_KEY);
  const all = await credentials.listRecords();
  let removed = 0;
  for (const record of all) {
    if (record.key.startsWith('simpfun-agent/sftp-')) {
      await credentials.deleteRecord(record.key);
      removed += 1;
    }
  }
  console.log(`已退出登录：删除 API 令牌，清理 ${removed} 条 SFTP 凭据缓存。`);
}

async function whoami() {
  const state = await authState(ctx);
  if (state.state !== 'valid' && state.state !== 'unknown') {
    console.error('未登录或凭据已失效，请先执行 node cli.js login');
    process.exit(1);
  }
  const record = await credentials.readRecord(API_TOKEN_KEY);
  const token = record && record.payload && record.payload.token;
  const client = createApiClient({ baseUrl: BASE_URL, timeoutMs: TIMEOUT, getToken: async () => token });
  const result = normalizeResult(await client.get('/api/auth/info'));
  if (!result.ok) { console.error('校验失败：' + (result.msg || result.kind)); process.exit(1); }
  const info = result.data && result.data.info;
  console.log(JSON.stringify(info, null, 2));
}

const command = process.argv[2] || 'status';
if (command === 'login') await login();
else if (command === 'status') await status();
else if (command === 'logout') await logout();
else if (command === 'whoami') await whoami();
else {
  console.error('用法：node cli.js <login|status|logout|whoami>');
  process.exit(1);
}
