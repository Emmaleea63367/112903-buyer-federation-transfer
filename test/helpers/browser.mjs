import assert from 'node:assert/strict';

// 模拟浏览器：保留身份方 Cookie、跟随重定向，并在 /demo/interaction 处提交模拟人员与核验等级。
export class Browser {
  constructor() {
    this.cookies = new Map();
  }

  #cookieHeader() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  #storeSetCookies(response) {
    for (const setCookie of response.headers.getSetCookie?.() ?? []) {
      const pair = setCookie.split(';')[0];
      const index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  async follow(url, { method = 'GET', person = null, acr = null, maxHops = 12 } = {}) {
    let next = url;
    let last;
    for (let hop = 0; hop < maxHops; hop += 1) {
      const current = new URL(next);
      const atInteraction = current.pathname.startsWith('/demo/interaction/');
      if (atInteraction && person) {
        current.searchParams.set('person', person);
        if (acr) current.searchParams.set('acr', acr);
      }
      const response = await fetch(current, {
        method: atInteraction && person ? 'POST' : method,
        redirect: 'manual',
        headers: { cookie: this.#cookieHeader() },
      });
      this.#storeSetCookies(response);
      last = response;
      const location = response.headers.get('location');
      if (!location) return response;
      next = new URL(location, current).href;
    }
    throw new Error(`重定向超过 ${maxHops} 跳`);
  }
}

// 从采购台的 /oidc/login 开始，经身份方交互后回到采购台回调。
export async function loginAtDesk(deskOrigin, { provider, person, acr, purpose, caseId, side }) {
  const browser = new Browser();
  const query = new URLSearchParams({ provider, purpose });
  if (caseId) query.set('caseId', caseId);
  if (side) query.set('side', side);
  const response = await browser.follow(
    `${deskOrigin}/oidc/login?${query}`, { person, acr });
  const body = await response.json();
  assert.ok(response.status === 200, JSON.stringify(body));
  return { response, body, browser };
}

export function sessionCookie(browser, name = 'desk_session') {
  const value = browser.cookies.get(name);
  assert.ok(value, '没有取得采购台会话 Cookie');
  return value;
}

export async function api(origin, path, { method = 'GET', body, cookie, token } = {}) {
  const url = token ? (() => {
    const u = new URL(path, origin);
    u.searchParams.set('labToken', token);
    return u;
  })() : new URL(path, origin);
  const headers = {};
  if (cookie) headers.cookie = `desk_session=${cookie}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await response.text();
  if (text) {
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
  }
  return { status: response.status, body: json };
}
