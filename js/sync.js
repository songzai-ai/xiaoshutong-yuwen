/* ==========================================================================
 * v2.0 多人多设备细粒度实时/增量同步引擎
 * --------------------------------------------------------------------------
 * 核心保障：
 *   1. 禁止整份学习档案互相覆盖！所有变更按最小 itemKey 通过受控 RPC 事务提交
 *   2. 共享型 PG 默认前台每 3 秒轻量检查房间 revision，有变化才增量拉取；
 *      切后台自动暂停，切回前台立即校准，网络异常指数退避
 *   3. 独享型 PG 或模拟服务支持 Realtime 实时推送（就绪后拉快照+缓冲通知+版本去重+跳号校准）
 *   4. 离线修改持久化到 IndexedDB Outbox，恢复网络先拉云端再逐项补传；
 *      其他项照常自动上传，目标项发生实质冲突才暂停该项并弹出双向对比处理
 *   5. 彻底移除普通界面“强制覆盖云端”，旧版第三方备份仅作独立手动工具保留
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});

  const POLL_BASE_MS = 3000;
  const POLL_MAX_MS = 30000;

  let _status = {
    mode: 'local', // 'local' | 'unauth' | 'no_room' | 'room_empty' | 'synced' | 'pending' | 'syncing' | 'conflict' | 'offline' | 'error'
    transportLabel: '本地离线',
    roomRevision: 0,
    pendingCount: 0,
    conflictCount: 0,
    lastSyncAt: null,
    lastLatencyMs: null,
    message: '本地离线模式',
    online: typeof navigator !== 'undefined' ? navigator.onLine : true
  };

  const _listeners = new Set();
  let _pollTimer = null;
  let _pollBackoffMs = POLL_BASE_MS;
  let _flushing = false;
  let _pulling = false;
  let _retryTimer = null;
  let _sse = null;
  let _sseBuffer = [];
  let _sseReadyForPush = false;
  let _bc = null; // 同浏览器多标签页防陈旧协调

  function emit() {
    const cfg = YW.Storage.loadSyncConfig();
    const pendingCount = YW.OpQueue ? YW.OpQueue.listOutbox(cfg.accountId, cfg.roomId).length : 0;
    const conflictCount = YW.OpQueue ? YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId).length : 0;
    const st = YW.Storage.getState();
    _status.pendingCount = pendingCount;
    _status.conflictCount = conflictCount;
    _status.roomRevision = Number(st.roomRevision || 0);

    const snapshot = Object.assign({}, _status);
    _listeners.forEach((fn) => {
      try { fn(snapshot); } catch (e) { console.error(e); }
    });
  }

  function setStatus(patch) {
    _status = Object.assign({}, _status, patch);
    emit();
  }

  function getStatus() {
    return Object.assign({}, _status);
  }

  function subscribe(fn) {
    _listeners.add(fn);
    return () => _listeners.delete(fn);
  }

  function isV2Provider(cfg) {
    return cfg && (cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2' || cfg.provider === 'mock_v2');
  }

  function hasValidAuth(cfg) {
    return !!(cfg && cfg.accessToken && cfg.accountId);
  }

  function hasRoom(cfg) {
    return !!(cfg && cfg.roomId && cfg.roomId.trim());
  }

  let _refreshPromise = null;

  async function refreshAuthToken(cfg) {
    if (!cfg || !cfg.refreshToken) return false;
    if (cfg.provider !== 'supabase_v2' && cfg.provider !== 'cloudbase_v2') return false;
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = (async () => {
      try {
        if (cfg.provider === 'supabase_v2') {
          const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
          const res = await fetch(`${base}/auth/v1/token?grant_type=refresh_token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              apikey: cfg.supabaseKey || ''
            },
            body: JSON.stringify({ refresh_token: cfg.refreshToken })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.access_token) return false;
          const expiresIn = Number(data.expires_in || 3600);
          YW.Storage.saveSyncConfig({
            accessToken: data.access_token,
            refreshToken: data.refresh_token || cfg.refreshToken,
            tokenExpiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000
          });
          return true;
        }
        const envId = String(cfg.cloudbaseEnvId || '').trim();
        const res = await fetch(`https://${envId}.api.tcloudbasegateway.com/auth/v1/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.accessToken || cfg.cloudbasePublishKey}`
          },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: cfg.refreshToken
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.access_token) return false;
        const expiresIn = Number(data.expires_in || 7200);
        YW.Storage.saveSyncConfig({
          accessToken: data.access_token,
          refreshToken: data.refresh_token || cfg.refreshToken,
          tokenExpiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000
        });
        return true;
      } catch (_) {
        return false;
      } finally {
        _refreshPromise = null;
      }
    })();
    return _refreshPromise;
  }

  // ---------------- 统一底层 RPC 传输器（同时适配 Supabase / CloudBase PG RPC 与本地 Mock 服务） ----------------
  async function callRpc(cfg, fnName, params, _retried) {
    // 访问令牌过期前自动静默使用 refresh_token 续期
    if ((cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2') && cfg.refreshToken && cfg.tokenExpiresAt && Date.now() >= cfg.tokenExpiresAt && !_retried) {
      await refreshAuthToken(cfg);
      cfg = YW.Storage.loadSyncConfig();
    }

    const headers = { 'Content-Type': 'application/json' };
    let url = '';
    if (cfg.provider === 'supabase_v2') {
      const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
      url = `${base}/rest/v1/rpc/${fnName}`;
      headers.apikey = cfg.supabaseKey || '';
      if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;
    } else if (cfg.provider === 'mock_v2') {
      const base = String(cfg.mockUrl || 'http://127.0.0.1:8777').replace(/\/+$/, '');
      url = `${base}/api/v2/rpc/${fnName}`;
      if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;
    } else if (cfg.provider === 'cloudbase_v2') {
      const envId = String(cfg.cloudbaseEnvId || '').trim();
      url = `https://${envId}.api.tcloudbasegateway.com/v1/rdb/rest/rpc/${fnName}`;
      // 优先使用登录态 accessToken（authenticated 角色），绝不使用管理员 API Key
      headers.Authorization = `Bearer ${cfg.accessToken || cfg.cloudbasePublishKey}`;
    } else {
      throw new Error('当前同步模式不支持细粒度 RPC');
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(params || {})
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { ok: false, error: text }; }
    if (res.status === 401) {
      if ((cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2') && cfg.refreshToken && !_retried) {
        const refreshed = await refreshAuthToken(cfg);
        if (refreshed) {
          return callRpc(YW.Storage.loadSyncConfig(), fnName, params, true);
        }
      }
      throw Object.assign(new Error((data && (data.error || data.message)) || '登录态已失效，请重新登录家庭账号'), { httpStatus: 401, code: 'UNAUTHORIZED' });
    }
    if (res.status === 403) {
      throw Object.assign(new Error((data && (data.error || data.message)) || '非家庭成员，无权访问该房间'), { httpStatus: 403, code: 'FORBIDDEN' });
    }
    if (!res.ok) {
      throw Object.assign(new Error((data && (data.error || data.message)) || `请求失败 (${res.status})`), { httpStatus: res.status });
    }
    return data;
  }

  // ---------------- 账号登录（Supabase Auth / Mock 本地测试账号 / CloudBase Auth） ----------------
  async function loginAccount(username, password) {
    const cfg = YW.Storage.loadSyncConfig();
    if (cfg.provider === 'supabase_v2') {
      const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
      const cleanUser = String(username || '').trim();
      const email = cleanUser.includes('@') ? cleanUser.toLowerCase() : `${cleanUser.toLowerCase()}@xiaoshutong.app`;
      const res = await fetch(`${base}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: cfg.supabaseKey || ''
        },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(data.error_description || data.msg || data.message || '账号或密码错误，请检查后重试');
      }
      const uid = (data.user && data.user.id) || cleanUser;
      const displayName = (data.user && data.user.user_metadata && data.user.user_metadata.username) || cleanUser.replace(/@xiaoshutong\.app$/i, '');
      const expiresIn = Number(data.expires_in || 3600);
      let autoRoomId = cfg.roomId || '';
      // 若本机尚未填写房间号，自动查询该账号已加入的家庭房间（免去家人重复输入房间号与口令）
      if (!autoRoomId) {
        try {
          const mRes = await fetch(`${base}/rest/v1/yw_room_members?select=room_id&limit=1`, {
            headers: {
              apikey: cfg.supabaseKey || '',
              Authorization: `Bearer ${data.access_token}`
            }
          });
          const rows = await mRes.json().catch(() => []);
          if (Array.isArray(rows) && rows[0] && rows[0].room_id) {
            autoRoomId = rows[0].room_id;
          }
        } catch (_) {}
      }
      YW.Storage.saveSyncConfig({
        accountId: uid,
        username: displayName,
        displayName,
        roomId: autoRoomId,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        tokenExpiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000
      });
      await startSession();
      return { uid, username: displayName, roomId: autoRoomId };
    }

    if (cfg.provider === 'mock_v2') {
      const base = String(cfg.mockUrl || 'http://127.0.0.1:8777').replace(/\/+$/, '');
      const res = await fetch(`${base}/api/v2/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '登录失败');
      YW.Storage.saveSyncConfig({
        accountId: data.session.uid,
        username: data.session.username,
        displayName: data.session.name,
        accessToken: data.session.token
      });
      await startSession();
      return data.session;
    }

    if (cfg.provider === 'cloudbase_v2') {
      const envId = String(cfg.cloudbaseEnvId || '').trim();
      const res = await fetch(`https://${envId}.api.tcloudbasegateway.com/auth/v1/signin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.cloudbasePublishKey}`
        },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(data.error_description || data.message || 'CloudBase 登录失败，请确认已在控制台开启用户名密码登录');
      }
      const uid = data.sub || (data.user && (data.user.id || data.user.sub)) || username;
      const expiresIn = Number(data.expires_in || 7200);
      YW.Storage.saveSyncConfig({
        accountId: uid,
        username,
        displayName: username,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        tokenExpiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000
      });
      await startSession();
      return { uid, username };
    }
    throw new Error('请先选择 CloudBase v2 或 本地模拟测试服务');
  }

  function logoutAccount() {
    stopTransport();
    YW.Storage.saveSyncConfig({ accountId: '', username: '', displayName: '', accessToken: '', refreshToken: '', tokenExpiresAt: 0 });
    setStatus({ mode: 'unauth', message: '已退出登录，数据安全留存在本机' });
  }

  async function createRoom(roomId, inviteCode) {
    const cfg = YW.Storage.loadSyncConfig();
    const res = await callRpc(cfg, 'yw_create_room', { p_room_id: roomId, p_invite_code: inviteCode });
    if (!res.ok) throw new Error(res.error || '创建房间失败');
    YW.Storage.saveSyncConfig({ roomId, inviteCode });
    await startSession();
    return res;
  }

  async function joinRoom(roomId, inviteCode) {
    const cfg = YW.Storage.loadSyncConfig();
    const res = await callRpc(cfg, 'yw_join_room', { p_room_id: roomId, p_invite_code: inviteCode });
    if (!res.ok) throw new Error(res.error || '加入房间失败');
    YW.Storage.saveSyncConfig({ roomId, inviteCode });
    await startSession();
    return res;
  }

  // ---------------- 增量拉取（只拉 revision > localRoomRevision） ----------------
  async function pullChanges() {
    const cfg = YW.Storage.loadSyncConfig();
    if (!isV2Provider(cfg) || !hasValidAuth(cfg) || !hasRoom(cfg)) return null;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return null;
    if (_pulling) return null;

    _pulling = true;
    const t0 = Date.now();
    try {
      const st = YW.Storage.getState();
      const since = Number(st.roomRevision || 0);
      const res = await callRpc(cfg, 'yw_pull_changes', {
        p_room_id: cfg.roomId,
        p_since_revision: since
      });
      if (!res.ok) throw new Error(res.error || '拉取失败');
      if (res.exists === false) {
        setStatus({ mode: 'room_empty', message: `房间「${cfg.roomId}」尚未在云端创建，请先创建房间（不会自动覆盖）` });
        return res;
      }
      if (Array.isArray(res.items) && res.items.length > 0) {
        YW.Storage.applyServerItems(res.items, res.revision, { skipPending: true });
      } else if (Number(res.revision || 0) > since) {
        YW.Storage.applyServerItems([], res.revision, { skipPending: true });
      }
      _pollBackoffMs = POLL_BASE_MS;
      refreshStatusBadge(Date.now() - t0);
      return res;
    } catch (err) {
      if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED') {
        stopTransport();
      }
      setStatus({ mode: 'error', message: err.message || '同步检查失败' });
      throw err;
    } finally {
      _pulling = false;
    }
  }

  // ---------------- 3 秒轻量只读检查版本号（无变化绝不拉业务数据） ----------------
  async function checkRevisionAndPull() {
    const cfg = YW.Storage.loadSyncConfig();
    if (!isV2Provider(cfg) || !hasValidAuth(cfg) || !hasRoom(cfg)) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (typeof document !== 'undefined' && document.hidden) return;

    try {
      const t0 = Date.now();
      const revRes = await callRpc(cfg, 'yw_get_room_revision', { p_room_id: cfg.roomId });
      if (!revRes.ok) throw new Error(revRes.error || '版本检查失败');
      if (revRes.exists === false) {
        setStatus({ mode: 'room_empty', message: `房间「${cfg.roomId}」尚未在云端创建` });
        return;
      }
      const localRev = Number(YW.Storage.getState().roomRevision || 0);
      if (Number(revRes.revision || 0) > localRev) {
        await pullChanges();
      } else {
        _pollBackoffMs = POLL_BASE_MS;
        refreshStatusBadge(Date.now() - t0);
      }
    } catch (err) {
      _pollBackoffMs = Math.min(POLL_MAX_MS, _pollBackoffMs * 2);
      setStatus({ mode: 'error', message: `${err.message || '版本检查失败'}（${Math.round(_pollBackoffMs / 1000)}秒后重试）` });
    }
  }

  function scheduleNextPoll() {
    clearTimeout(_pollTimer);
    const cfg = YW.Storage.loadSyncConfig();
    if (!isV2Provider(cfg) || !hasValidAuth(cfg) || !hasRoom(cfg)) return;
    if (cfg.transport === 'realtime') return; // 实时连接模式下不跑3秒轮询
    if (typeof document !== 'undefined' && document.hidden) return;

    _pollTimer = setTimeout(async () => {
      await checkRevisionAndPull();
      scheduleNextPoll();
    }, _pollBackoffMs);
  }

  // ---------------- Realtime 推送订阅（支持缓冲、去重、跳号校准） ----------------
  function startRealtimeSSE(cfg) {
    stopRealtimeSSE();
    if (cfg.provider !== 'mock_v2' || typeof global.EventSource === 'undefined') {
      // 共享型 CloudBase PG 无 Realtime 时自动安全降级为 3 秒版本轮询
      setStatus({ transportLabel: '定时刷新 (3s)' });
      scheduleNextPoll();
      return;
    }

    _sseReadyForPush = false;
    _sseBuffer = [];
    const base = String(cfg.mockUrl || 'http://127.0.0.1:8777').replace(/\/+$/, '');
    const devId = YW.OpQueue ? YW.OpQueue.getDeviceId() : 'dev';
    const url = `${base}/api/v2/realtime?roomId=${encodeURIComponent(cfg.roomId)}&token=${encodeURIComponent(cfg.accessToken)}&deviceId=${encodeURIComponent(devId)}`;

    const es = new global.EventSource(url);
    _sse = es;

    es.addEventListener('subscribed', async () => {
      setStatus({ transportLabel: '实时连接' });
      // 订阅就绪后再拉取快照，期间到达的推送先放进缓冲区，拉完再按版本号去重补齐
      try {
        await pullChanges();
        await flushOutbox();
      } catch (_) {}
      _sseReadyForPush = true;
      const bufferedMax = _sseBuffer.reduce((mx, ev) => Math.max(mx, Number(ev.revision || 0)), 0);
      _sseBuffer = [];
      if (bufferedMax > Number(YW.Storage.getState().roomRevision || 0)) {
        pullChanges().catch(() => {});
      }
    });

    es.addEventListener('room_change', (e) => {
      let msg = null;
      try { msg = JSON.parse(e.data); } catch (_) { return; }
      if (!_sseReadyForPush) {
        _sseBuffer.push(msg);
        return;
      }
      const localRev = Number(YW.Storage.getState().roomRevision || 0);
      if (Number(msg.revision || 0) > localRev) {
        pullChanges().catch(() => {});
      }
    });

    es.onerror = () => {
      if (_sse !== es) return;
      setStatus({ transportLabel: '实时重连中…', mode: navigator.onLine ? 'pending' : 'offline' });
      stopRealtimeSSE();
      // 断线退避重连，并在重连后自动拉取校准
      setTimeout(() => {
        const latestCfg = YW.Storage.loadSyncConfig();
        if (latestCfg.transport === 'realtime' && hasValidAuth(latestCfg) && hasRoom(latestCfg)) {
          startRealtimeSSE(latestCfg);
        }
      }, 2500);
    };
  }

  function stopRealtimeSSE() {
    if (_sse) {
      try { _sse.close(); } catch (_) {}
      _sse = null;
    }
    _sseReadyForPush = false;
    _sseBuffer = [];
  }

  function stopTransport() {
    clearTimeout(_pollTimer);
    clearTimeout(_retryTimer);
    stopRealtimeSSE();
  }

  // ---------------- 串行发送 Outbox（带 opId 幂等重试 + 逐项冲突检测 + 基准版本衔接） ----------------
  async function flushOutbox() {
    const cfg = YW.Storage.loadSyncConfig();
    if (!isV2Provider(cfg) || !hasValidAuth(cfg) || !hasRoom(cfg)) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setStatus({ mode: 'offline', online: false, message: '当前离线 · 修改已安全存于本机，联网后自动补传' });
      return;
    }
    if (_flushing) return;
    _flushing = true;
    clearTimeout(_retryTimer);

    try {
      while (true) {
        const op = YW.OpQueue.peek(cfg.accountId, cfg.roomId);
        if (!op) break;

        setStatus({ mode: 'syncing', message: `正在上传：${op.label || op.itemKey}…` });
        YW.OpQueue.markInFlight(cfg.accountId, cfg.roomId, op.opId, true);

        let res;
        try {
          res = await callRpc(cfg, 'yw_apply_op', {
            p_room_id: cfg.roomId,
            p_device_id: op.deviceId,
            p_op_id: op.opId,
            p_item_key: op.itemKey,
            p_action: op.action,
            p_value: op.value,
            p_base_revision: op.baseRevision,
            p_client_ts: op.clientTs,
            p_force: !!op.force
          });
        } catch (netErr) {
          // 网络错误/超时：保留完全相同的 opId 以便重试幂等去重！
          YW.OpQueue.incrementRetry(cfg.accountId, cfg.roomId, op.opId);
          if (netErr.code === 'FORBIDDEN' || netErr.code === 'UNAUTHORIZED') {
            setStatus({ mode: 'error', message: netErr.message });
            break;
          }
          const delay = Math.min(20000, 1200 * Math.pow(2, Math.min(4, op.retries || 0)));
          setStatus({ mode: 'pending', message: `本机已保存，待上传（网络波动，${Math.round(delay / 1000)}秒后自动重试）` });
          _retryTimer = setTimeout(() => flushOutbox(), delay);
          break;
        }

        if (res && res.ok && (res.status === 'applied' || res.status === 'noop_confirmed')) {
          const prevRoomRev = Number(YW.Storage.getState().roomRevision || 0);
          YW.OpQueue.ackOp(cfg.accountId, cfg.roomId, op.opId, res.itemRevision);
          YW.Storage.applyOpReceipt(res);
          // 通知同浏览器其他标签页
          if (_bc) {
            try { _bc.postMessage({ type: 'room_updated', roomId: cfg.roomId, revision: res.roomRevision }); } catch (_) {}
          }
          // 若服务端版本跳号（说明期间其他设备有提交），立刻增量拉取补齐
          if (Number(res.roomRevision || 0) > prevRoomRev + 1) {
            await pullChanges().catch(() => {});
          }
        } else if (res && res.status === 'conflict') {
          // 逐项冲突：将此冲突项移入冲突中心保留两份内容，同时**不阻塞队列里其它无冲突项继续补传**！
          YW.OpQueue.removeOp(cfg.accountId, cfg.roomId, op.opId);
          YW.OpQueue.addConflict(cfg.accountId, cfg.roomId, {
            itemKey: op.itemKey,
            label: op.label || YW.Storage.describeItemKey(op.itemKey),
            localAction: op.action,
            localValue: op.value,
            localClientTs: op.clientTs,
            baseRevision: op.baseRevision,
            serverRevision: Number(res.serverRevision || 0),
            serverValue: res.serverValue,
            serverDeleted: !!res.serverDeleted,
            serverUpdatedBy: res.serverUpdatedBy || '',
            serverUpdatedAt: res.serverUpdatedAt || '',
            reason: res.reason || 'revision_mismatch'
          });
          // 先把服务端最新值同步到本地视图作为基准（本机修改仍完整保存在冲突弹窗中供选择）
          YW.Storage.applyServerItems([{
            itemKey: op.itemKey,
            value: res.serverValue,
            isDeleted: !!res.serverDeleted,
            revision: Number(res.serverRevision || 0),
            updatedBy: res.serverUpdatedBy,
            updatedAt: res.serverUpdatedAt
          }], Number(res.roomRevision || 0), { skipPending: false });
        } else {
          // 其它服务端业务错误（如房间未创建）
          YW.OpQueue.markInFlight(cfg.accountId, cfg.roomId, op.opId, false);
          setStatus({ mode: 'error', message: (res && res.error) || '提交未成功，已暂存本机' });
          break;
        }
      }

      refreshStatusBadge();
    } finally {
      _flushing = false;
    }
  }

  // ---------------- 冲突决策：保留云端 / 使用本机修改 ----------------
  async function resolveConflictKeepCloud(conflictId) {
    const cfg = YW.Storage.loadSyncConfig();
    const list = YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId);
    const cf = list.find((c) => c.id === conflictId);
    if (!cf) return;
    YW.Storage.applyServerItems([{
      itemKey: cf.itemKey,
      value: cf.serverValue,
      isDeleted: !!cf.serverDeleted,
      revision: cf.serverRevision,
      updatedBy: cf.serverUpdatedBy,
      updatedAt: cf.serverUpdatedAt
    }], cf.serverRevision, { skipPending: false });
    YW.OpQueue.removeConflict(cfg.accountId, cfg.roomId, conflictId);
    refreshStatusBadge();
  }

  async function resolveConflictUseLocal(conflictId) {
    const cfg = YW.Storage.loadSyncConfig();
    const list = YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId);
    const cf = list.find((c) => c.id === conflictId);
    if (!cf) return;
    YW.OpQueue.removeConflict(cfg.accountId, cfg.roomId, conflictId);
    // 只有用户显式确认后才以最新 serverRevision 发起一条全新的覆盖操作（新 opId，保留原逻辑意图）
    YW.Storage.commitOp(cf.itemKey, cf.localAction, cf.localValue, {
      baseRevision: cf.serverRevision,
      force: true,
      label: `冲突确认覆盖：${cf.label}`
    });
    await flushOutbox();
  }

  function refreshStatusBadge(latencyMs) {
    const cfg = YW.Storage.loadSyncConfig();
    const pending = YW.OpQueue ? YW.OpQueue.listOutbox(cfg.accountId, cfg.roomId).length : 0;
    const conflicts = YW.OpQueue ? YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId).length : 0;
    const rev = Number(YW.Storage.getState().roomRevision || 0);
    const tLabel = cfg.provider === 'none'
      ? '本机离线'
      : (cfg.transport === 'realtime' && cfg.provider === 'mock_v2' ? '实时连接' : '定时刷新 (3s)');

    if (!navigator.onLine) {
      setStatus({ mode: 'offline', online: false, transportLabel: '离线模式', message: `离线模式（本机已保存，待上传 ${pending} 项）` });
      return;
    }
    if (conflicts > 0) {
      setStatus({ mode: 'conflict', transportLabel: tLabel, message: `⚠️ 有 ${conflicts} 项同步冲突待处理` });
      return;
    }
    if (pending > 0) {
      setStatus({ mode: 'pending', transportLabel: tLabel, message: `本机已保存，待上传 (${pending})` });
      return;
    }
    if (!isV2Provider(cfg)) {
      setStatus({ mode: 'local', transportLabel: '本地离线', message: '本地离线模式（所有记录保存在本机）' });
      return;
    }
    if (!hasValidAuth(cfg)) {
      setStatus({ mode: 'unauth', transportLabel: '未登录', message: '未登录家庭账号（当前仅存本机）' });
      return;
    }
    if (!hasRoom(cfg)) {
      setStatus({ mode: 'no_room', transportLabel: '未选房间', message: '已登录，请选择或创建家庭房间' });
      return;
    }
    const now = new Date();
    const hhmmss = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    setStatus({
      mode: 'synced',
      online: true,
      transportLabel: tLabel,
      lastSyncAt: now.getTime(),
      lastLatencyMs: latencyMs !== undefined ? latencyMs : _status.lastLatencyMs,
      message: `云端已确认 v${rev} · ${tLabel} (${hhmmss})`
    });
  }

  // ---------------- 启动/重连会话（严格遵循：先拉云端再补传，不自动覆写空房间） ----------------
  async function startSession() {
    stopTransport();
    const cfg = YW.Storage.loadSyncConfig();
    if (!isV2Provider(cfg)) {
      refreshStatusBadge();
      return;
    }
    if (!hasValidAuth(cfg) || !hasRoom(cfg)) {
      refreshStatusBadge();
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      refreshStatusBadge();
      return;
    }

    if (cfg.transport === 'realtime' && cfg.provider === 'mock_v2') {
      startRealtimeSSE(cfg);
      return;
    }

    setStatus({ mode: 'syncing', transportLabel: '定时刷新 (3s)', message: '正在连接云端并拉取最新进度…' });
    try {
      // 恢复网络/打开页面时：先取云端新版本，再逐项补传本机离线队列
      const pulled = await pullChanges();
      if (pulled && pulled.exists !== false) {
        await flushOutbox();
      }
      scheduleNextPoll();
    } catch (_) {
      scheduleNextPoll();
    }
  }

  // ---------------- 第三方旧版手动备份工具（与日常 v2 协同严格隔离） ----------------
  async function manualThirdPartyBackup(direction) {
    const cfg = YW.Storage.loadSyncConfig();
    if (cfg.provider === 'gist' && cfg.githubToken) {
      const GIST_FILE = 'yw_workbench_v2_backup.json';
      if (direction === 'pull') {
        if (!cfg.gistId) throw new Error('请先填写 Gist ID');
        const r = await fetch(`https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`, {
          headers: { Authorization: `Bearer ${cfg.githubToken}`, Accept: 'application/vnd.github+json' }
        });
        if (!r.ok) throw new Error(`Gist 读取失败 (${r.status})`);
        const d = await r.json();
        return d.files && d.files[GIST_FILE] ? d.files[GIST_FILE].content : null;
      }
      const isUpd = !!cfg.gistId;
      const r = await fetch(isUpd ? `https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}` : 'https://api.github.com/gists', {
        method: isUpd ? 'PATCH' : 'POST',
        headers: { Authorization: `Bearer ${cfg.githubToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: '小书童语文工作台手动快照备份',
          public: false,
          files: { [GIST_FILE]: { content: YW.Storage.exportJSON() } }
        })
      });
      if (!r.ok) throw new Error(`Gist 备份失败 (${r.status})`);
      const d = await r.json();
      if (!cfg.gistId && d.id) YW.Storage.saveSyncConfig({ gistId: d.id });
      return true;
    }
    throw new Error('请先配置第三方手动备份参数');
  }

  function init() {
    // 监听本机细粒度操作 -> 立即尝试串行上传（绝不再等 1800ms 整包覆盖）
    YW.Storage.subscribe((_st, ev) => {
      if (ev && ev.type === 'local_op' && ev.op) {
        refreshStatusBadge();
        flushOutbox();
      } else if (ev && ev.type === 'scope_changed') {
        startSession();
      }
    });

    if (YW.OpQueue) {
      YW.OpQueue.subscribe(() => emit());
    }

    // 同浏览器多标签页联动
    if (typeof global.BroadcastChannel !== 'undefined') {
      try {
        _bc = new global.BroadcastChannel('yw_workbench_sync_v2');
        _bc.onmessage = (e) => {
          const msg = e.data || {};
          const cfg = YW.Storage.loadSyncConfig();
          if (msg.type === 'room_updated' && msg.roomId === cfg.roomId) {
            if (Number(msg.revision || 0) > Number(YW.Storage.getState().roomRevision || 0)) {
              pullChanges().catch(() => {});
            }
          }
        };
      } catch (_) {}
    }

    // 切后台暂停轮询，切回前台立即校准
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          clearTimeout(_pollTimer);
        } else {
          const cfg = YW.Storage.loadSyncConfig();
          if (isV2Provider(cfg) && hasValidAuth(cfg) && hasRoom(cfg) && navigator.onLine) {
            checkRevisionAndPull().then(() => flushOutbox()).finally(() => scheduleNextPoll());
          }
        }
      });
    }

    // 离线 / 联网自动衔接（联网先拉云端新版本再逐项补传，绝不以联网时间改写 clientTs）
    global.addEventListener('online', () => {
      setStatus({ online: true, message: '网络已恢复，正在拉取云端版本并补传离线记录…' });
      _pollBackoffMs = POLL_BASE_MS;
      startSession();
    });

    global.addEventListener('offline', () => {
      stopTransport();
      refreshStatusBadge();
    });

    startSession();
  }

  YW.Sync = {
    init,
    startSession,
    stopTransport,
    loginAccount,
    logoutAccount,
    refreshToken: () => refreshAuthToken(YW.Storage.loadSyncConfig()),
    createRoom,
    joinRoom,
    pullChanges,
    checkRevisionAndPull,
    flushOutbox,
    resolveConflictKeepCloud,
    resolveConflictUseLocal,
    manualThirdPartyBackup,
    getStatus,
    subscribe
  };
})(window);
