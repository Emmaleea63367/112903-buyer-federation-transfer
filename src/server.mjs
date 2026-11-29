import { createServer } from 'node:http';
import { DomainError } from './domain.mjs';
import { OidcClient, OidcError } from './oidc.mjs';
import { parseCookies, SessionAuthority } from './sessions.mjs';

const SESSION_COOKIE = 'desk_session';
const LOGIN_COOKIE = 'desk_oidc_state';
// 双登录与复核路径要求的实名核验等级（旧、新提供方各取其支持的 MFA 等级）。
export const REQUIRED_ACR = {
  legacy: 'sms-session',
  modern: 'recent-passkey',
};

function jsonResponse(response, status, body, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new DomainError('请求体过大', 413, 'too_large');
    parts.push(chunk);
  }
  if (!parts.length) return {};
  try {
    return JSON.parse(Buffer.concat(parts));
  } catch {
    throw new DomainError('请求不是合法 JSON', 400, 'bad_json');
  }
}

export class DeskServer {
  constructor({ registry, feeds, providers, clientId, redirectUri, proofMaxAgeSeconds, labToken }) {
    this.registry = registry;
    this.feeds = feeds;
    this.providers = providers; // { legacy: 'http://...', modern: 'http://...' }
    this.labToken = labToken;
    this.oidc = new OidcClient({ clientId, redirectUri, proofMaxAgeSeconds });
    this.sessions = new SessionAuthority({});
    this.pendingLogins = new Map();
  }

