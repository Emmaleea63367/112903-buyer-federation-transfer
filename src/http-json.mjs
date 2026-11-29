import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

// 仅用于回环演练环境的最小 fetch 替代：内置 undici/fetch 会把 4190 等端口列为
// 禁用端口（bad port），而合成资料服务默认就监听 4190。http(s) 模块不受该清单限制，
// 这里实现 GET/POST JSON、超时与状态码透传，行为面控制在本工程需要的范围内。
export function labFetch(url, options = {}) {
  const target = new URL(url);
  const method = options.method ?? 'GET';
  const headers = { ...(options.headers ?? {}) };
  const body = options.body;
  if (body !== undefined && !('content-length' in Object.fromEntries(
    Object.entries(headers).map(([key]) => [key.toLowerCase(), true])))) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    headers['content-length'] = Buffer.byteLength(payload);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  const driver = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = driver(target, { method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          headers: res.headers,
          text: async () => text,
          json: async () => (text ? JSON.parse(text) : null),
        });
      });
    });
    const timeoutMs = options.timeoutMs ?? 10000;
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}
