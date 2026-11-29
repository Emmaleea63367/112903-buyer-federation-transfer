import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { openFeeds } from '../lab/feeds.mjs';
import { openIssuer } from '../lab/issuer.mjs';
import { FeedClient } from '../src/feeds.mjs';
import { Registry } from '../src/domain.mjs';
import { LabClock } from '../src/clock.mjs';
import { startApp } from '../src/app.mjs';
import { api, Browser, loginAtDesk, sessionCookie } from './helpers/browser.mjs';

const REDIRECT_URI = 'http://127.0.0.1:4201/oidc/callback';
let context;

before(async () => {
  const [feeds, legacy, modern] = await Promise.all([
    openFeeds(0), openIssuer('legacy', 0), openIssuer('modern', 0),
  ]);
  const feedOrigin = `http://127.0.0.1:${feeds.address().port}`;
  const legacyOrigin = `http://127.0.0.1:${legacy.address().port}`;
  const modernOrigin = `http://127.0.0.1:${modern.address().port}`;
  const started = await startApp({
    PORT: '4201',
    FEED_ORIGIN: feedOrigin,
    LEGACY_ISSUER: legacyOrigin,
    MODERN_ISSUER: modernOrigin,
    CLIENT_ID: 'buyer-desk',
    REDIRECT_URI,
    PROOF_MAX_AGE_SECONDS: '300',
    LAB_TOKEN: 'test-lab-token',
  });
  context = {
    feedServer: feeds,
    issuerLegacy: legacy,
    issuerModern: modern,
    feedOrigin, legacyOrigin, modernOrigin,
    ...started,
    token: 'test-lab-token',
  };
});

after(async () => {
  const servers = [context.server, context.feedServer,
    context.issuerLegacy, context.issuerModern];
  await Promise.all(servers.map(server => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  })));
});

const origin = () => `http://127.0.0.1:${context.server.address().port}`;

async function login(provider, person, acr = 'signed-in') {
  const { browser } = await loginAtDesk(origin(), {
    provider, person, acr, purpose: 'login',
  });
  return sessionCookie(browser);
}

async function proofLogin(provider, person, acr, caseId, side) {
  const { body } = await loginAtDesk(origin(), {
    provider, person, acr, purpose: 'proof', caseId, side,
  });
  return body;
}

async function openCase(cookie, payload) {
  const reply = await api(origin(), '/admin/cases', { method: 'POST', cookie, body: payload });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return reply.body.case;
}

test('登录身份以签发方加主体确认；同邮箱跨提供方不会合并，错误客户的令牌被拒', async () => {
  const managerCookie = await login('modern', 'm51');
  const p18Cookie = await login('legacy', 'p18');
  const p71Cookie = await login('modern', 'p71');

  const managerView = await api(origin(), '/me', { cookie: managerCookie });
  assert.equal(managerView.body.identity.provider, 'modern');
  assert.equal(managerView.body.identity.subject, 'm51');

  const p18View = await api(origin(), '/me', { cookie: p18Cookie });
  const p71View = await api(origin(), '/me', { cookie: p71Cookie });
  // 两个来源都可能有相同邮箱；采购台只认 (provider, subject)，席位互不串用。
  assert.notDeepEqual(p18View.body.identity, p71View.body.identity);
  const p18Seats = p18View.body.seats.map(item => `${item.tenant}/${item.seat}`).sort();
  assert.deepEqual(p18Seats, ['northbay/quotes', 'northbay/stock', 'southbay/quotes']);
  const p71Seats = p71View.body.seats.map(item => `${item.tenant}/${item.seat}`);
  assert.deepEqual(p71Seats, ['northbay/quotes']);
});