  #requireLab(url) {
    if (url.searchParams.get('labToken') !== this.labToken) {
      throw new DomainError('实验运维接口需要有效令牌', 403, 'lab_denied');
    }
  }

  #identity(request) {
    const cookies = parseCookies(request.headers.cookie);
    const token = cookies.get(SESSION_COOKIE);
    const identity = token ? this.sessions.verify(token) : null;
    if (!identity) throw new DomainError('需要先登录采购台', 401, 'unauthenticated');
    return identity;
  }

  #issuerFor(provider) {
    const issuer = this.providers[provider];
    if (!issuer) throw new DomainError('未知身份提供方', 400, 'bad_provider');
    return issuer;
  }

  #setSessionCookie(response, token) {
    response.setHeader('set-cookie',
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`);
  }

  async #handle(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    const method = request.method;

    if (method === 'GET' && url.pathname === '/health') {
      await this.feeds.health();
      jsonResponse(response, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && segments[0] === 'oidc' && segments[1] === 'login') {
      const provider = url.searchParams.get('provider');
      const purpose = url.searchParams.get('purpose') ?? 'login';
      const caseId = url.searchParams.get('caseId');
      const side = url.searchParams.get('side');
      if (!['login', 'proof'].includes(purpose)) {
        throw new DomainError('登录目的只能是 login 或 proof', 400, 'bad_purpose');
      }
      if (purpose === 'proof' && (!caseId || !['old', 'new'].includes(side))) {
        throw new DomainError('证明登录必须绑定工单与新旧侧', 400, 'proof_requires_case');
      }
      const acrValues = purpose === 'proof' ? REQUIRED_ACR[provider] : null;
      const { state, authUrl, pending } = await this.oidc.beginLogin({
        issuer: this.#issuerFor(provider), acrValues, purpose, caseId, side,
      });
      this.pendingLogins.set(state, pending);
      response.writeHead(302, {
        location: authUrl,
        'set-cookie': `${LOGIN_COOKIE}=${encodeURIComponent(JSON.stringify({ state }))}; `
          + 'Path=/oidc; HttpOnly; SameSite=Lax',
      });
      response.end();
      return;
    }

    if (method === 'GET' && segments[0] === 'oidc' && segments[1] === 'callback') {
      const cookies = parseCookies(request.headers.cookie);
      const stateCookie = cookies.get(LOGIN_COOKIE);
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const oidcError = url.searchParams.get('error');
      if (oidcError) throw new OidcError(`身份方返回错误：${oidcError}`, 400, 'idp_error');
      if (!stateCookie || !state || !code) {
        throw new OidcError('回调缺少 state 或授权码', 400, 'bad_callback');
      }
      const cookieState = JSON.parse(stateCookie).state;
      const pending = this.pendingLogins.get(state);
      this.pendingLogins.delete(state);
      if (cookieState !== state || !pending) {
        throw new OidcError('登录状态与本次会话不匹配', 400, 'state_mismatch');
      }
      const { claims } = await this.oidc.completeLogin({ state, code, pending });
      const provider = Object.entries(this.providers)
        .find(([, issuer]) => issuer === pending.issuer)?.[0];
      if (!provider) throw new OidcError('签发方未登记', 400, 'unknown_issuer');
      const identity = { provider, subject: claims.sub };

      if (pending.purpose === 'login') {
        const token = this.sessions.issue(identity);
        this.#setSessionCookie(response, token);
        jsonResponse(response, 200, {
          status: 'logged_in',
          identity,
          seats: this.registry.accessFor(identity),
        });
        return;
      }

      // proof：不签发采购台会话，只把本次实名会话证明交回工单。
      const item = this.registry.caseView(pending.caseId);
      const expectedSide = pending.side === 'old' ? item.old : item.new;
      if (expectedSide.provider !== identity.provider || expectedSide.subject !== identity.subject) {
        throw new OidcError('证明主体与工单侧不一致', 403, 'proof_identity_mismatch');
      }
      this.oidc.validateProofClaims(claims, {
        requiredAcr: REQUIRED_ACR[provider],
      });
      const proof = {
        provider: identity.provider,
        subject: identity.subject,
        acr: claims.acr,
        authTime: new Date(claims.auth_time * 1000).toISOString(),
        jti: claims.jti ?? `${claims.iss}:${claims.auth_time}:${claims.sub}`,
        nonce: claims.nonce,
        caseId: item.id,
        caseBound: item.id,
      };
      let updated;
      if (item.route === 'review') {
        const record = this.registry.attachReviewProof(item.id, identity, proof);
        updated = this.registry.caseView(record.id);
      } else {
        updated = this.registry.caseView(
          this.registry.attachProof(item.id, identity, proof).id);
      }
      jsonResponse(response, 200, { status: 'proof_accepted', case: updated });
      return;
    }

    // ---- 员工接口 ----
    if (method === 'GET' && url.pathname === '/me') {
      const identity = this.#identity(request);
      jsonResponse(response, 200, this.registry.employeeView(identity));
      return;
    }

    if (method === 'GET' && url.pathname === '/me/seats') {
      const identity = this.#identity(request);
      jsonResponse(response, 200, {
        identity,
        seats: this.registry.accessFor(identity),
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/me/cases/return') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const updated = this.registry.confirmReturn(String(body.caseId ?? ''), identity);
      jsonResponse(response, 200, { status: 'returned', case: this.registry.caseView(updated.id) });
      return;
    }

    if (method === 'POST' && url.pathname === '/me/cases/review-complete') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const updated = this.registry.completeWithReview(
        String(body.caseId ?? ''), identity, String(body.reviewId ?? ''));
      jsonResponse(response, 200, { status: 'accepted', case: this.registry.caseView(updated.id) });
      return;
    }

    // ---- 管理人接口 ----
    if (method === 'GET' && url.pathname === '/admin/overview') {
      const identity = this.#identity(request);
      jsonResponse(response, 200, this.registry.adminOverview(identity));
      return;
    }

    if (method === 'POST' && url.pathname === '/admin/cases') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const opened = this.registry.startHandover({
        manager: identity,
        tenant: String(body.tenant ?? ''),
        seat: String(body.seat ?? ''),
        route: String(body.route ?? 'dual'),
        oldIdentity: { provider: body.old?.provider, subject: body.old?.subject },
        newIdentity: { provider: body.new?.provider, subject: body.new?.subject },
      });
      jsonResponse(response, 201, { case: this.registry.caseView(opened.id) });
      return;
    }

    if (method === 'GET' && segments[0] === 'admin' && segments[1] === 'cases') {
      const identity = this.#identity(request);
      const overview = this.registry.adminOverview(identity);
      if (segments[2]) {
        const view = this.registry.caseView(decodeURIComponent(segments[2]));
        if (view.tenant !== overview.tenant) {
          throw new DomainError('管理人只能查看本企业的工单', 403, 'tenant_scope_denied');
        }
        jsonResponse(response, 200, view);
        return;
      }
      jsonResponse(response, 200, { waiting: overview.waiting, transferred: overview.transferred });
      return;
    }

    if (method === 'POST' && segments[0] === 'admin' && segments[1] === 'conflicts') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const updated = this.registry.resolveConflict(
        String(body.caseId ?? ''), identity, String(body.delegationId ?? ''));
      jsonResponse(response, 200, { case: this.registry.caseView(updated.id) });
      return;
    }

    if (method === 'POST' && url.pathname === '/admin/seat-modes') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const mode = this.registry.setSeatMode(
        String(body.tenant ?? ''), String(body.seat ?? ''), String(body.mode ?? ''), identity);
      jsonResponse(response, 200, mode);
      return;
    }

    if (method === 'POST' && url.pathname === '/admin/withdraw') {
      const identity = this.#identity(request);
      const body = await readJson(request);
      const updated = this.registry.withdrawHandover(String(body.caseId ?? ''), identity);
      jsonResponse(response, 200, { case: this.registry.caseView(updated.id) });
      return;
    }

    // ---- 实验运维接口（仅回环、需 labToken） ----
    if (method === 'POST' && url.pathname === '/lab/clock') {
      this.#requireLab(url);
      const body = await readJson(request);
      jsonResponse(response, 200, { now: this.registry.clock.set(body.iso) });
      return;
    }

    if (method === 'POST' && url.pathname === '/lab/clock/advance') {
      this.#requireLab(url);
      const body = await readJson(request);
      jsonResponse(response, 200, { now: this.registry.clock.advance(Number(body.ms ?? 0)) });
      return;
    }

    if (method === 'POST' && url.pathname === '/lab/reload') {
      this.#requireLab(url);
      const [tenants, reviews] = await Promise.all([
        this.feeds.records('tenants'), this.feeds.records('review'),
      ]);
      this.registry.loadTenants(tenants);
      this.registry.loadReviews(reviews);
      jsonResponse(response, 200, {
        status: 'reloaded',
        delegations: this.registry.delegations.length,
        reviews: this.registry.reviews.length,
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/lab/providers') {
      this.#requireLab(url);
      const body = await readJson(request);
      if (body.providers && typeof body.providers === 'object') {
        Object.assign(this.providers, body.providers);
      }
      jsonResponse(response, 200, { providers: { ...this.providers } });
      return;
    }

    if (method === 'POST' && url.pathname === '/lab/suspend-case') {
      this.#requireLab(url);
      const body = await readJson(request);
      const item = this.registry.suspend(String(body.caseId ?? ''),
        String(body.reason ?? 'idp_unavailable'));
      jsonResponse(response, 200, { case: this.registry.caseView(item.id) });
      return;
    }

    throw new DomainError('没有这个接口', 404, 'not_found');
  }

  listen(port = 0, host = '127.0.0.1') {
    const server = createServer((request, response) => {
      this.#handle(request, response).catch(error => {
        const status = error.status ?? 500;
        if (!response.headersSent) {
          jsonResponse(response, status, {
            error: error.message,
            code: error.code ?? 'internal_error',
          });
        } else {
          response.end();
        }
      });
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
  }
}

export async function buildDesk(options) {
  const { registry, feeds, port, clientId, redirectUri, proofMaxAgeSeconds,
    providers, labToken } = options;
  const desk = new DeskServer({
    registry, feeds, providers, clientId, redirectUri, proofMaxAgeSeconds, labToken,
  });
  const server = await desk.listen(port);
  return { server, desk };
}
