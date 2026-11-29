import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { openIssuer } from '../lab/issuer.mjs';
import { OidcClient } from '../src/oidc.mjs';
import { Browser } from './helpers/browser.mjs';

const legacy = await openIssuer('legacy', 0);
const modern = await openIssuer('modern', 0);
after(() => { legacy.close(); modern.close(); });

const legacyOrigin = `http://127.0.0.1:${legacy.address().port}`;
const modernOrigin = `http://127.0.0.1:${modern.address().port}`;

// 走完整授权端点交互，返回回调地址上的 code/state 与采购台待办登录记录。
async function authorize(client, { issuer, person, acr, purpose = 'login', caseId = null, side = null }) {
  const begin = await client.beginLogin({ issuer, acrValues: acr, purpose, caseId, side });
  const browser = new Browser();
  let next = begin.authUrl;
  let finalLocation = null;
  for (let hop = 0; hop < 12; hop += 1) {
    const current = new URL(next);
    const atInteraction = current.pathname.startsWith('/demo/interaction/');
    if (atInteraction) {
      current.searchParams.set('person', person);
      current.searchParams.set('acr', acr);
    }
    const reply = await fetch(current, {
      method: atInteraction ? 'POST' : 'GET',
      redirect: 'manual',
      headers: { cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const setCookie of reply.headers.getSetCookie?.() ?? []) {
      const pair = setCookie.split(';')[0];
      const index = pair.indexOf('=');
      browser.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const location = reply.headers.get('location');
    if (!location) break;
    next = new URL(location, current).href;
    finalLocation = next;
    if (new URL(next).pathname === '/oidc/callback') break;
  }
  assert.ok(finalLocation, '没有回到回调地址');
  const callback = new URL(finalLocation);
  return {
    state: callback.searchParams.get('state'),
    code: callback.searchParams.get('code'),
    pending: begin.pending,
  };
}

async function fullFlow(client, args) {
  const { state, code, pending } = await authorize(client, args);
  return client.completeLogin({ state, code, pending });
}

test('完整授权码流程核验签发方、客户、本次登录绑定与 auth_time', async () => {
  const client = new OidcClient({
    clientId: 'buyer-desk',
    redirectUri: 'http://127.0.0.1:4201/oidc/callback',
  });
  const { claims, idToken } = await fullFlow(client, {
    issuer: modernOrigin, person: 'p71', acr: 'recent-passkey',
  });
  assert.equal(claims.iss, modernOrigin);
  assert.equal(claims.sub, 'p71');
  assert.equal(claims.aud, 'buyer-desk');
  assert.equal(claims.acr, 'recent-passkey');
  assert.ok(Number.isInteger(claims.auth_time));
  assert.ok(typeof idToken === 'string' && idToken.split('.').length === 3);

  // 客户绑定：同一令牌对 buyer-training 客户做受众核验必须失败。
  const jwks = createRemoteJWKSet(new URL(`${modernOrigin}/jwks`));
  await assert.rejects(
    jwtVerify(idToken, jwks, { issuer: modernOrigin, audience: 'buyer-training' }),
    error => error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED',
  );
  // 签发方绑定：换一个签发方声明核验同样失败。
  await assert.rejects(
    jwtVerify(idToken, jwks, { issuer: legacyOrigin, audience: 'buyer-desk' }),
    error => error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED',
  );
});

test('state 与 nonce 绑定到本次登录，被篡改即拒绝', async () => {
  const client = new OidcClient({
    clientId: 'buyer-desk',
    redirectUri: 'http://127.0.0.1:4201/oidc/callback',
  });
  const { state, code, pending } = await authorize(client, {
    issuer: legacyOrigin, person: 'p18', acr: 'sms-session',
  });

  await assert.rejects(
    client.completeLogin({ state: 'forged-state', code, pending }),
    error => error.code === 'state_mismatch',
  );
  await assert.rejects(
    client.completeLogin({ state, code, pending: { ...pending, nonce: 'other-nonce' } }),
    error => error.code === 'nonce_mismatch',
  );
});

test('实名证明新鲜度与核验等级在客户端侧强校验', async () => {
  const client = new OidcClient({
    clientId: 'buyer-desk',
    redirectUri: 'http://127.0.0.1:4201/oidc/callback',
  });
  const { claims } = await fullFlow(client, {
    issuer: modernOrigin, person: 'p71', acr: 'recent-passkey',
  });
  assert.throws(
    () => client.validateProofClaims(claims, { requiredAcr: 'door-totp' }),
    error => error.code === 'acr_mismatch',
  );
  assert.throws(
    () => client.validateProofClaims(claims, { maxAgeSeconds: -1 }),
    error => error.code === 'proof_too_old',
  );
  const { ageSeconds } = client.validateProofClaims(claims, {
    requiredAcr: 'recent-passkey', maxAgeSeconds: 300,
  });
  assert.ok(ageSeconds >= 0 && ageSeconds < 300);
});

test('身份方暂不可用时明确报错，不降级为普通登录', async () => {
  const client = new OidcClient({
    clientId: 'buyer-desk',
    redirectUri: 'http://127.0.0.1:4201/oidc/callback',
  });
  await assert.rejects(
    client.beginLogin({ issuer: 'http://127.0.0.1:9', purpose: 'login' }),
    error => error.code === 'idp_unavailable' && error.status === 503,
  );
});

test('其他登记客户（buyer-training）可独立完成流程，令牌受众互不通用', async () => {
  const training = new OidcClient({
    clientId: 'buyer-training',
    redirectUri: 'http://127.0.0.1:4202/oidc/callback',
  });
  const { claims } = await fullFlow(training, {
    issuer: legacyOrigin, person: 'm51', acr: 'signed-in',
  });
  assert.equal(claims.aud, 'buyer-training');
  assert.notEqual(claims.aud, 'buyer-desk');
});
