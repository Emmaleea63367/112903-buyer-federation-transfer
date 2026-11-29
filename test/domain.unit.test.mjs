import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { LabClock } from '../src/clock.mjs';
import { Registry, sameActionsSet } from '../src/domain.mjs';

const managerN = { provider: 'modern', subject: 'm51' };
const managerS = { provider: 'legacy', subject: 'm51' };
const oldP = { provider: 'legacy', subject: 'p18' };
const newP = { provider: 'modern', subject: 'p71' };

function fixtureRegistry(start = '2030-04-18T12:00:00Z') {
  const registry = new Registry(new LabClock(start));
  registry.loadTenants([
    { id: 'n-old-quote', tenant: 'northbay', seat: 'quotes', provider: 'legacy', subject: 'p18',
      client: 'buyer-desk', actions: ['read-contract-quote'], until: '2030-04-18T14:00:00Z' },
    { id: 's-old-quote', tenant: 'southbay', seat: 'quotes', provider: 'legacy', subject: 'p18',
      client: 'buyer-desk', until: '2030-04-18T18:00:00Z' },
    { id: 'n-new-quote', tenant: 'northbay', seat: 'quotes', provider: 'modern', subject: 'p71',
      client: 'buyer-desk', actions: ['read-your-quote'], until: '2030-04-18T17:00:00Z' },
    { id: 'n-old-stock', tenant: 'northbay', seat: 'stock', provider: 'legacy', subject: 'p18',
      client: 'buyer-desk', until: '2030-04-18T16:00:00Z' },
    { id: 'manager-n', kind: 'manager', tenant: 'northbay', provider: 'modern', subject: 'm51' },
    { id: 'manager-s', kind: 'manager', tenant: 'southbay', provider: 'legacy', subject: 'm51' },
  ]);
  registry.loadReviews([
    { id: 'review-8', tenant: 'northbay', seat: 'stock', old: ['legacy', 'p18'],
      new: ['modern', 'p71'], verifiedAt: '2030-04-18T11:02:00Z',
      expiresAt: '2030-04-18T11:32:00Z' },
    { id: 'review-9', tenant: 'northbay', seat: 'quotes', old: ['legacy', 'p18'],
      new: ['modern', 'p71'], verifiedAt: '2030-04-18T11:04:00Z',
      expiresAt: '2030-04-18T11:34:00Z' },
    { id: 'review-10', tenant: 'northbay', retracts: 'review-9',
      effectiveAt: '2030-04-18T11:08:00Z' },
  ]);
  return registry;
}

let registry;
beforeEach(() => { registry = fixtureRegistry(); });

const proof = (identity, caseId) => ({
  ...identity,
  acr: identity.provider === 'legacy' ? 'sms-session' : 'recent-passkey',
  authTime: '2030-04-18T12:00:30Z',
  jti: `jti-${identity.subject}-${Math.random()}`,
  nonce: 'nonce',
  caseId,
});

test('动作集合按内容判等，与顺序无关', () => {
  assert.equal(sameActionsSet(['a', 'b'], ['b', 'a']), true);
  assert.equal(sameActionsSet(['a'], ['a', 'b']), false);
  assert.equal(sameActionsSet([], []), true);
});

test('发起迁移必须有企业授权、有效旧委托且同席位无在途工单', () => {
  assert.throws(() => registry.startHandover({
    manager: newP, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  }), /管理人/);
  assert.throws(() => registry.startHandover({
    manager: managerS, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  }), /本企业/);
  const opened = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  assert.equal(opened.status, 'awaiting-proofs');
  assert.throws(() => registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'review',
    oldIdentity: oldP, newIdentity: newP,
  }), /进行中/);
  assert.throws(() => registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: { provider: 'legacy', subject: 'p99' }, newIdentity: newP,
  }), /没有委托/);
});

test('双登录需要两侧各自的近期实名证明，单方保持等待', () => {
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(item.id, oldP, proof(oldP, item.id));
  assert.equal(registry.caseView(item.id).status, 'awaiting-proofs');
  assert.throws(() => registry.attachProof(item.id,
    { provider: 'modern', subject: 'p83' }, proof({ provider: 'modern', subject: 'p83' }, item.id)),
    /不属于这份工单/);
  registry.attachProof(item.id, newP, proof(newP, item.id));
  assert.equal(registry.caseView(item.id).status, 'completed');
});

