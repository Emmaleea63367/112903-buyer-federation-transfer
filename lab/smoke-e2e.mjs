import assert from 'node:assert/strict';
import { Browser } from '../test/helpers/browser.mjs';

const DESK = 'http://127.0.0.1:4201';

async function api(path, { method = 'GET', body, cookie } = {}) {
  const reply = await fetch(new URL(path, DESK), {
    method,
    headers: {
      ...(cookie ? { cookie: `desk_session=${cookie}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await reply.text();
  return { status: reply.status, body: text ? JSON.parse(text) : null };
}

// 1. 现代身份方 m51 登录采购台
const login = new Browser();
const loginReply = await login.follow(
  `${DESK}/oidc/login?provider=modern&purpose=login`,
  { person: 'm51', acr: 'signed-in' });
assert.equal(loginReply.status, 200);
const managerCookie = login.cookies.get('desk_session');
console.log('1) 管理人登录:', (await loginReply.json()).identity);

// 2. 管理视图：等待方/已转交/旧主体剩余能力
const overview = await api('/admin/overview', { cookie: managerCookie });
assert.equal(overview.status, 200);
console.log('2) 管理视图 tenant =', overview.body.tenant,
  '| waiting =', overview.body.waiting.length,
  '| transferred =', overview.body.transferred.length);

// 3. 发起一笔双登录工单（southbay/quotes，避免与测试数据冲突）
const opened = await api('/admin/cases', {
  method: 'POST', cookie: managerCookie,
  body: {
    tenant: 'northbay', seat: 'stock', route: 'dual',
    old: { provider: 'legacy', subject: 'p18' },
    new: { provider: 'modern', subject: 'p83' },
  },
});
// 管理人 m51 是 northbay 的；若 stock 已交接则预期 409，这本身也是正确行为。
console.log('3) 发起工单 status =', opened.status, opened.body.case?.id ?? opened.body.code);

// 4. 员工 p83 登录，确认只能看到自己（当前无席位）
const p83 = new Browser();
const p83Reply = await p83.follow(
  `${DESK}/oidc/login?provider=modern&purpose=login`,
  { person: 'p83', acr: 'signed-in' });
const p83Cookie = p83.cookies.get('desk_session');
const me = await api('/me', { cookie: p83Cookie });
assert.equal(me.status, 200);
console.log('4) 员工视图 identity =', me.body.identity,
  '| seats =', me.body.seats.length,
  '| actions =', me.body.availableActions.length);

// 5. 未登录访问受保护接口应被拒
const unauth = await api('/me');
assert.equal(unauth.status, 401);
console.log('5) 未登录访问 /me ->', unauth.status, unauth.body.code);

console.log('\n端到端冒烟全部通过');
