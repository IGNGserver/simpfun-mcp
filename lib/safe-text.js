/** 安全文本提取、通用脱敏与操作凭据遮罩。 */

/** 读取字段，无法访问时返回 undefined。 */
export function safeGet(value, key) {
  try { return value == null ? undefined : value[key]; } catch { return undefined; }
}

/** Mask credentials in diagnostic text; non-string input is returned unchanged. */
export function maskSecrets(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  out = out.replace(/(UID:[^:\s]+:[A-Za-z0-9]+)/g, '[已脱敏]');
  out = out.replace(/(sftps?):\/\/[^\s\/@]+@/g, '$1://[已脱敏]@');
  out = out.replace(/((['"])(?:password|passwd|token|secret|authorization)\2\s*:\s*)(['"])[^'"]*\3/gi, '$1$3[已脱敏]$3');
  out = out.replace(/((?:^|\n)[ \t]*(?:password|passwd)[ \t]*:[ \t]*)([^\n]+)/gi, '$1[已脱敏]');
  out = out.replace(/(?<!["'])\bauthorization(\s*[:=]\s*)(Bearer\s+)?[^\s,;}]+/gi, 'authorization$1$2[已脱敏]');
  out = out.replace(/(?<!["'])\b(password|passwd|token|secret)(\s*[:=]\s*)([^\s,;}]+)/gi, '$1$2[已脱敏]');
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [已脱敏]');
  return out;
}

/** 将凭据四元组中的非空字符串逐值替换为 ***。 */
export function maskCredentialText(text, credential) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const key of ['password', 'user_name', 'ip', 'port']) {
    const value = safeGet(credential, key);
    if (typeof value === 'string' && value !== '') out = out.split(value).join('***');
  }
  return out;
}

function textValue(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') return value;
  const message = safeGet(value, 'message');
  if (typeof message === 'string') return message;
  try { return String(value); } catch { return fallback; }
}

/** 先脱敏再按需单行化和限长；任意输入均返回文本且不抛异常。 */
export function safeText(value, options = {}) {
  const requestedLimit = safeGet(options, 'limit');
  const limit = typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
    ? Math.max(0, Math.floor(requestedLimit)) : 500;
  const requestedFallback = safeGet(options, 'fallback');
  const fallback = typeof requestedFallback === 'string' ? requestedFallback : '未知异常';
  try {
    let text = textValue(value, fallback);
    const secrets = safeGet(options, 'secrets');
    if (Array.isArray(secrets)) {
      const values = secrets.filter(secret => typeof secret === 'string' && secret !== '')
        .sort((a, b) => b.length - a.length);
      for (const secret of values) text = text.split(secret).join('[已脱敏]');
    }
    text = maskSecrets(text);
    if (safeGet(options, 'singleLine') === true) text = text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
    return text.slice(0, limit);
  } catch {
    return '未知异常'.slice(0, limit);
  }
}