test('同席位两份不同动作的委托形成冲突，选定前不合并权限', () => {
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'quotes', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(item.id, oldP, proof(oldP, item.id));
  registry.attachProof(item.id, newP, proof(newP, item.id));
  const view = registry.caseView(item.id);
  assert.equal(view.status, 'in-conflict');
  assert.equal(view.waitingParty, 'manager');
  const access = registry.accessFor(newP);
  const quote = access.find(row => row.seat === 'quotes');
  assert.deepEqual(quote.delegations.flatMap(row => row.actions), ['read-your-quote']);

  const incoming = view.conflict.options
    .find(option => option.actions.includes('read-contract-quote')).delegationId;
  registry.resolveConflict(item.id, managerN, incoming);
  const resolved = registry.caseView(item.id);
  assert.equal(resolved.status, 'completed');
  const after = registry.accessFor(newP)
    .find(row => row.tenant === 'northbay' && row.seat === 'quotes');
  assert.deepEqual(after.delegations.map(row => row.actions), [['read-contract-quote']]);
});

test('动作相同的承接不产生冲突，交接直接完成', () => {
  // 把新主体已有的报价委托动作改成与旧委托一致。
  const existing = registry.delegations.find(row => row.id === 'n-new-quote');
  existing.actions = ['read-contract-quote'];
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'quotes', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(item.id, oldP, proof(oldP, item.id));
  registry.attachProof(item.id, newP, proof(newP, item.id));
  assert.equal(registry.caseView(item.id).status, 'completed');
  assert.equal(registry.caseView(item.id).conflictId, null);
});

test('一家企业的交接不能处置别家企业的席位', () => {
  const north = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'quotes', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(north.id, oldP, proof(oldP, north.id));
  registry.attachProof(north.id, newP, proof(newP, north.id));
  // 冲突需要管理人决策；即便不决策，南湾委托也完全不受影响。
  const southStillActive = registry.accessFor(oldP)
    .some(row => row.tenant === 'southbay' && row.seat === 'quotes');
  assert.equal(southStillActive, true);
  assert.throws(() => registry.resolveConflict(north.id, managerS,
    north.conflictId && registry.conflicts.get(north.conflictId).options[0]), /本企业/);
});

test('复核回执受有效期与撤回约束，且仍需新主体独立核实与可承接席位', () => {
  const fresh = fixtureRegistry('2030-04-18T11:10:00Z');
  const item = fresh.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'review',
    oldIdentity: oldP, newIdentity: newP,
  });
  assert.throws(() => fresh.completeWithReview(item.id, newP, 'review-8'), /独立登录核实/);
  fresh.attachReviewProof(item.id, newP, proof(newP, item.id));
  // review-9 已被 review-10 撤回。
  assert.equal(fresh.findReview({
    tenant: 'northbay', seat: 'quotes', oldIdentity: oldP, newIdentity: newP,
  }), null);
  const done = fresh.completeWithReview(item.id, newP, 'review-8');
  assert.equal(done.status, 'completed');

  // 超出复核有效期后回执不可再用。
  const expired = fixtureRegistry('2030-04-18T12:00:00Z');
  const late = expired.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'review',
    oldIdentity: oldP, newIdentity: newP,
  });
  expired.attachReviewProof(late.id, newP, proof(newP, late.id));
  assert.throws(() => expired.completeWithReview(late.id, newP, 'review-8'), /过期或已被撤回/);
});

