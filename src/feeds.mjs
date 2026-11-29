import { createPublicKey, verify } from 'node:crypto';
import { labFetch } from './http-json.mjs';

// 资料服务返回签认信封：payload 是含 issuer 的原始 JSON 的 Base64URL，
// signature 是对 payload ASCII 字节的 Ed25519 签名。密钥在资料服务重启时轮换。
export class FeedError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'FeedError';
    this.status = status;
  }
}

export class FeedClient {
  #base;
  #keys = new Map();

  constructor(base) {
    this.#base = base;
  }

  async health() {
    const response = await labFetch(`${this.#base}/health`);
    if (!response.ok) throw new FeedError('资料服务未就绪', 503);
    return response.json();
  }

  async sources() {
    const response = await labFetch(`${this.#base}/sources`);
    if (!response.ok) throw new FeedError('资料来源不可用', 502);
    return response.json();
  }

  async #publicKey(source) {
    const response = await labFetch(`${this.#base}/sources/${encodeURIComponent(source)}/key`);
    if (!response.ok) throw new FeedError(`资料源 ${source} 的公钥不可用`, 502);
    const jwk = await response.json();
    let key;
    try {
      key = createPublicKey({ key: jwk, format: 'jwk' });
    } catch {
      throw new FeedError(`资料源 ${source} 的公钥格式无效`, 502);
    }
    this.#keys.set(source, key);
    return key;
  }

  async #fetchSigned(source, path) {
    const [envelopeReply, key] = await Promise.all([
      labFetch(`${this.#base}/sources/${encodeURIComponent(source)}/${path}`),
      this.#keys.has(source) ? this.#keys.get(source) : this.#publicKey(source),
    ]);
    if (!envelopeReply.ok) {
      throw new FeedError(`资料源 ${source} 查询失败：${envelopeReply.status}`, envelopeReply.status);
    }
    const envelopes = await envelopeReply.json();
    return envelopes.map(envelope => this.#verify(source, envelope, key));
  }

  #verify(source, envelope, knownKey) {
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') {
      throw new FeedError(`资料源 ${source} 返回的签认格式不完整`);
    }
    let key = knownKey;
    let ok = verify(null, Buffer.from(envelope.payload, 'ascii'), key,
      Buffer.from(envelope.signature, 'base64url'));
    if (!ok) {
      // 可能遇到资料服务重启后的新密钥，重新拉取一次再验。
      key = this.#publicKey(source);
      ok = verify(null, Buffer.from(envelope.payload, 'ascii'), key,
        Buffer.from(envelope.signature, 'base64url'));
    }
    if (!ok) throw new FeedError(`资料源 ${source} 的记录签名无法验真`);
    const payload = JSON.parse(Buffer.from(envelope.payload, 'base64url'));
    if (payload.issuer !== source || envelope.issuer !== source) {
      throw new FeedError(`资料源 ${source} 的签发方不匹配`);
    }
    return payload;
  }

  async records(source) {
    return this.#fetchSigned(source, 'records');
  }

  async record(source, id) {
    const rows = await this.#fetchSigned(source, `records/${encodeURIComponent(id)}`);
    return rows[0];
  }
}
