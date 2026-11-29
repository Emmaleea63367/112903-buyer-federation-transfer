import { generateKeyPairSync, sign, verify } from 'node:crypto';

// 采购台自己的会话令牌：仅在回环使用，签名防篡改，每次访问都重新验证。
// 会话只保存 (provider, subject) 外部身份，席位能力始终按登记现场计算，
// 因此席位切换、交接或撤回立即生效，不随旧会话缓存放大权限。
export class SessionAuthority {
  constructor({ ttlSeconds = 8 * 3600 }) {
    this.ttlSeconds = ttlSeconds;
    this.#key = generateKeyPairSync('ed25519');
  }

  #key;

  issue(identity) {
    const body = Buffer.from(JSON.stringify({
      provider: identity.provider,
      subject: identity.subject,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + this.ttlSeconds,
      jti: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    })).toString('base64url');
    const signature = sign(null, Buffer.from(body, 'ascii'), this.#key.privateKey)
      .toString('base64url');
    return `${body}.${signature}`;
  }

  verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [body, signature] = token.split('.');
    let ok;
    try {
      ok = verify(null, Buffer.from(body, 'ascii'), this.#key.publicKey,
        Buffer.from(signature, 'base64url'));
    } catch {
      return null;
    }
    if (!ok) return null;
    let claims;
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url'));
    } catch {
      return null;
    }
    if (!claims.provider || !claims.subject || claims.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return { provider: claims.provider, subject: claims.subject };
  }
}

export function parseCookies(header) {
  const out = new Map();
  if (!header) return out;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index > 0) out.set(trimmed.slice(0, index), decodeURIComponent(trimmed.slice(index + 1)));
  }
  return out;
}
