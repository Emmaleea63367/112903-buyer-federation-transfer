import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { FeedClient } from './feeds.mjs';
import { Registry } from './domain.mjs';
import { LabClock } from './clock.mjs';
import { buildDesk } from './server.mjs';

export async function startApp(env = process.env) {
  // 空字符串环境变量视为未设置（演练环境里可能出现 VAR= 形式）。
  const pick = (value, fallback) => (value === undefined || value === '' ? fallback : value);
  const port = Number(pick(env.PORT, 4201));
  const feedBase = pick(env.FEED_ORIGIN,
    `http://127.0.0.1:${Number(pick(env.LAB_PORT, 4190))}`);
  const providers = {
    legacy: pick(env.LEGACY_ISSUER,
      `http://127.0.0.1:${Number(pick(env.LEGACY_PORT, 4191))}`),
    modern: pick(env.MODERN_ISSUER,
      `http://127.0.0.1:${Number(pick(env.MODERN_PORT, 4192))}`),
  };
  const clientId = pick(env.CLIENT_ID, 'buyer-desk');
  const redirectUri = pick(env.REDIRECT_URI, 'http://127.0.0.1:4201/oidc/callback');
  const proofMaxAgeSeconds = Number(pick(env.PROOF_MAX_AGE_SECONDS, 300));
  const labToken = pick(env.LAB_TOKEN, randomUUID());
  const startClock = pick(env.LAB_CLOCK, '2030-04-18T12:00:00Z');

  const feeds = new FeedClient(feedBase);
  await feeds.health();
  const [tenants, reviews] = await Promise.all([
    feeds.records('tenants'), feeds.records('review'),
  ]);
  const registry = new Registry(new LabClock(startClock));
  registry.loadTenants(tenants);
  registry.loadReviews(reviews);

  const { server, desk } = await buildDesk({
    registry, feeds, port, clientId, redirectUri, proofMaxAgeSeconds, providers, labToken,
  });
  return {
    server,
    desk,
    registry,
    feeds,
    config: { port, feedBase, providers, clientId, redirectUri, proofMaxAgeSeconds, labToken },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const started = await startApp();
  console.log(`采购身份入口就绪 http://127.0.0.1:${started.server.address().port}`);
  console.log(`实验运维令牌 LAB_TOKEN=${started.config.labToken}`);
}