test('撤回交接后旧委托到期则不能回归，仍有效时旧主体独立确认才重新开放', () => {
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'quotes', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(item.id, oldP, proof(oldP, item.id));
  registry.attachProof(item.id, newP, proof(newP, item.id));
  const conflictId = registry.caseView(item.id).conflictId;
  if (conflictId) {
    // 选定新承接的委托（动作 read-contract-quote），原已持有的另一份关闭。
    const incoming = registry.conflictView(conflictId).options
      .find(option => option.actions.includes('read-contract-quote')).delegationId;
    registry.resolveConflict(item.id, managerN, incoming);
  }
  registry.withdrawHandover(item.id, managerN);
  // 新主体不能代替旧主体确认。
  assert.throws(() => registry.confirmReturn(item.id, newP), /旧主体/);

  registry.clock.set('2030-04-18T15:00:00Z');
  assert.throws(() => registry.confirmReturn(item.id, oldP), /已经到期/);
  assert.equal(registry.caseView(item.id).status, 'withdrawn-awaiting-return');

  const south = registry.startHandover({
    manager: managerS, tenant: 'southbay', seat: 'quotes', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(south.id, oldP, proof(oldP, south.id));
  registry.attachProof(south.id, newP, proof(newP, south.id));
  registry.withdrawHandover(south.id, managerS);
  registry.confirmReturn(south.id, oldP);
  assert.equal(registry.caseView(south.id).status, 'returned');
  assert.ok(registry.accessFor(oldP)
    .some(row => row.tenant === 'southbay' && row.seat === 'quotes'));
  assert.ok(!registry.accessFor(newP)
    .some(row => row.tenant === 'southbay'));
});

test('访问判定按演练时钟现场计算，到期委托自动失效', () => {
  assert.ok(registry.accessFor(oldP)
    .some(row => row.tenant === 'northbay' && row.seat === 'quotes'));
  registry.clock.set('2030-04-18T14:00:00Z'); // 左闭右开，恰好到期。
  assert.ok(!registry.accessFor(oldP)
    .some(row => row.tenant === 'northbay' && row.seat === 'quotes'));
  assert.ok(registry.accessFor(oldP)
    .some(row => row.tenant === 'southbay' && row.seat === 'quotes'));
});

test('员工视图只含本人席位与本人可继续的办理动作', () => {
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  const view = registry.employeeView(newP);
  assert.deepEqual(view.identity, newP);
  assert.ok(view.seats.every(seat =>
    seat.delegations.every(row => row.subject === 'p71')));
  assert.ok(view.availableActions.some(action =>
    action.caseId === item.id && action.action === 'attach-proof'));
  const other = registry.employeeView({ provider: 'modern', subject: 'p83' });
  assert.equal(other.availableActions.length, 0);
  assert.equal(other.seats.length, 0);
});

test('分席位切换只收紧被切换席位，别家企业与其他席位不受影响', () => {
  // 切换前旧主体可同时访问 northbay/stock 与 southbay/quotes。
  assert.ok(registry.accessFor(oldP).some(row =>
    row.tenant === 'northbay' && row.seat === 'stock'));
  assert.ok(registry.accessFor(oldP).some(row =>
    row.tenant === 'southbay' && row.seat === 'quotes'));

  registry.setSeatMode('northbay', 'stock', 'modern', managerN);
  // 切到 modern 后，旧提供方会话被该席位拒绝。
  assert.ok(!registry.accessFor(oldP).some(row =>
    row.tenant === 'northbay' && row.seat === 'stock'));
  // 同一主体在别家企业的有效委托仍然可用。
  assert.ok(registry.accessFor(oldP).some(row =>
    row.tenant === 'southbay' && row.seat === 'quotes'));
  // 同企业未切换的席位也不受影响。
  assert.ok(registry.accessFor(oldP).some(row =>
    row.tenant === 'northbay' && row.seat === 'quotes'));

  // 切回 legacy 后访问恢复。
  registry.setSeatMode('northbay', 'stock', 'legacy', managerN);
  assert.ok(registry.accessFor(oldP).some(row =>
    row.tenant === 'northbay' && row.seat === 'stock'));
});

test('非本企业管理人不能修改席位模式', () => {
  assert.throws(() => registry.setSeatMode('northbay', 'stock', 'modern', managerS), /本企业/);
});

test('暂缓期间不能提交证明，身份方恢复后工单继续且不丢失已有证明', () => {
  const item = registry.startHandover({
    manager: managerN, tenant: 'northbay', seat: 'stock', route: 'dual',
    oldIdentity: oldP, newIdentity: newP,
  });
  registry.attachProof(item.id, oldP, proof(oldP, item.id));
  registry.suspend(item.id, 'idp_unavailable');
  assert.equal(registry.caseView(item.id).status, 'suspended');
  assert.throws(() => registry.attachProof(item.id, newP, proof(newP, item.id)), /暂缓/);
  registry.resume(item.id);
  const resumed = registry.caseView(item.id);
  assert.equal(resumed.status, 'awaiting-proofs');
  assert.ok(resumed.proofs.old);
  // 恢复后补齐另一侧证明，工单正常推进。
  registry.attachProof(item.id, newP, proof(newP, item.id));
  assert.equal(registry.caseView(item.id).status, 'completed');
});
