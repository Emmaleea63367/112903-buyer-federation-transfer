// 采购身份入口的领域核心：席位登记、迁移工单、冲突、撤回与访问判定。
// 所有写入都保存在进程内存中；资料服务的记录经签名验真后才允许进入这里。

export class DomainError extends Error {
  constructor(message, status = 400, code = 'domain_error') {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
  }
}

export const identityKey = (provider, subject) => `${provider}:${subject}`;
const sameIdentity = (a, b) => a.provider === b.provider && a.subject === b.subject;
const PROVIDERS = ['legacy', 'modern'];

export class Registry {
  constructor(clock) {
    this.clock = clock;
    this.delegations = [];
    this.managers = [];
    this.reviews = [];
    this.cases = new Map();
    this.conflicts = new Map();
    this.seatModes = new Map(); // `${tenant}:${seat}` -> 'legacy' | 'modern'
    this.counter = 0;
  }

  #nextId(prefix) {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  #event(type, detail = {}) {
    return { at: this.clock.nowISO(), type, detail };
  }

  // ---- 资料装载（保留运行期产生的生命周期标记） ----
  loadTenants(records) {
    const previous = new Map(this.delegations.map(item => [item.id, item]));
    this.delegations = records
      .filter(record => !record.kind)
      .map(record => {
        const prior = previous.get(record.id);
        return {
          id: record.id,
          tenant: record.tenant,
          seat: record.seat,
          provider: record.provider,
          subject: record.subject,
          client: record.client,
          actions: Array.isArray(record.actions) ? [...record.actions] : [],
          until: record.until,
          ...(prior ? {
            retiredAt: prior.retiredAt,
            retireReason: prior.retireReason,
            frozen: prior.frozen,
            withdrawnAt: prior.withdrawnAt,
            closedAt: prior.closedAt,
            originCaseId: prior.originCaseId,
          } : {}),
        };
      });
    this.managers = records
      .filter(record => record.kind === 'manager')
      .map(record => ({
        id: record.id, tenant: record.tenant, provider: record.provider, subject: record.subject,
      }));
  }

  loadReviews(records) {
    this.reviews = records.map(record => ({ ...record }));
  }

  // ---- 查询辅助 ----
  managerFor(identity) {
    return this.managers.find(item => item.provider === identity.provider
      && item.subject === identity.subject) ?? null;
  }

  requireManager(identity, tenant) {
    const manager = this.managerFor(identity);
    if (!manager) throw new DomainError('当前身份不是企业管理人', 403, 'not_manager');
    if (manager.tenant !== tenant) {
      throw new DomainError('管理人只能处置本企业的席位', 403, 'tenant_scope_denied');
    }
    return manager;
  }

  seatDelegations(tenant, seat) {
    return this.delegations.filter(item => item.tenant === tenant && item.seat === seat);
  }

  isActive(delegation, at = this.clock.now()) {
    const time = at instanceof Date ? at : new Date(at);
    return !delegation.retiredAt && !delegation.withdrawnAt && !delegation.closedAt
      && !delegation.frozen && time < new Date(delegation.until);
  }

  #openCaseForSeat(tenant, seat) {
    return [...this.cases.values()].find(item => item.tenant === tenant && item.seat === seat
      && item.status !== 'completed' && item.status !== 'returned') ?? null;
  }

  #caseById(caseId) {
    const item = this.cases.get(caseId);
    if (!item) throw new DomainError('没有这份迁移工单', 404, 'case_not_found');
    return item;
  }

  // ---- 管理人发起迁移 ----
  startHandover({ manager, tenant, seat, route, oldIdentity, newIdentity }) {
    this.requireManager(manager, tenant);
    if (!PROVIDERS.includes(oldIdentity.provider) || !PROVIDERS.includes(newIdentity.provider)) {
      throw new DomainError('身份提供方只能是 legacy 或 modern', 400, 'bad_provider');
    }
    if (sameIdentity(oldIdentity, newIdentity)) {
      throw new DomainError('新旧主体不能相同', 400, 'same_identity');
    }
    if (!['dual', 'review'].includes(route)) {
      throw new DomainError('交接路径只能是 dual 或 review', 400, 'bad_route');
    }
    const seatRows = this.seatDelegations(tenant, seat);
    if (!seatRows.length) throw new DomainError('该企业没有这个席位的登记', 404, 'seat_not_found');
    const now = this.clock.now();
    const oldRows = seatRows.filter(row => sameIdentity(row, oldIdentity));
    if (!oldRows.length) {
      throw new DomainError('旧主体在该席位没有委托，无法发起交接', 409, 'old_delegation_missing');
    }
    if (!oldRows.some(row => this.isActive(row, now))) {
      throw new DomainError('旧主体在该席位的委托已到期，当前没有可交接的席位', 409, 'old_delegation_expired');
    }
    const open = this.#openCaseForSeat(tenant, seat);
    if (open) throw new DomainError('该席位已有进行中的迁移工单', 409, 'case_already_open');

    const item = {
      id: this.#nextId('case'),
      tenant,
      seat,
      route,
      old: { ...oldIdentity },
      new: { ...newIdentity },
      status: route === 'dual' ? 'awaiting-proofs' : 'awaiting-review',
      proofs: {},
      reviewId: null,
      conflictId: null,
      incomingDelegationIds: [],
      suspendedReason: null,
      events: [this.#event('opened', { by: identityKey(manager.provider, manager.subject), route })],
      createdAt: this.clock.nowISO(),
      updatedAt: this.clock.nowISO(),
    };
    this.cases.set(item.id, item);
    return item;
  }

  // ---- 双登录路径：两侧各自近期实名会话证明 ----
  attachProof(caseId, caller, proof) {
    const item = this.#caseById(caseId);
    if (item.route !== 'dual') throw new DomainError('这份工单不走双登录交接', 409, 'route_mismatch');
    if (item.status === 'completed' || item.status === 'returned') {
      throw new DomainError('工单已经办结', 409, 'case_closed');
    }
    if (item.status === 'in-conflict') {
      throw new DomainError('席位存在待决权限冲突，等待管理人选定', 409, 'conflict_pending');
    }
    if (item.status === 'suspended') {
      throw new DomainError('身份提供方暂不可用，工单处于暂缓状态，恢复后再提交证明', 409, 'case_suspended');
    }
    const side = sameIdentity(caller, item.old) ? 'old'
      : sameIdentity(caller, item.new) ? 'new' : null;
    if (!side) throw new DomainError('该身份不属于这份工单的交接双方', 403, 'not_case_party');
    for (const field of ['provider', 'subject', 'acr', 'authTime', 'jti', 'nonce']) {
      if (!proof || typeof proof[field] !== 'string' || !proof[field]) {
        throw new DomainError('登录证明字段不完整', 400, 'bad_proof');
      }
    }
    if (!sameIdentity(proof, item[side])) {
      throw new DomainError('证明主体与工单侧不匹配', 403, 'proof_identity_mismatch');
    }
    if (proof.caseId !== item.id) {
      throw new DomainError('证明没有绑定到本工单', 400, 'proof_case_mismatch');
    }
    item.proofs[side] = {
      provider: proof.provider,
      subject: proof.subject,
      acr: proof.acr,
      authTime: proof.authTime,
      jti: proof.jti,
      nonce: proof.nonce,
      attachedAt: this.clock.nowISO(),
    };
    item.suspendedReason = null;
    item.events.push(this.#event('proof_attached', { side, acr: proof.acr }));
    if (item.proofs.old && item.proofs.new) {
      this.#executeHandover(item, 'dual-proofs');
    } else {
      item.status = 'awaiting-proofs';
      item.updatedAt = this.clock.nowISO();
    }
    return item;
  }

  // ---- 复核回执路径 ----
  attachReviewProof(caseId, caller, proof) {
    const item = this.#caseById(caseId);
    if (item.route !== 'review') {
      throw new DomainError('这份工单不走复核回执路径', 409, 'route_mismatch');
    }
    if (item.status === 'suspended') {
      throw new DomainError('身份提供方暂不可用，工单处于暂缓状态，恢复后再提交证明', 409, 'case_suspended');
    }
    if (!sameIdentity(caller, item.new)) {
      throw new DomainError('只有新主体可以提交独立登录核实', 403, 'not_new_party');
    }
    if (item.proofs.new) throw new DomainError('新主体证明已经存在', 409, 'proof_exists');
    for (const field of ['provider', 'subject', 'acr', 'authTime', 'jti', 'nonce']) {
      if (!proof || typeof proof[field] !== 'string' || !proof[field]) {
        throw new DomainError('登录证明字段不完整', 400, 'bad_proof');
      }
    }
    if (!sameIdentity(proof, item.new) || proof.caseId !== item.id) {
      throw new DomainError('证明主体或工单绑定不匹配', 400, 'proof_binding_mismatch');
    }
    item.proofs.new = { ...proof, attachedAt: this.clock.nowISO() };
    item.suspendedReason = null;
    item.events.push(this.#event('proof_attached', { side: 'new', acr: proof.acr }));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  #usableReview(record, now) {
    if (record.retracts) return false;
    if (new Date(record.expiresAt) < now) return false;
    const retraction = this.reviews.find(row => row.retracts === record.id
      && (!row.effectiveAt || new Date(row.effectiveAt) <= now));
    return !retraction;
  }

  findReview({ tenant, seat, oldIdentity, newIdentity }) {
    const now = this.clock.now();
    return this.reviews.find(row => !row.retracts && row.tenant === tenant
      && (!seat || row.seat === seat)
      && sameIdentity({ provider: row.old[0], subject: row.old[1] }, oldIdentity)
      && sameIdentity({ provider: row.new[0], subject: row.new[1] }, newIdentity)
      && this.#usableReview(row, now)) ?? null;
  }

  completeWithReview(caseId, caller, reviewId) {
    const item = this.#caseById(caseId);
    if (item.route !== 'review') throw new DomainError('这份工单不接受复核回执', 409, 'route_mismatch');
    if (!sameIdentity(caller, item.new)) {
      throw new DomainError('只有新主体可以凭复核回执接回席位', 403, 'not_new_party');
    }
    const review = this.reviews.find(row => row.id === reviewId && !row.retracts);
    if (!review) throw new DomainError('没有这条企业复核回执', 404, 'review_not_found');
    const now = this.clock.now();
    if (!this.#usableReview(review, now)) {
      throw new DomainError('复核回执已过期或已被撤回', 409, 'review_unusable');
    }
    if (review.tenant !== item.tenant || review.seat !== item.seat
      || !sameIdentity({ provider: review.old[0], subject: review.old[1] }, item.old)
      || !sameIdentity({ provider: review.new[0], subject: review.new[1] }, item.new)) {
      throw new DomainError('复核回执与工单的企业、席位或主体不一致', 409, 'review_mismatch');
    }
    // 独立核实：新主体仍需一轮新的高保障登录（证明已在调用前验真并绑定工单）。
    if (!item.proofs.new) {
      throw new DomainError('缺少新主体的独立登录核实', 409, 'new_proof_required');
    }
    const holdable = this.seatDelegations(item.tenant, item.seat)
      .filter(row => sameIdentity(row, item.old) && this.isActive(row, now));
    if (!holdable.length) {
      throw new DomainError('该席位当前没有旧主体可承接的有效委托', 409, 'seat_not_holdable');
    }
    item.reviewId = review.id;
    item.events.push(this.#event('review_accepted', { reviewId: review.id }));
    this.#executeHandover(item, 'review-receipt');
    return item;
  }

  // ---- 交接落地与冲突 ----
  #executeHandover(item, reason) {
    const now = this.clock.now();
    const oldRows = this.seatDelegations(item.tenant, item.seat)
      .filter(row => sameIdentity(row, item.old) && !row.retiredAt && !row.withdrawnAt && !row.closedAt);
    if (!oldRows.length) {
      throw new DomainError('旧委托已不存在，交接无法落地', 409, 'old_delegation_gone');
    }
    // 以旧委托为模板，给新主体生成承接委托；动作和有效期原样承接，不做合并。
    const incoming = oldRows.map(row => {
      const copy = {
        ...row,
        id: this.#nextId('delegation'),
        provider: item.new.provider,
        subject: item.new.subject,
        actions: [...row.actions],
        originCaseId: item.id,
      };
      delete copy.retiredAt;
      delete copy.retireReason;
      delete copy.frozen;
      this.delegations.push(copy);
      return copy;
    });
    item.incomingDelegationIds.push(...incoming.map(row => row.id));
    for (const row of oldRows) {
      row.retiredAt = this.clock.nowISO();
      row.retireReason = `handover:${item.id}`;
    }
    // 新主体在同企业同席位已持有有效委托：动作不同即冲突，冻结新承接的委托。
    const existing = this.seatDelegations(item.tenant, item.seat)
      .filter(row => sameIdentity(row, item.new) && this.isActive(row, now)
        && !incoming.some(added => added.id === row.id));
    const sameActions = existing.every(row => incoming.some(added =>
      sameActionsSet(added.actions, row.actions)));
    if (existing.length && !sameActions) {
      const conflict = {
        id: this.#nextId('conflict'),
        caseId: item.id,
        tenant: item.tenant,
        seat: item.seat,
        options: [...existing.map(row => row.id), ...incoming.map(row => row.id)],
        chosen: null,
        createdAt: this.clock.nowISO(),
      };
      this.conflicts.set(conflict.id, conflict);
      for (const row of incoming) row.frozen = true;
      item.conflictId = conflict.id;
      item.status = 'in-conflict';
      item.events.push(this.#event('conflict_opened', { conflictId: conflict.id, reason }));
    } else {
      item.status = 'completed';
      item.events.push(this.#event('handover_completed', {
        reason, incoming: incoming.map(row => row.id), retired: oldRows.map(row => row.id),
      }));
    }
    item.updatedAt = this.clock.nowISO();
  }

  resolveConflict(caseId, manager, delegationId) {
    const item = this.#caseById(caseId);
    this.requireManager(manager, item.tenant);
    if (item.status !== 'in-conflict' || !item.conflictId) {
      throw new DomainError('该工单没有待决冲突', 409, 'no_conflict');
    }
    const conflict = this.conflicts.get(item.conflictId);
    if (!conflict.options.includes(delegationId)) {
      throw new DomainError('选定的委托不在冲突范围内', 400, 'bad_option');
    }
    const chosen = this.delegations.find(row => row.id === delegationId);
    if (!chosen || chosen.tenant !== item.tenant || chosen.seat !== item.seat) {
      throw new DomainError('委托与冲突席位不一致', 400, 'bad_option');
    }
    conflict.chosen = delegationId;
    for (const row of this.seatDelegations(item.tenant, item.seat)
      .filter(row => sameIdentity(row, item.new) && row.id !== delegationId
        && conflict.options.includes(row.id))) {
      row.closedAt = this.clock.nowISO();
      row.frozen = false;
    }
    chosen.frozen = false;
    chosen.closedAt = undefined;
    item.status = 'completed';
    item.events.push(this.#event('conflict_resolved', { conflictId: conflict.id, chosen: delegationId }));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  // ---- 管理人撤回刚交接的委托 ----
  withdrawHandover(caseId, manager) {
    const item = this.#caseById(caseId);
    this.requireManager(manager, item.tenant);
    if (item.status !== 'completed') {
      throw new DomainError('只有已完成交接的工单可以撤回', 409, 'not_completed');
    }
    const incoming = this.delegations.filter(row => item.incomingDelegationIds.includes(row.id)
      && !row.withdrawnAt && !row.closedAt);
    if (!incoming.length) throw new DomainError('承接委托已不可撤回', 409, 'nothing_to_withdraw');
    for (const row of incoming) row.withdrawnAt = this.clock.nowISO();
    item.status = 'withdrawn-awaiting-return';
    item.events.push(this.#event('handover_withdrawn', { incoming: incoming.map(row => row.id) }));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  // 旧主体独立确认回归；旧委托仍在有效期才允许重新开放。
  confirmReturn(caseId, caller) {
    const item = this.#caseById(caseId);
    if (item.status !== 'withdrawn-awaiting-return') {
      throw new DomainError('该工单不在等待旧主体确认回归的状态', 409, 'not_withdrawn');
    }
    if (!sameIdentity(caller, item.old)) {
      throw new DomainError('只有旧主体可以确认回归', 403, 'not_old_party');
    }
    const now = this.clock.now();
    const oldRows = this.seatDelegations(item.tenant, item.seat)
      .filter(row => sameIdentity(row, item.old) && row.retireReason === `handover:${item.id}`);
    const reusable = oldRows.filter(row => now < new Date(row.until));
    if (!reusable.length) {
      throw new DomainError('旧委托已经到期，不能重新开放', 409, 'old_delegation_expired');
    }
    for (const row of reusable) {
      delete row.retiredAt;
      delete row.retireReason;
    }
    for (const row of this.delegations.filter(row => item.incomingDelegationIds.includes(row.id))) {
      row.closedAt = this.clock.nowISO();
      row.withdrawnAt = row.withdrawnAt ?? this.clock.nowISO();
      row.frozen = false;
    }
    item.status = 'returned';
    item.events.push(this.#event('return_confirmed', { restored: reusable.map(row => row.id) }));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  // ---- 席位级路由偏好（双提供方并存期间，分席位切换） ----
  setSeatMode(tenant, seat, mode, manager) {
    this.requireManager(manager, tenant);
    if (!['legacy', 'modern'].includes(mode)) {
      throw new DomainError('席位模式只能是 legacy 或 modern', 400, 'bad_mode');
    }
    if (!this.seatDelegations(tenant, seat).length) {
      throw new DomainError('该企业没有这个席位的登记', 404, 'seat_not_found');
    }
    this.seatModes.set(`${tenant}:${seat}`, mode);
    return { tenant, seat, mode };
  }

  seatMode(tenant, seat) {
    return this.seatModes.get(`${tenant}:${seat}`) ?? null;
  }

  // 分席位切换：该席位设为 modern 后，旧提供方的会话不再放行（反之亦然）。
  // 过滤只作用于被切换的单个席位，其他企业与其他席位不受影响。
  #allowedBySeatMode(row) {
    const mode = this.seatMode(row.tenant, row.seat);
    return !mode || row.provider === mode;
  }

  // ---- 访问判定：每次访问按当前登记、交接状态与席位模式现场计算 ----
  accessFor(identity, { client } = {}) {
    const now = this.clock.now();
    const rows = this.delegations
      .filter(row => sameIdentity(row, identity) && this.isActive(row, now)
        && (!client || row.client === client)
        && this.#allowedBySeatMode(row));
    const seats = new Map();
    for (const row of rows) {
      const key = `${row.tenant}:${row.seat}`;
      if (!seats.has(key)) {
        seats.set(key, { tenant: row.tenant, seat: row.seat, delegations: [] });
      }
      seats.get(key).delegations.push({
        delegationId: row.id,
        provider: row.provider,
        subject: row.subject,
        client: row.client,
        actions: [...row.actions],
        until: row.until,
      });
    }
    return [...seats.values()];
  }

  // ---- 挂起（身份方暂不可用） ----
  suspend(caseId, reason) {
    const item = this.#caseById(caseId);
    item.status = 'suspended';
    item.suspendedReason = reason;
    item.events.push(this.#event('suspended', { reason }));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  resume(caseId) {
    const item = this.#caseById(caseId);
    if (item.status !== 'suspended') return item;
    item.status = item.route === 'dual' ? 'awaiting-proofs' : 'awaiting-review';
    item.suspendedReason = null;
    item.events.push(this.#event('resumed'));
    item.updatedAt = this.clock.nowISO();
    return item;
  }

  // ---- 管理人视图 ----
  adminOverview(manager) {
    const tenantManager = this.managerFor(manager);
    if (!tenantManager) throw new DomainError('当前身份不是企业管理人', 403, 'not_manager');
    const tenant = tenantManager.tenant;
    const now = this.clock.now();
    const tenantCases = [...this.cases.values()].filter(item => item.tenant === tenant);
    const waiting = tenantCases
      .filter(item => !['completed', 'returned'].includes(item.status))
      .map(item => this.#caseView(item));
    const transferred = tenantCases
      .filter(item => ['completed', 'returned', 'withdrawn-awaiting-return'].includes(item.status))
      .map(item => this.#caseView(item));
    const oldSubjects = [...new Set(tenantCases.map(item => identityKey(item.old.provider, item.old.subject)))];
    const oldSubjectAccess = oldSubjects.map(key => {
      const [provider, ...rest] = key.split(':');
      const subject = rest.join(':');
      const rows = this.delegations.filter(row => row.provider === provider && row.subject === subject
        && !row.closedAt && !row.withdrawnAt);
      return {
        identity: { provider, subject },
        usable: rows.map(row => {
          const active = this.isActive(row, now);
          if (row.tenant !== tenant) {
            return { tenant: row.tenant, seat: row.seat, external: true, active };
          }
          return {
            tenant: row.tenant, seat: row.seat, delegationId: row.id,
            actions: [...row.actions], until: row.until, active,
          };
        }),
      };
    });
    return {
      tenant,
      seatModes: [...this.seatModes.entries()]
        .filter(([key]) => key.startsWith(`${tenant}:`))
        .map(([key, mode]) => {
          const [, seat] = key.split(/:(.*)/);
          return { seat, mode };
        }),
      waiting,
      transferred,
      oldSubjectAccess,
    };
  }

  // ---- 员工视图：只含本人席位与本人可继续的动作 ----
  employeeView(identity) {
    const now = this.clock.now();
    const seats = this.accessFor(identity);
    const myCases = [...this.cases.values()].filter(item =>
      sameIdentity(item.old, identity) || sameIdentity(item.new, identity));
    const actions = [];
    for (const item of myCases) {
      const base = { caseId: item.id, tenant: item.tenant, seat: item.seat, route: item.route, status: item.status };
      if (item.route === 'dual' && ['awaiting-proofs', 'awaiting-manager', 'suspended'].includes(item.status)) {
        const missing = ['old', 'new'].filter(side => !item.proofs[side]);
        if (missing.some(side => sameIdentity(item[side], identity))) {
          actions.push({ ...base, action: 'attach-proof', missing });
        }
      }
      if (item.route === 'review' && ['awaiting-review', 'awaiting-manager', 'suspended'].includes(item.status)
        && sameIdentity(item.new, identity)) {
        actions.push({ ...base, action: 'complete-with-review' });
      }
      if (item.status === 'withdrawn-awaiting-return' && sameIdentity(item.old, identity)) {
        const rows = this.seatDelegations(item.tenant, item.seat)
          .filter(row => sameIdentity(row, item.old) && row.retireReason === `handover:${item.id}`);
        const canReturn = rows.some(row => now < new Date(row.until));
        actions.push({ ...base, action: 'confirm-return', available: canReturn,
          reason: canReturn ? null : 'old_delegation_expired' });
      }
      if (item.status === 'in-conflict') {
        actions.push({ ...base, action: 'awaiting-manager-conflict', available: false });
      }
    }
    return {
      identity: { provider: identity.provider, subject: identity.subject },
      seats,
      availableActions: actions,
    };
  }

  #caseView(item) {
    const waitingParty = {
      'awaiting-manager': 'employee',
      'awaiting-proofs': 'employee',
      'awaiting-review': 'employee',
      'in-conflict': 'manager',
      suspended: 'identity-provider',
      'withdrawn-awaiting-return': 'old-subject',
      completed: null,
      returned: null,
    }[item.status];
    return {
      id: item.id,
      tenant: item.tenant,
      seat: item.seat,
      route: item.route,
      status: item.status,
      waitingParty,
      suspendedReason: item.suspendedReason,
      old: { ...item.old },
      new: { ...item.new },
      proofs: Object.fromEntries(Object.entries(item.proofs).map(([side, proof]) =>
        [side, { acr: proof.acr, authTime: proof.authTime, attachedAt: proof.attachedAt }])),
      reviewId: item.reviewId,
      conflictId: item.conflictId,
      conflict: item.conflictId ? this.conflictView(item.conflictId) : null,
      incomingDelegationIds: [...item.incomingDelegationIds],
      updatedAt: item.updatedAt,
      events: item.events.map(event => ({ ...event })),
    };
  }

  conflictView(conflictId) {
    const conflict = this.conflicts.get(conflictId);
    if (!conflict) return null;
    return {
      id: conflict.id,
      caseId: conflict.caseId,
      tenant: conflict.tenant,
      seat: conflict.seat,
      chosen: conflict.chosen,
      options: conflict.options.map(id => {
        const row = this.delegations.find(item => item.id === id);
        return {
          delegationId: id,
          provider: row.provider,
          subject: row.subject,
          actions: [...row.actions],
          until: row.until,
          frozen: Boolean(row.frozen),
        };
      }),
    };
  }

  caseView(caseId) {
    return this.#caseView(this.#caseById(caseId));
  }
}

export function sameActionsSet(a, b) {
  if (a.length !== b.length) return false;
  const left = new Set(a);
  return b.every(action => left.has(action));
}
