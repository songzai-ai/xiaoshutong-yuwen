/* ==========================================================================
 * 离线持久化操作队列（Outbox）与冲突中心（IndexedDB + localStorage 降级）
 * 按「账号 + 房间」严格隔离：
 *   - 离线修改完整落盘（opId, roomId, accountId, deviceId, itemKey, action, value, baseRevision, clientTs）
 *   - 未发送的连续 set 可合并为最后一个值（保留最早 baseRevision），计数事件 increment / nb_attempt 绝不合并
 *   - 回执成功后自动衔接同一 itemKey 后续未发操作的 baseRevision
 *   - 冲突留存本机与云端两份内容，绝不擅自覆盖，待用户明确决策
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});
  const IDB_NAME = 'YWWorkbenchOpQueueV2';
  const STORE_OUTBOX = 'outbox';
  const STORE_CONFLICTS = 'conflicts';
  const LS_OUTBOX_PREFIX = 'yw_v2_outbox_';
  const LS_CONFLICT_PREFIX = 'yw_v2_conflicts_';

  function genUUID() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10) + '_' + Math.random().toString(36).slice(2, 6);
  }

  function getDeviceId() {
    const k = 'yw_v2_device_id';
    try {
      let id = global.localStorage.getItem(k);
      if (!id) {
        const ua = (navigator && navigator.userAgent) || '';
        const prefix = /iPad/i.test(ua) ? 'ipad' : /Mobile|Android|iPhone/i.test(ua) ? 'phone' : 'pc';
        id = `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        global.localStorage.setItem(k, id);
      }
      return id;
    } catch (_) {
      return 'dev_' + Math.random().toString(36).slice(2, 9);
    }
  }

  function scopeId(accountId, roomId) {
    return `${accountId || 'anon'}::${roomId || 'local'}`;
  }

  // ---------------- IndexedDB 轻量存储 ----------------
  let _idbPromise = null;
  function getIDB() {
    if (_idbPromise) return _idbPromise;
    _idbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) return reject(new Error('NO_IDB'));
      try {
        const req = global.indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_OUTBOX)) db.createObjectStore(STORE_OUTBOX);
          if (!db.objectStoreNames.contains(STORE_CONFLICTS)) db.createObjectStore(STORE_CONFLICTS);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (e) {
        reject(e);
      }
    });
    return _idbPromise;
  }

  async function idbPut(storeName, key, val) {
    try {
      const db = await getIDB();
      await new Promise((res, rej) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(val, key);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (_) {}
  }

  async function idbGet(storeName, key) {
    try {
      const db = await getIDB();
      return await new Promise((res, rej) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  const _outboxCache = new Map(); // scope -> Array<Op>
  const _conflictCache = new Map(); // scope -> Array<Conflict>
  const _listeners = new Set();

  function emit() {
    _listeners.forEach((fn) => {
      try { fn(); } catch (e) { console.error(e); }
    });
  }

  function loadOutboxSync(scope) {
    if (_outboxCache.has(scope)) return _outboxCache.get(scope);
    let arr = [];
    try {
      const raw = global.localStorage.getItem(LS_OUTBOX_PREFIX + scope);
      if (raw) arr = JSON.parse(raw);
    } catch (_) {}
    if (!Array.isArray(arr)) arr = [];
    _outboxCache.set(scope, arr);
    return arr;
  }

  function persistOutbox(scope, arr) {
    _outboxCache.set(scope, arr);
    try {
      global.localStorage.setItem(LS_OUTBOX_PREFIX + scope, JSON.stringify(arr));
    } catch (_) {}
    idbPut(STORE_OUTBOX, scope, arr);
    emit();
  }

  function loadConflictsSync(scope) {
    if (_conflictCache.has(scope)) return _conflictCache.get(scope);
    let arr = [];
    try {
      const raw = global.localStorage.getItem(LS_CONFLICT_PREFIX + scope);
      if (raw) arr = JSON.parse(raw);
    } catch (_) {}
    if (!Array.isArray(arr)) arr = [];
    _conflictCache.set(scope, arr);
    return arr;
  }

  function persistConflicts(scope, arr) {
    _conflictCache.set(scope, arr);
    try {
      global.localStorage.setItem(LS_CONFLICT_PREFIX + scope, JSON.stringify(arr));
    } catch (_) {}
    idbPut(STORE_CONFLICTS, scope, arr);
    emit();
  }

  async function hydrateScope(accountId, roomId) {
    const scope = scopeId(accountId, roomId);
    const [ob, cf] = await Promise.all([idbGet(STORE_OUTBOX, scope), idbGet(STORE_CONFLICTS, scope)]);
    if (Array.isArray(ob) && ob.length > loadOutboxSync(scope).length) {
      persistOutbox(scope, ob);
    }
    if (Array.isArray(cf) && cf.length > loadConflictsSync(scope).length) {
      persistConflicts(scope, cf);
    }
  }

  // 入队一条细粒度操作（未发出的连续 set 可合并为最新值；计数事件 increment/nb_attempt 绝不合并）
  function enqueue(accountId, roomId, { itemKey, action, value, baseRevision, clientTs, force = false, label = '' }) {
    const scope = scopeId(accountId, roomId);
    const arr = loadOutboxSync(scope).slice();
    const nowTs = clientTs || Date.now();
    const deviceId = getDeviceId();

    const coalescible = action === 'set' && !force;
    if (coalescible) {
      // 只合并尚未发送（inFlight !== true）的队列尾部同 itemKey set 操作，保留原 baseRevision
      for (let i = arr.length - 1; i >= 0; i--) {
        const prev = arr[i];
        if (prev.itemKey === itemKey && prev.action === 'set' && !prev.inFlight && !prev.force) {
          prev.value = value;
          prev.clientTs = nowTs;
          prev.opId = genUUID(); // 尚未发出，更新值时刷新 opId；已发出重试则严格复用原 opId
          if (label) prev.label = label;
          persistOutbox(scope, arr);
          return prev;
        }
        if (prev.itemKey === itemKey) break; // 若遇到 inFlight 或非 set 操作则停止合并
      }
    }

    const op = {
      opId: genUUID(),
      roomId: roomId || 'local',
      accountId: accountId || 'anon',
      deviceId,
      itemKey,
      action,
      value,
      baseRevision: Number(baseRevision || 0),
      clientTs: nowTs,
      force: !!force,
      label: label || itemKey,
      retries: 0,
      inFlight: false
    };
    arr.push(op);
    persistOutbox(scope, arr);
    return op;
  }

  function peek(accountId, roomId) {
    const arr = loadOutboxSync(scopeId(accountId, roomId));
    return arr.length ? arr[0] : null;
  }

  function listOutbox(accountId, roomId) {
    return loadOutboxSync(scopeId(accountId, roomId)).slice();
  }

  function markInFlight(accountId, roomId, opId, flag) {
    const scope = scopeId(accountId, roomId);
    const arr = loadOutboxSync(scope).slice();
    const op = arr.find((x) => x.opId === opId);
    if (op) {
      op.inFlight = !!flag;
      persistOutbox(scope, arr);
    }
  }

  function incrementRetry(accountId, roomId, opId) {
    const scope = scopeId(accountId, roomId);
    const arr = loadOutboxSync(scope).slice();
    const op = arr.find((x) => x.opId === opId);
    if (op) {
      op.retries = (op.retries || 0) + 1;
      op.inFlight = false;
      persistOutbox(scope, arr);
    }
  }

  // 确认移除已提交的 op，并把同一 itemKey 后续排队的 op 的 baseRevision 自动衔接到新版本！
  function ackOp(accountId, roomId, opId, confirmedItemRevision) {
    const scope = scopeId(accountId, roomId);
    const prev = loadOutboxSync(scope);
    const target = prev.find((x) => x.opId === opId);
    const next = prev.filter((x) => x.opId !== opId);
    if (target && confirmedItemRevision !== undefined && confirmedItemRevision !== null) {
      next.forEach((op) => {
        if (op.itemKey === target.itemKey && !op.inFlight && op.baseRevision < confirmedItemRevision) {
          op.baseRevision = confirmedItemRevision;
        }
      });
    }
    persistOutbox(scope, next);
  }

  function removeOp(accountId, roomId, opId) {
    const scope = scopeId(accountId, roomId);
    const next = loadOutboxSync(scope).filter((x) => x.opId !== opId);
    persistOutbox(scope, next);
  }

  function hasPendingForKey(accountId, roomId, itemKey) {
    return loadOutboxSync(scopeId(accountId, roomId)).some((x) => x.itemKey === itemKey);
  }

  // ---------------- 冲突管理 ----------------
  function addConflict(accountId, roomId, conflict) {
    const scope = scopeId(accountId, roomId);
    const arr = loadConflictsSync(scope).filter((c) => c.itemKey !== conflict.itemKey);
    arr.unshift(Object.assign({ id: genUUID(), createdAt: Date.now() }, conflict));
    persistConflicts(scope, arr);
  }

  function listConflicts(accountId, roomId) {
    return loadConflictsSync(scopeId(accountId, roomId)).slice();
  }

  function removeConflict(accountId, roomId, conflictId) {
    const scope = scopeId(accountId, roomId);
    const next = loadConflictsSync(scope).filter((c) => c.id !== conflictId);
    persistConflicts(scope, next);
  }

  function clearScope(accountId, roomId) {
    const scope = scopeId(accountId, roomId);
    persistOutbox(scope, []);
    persistConflicts(scope, []);
  }

  function subscribe(fn) {
    _listeners.add(fn);
    return () => _listeners.delete(fn);
  }

  YW.OpQueue = {
    genUUID,
    getDeviceId,
    scopeId,
    hydrateScope,
    enqueue,
    peek,
    listOutbox,
    markInFlight,
    incrementRetry,
    ackOp,
    removeOp,
    hasPendingForKey,
    addConflict,
    listConflicts,
    removeConflict,
    clearScope,
    subscribe
  };
})(window);
