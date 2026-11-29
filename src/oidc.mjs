import { createHash, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export class OidcError extends Error {
  constructor(message, status = 400, code = 'oidc_error') {
    super(message);
    this.name = 'OidcError';
    this.status = status;
    this.code = code;
  }
}

const b64url = value => createHash('sha256').update(value).digest('base64url');
const verifier = () => randomUUID() + randomUUID() + randomUUID();

// 对接本地合成 OIDC 提供方；每个提供方独立发现文档与 JWKS。
export class OidcClient {
  #clientId;
  #redirectUri;
  #discovery = new Map();
  #jwks = new Map();

  constructor({ clientId, redirectUri, proofMaxAgeSeconds = 300 }) {
    this.#clientId = clientId;
    this.#redirectUri = redirectUri;
    this.proofMaxAgeSeconds = proofMaxAgeSeconds;
  }

  async #discover(issuer) {
    if (this.#discovery.has(issuer)) return this.#discovery.get(issuer);
    let reply;
    try {
      reply = await fetch(`${issuer}/.well-known/openid-configuration`);
    } catch (cause) {
      throw new OidcError('身份提供方暂不可用', 503, 'idp_unavailable');
    }
    if (!reply.ok) throw new OidcError('身份提供方暂不可用', 503, 'idp_unavailable');
    const config = await reply.json();
    if (config.issuer !== issuer) throw new OidcError('发现文档的签发方不匹配', 502, 'issuer_mismatch');
    this.#discovery.set(issuer, config);
    this.#jwks.set(issuer, createRemoteJWKSet(new URL(config.jwks_uri)));
    return config;
  }

  // 发起授权码登录。purpose=login 用于普通登录；proof 用于绑定到迁移工单的实名会话证明。
  async beginLogin({ issuer, acrValues, purpose, caseId = null, side = null }) {
    const config = await this.#discover(issuer);
    const codeVerifier = verifier();
    const nonce = randomUUID();
    const state = randomUUID();
    const params = new URLSearchParams({
      client_id: this.#clientId,
      response_type: 'code',
      redirect_uri: this.#redirectUri,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: b64url(codeVerifier),
      code_challenge_method: 'S256',
      max_age: '0',
    });
    if (acrValues) params.set('acr_values', acrValues);
    const pending = {
      state,
      issuer,
      clientId: this.#clientId,
      nonce,
      codeVerifier,
      purpose,
      caseId,
      side,
      createdAt: Date.now(),
    };
    return {
      state,
      authUrl: `${config.authorization_endpoint}?${params}`,
      pending,
    };
  }

  // 回调换令牌并核验：确系本次登录（state/nonce/PKCE）、正确客户（aud）、正确签发方（iss）。
  async completeLogin({ state, code, pending }) {
    if (!pending || pending.state !== state || pending.clientId !== this.#clientId) {
      throw new OidcError('登录状态与本次会话不匹配', 400, 'state_mismatch');
    }
    if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
      throw new OidcError('登录流程已超时，请重新发起', 400, 'login_expired');
    }
    const config = await this.#discover(pending.issuer);
    let reply;
    try {
      reply = await fetch(config.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: this.#clientId,
          redirect_uri: this.#redirectUri,
          code,
          code_verifier: pending.codeVerifier,
        }),
      });
    } catch (cause) {
      throw new OidcError('身份提供方暂不可用', 503, 'idp_unavailable');
    }
    if (!reply.ok) {
      throw new OidcError('授权码兑换失败', 400, 'token_exchange_failed');
    }
    const token = await reply.json();
    let verified;
    try {
      verified = await jwtVerify(token.id_token, this.#jwks.get(pending.issuer), {
        issuer: pending.issuer,
        audience: this.#clientId,
      });
    } catch (cause) {
      throw new OidcError(`ID 令牌核验失败：${cause.code ?? cause.message}`, 401, 'bad_id_token');
    }
    const claims = verified.payload;
    if (claims.nonce !== pending.nonce) {
      throw new OidcError('ID 令牌 nonce 与本次登录不一致', 401, 'nonce_mismatch');
    }
    if (claims.aud !== this.#clientId
      || (claims.azp && claims.azp !== this.#clientId)) {
      throw new OidcError('ID 令牌不是签给本采购台客户的', 401, 'audience_mismatch');
    }
    if (!Number.isInteger(claims.auth_time)) {
      throw new OidcError('身份方未给出本次登录的 auth_time', 401, 'missing_auth_time');
    }
    return { claims, pending, idToken: token.id_token };
  }

  // 实名会话证明的新鲜度与核验等级校验。auth_time 走身份方实际时钟。
  validateProofClaims(claims, { requiredAcr, maxAgeSeconds = this.proofMaxAgeSeconds }) {
    const ageSeconds = Math.floor(Date.now() / 1000) - claims.auth_time;
    if (ageSeconds >= maxAgeSeconds) {
      throw new OidcError(`实名会话证明已过期（${ageSeconds}s >= ${maxAgeSeconds}s）`, 401, 'proof_too_old');
    }
    if (requiredAcr && claims.acr !== requiredAcr) {
      throw new OidcError(`核验等级不足，需要 ${requiredAcr}，实际 ${claims.acr}`, 401, 'acr_mismatch');
    }
    return { ageSeconds };
  }
}
