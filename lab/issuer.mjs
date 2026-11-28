import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Provider from 'oidc-provider';

const identities = {
  legacy: {
    p18: { email: 'buyer@sandbox.invalid', name: '林例' },
    m51: { email: 'manager@sandbox.invalid', name: '梁例' },
    p99: { email: 'buyer@sandbox.invalid', name: '齐例' },
  },
  modern: {
    p71: { email: 'buyer@sandbox.invalid', name: '林例' },
    m51: { email: 'manager@sandbox.invalid', name: '成例' },
    p83: { email: 'pilot-a@sandbox.invalid', name: '宁例' },
    p84: { email: 'pilot-b@sandbox.invalid', name: '乔例' },
  },
};

const assuranceByProvider = {
  legacy: ['signed-in', 'sms-session'],
  modern: ['signed-in', 'recent-passkey', 'door-totp'],
};

export async function openIssuer(label, port) {
  if (!Object.hasOwn(identities, label)) throw new Error('未知身份方');
  // 每个进程使用自己的合成签发密钥。
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const provider = new Provider(base, {
    jwks: { keys: [{ ...key, alg: 'ES256', use: 'sig', kid: `${label}-demo-1` }] },
    cookies: { keys: [generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d] },
    acrValues: assuranceByProvider[label],
    features: { devInteractions: { enabled: false }, userinfo: { enabled: false } },
    interactions: { url: (ctx, interaction) => `/demo/interaction/${interaction.uid}` },
    clients: [
      { client_id: 'buyer-desk', redirect_uris: ['http://127.0.0.1:4201/oidc/callback'],
        token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'ES256', grant_types: ['authorization_code'] },
      { client_id: 'buyer-training', redirect_uris: ['http://127.0.0.1:4202/oidc/callback'],
        token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'ES256', grant_types: ['authorization_code'] },
    ],
    claims: { openid: ['sub'], profile: ['name'], email: ['email'] },
    async findAccount(ctx, sub) {
      if (!Object.hasOwn(identities[label], sub)) return undefined;
      return { accountId: sub, async claims() { return { sub, ...identities[label][sub] }; } };
    },
  });
  const callback = provider.callback();
  server.on('request', async (request, response) => {
    const url = new URL(request.url, base);
    if (!url.pathname.startsWith('/demo/interaction/')) {
      callback(request, response);
      return;
    }
    try {
      const { uid, prompt, params, session, grantId } = await provider.interactionDetails(request, response);
      if (url.pathname !== `/demo/interaction/${uid}`) throw new Error('交互地址不匹配');
      if (prompt.name === 'login') {
        const accountId = url.searchParams.get('person');
        const acr = url.searchParams.get('acr') ?? 'signed-in';
        if (request.method !== 'POST' || !Object.hasOwn(identities[label], accountId)
            || !assuranceByProvider[label].includes(acr)) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ 人员: Object.keys(identities[label]), 认证种类: assuranceByProvider[label] }));
          return;
        }
        const login = { accountId, acr, amr: acr === 'signed-in' ? ['pwd'] : ['pwd', 'mfa'] };
        await provider.interactionFinished(request, response, { login }, { mergeWithLastSubmission: false });
        return;
      }
      if (prompt.name !== 'consent') throw new Error('未知交互');
      const grant = grantId ? await provider.Grant.find(grantId) : new provider.Grant({
        accountId: session.accountId, clientId: params.client_id,
      });
      if (prompt.details.missingOIDCScope) grant.addOIDCScope(prompt.details.missingOIDCScope.join(' '));
      if (prompt.details.missingOIDCClaims) grant.addOIDCClaims(prompt.details.missingOIDCClaims);
      await provider.interactionFinished(request, response, { consent: { grantId: await grant.save() } },
        { mergeWithLastSubmission: true });
    } catch {
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: '无法完成演练登录' }));
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const old = await openIssuer('legacy', Number(process.env.LEGACY_PORT ?? 4191));
  const modern = await openIssuer('modern', Number(process.env.MODERN_PORT ?? 4192));
  console.log(`身份方已就绪 http://127.0.0.1:${old.address().port} http://127.0.0.1:${modern.address().port}`);
}
