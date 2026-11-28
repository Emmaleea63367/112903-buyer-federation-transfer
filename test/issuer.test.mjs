import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { test } from 'node:test';
import { openIssuer } from '../lab/issuer.mjs';

async function authenticate(issuer, person, acr) {
  const discovery = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
  assert.equal(discovery.issuer, issuer);
  const codeVerifier = 'a-local-fixture-code-verifier-with-43-characters-00001';
  const redirectUri = 'http://127.0.0.1:4201/oidc/callback';
  const query = new URLSearchParams({
    client_id: 'buyer-desk', response_type: 'code', redirect_uri: redirectUri,
    scope: 'openid', acr_values: acr, max_age: '0', state: 'local-browser-state', nonce: 'local-browser-nonce',
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256',
  });
  let next = `${discovery.authorization_endpoint}?${query}`;
  const cookies = new Map();
  for (let hop = 0; hop < 12; hop++) {
    if (next.startsWith(redirectUri)) break;
    const url = new URL(next);
    const interaction = url.pathname.startsWith('/demo/interaction/');
    if (interaction) {
      url.searchParams.set('person', person);
      url.searchParams.set('acr', acr);
    }
    const cookie = [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await fetch(url, { redirect: 'manual', method: interaction ? 'POST' : 'GET', headers: { cookie } });
    for (const key of response.headers.getSetCookie()) {
      const value = key.split(';')[0];
      const split = value.indexOf('=');
      cookies.set(value.slice(0, split), value.slice(split + 1));
    }
    const location = response.headers.get('location');
    assert.ok(location, `没有下一跳 ${response.status} ${await response.text()}`);
    next = new URL(location, url).href;
  }
  const back = new URL(next);
  assert.ok(next.startsWith(redirectUri));
  assert.equal(back.searchParams.get('state'), 'local-browser-state');
  const code = back.searchParams.get('code');
  assert.ok(code, String(back));
  const reply = await fetch(discovery.token_endpoint, {
    method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: 'buyer-desk',
      redirect_uri: redirectUri, code, code_verifier: codeVerifier }),
  });
  const token = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(token));
  const [header, payload, signature] = token.id_token.split('.');
  const { kid } = JSON.parse(Buffer.from(header, 'base64url'));
  const { keys } = await (await fetch(discovery.jwks_uri)).json();
  const key = createPublicKey({ key: keys.find(item => item.kid === kid), format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${header}.${payload}`),
    { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.sub, person);
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, 'buyer-desk');
  assert.equal(claims.nonce, 'local-browser-nonce');
  assert.equal(claims.acr, acr);
  assert.ok(Number.isInteger(claims.auth_time));
}

test('本地两家 OIDC 身份方各自完成授权码、令牌和公钥交互', { timeout: 12000 }, async t => {
  const [legacy, modern] = await Promise.all([openIssuer('legacy', 0), openIssuer('modern', 0)]);
  t.after(() => { legacy.close(); modern.close(); });
  await Promise.all([
    authenticate(`http://127.0.0.1:${legacy.address().port}`, 'm51', 'signed-in'),
    authenticate(`http://127.0.0.1:${modern.address().port}`, 'm51', 'recent-passkey'),
  ]);
});