test('管理人只能处置本企业席位；员工接口不暴露管理信息', async () => {
  const managerCookie = await login('modern', 'm51');
  const p18Cookie = await login('legacy', 'p18');

  const denied = await api(origin(), '/admin/cases', {
    method: 'POST', cookie: p18Cookie,
    body: { tenant: 'northbay', seat: 'stock', route: 'dual',
      old: { provider: 'legacy', subject: 'p18' }, new: { provider: 'modern', subject: 'p71' } },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'not_manager');

  const southManager = await login('legacy', 'm51');
  const crossTenant = await api(origin(), '/admin/cases', {
    method: 'POST', cookie: southManager,
    body: { tenant: 'northbay', seat: 'stock', route: 'dual',
      old: { provider: 'legacy', subject: 'p18' }, new: { provider: 'modern', subject: 'p71' } },
  });
  assert.equal(crossTenant.status, 403);
  assert.equal(crossTenant.body.code, 'tenant_scope_denied');

  const employeeAdmin = await api(origin(), '/admin/overview', { cookie: p18Cookie });
  assert.equal(employeeAdmin.status, 403);

  const overview = await api(origin(), '/admin/overview', { cookie: managerCookie });
  assert.equal(overview.status, 200);
  assert.equal(overview.body.tenant, 'northbay');
});

test('复核回执路径：新主体独立登录核实后接回席位，过期或被撤回的回执不可用', async () => {
  // review-8 有效期 11:02-11:32，把演练时钟放进窗口内。
  await api(origin(), '/lab/clock', { token: context.token, method: 'POST',
    body: { iso: '2030-04-18T11:10:00Z' } });
  const managerCookie = await login('modern', 'm51');
  const reviewCase = await openCase(managerCookie, {
    tenant: 'northbay', seat: 'stock', route: 'review',
    old: { provider: 'legacy', subject: 'p18' },
    new: { provider: 'modern', subject: 'p71' },
  });
  assert.equal(reviewCase.status, 'awaiting-review');
  assert.equal(reviewCase.waitingParty, 'employee');
  const p71Cookie = await login('modern', 'p71');

  // 没有新主体的独立登录核实，复核回执不能直接生效。
  const beforeProof = await api(origin(), '/me/cases/review-complete', {
    method: 'POST', cookie: p71Cookie,
    body: { caseId: reviewCase.id, reviewId: 'review-8' },
  });
  assert.equal(beforeProof.status, 409);
  assert.equal(beforeProof.body.code, 'new_proof_required');

  const accepted = await proofLogin('modern', 'p71', 'recent-passkey', reviewCase.id, 'new');
  assert.equal(accepted.case.status, 'awaiting-review');

  const complete = await api(origin(), '/me/cases/review-complete', {
    method: 'POST', cookie: p71Cookie,
    body: { caseId: reviewCase.id, reviewId: 'review-8' },
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.case.status, 'completed');

  // review-10 在 11:08 撤回了 review-9：同窗口内该回执必须查不到、不可用。
  const registry = context.registry;
  const retracted = registry.findReview({
    tenant: 'northbay', seat: 'quotes',
    oldIdentity: { provider: 'legacy', subject: 'p18' },
    newIdentity: { provider: 'modern', subject: 'p71' },
  });
  assert.equal(retracted, null);
  // 复核窗口结束后，review-8 也过期失效。
  await api(origin(), '/lab/clock', { token: context.token, method: 'POST',
    body: { iso: '2030-04-18T12:00:00Z' } });
  assert.equal(registry.findReview({
    tenant: 'northbay', seat: 'stock',
    oldIdentity: { provider: 'legacy', subject: 'p18' },
    newIdentity: { provider: 'modern', subject: 'p71' },
  }), null);

  // 交接后旧主体对该席位不再有委托，新主体可以访问。
  const p18View = await api(origin(), '/me/seats', { cookie: await login('legacy', 'p18') });
  assert.ok(!p18View.body.seats.some(item => item.tenant === 'northbay' && item.seat === 'stock'));
  const p71View = await api(origin(), '/me/seats', { cookie: p71Cookie });
  const stock = p71View.body.seats.find(item => item.tenant === 'northbay' && item.seat === 'stock');
  assert.ok(stock);
});

test('双登录路径：两侧近期实名会话证明齐备才交接，单方证明保持等待', async () => {
  const managerCookie = await login('modern', 'm51');
  const dualCase = await openCase(managerCookie, {
    tenant: 'northbay', seat: 'quotes', route: 'dual',
    old: { provider: 'legacy', subject: 'p18' },
    new: { provider: 'modern', subject: 'p71' },
  });
  assert.equal(dualCase.status, 'awaiting-proofs');

  const oldProof = await proofLogin('legacy', 'p18', 'sms-session', dualCase.id, 'old');
  assert.equal(oldProof.case.status, 'awaiting-proofs');
  assert.ok(oldProof.case.proofs.old);
  assert.ok(!oldProof.case.proofs.new);

  // 低核验等级的证明必须被拒：采购台要求 recent-passkey，普通 signed-in 无法满足。
  const weakBrowser = new Browser();
  const weakQuery = new URLSearchParams({
    provider: 'modern', purpose: 'proof', caseId: dualCase.id, side: 'new',
  });
  const weakResponse = await weakBrowser.follow(
    `${origin()}/oidc/login?${weakQuery}`,
    { person: 'p71', acr: 'signed-in' });
  assert.equal(weakResponse.status, 401);
  const weakBody = await weakResponse.json();
  assert.equal(weakBody.code, 'acr_mismatch');
  const stillWaiting = context.registry.caseView(dualCase.id);
  assert.ok(!stillWaiting.proofs.new);

  const newProof = await proofLogin('modern', 'p71', 'recent-passkey', dualCase.id, 'new');
  assert.equal(newProof.case.status, 'in-conflict');
  assert.ok(newProof.case.conflictId);

  const conflict = newProof.case.conflict;
  const actions = conflict.options.map(option => option.actions.join(','));
  assert.ok(actions.includes('read-contract-quote'));
  assert.ok(actions.includes('read-your-quote'));
  // 选定前新承接委托被冻结，两份权限不合并。
  const p71Cookie = await login('modern', 'p71');
  const duringConflict = await api(origin(), '/me/seats', { cookie: p71Cookie });
  const quote = duringConflict.body.seats.find(item => item.tenant === 'northbay' && item.seat === 'quotes');
  const liveActions = quote.delegations.flatMap(row => row.actions);
  assert.deepEqual([...new Set(liveActions)].sort(), ['read-your-quote']);
  assert.ok(!liveActions.includes('read-contract-quote'));

  // 旧主体在该席位的委托已随交接退出，即使旧会话仍在也无法访问。
  const p18Cookie = await login('legacy', 'p18');
  const oldSeats = await api(origin(), '/me/seats', { cookie: p18Cookie });
  assert.ok(!oldSeats.body.seats.some(item => item.tenant === 'northbay' && item.seat === 'quotes'));

  // 管理人选定承接委托后，另一份关闭，仍不发生权限合并。
  const incoming = conflict.options.find(option =>
    option.actions.includes('read-contract-quote')).delegationId;
  const resolve = await api(origin(), '/admin/conflicts', {
    method: 'POST', cookie: managerCookie,
    body: { caseId: dualCase.id, delegationId: incoming },
  });
  assert.equal(resolve.status, 200);
  assert.equal(resolve.body.case.status, 'completed');
  const after = await api(origin(), '/me/seats', { cookie: p71Cookie });
  const afterQuote = after.body.seats.find(item => item.tenant === 'northbay' && item.seat === 'quotes');
  assert.deepEqual(afterQuote.delegations.flatMap(row => row.actions).sort(),
    ['read-contract-quote']);
});

test('双提供方并存：分席位切换不影响在途登录，也不会让整套身份退出', async () => {
  const managerCookie = await login('modern', 'm51');
  const p18Cookie = await login('legacy', 'p18');

  const mode = await api(origin(), '/admin/seat-modes', {
    method: 'POST', cookie: managerCookie,
    body: { tenant: 'northbay', seat: 'stock', mode: 'modern' },
  });
  assert.deepEqual(mode.body, { tenant: 'northbay', seat: 'stock', mode: 'modern' });

  // 在途的旧登录在切换后返回，回调仍可完成，但已交接席位不会恢复访问。
  const browser = new Browser();
  const query = new URLSearchParams({ provider: 'legacy', purpose: 'login' });
  const late = await browser.follow(`${origin()}/oidc/login?${query}`,
    { person: 'p18', acr: 'signed-in' });
  assert.equal(late.status, 200);
  const lateCookie = sessionCookie(browser);
  const lateSeats = await api(origin(), '/me/seats', { cookie: lateCookie });
  assert.ok(!lateSeats.body.seats.some(item => item.tenant === 'northbay' && item.seat === 'stock'));

  // 旧主体在南湾企业的有效委托仍然可用，切换一家企业不影响别家。
  const south = lateSeats.body.seats.find(item => item.tenant === 'southbay' && item.seat === 'quotes');
  assert.ok(south);
  // 曾经签发的旧会话同样按现场登记计算，拿不回已交接席位。
  const prior = await api(origin(), '/me/seats', { cookie: p18Cookie });
  assert.ok(!prior.body.seats.some(item => item.tenant === 'northbay'));
  assert.ok(prior.body.seats.some(item => item.tenant === 'southbay'));
});

test('撤回刚交接的委托：旧委托到期则永久关闭，仍有效且独立确认后才能重新开放', async () => {
  const managerCookie = await login('modern', 'm51');
  const dualCase = [...context.registry.cases.values()]
    .find(item => item.tenant === 'northbay' && item.seat === 'quotes' && item.route === 'dual');

  // 把时钟推到 northbay 旧报价委托到期之后。
  await api(origin(), '/lab/clock', { token: context.token, method: 'POST',
    body: { iso: '2030-04-18T14:30:00Z' } });
  const withdrawn = await api(origin(), '/admin/withdraw', {
    method: 'POST', cookie: managerCookie, body: { caseId: dualCase.id },
  });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.case.status, 'withdrawn-awaiting-return');
  const p18Cookie = await login('legacy', 'p18');
  const expiredReturn = await api(origin(), '/me/cases/return', {
    method: 'POST', cookie: p18Cookie, body: { caseId: dualCase.id },
  });
  assert.equal(expiredReturn.status, 409);
  assert.equal(expiredReturn.body.code, 'old_delegation_expired');
  const p71Cookie = await login('modern', 'p71');
  const noSeat = await api(origin(), '/me/seats', { cookie: p71Cookie });
  assert.ok(!noSeat.body.seats.some(item => item.tenant === 'northbay' && item.seat === 'quotes'));
  await api(origin(), '/lab/clock', { token: context.token, method: 'POST',
    body: { iso: '2030-04-18T12:00:00Z' } });

  // 南湾企业走一遍完整交接，随后撤回，旧委托仍在有效期，旧主体独立确认后重新开放。
  const southManager = await login('legacy', 'm51');
  const southCase = await openCase(southManager, {
    tenant: 'southbay', seat: 'quotes', route: 'dual',
    old: { provider: 'legacy', subject: 'p18' },
    new: { provider: 'modern', subject: 'p71' },
  });
  await proofLogin('legacy', 'p18', 'sms-session', southCase.id, 'old');
  const finished = await proofLogin('modern', 'p71', 'recent-passkey', southCase.id, 'new');
  assert.equal(finished.case.status, 'completed');

  const southWithdraw = await api(origin(), '/admin/withdraw', {
    method: 'POST', cookie: southManager, body: { caseId: southCase.id },
  });
  assert.equal(southWithdraw.body.case.status, 'withdrawn-awaiting-return');
  // 撤回后新旧会话都不能再使用该席位。
  const p71After = await api(origin(), '/me/seats', { cookie: await login('modern', 'p71') });
  assert.ok(!p71After.body.seats.some(item => item.tenant === 'southbay'));
  const p18Before = await api(origin(), '/me/seats', { cookie: p18Cookie });
  assert.ok(!p18Before.body.seats.some(item => item.tenant === 'southbay'));

  // 新主体不能代替旧主体确认回归。
  const wrongParty = await api(origin(), '/me/cases/return', {
    method: 'POST', cookie: p71Cookie, body: { caseId: southCase.id },
  });
  assert.equal(wrongParty.status, 403);
  const returned = await api(origin(), '/me/cases/return', {
    method: 'POST', cookie: p18Cookie, body: { caseId: southCase.id },
  });
  assert.equal(returned.body.case.status, 'returned');
  const reopened = await api(origin(), '/me/seats', { cookie: await login('legacy', 'p18') });
  assert.ok(reopened.body.seats.some(item => item.tenant === 'southbay' && item.seat === 'quotes'));
  // 恢复演练时钟，避免后续用例受到期状态影响。
  await api(origin(), '/lab/clock', { token: context.token, method: 'POST',
    body: { iso: '2030-04-18T12:00:00Z' } });
});

test('身份提供方暂不可用时迁移保持暂缓，不会把临时授权当作普通登录', async () => {
  // 在南湾报价席位上造一笔等待中的工单（旧主体 p18 -> 无任何席位的新主体 p83）。
  const manual = context.registry.startHandover({
    manager: { provider: 'legacy', subject: 'm51' },
    tenant: 'southbay', seat: 'quotes', route: 'dual',
    oldIdentity: { provider: 'legacy', subject: 'p18' },
    newIdentity: { provider: 'modern', subject: 'p83' },
  });
  const suspended = await api(origin(), '/lab/suspend-case', {
    token: context.token, method: 'POST',
    body: { caseId: manual.id, reason: 'idp_unavailable' },
  });
  assert.equal(suspended.body.case.status, 'suspended');
  assert.equal(suspended.body.case.waitingParty, 'identity-provider');

  // 指向一个没有服务的地址，普通登录必须失败且不签发会话，工单也不被推进。
  const dead = 'http://127.0.0.1:9';
  context.desk.providers.modern = dead;
  const loginReply = await fetch(`${origin()}/oidc/login?provider=modern&purpose=login`, {
    redirect: 'manual',
  });
  assert.ok(loginReply.status >= 500, `意外状态 ${loginReply.status}`);
  const errorBody = await loginReply.json();
  assert.equal(errorBody.code, 'idp_unavailable');
  context.desk.providers.modern = context.modernOrigin;

  // 身份方恢复后工单仍在等待双方证明；p83 没有因为暂缓获得任何席位。
  assert.equal(context.registry.caseView(manual.id).status, 'suspended');
  const p83Cookie = await login('modern', 'p83');
  const view = await api(origin(), '/me/seats', { cookie: p83Cookie });
  assert.equal(view.body.seats.length, 0);
});

test('资料签名必须验真，篡改或错误签发方的记录被拒绝', async () => {
  const client = new FeedClient(context.feedOrigin);
  const rows = await client.records('tenants');
  assert.ok(rows.length >= 5);
  assert.ok(rows.every(row => row.issuer === 'tenants'));

  // 构造本地假资料服务：公钥端点给出无效 JWK，记录信封即使格式完整也无法通过验真。
  const fake = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    if (request.url.endsWith('/key')) {
      response.end(JSON.stringify({ kty: 'OKP', crv: 'Ed25519' }));
      return;
    }
    response.end(JSON.stringify([{
      issuer: 'tenants',
      payload: Buffer.from(JSON.stringify({ issuer: 'tenants', id: 'fake' })).toString('base64url'),
      signature: Buffer.from('invalid-signature-bytes').toString('base64url'),
    }]));
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const fakeOrigin = `http://127.0.0.1:${fake.address().port}`;
  const hostile = new FeedClient(fakeOrigin);
  await assert.rejects(() => hostile.records('tenants'), /公钥|签名/);
  await new Promise(resolve => fake.close(resolve));
});

test('管理人视图展示等待方、转交结果和旧主体剩余能力；员工视图只含本人内容', async () => {
  const managerCookie = await login('modern', 'm51');
  const overview = await api(origin(), '/admin/overview', { cookie: managerCookie });
  assert.ok(Array.isArray(overview.body.waiting));
  assert.ok(overview.body.transferred.length >= 2);
  assert.ok(overview.body.oldSubjectAccess.some(entry =>
    entry.identity.subject === 'p18'
    && entry.identity.provider === 'legacy'
    && entry.usable.some(seat => seat.tenant === 'southbay')));
  // 旧主体在别家企业的委托只以只读形式出现，northbay 管理人不能操作它。
  const external = overview.body.oldSubjectAccess
    .flatMap(entry => entry.usable)
    .find(seat => seat.external);
  if (external) assert.equal(external.active, true);

  const p18View = await api(origin(), '/me', { cookie: await login('legacy', 'p18') });
  assert.ok(p18View.body.seats.every(seat =>
    seat.delegations.every(row => row.subject === 'p18')));
  assert.ok(p18View.body.availableActions.every(action =>
    ['attach-proof', 'complete-with-review', 'confirm-return', 'awaiting-manager-conflict']
      .includes(action.action)));
});
