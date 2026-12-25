/**
 * 简幻欢凭据记录读写。
 * 所有写路径经 ctx.credentials.modifyRecord（唯一写入口；mutator 返回 undefined = 不改动）。
 */

/** API token 记录键。 */
export const API_TOKEN_KEY = 'simpfun-agent/api-token';

/** SFTP 凭据记录键前缀。 */
export const SFTP_KEY_PREFIX = 'simpfun-agent/sftp-';

/** 生成 SFTP 凭据记录键：'simpfun-agent/sftp-<serverId>'。 */
export function sftpKey(serverId) {
  return SFTP_KEY_PREFIX + String(serverId);
}

/** 读取 API token 记录（{kind:'grant', payload:{token, uid, username, storedAt, lastCheckedAt, status, statusDetail}}）。 */
export async function readApiTokenRecord(ctx) {
  return ctx.credentials.readRecord(API_TOKEN_KEY);
}

/** 修改 API token 记录（唯一写路径）；mutator 返回 undefined 表示不改动。 */
export async function mutateApiToken(ctx, mutator) {
  return ctx.credentials.modifyRecord(API_TOKEN_KEY, async (current) => mutator(current));
}

/** 删除 API token 记录。 */
export async function deleteApiToken(ctx) {
  return ctx.credentials.deleteRecord(API_TOKEN_KEY);
}

/** 读取指定实例的 SFTP 凭据记录；无记录返回 undefined。 */
export async function readSftpRecord(ctx, serverId) {
  return ctx.credentials.readRecord(sftpKey(serverId));
}

/** 写入（覆盖）指定实例的 SFTP 凭据记录 {ip, port, user_name, password}。 */
export async function writeSftpRecord(ctx, serverId, data) {
  const record = {
    kind: 'grant',
    payload: {
      ip: data.ip,
      port: data.port,
      user_name: data.user_name,
      password: data.password,
      fetchedAt: new Date().toISOString(),
    },
  };
  return ctx.credentials.modifyRecord(sftpKey(serverId), async () => record);
}

/** 删除全部 SFTP 凭据记录（只删 'simpfun-agent/sftp-' 前缀键），返回实际删除的键列表。 */
export async function deleteSftpRecords(ctx) {
  const records = await ctx.credentials.listRecords();
  const targets = records.filter((record) => typeof record.key === 'string' && record.key.startsWith(SFTP_KEY_PREFIX));
  const deleted = [];
  for (const record of targets) {
    await ctx.credentials.deleteRecord(record.key);
    deleted.push(record.key);
  }
  return deleted;
}
