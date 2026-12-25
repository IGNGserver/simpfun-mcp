/**
 * docs-online.js 需要的 web.fetch 适配层：用全局 fetch 抓取文本。
 * 响应形状：{ statusCode, body: { content }, url, truncated }。
 */
const MAX_BYTES = 2 * 1024 * 1024;

export const web = {
  async fetch({ url }, signal) {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': 'simpfun-mcp/0.1', accept: 'text/plain, text/markdown, */*' },
      signal,
      redirect: 'follow',
    });
    const text = await res.text();
    const truncated = Buffer.byteLength(text, 'utf8') > MAX_BYTES;
    return {
      statusCode: res.status,
      url: res.url || url,
      body: { content: truncated ? text.slice(0, MAX_BYTES) : text },
      truncated,
    };
  },
};
