/* ==========================================================================
 * v2.0 细粒度离线优先存储层（按 账号+房间 隔离 · 每项独立版本号 · 零整包覆盖）
 * --------------------------------------------------------------------------
 * - 所有云同步写入均通过 commitOp(itemKey, action, value) 产生单字段最小变更
 * - 旧版 mergeStates 退出日常云同步链路，仅保留为兼容旧档案的“差异预览导入工具”
 * - 临时浏览位置（currentUnitId / currentLessonId）与字号仅存本机，不上传云端
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});
  const LS_STATE_PREFIX = 'yw_v2_state_';
  const LS_LOCAL_PREFS = 'yw_v2_local_prefs';
  const LS_SYNC_CFG = 'yw_v2_sync_cfg';
  const LS_LEGACY_V1 = 'yw_workbench_state_v1';
  const IDB_NAME = 'YWWorkbenchStateV2';
  const IDB_STORE = 'snapshots';

  const DEFAULT_CLOUDBASE_ENV = 'classic-mule-d1gqcnrdaddbc05e9';
  const DEFAULT_CLOUDBASE_PUBKEY = 'eyJhbGciOiJSUzI1NiIsImtpZCI6ImNhOGIxNzQ2LThiMzMtNDIxMS1iNjcyLWYwM2VlN2U3ODVhZCJ9.eyJpc3MiOiJodHRwczovL2NsYXNzaWMtbXVsZS1kMWdxY25yZGFkZGJjMDVlOS5hcC1zaGFuZ2hhaS50Y2ItYXBpLnRlbmNlbnRjbG91ZGFwaS5jb20iLCJzdWIiOiJhbm9uIiwiYXVkIjoiY2xhc3NpYy1tdWxlLWQxZ3FjbnJkYWRkYmMwNWU5IiwiZXhwIjo0MTAyMjMxMDE5LCJpYXQiOjE3OTg1NDc4MTksIm5vbmNlIjoiRU8wNjVXbEVSQW1NRkJnOXdYRFJBdyIsImF0X2hhc2giOiJFTzA2NVdsRVJBbU1GQmc5d1hEUkF3IiwibmFtZSI6IkFub255bW91cyIsInNjb3BlIjoiYW5vbnltb3VzIiwicHJvamVjdF9pZCI6ImNsYXNzaWMtbXVsZS1kMWdxY25yZGFkZGJjMDVlOSIsIm1ldGEiOnsicGxhdGZvcm0iOiJQdWJsaXNoYWJsZUtleSJ9LCJyb2xlIjoiYW5vbiIsImlzX2Fub255bW91cyI6dHJ1ZSwiYXBwX21ldGFkYXRhIjp7InByb3ZpZGVyIjoiYW5vbnltb3VzIiwicHJvdmlkZXJzIjpbImFub255bW91cyJdfSwidXNlcl9tZXRhZGF0YSI6eyJuYW1lIjoiQW5vbnltb3VzIn0sInVzZXJfdHlwZSI6IiIsImNsaWVudF90eXBlIjoiY2xpZW50X3VzZXIiLCJpc19zeXN0ZW1fYWRtaW4iOmZhbHNlfQ.HNoWyaqPoBzawNp0g2Z5jn-wC1Io5SZIjiRVW3Qge4Hxn9Ms9sWbiRgSDjYJq6FifGsuvyu-61B7UzrXoSq7Uk0HoUuQD9p1M1by9e3V2o9H86NHYOsD5SfFy37s7RQjJJ6ppOsm7ggtcYVcs3RPzjahRRu6w9534hTP6Aio0B09vvrSQWfnEIfM6V-rqzJsjweWoBNuKGh3NX4AhuO2njI0DHHkghIYxwNLWIpYD1CvQOM3ZBx_Vzyz2s4OUuI5dKpqXd3Dm21FtuYWJlLh0teU9FzauXTrMzvOkzHatnSu8KgbgvNEKwJPC96U8MFCfbPvbWgaIWBVBcTr7bOW4ZtHZNZOm7ZlQH3sPAUC8_8psldH0Q4BNShNJf9pQ5PlpuO7Ve31O2ETU2KFNd3buAWmZUe8uJR5RnNrd_USTQimnqX-6-He2mooAYBMROc3qVJkxyiXddIcG25t87X1oOIvDQfeFWWkh1S4xd1iDgG6raptIBODtDaTms51tnQP_YQKhnbbwNigq4OANoGCAL9yuu5TS7KwtOK8ib7d5FiC8CW40wI0nKhfApRyv6z4fUq3GCBEXGK6nTu1Dt2gVHzSPSxtPkz7bDYwpz7uHTHzXZ9S38PhqhLUuYgptr5JI5dMBVizP8vRoDA-oVg-kmVzImxtyF7326sY12uKj90';
  const DEFAULT_SUPABASE_URL = 'https://plfkwmgdtsmcuwqscnhe.supabase.co';
  const DEFAULT_SUPABASE_PUBKEY = 'sb_publishable_bwgziRiHjWnH95RQMTR0Kg_red9kndE';

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function uid(prefix) {
    return `${prefix || 'id'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  // ---------------- 本机专属偏好（不上传云端） ----------------
  function loadLocalPrefs() {
    const def = { currentUnitId: 'u1', currentLessonId: 'l1' };
    try {
      const raw = global.localStorage.getItem(LS_LOCAL_PREFS);
      if (raw) return Object.assign(def, JSON.parse(raw));
    } catch (_) {}
    return def;
  }

  function saveLocalPrefs(patch) {
    const next = Object.assign(loadLocalPrefs(), patch || {});
    try {
      global.localStorage.setItem(LS_LOCAL_PREFS, JSON.stringify(next));
    } catch (_) {}
    return next;
  }

  // ---------------- 同步配置（含登录会话与房间） ----------------
  function loadSyncConfig() {
    const def = {
      provider: 'supabase_v2', // 'supabase_v2' | 'cloudbase_v2' | 'mock_v2' | 'none' | 'gist'
      transport: 'poll', // 'poll' (3秒轻量版本轮询) | 'realtime' (独享型/模拟Realtime)
      roomId: '',
      inviteCode: '',
      // 家庭账号登录态（按账号隔离，不含管理员密钥）
      accountId: '',
      username: '',
      displayName: '',
      accessToken: '',
      refreshToken: '',
      tokenExpiresAt: 0,
      // Supabase 免费多端同步配置（公开 Publishable Key，配合严格 RLS）
      supabaseUrl: DEFAULT_SUPABASE_URL,
      supabaseKey: DEFAULT_SUPABASE_PUBKEY,
      // CloudBase 国内站配置（保留兼容）
      cloudbaseEnvId: DEFAULT_CLOUDBASE_ENV,
      cloudbasePublishKey: DEFAULT_CLOUDBASE_PUBKEY,
      // 本地模拟测试服务端地址
      mockUrl: 'http://127.0.0.1:8777',
      // 第三方/手动备份兼容项（非逐项实时协同）
      githubToken: '',
      gistId: '',
      workerUrl: '',
      workerToken: '',
      migratedToSupabaseV31: false
    };
    try {
      const raw = global.localStorage.getItem(LS_SYNC_CFG);
      if (raw) {
        const parsed = Object.assign(def, JSON.parse(raw));
        if (!parsed.supabaseUrl) parsed.supabaseUrl = DEFAULT_SUPABASE_URL;
        if (!parsed.supabaseKey) parsed.supabaseKey = DEFAULT_SUPABASE_PUBKEY;
        // 首次升级 v3.1：若此前处于旧版 CloudBase 默认配置（在 GitHub Pages 下会被免费版跨域拦截），自动平滑迁移到 Supabase
        const isGithubPages = typeof location !== 'undefined' && /\.github\.io$/i.test(location.hostname || '');
        if (!parsed.migratedToSupabaseV31 && parsed.provider === 'cloudbase_v2' && (isGithubPages || !parsed.accessToken)) {
          parsed.provider = 'supabase_v2';
          parsed.accountId = '';
          parsed.accessToken = '';
          parsed.refreshToken = '';
          parsed.tokenExpiresAt = 0;
          parsed.migratedToSupabaseV31 = true;
          try { global.localStorage.setItem(LS_SYNC_CFG, JSON.stringify(parsed)); } catch (_) {}
        }
        return parsed;
      }
    } catch (_) {}
    return def;
  }

  function saveSyncConfig(patch) {
    const prev = loadSyncConfig();
    const next = Object.assign({}, prev, patch || {});
    try {
      global.localStorage.setItem(LS_SYNC_CFG, JSON.stringify(next));
    } catch (_) {}
    // 若切换了账号或房间，立即隔离切换本机状态快照
    if (prev.accountId !== next.accountId || prev.roomId !== next.roomId || prev.provider !== next.provider) {
      _activeScope = computeScope(next);
      _state = null;
      loadSyncForScope(_activeScope);
      notify({ type: 'scope_changed' });
    }
    return next;
  }

  function computeScope(cfg) {
    const c = cfg || loadSyncConfig();
    if (c.provider === 'none') return 'local::offline';
    return `${c.provider}::${c.accountId || 'guest'}::${c.roomId || 'unselected'}`;
  }

  // ---------------- 干净空白状态（严禁新设备默认塞示例词覆盖云端） ----------------
  function createEmptyState() {
    return {
      version: 2,
      roomRevision: 0,
      itemRevisions: {}, // itemKey -> { rev, isDeleted, updatedAt, updatedBy }
      profile: {
        studentName: '小书童',
        grade: '四年级上册（26秋）',
        streakTarget: 3,
        scheduleMode: 'sync'
      },
      dailyLogs: {}, // date -> { blocksMap: {}, completedBlocks: [], minutes: 0, dictationCount: 0 }
      lessonProgress: {}, // lessonId -> { step1Done..step4Done, copiedWords: {}, customCharNotes: { ch: { w1,w2,w3,sentence,words:[] } } }
      quanjieProgress: {
        passedQuestions: {},
        passedPoly: {},
        passedSyn: {},
        passedAnt: {},
        passedMisread: {},
        passedYuandi: {}
      },
      notebook: [], // 仅展示未删除项；被删除项保留在 notebookTombstones 中
      notebookTombstones: {}, // id -> item snapshot (soft-deleted)
      finalReview: {
        planDays: 14,
        startDate: todayStr(),
        recitations: {},
        essays: {},
        customTemplates: [],
        passedTemplates: {},
        extras: {
          workbook: false,
          weeklyPlan: false,
          midtermErrors: false,
          schoolPapers: false
        }
      },
      ttsSettings: {},
      ttsPronunciations: {}
    };
  }

  function normalizeState(raw) {
    const def = createEmptyState();
    if (!raw || typeof raw !== 'object') return def;
    const st = {
      version: 2,
      roomRevision: Number(raw.roomRevision || 0),
      itemRevisions: Object.assign({}, raw.itemRevisions || {}),
      profile: Object.assign({}, def.profile, raw.profile || {}),
      dailyLogs: Object.assign({}, raw.dailyLogs || {}),
      lessonProgress: Object.assign({}, raw.lessonProgress || {}),
      quanjieProgress: {
        passedQuestions: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedQuestions) || {}),
        passedPoly: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedPoly) || {}),
        passedSyn: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedSyn) || {}),
        passedAnt: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedAnt) || {}),
        passedMisread: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedMisread) || {}),
        passedYuandi: Object.assign({}, (raw.quanjieProgress && raw.quanjieProgress.passedYuandi) || {})
      },
      notebook: Array.isArray(raw.notebook) ? raw.notebook.filter((x) => x && !x.deleted) : [],
      notebookTombstones: Object.assign({}, raw.notebookTombstones || {}),
      finalReview: Object.assign({}, def.finalReview, raw.finalReview || {}, {
        extras: Object.assign({}, def.finalReview.extras, (raw.finalReview && raw.finalReview.extras) || {})
      }),
      ttsSettings: Object.assign({}, raw.ttsSettings || {}),
      ttsPronunciations: Object.assign({}, raw.ttsPronunciations || {})
    };
    return st;
  }

  // ---------------- IndexedDB 快照持久化 ----------------
  function openIDB() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) return reject(new Error('No IDB'));
      try {
        const req = global.indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (e) {
        reject(e);
      }
    });
  }

  async function idbPut(key, val) {
    try {
      const db = await openIDB();
      await new Promise((res, rej) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (_) {}
  }

  async function idbGet(key) {
    try {
      const db = await openIDB();
      return await new Promise((res, rej) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  let _activeScope = computeScope();
  let _state = null;
  const _listeners = new Set();

  function loadSyncForScope(scope) {
    try {
      const raw = global.localStorage.getItem(LS_STATE_PREFIX + scope);
      if (raw) {
        _state = normalizeState(JSON.parse(raw));
        return _state;
      }
    } catch (_) {}
    _state = createEmptyState();
    return _state;
  }

  async function hydrateFromIDB() {
    const scope = _activeScope;
    const lsRaw = global.localStorage.getItem(LS_STATE_PREFIX + scope);
    if (!lsRaw) {
      const backup = await idbGet(scope);
      if (backup) {
        _state = normalizeState(backup);
        try { global.localStorage.setItem(LS_STATE_PREFIX + scope, JSON.stringify(_state)); } catch (_) {}
        notify({ type: 'hydrated' });
      }
    }
    const cfg = loadSyncConfig();
    if (YW.OpQueue) {
      await YW.OpQueue.hydrateScope(cfg.accountId, cfg.roomId);
    }
  }

  function persistLocalSnapshot() {
    const scope = _activeScope;
    try {
      global.localStorage.setItem(LS_STATE_PREFIX + scope, JSON.stringify(_state));
    } catch (_) {}
    idbPut(scope, _state);
  }

  function getState() {
    if (!_state) loadSyncForScope(_activeScope);
    return _state;
  }

  function notify(eventInfo) {
    _listeners.forEach((fn) => {
      try { fn(_state, eventInfo || {}); } catch (e) { console.error(e); }
    });
  }

  function subscribe(fn) {
    _listeners.add(fn);
    return () => _listeners.delete(fn);
  }

  // ---------------- 核心：将单条 itemKey 精准映射到状态树（绝不触碰其它键） ----------------
  function ensureDaily(st, dt) {
    if (!st.dailyLogs[dt]) {
      st.dailyLogs[dt] = { blocksMap: {}, completedBlocks: [], minutes: 0, dictationCount: 0 };
    }
    if (!st.dailyLogs[dt].blocksMap) {
      const bm = {};
      (st.dailyLogs[dt].completedBlocks || []).forEach((b) => { bm[b] = true; });
      st.dailyLogs[dt].blocksMap = bm;
    }
    return st.dailyLogs[dt];
  }

  function ensureLesson(st, lid) {
    if (!st.lessonProgress[lid]) {
      st.lessonProgress[lid] = {
        step1Done: false,
        step2Done: false,
        step3Done: false,
        step4Done: false,
        copiedWords: {},
        customCharNotes: {}
      };
    }
    return st.lessonProgress[lid];
  }

  function ensureCharNote(st, lid, ch) {
    const lp = ensureLesson(st, lid);
    if (!lp.customCharNotes[ch]) {
      lp.customCharNotes[ch] = { w1: '', w2: '', w3: '', words: ['', '', ''], sentence: '' };
    }
    const cn = lp.customCharNotes[ch];
    if (!Array.isArray(cn.words)) cn.words = [cn.w1 || '', cn.w2 || '', cn.w3 || ''];
    return cn;
  }

  function applyItemToState(st, itemKey, value, isDeleted, revision, meta) {
    if (revision !== undefined && revision !== null) {
      st.itemRevisions[itemKey] = {
        rev: Number(revision),
        isDeleted: !!isDeleted,
        updatedAt: (meta && meta.updatedAt) || new Date().toISOString(),
        updatedBy: (meta && meta.updatedBy) || ''
      };
    }

    // 1. 学生资料单属性 & 语音设置 / 发音纠错
    if (itemKey === 'profile:studentName') { st.profile.studentName = String(value || '小书童'); return; }
    if (itemKey === 'profile:grade') { st.profile.grade = String(value || '四年级上册（26秋）'); return; }
    if (itemKey === 'profile:streakTarget') { st.profile.streakTarget = Number(value) || 3; return; }
    if (itemKey === 'profile:scheduleMode') { st.profile.scheduleMode = value === 'advanced' ? 'advanced' : 'sync'; return; }
    if (itemKey === 'tts:settings') {
      st.ttsSettings = (value && typeof value === 'object') ? Object.assign({}, value) : {};
      return;
    }
    let mp = itemKey.match(/^tts:pronunciation:(.+)$/);
    if (mp) {
      if (!st.ttsPronunciations) st.ttsPronunciations = {};
      if (isDeleted || !value) delete st.ttsPronunciations[mp[1]];
      else st.ttsPronunciations[mp[1]] = String(value);
      return;
    }

    // 2. 今日打卡 & 计时 & 听写计数
    let m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):block:([A-Za-z0-9_-]+)$/);
    if (m) {
      const log = ensureDaily(st, m[1]);
      log.blocksMap[m[2]] = !!value;
      log.completedBlocks = Object.keys(log.blocksMap).filter((k) => log.blocksMap[k]);
      return;
    }
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):(minutes|dictationCount)$/);
    if (m) {
      const log = ensureDaily(st, m[1]);
      log[m[2]] = Math.max(0, Number(value) || 0);
      return;
    }

    // 3. 字词四步法步骤 / 抄写次数 / 生字组词槽位与造句
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):step:(step1Done|step2Done|step3Done|step4Done)$/);
    if (m) {
      const lp = ensureLesson(st, m[1]);
      lp[m[2]] = !!value;
      return;
    }
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):copy:(.+)$/);
    if (m) {
      const lp = ensureLesson(st, m[1]);
      lp.copiedWords[m[2]] = Math.max(0, Math.min(10, Number(value) || 0));
      return;
    }
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):char:(.+):(w1|w2|w3|sentence)$/);
    if (m) {
      const cn = ensureCharNote(st, m[1], m[2]);
      const field = m[3];
      const str = value == null ? '' : String(value);
      if (field === 'sentence') {
        cn.sentence = str;
      } else {
        cn[field] = str;
        const idx = field === 'w1' ? 0 : field === 'w2' ? 1 : 2;
        cn.words[idx] = str;
      }
      return;
    }

    // 4. 教材全解单项
    m = itemKey.match(/^qj:(passedQuestions|passedPoly|passedSyn|passedAnt|passedMisread|passedYuandi):([A-Za-z0-9_-]+)$/);
    if (m) {
      st.quanjieProgress[m[1]][m[2]] = { passed: !!value, rev: Number(revision || 0) };
      return;
    }

    // 5. 期末冲刺（必背默写 / 计划天数 / 边角料 / 阅读模板 / 作文状态与正文分离）
    if (itemKey === 'final:planDays') { st.finalReview.planDays = Number(value) || 14; return; }
    if (itemKey === 'final:startDate') { st.finalReview.startDate = String(value || todayStr()); return; }
    m = itemKey.match(/^final:recite:([A-Za-z0-9_-]+)$/);
    if (m) { st.finalReview.recitations[m[1]] = { passed: !!value }; return; }
    m = itemKey.match(/^final:extra:([A-Za-z0-9_-]+)$/);
    if (m) { st.finalReview.extras[m[1]] = !!value; return; }
    m = itemKey.match(/^final:tplPass:([A-Za-z0-9_-]+)$/);
    if (m) { st.finalReview.passedTemplates[m[1]] = !!value; return; }
    m = itemKey.match(/^final:customTpl:([A-Za-z0-9_-]+)$/);
    if (m) {
      const id = m[1];
      st.finalReview.customTemplates = (st.finalReview.customTemplates || []).filter((x) => x.id !== id);
      if (!isDeleted && value && typeof value === 'object') {
        st.finalReview.customTemplates.push(Object.assign({ id }, value));
      }
      return;
    }
    m = itemKey.match(/^final:essay:([A-Za-z0-9_-]+):(status|draft)$/);
    if (m) {
      const uidKey = m[1];
      const field = m[2];
      if (!st.finalReview.essays[uidKey]) st.finalReview.essays[uidKey] = { status: 'todo', draft: '' };
      st.finalReview.essays[uidKey][field] = value == null ? '' : String(value);
      return;
    }

    // 6. 语文积累本（支持软删除 tombstone，严禁旧编辑复活已删除项）
    m = itemKey.match(/^nb:([A-Za-z0-9_-]+)$/);
    if (m) {
      const nbId = m[1];
      if (isDeleted) {
        const prev = st.notebook.find((x) => x.id === nbId) || (value && typeof value === 'object' ? value : { id: nbId });
        st.notebookTombstones[nbId] = Object.assign({}, prev, { id: nbId, deleted: true });
        st.notebook = st.notebook.filter((x) => x.id !== nbId);
      } else if (value && typeof value === 'object') {
        delete st.notebookTombstones[nbId];
        const nextItem = Object.assign({ id: nbId, status: 'active', streak: 0, wrongCount: 1 }, value, { id: nbId, deleted: false });
        const idx = st.notebook.findIndex((x) => x.id === nbId);
        if (idx >= 0) st.notebook[idx] = nextItem;
        else st.notebook.unshift(nextItem);
      }
    }
  }

  function getItemRevision(itemKey) {
    const st = getState();
    const meta = st.itemRevisions && st.itemRevisions[itemKey];
    return meta ? Number(meta.rev || 0) : 0;
  }

  function getItemCurrentValue(itemKey) {
    const st = getState();
    if (itemKey === 'profile:studentName') return st.profile.studentName;
    if (itemKey === 'profile:grade') return st.profile.grade;
    if (itemKey === 'profile:streakTarget') return st.profile.streakTarget;
    if (itemKey === 'profile:scheduleMode') return st.profile.scheduleMode;
    if (itemKey === 'tts:settings') return st.ttsSettings || {};
    let m = itemKey.match(/^tts:pronunciation:(.+)$/);
    if (m) return (st.ttsPronunciations && st.ttsPronunciations[m[1]]) || '';
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):block:([A-Za-z0-9_-]+)$/);
    if (m) return !!(st.dailyLogs[m[1]] && st.dailyLogs[m[1]].blocksMap && st.dailyLogs[m[1]].blocksMap[m[2]]);
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):(minutes|dictationCount)$/);
    if (m) return (st.dailyLogs[m[1]] && st.dailyLogs[m[1]][m[2]]) || 0;
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):step:(step1Done|step2Done|step3Done|step4Done)$/);
    if (m) return !!(st.lessonProgress[m[1]] && st.lessonProgress[m[1]][m[2]]);
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):copy:(.+)$/);
    if (m) return (st.lessonProgress[m[1]] && st.lessonProgress[m[1]].copiedWords && st.lessonProgress[m[1]].copiedWords[m[2]]) || 0;
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):char:(.+):(w1|w2|w3|sentence)$/);
    if (m) {
      const cn = st.lessonProgress[m[1]] && st.lessonProgress[m[1]].customCharNotes && st.lessonProgress[m[1]].customCharNotes[m[2]];
      if (!cn) return '';
      if (m[3] === 'sentence') return cn.sentence || '';
      const idx = m[3] === 'w1' ? 0 : m[3] === 'w2' ? 1 : 2;
      return (cn.words && cn.words[idx]) || cn[m[3]] || '';
    }
    m = itemKey.match(/^nb:([A-Za-z0-9_-]+)$/);
    if (m) return st.notebook.find((x) => x.id === m[1]) || st.notebookTombstones[m[1]] || null;
    m = itemKey.match(/^final:essay:([A-Za-z0-9_-]+):(status|draft)$/);
    if (m) return (st.finalReview.essays[m[1]] && st.finalReview.essays[m[1]][m[2]]) || '';
    return null;
  }

  // ---------------- 核心写入入口：本地乐观生效 + 单项操作入队 ----------------
  function commitOp(itemKey, action, value, opts = {}) {
    const st = getState();
    const cfg = loadSyncConfig();
    const baseRevision = opts.baseRevision !== undefined ? Number(opts.baseRevision) : getItemRevision(itemKey);
    const clientTs = opts.clientTs || Date.now();

    // 1. 本地乐观应用（立即响应 UI，离线也能照常完整使用）
    if (action === 'increment') {
      const cur = Number(getItemCurrentValue(itemKey) || 0);
      const delta = Number((value && value.delta) || 0);
      applyItemToState(st, itemKey, Math.max(0, cur + delta), false, undefined);
    } else if (action === 'nb_attempt') {
      const nbId = itemKey.replace(/^nb:/, '');
      const item = st.notebook.find((x) => x.id === nbId);
      if (item) {
        const target = st.profile.streakTarget || 3;
        const nextObj = Object.assign({}, item);
        if (value && value.isCorrect) {
          nextObj.streak = (nextObj.streak || 0) + 1;
          if (nextObj.streak >= target) nextObj.status = 'graduated';
        } else {
          nextObj.streak = 0;
          nextObj.status = 'active';
          nextObj.wrongCount = (nextObj.wrongCount || 1) + 1;
          nextObj.lastWrongDate = (value && value.today) || todayStr();
          if (value && value.reason) nextObj.reason = value.reason;
        }
        nextObj.lastTestedAt = clientTs;
        applyItemToState(st, itemKey, nextObj, false, undefined);
      }
    } else if (action === 'delete' || action === 'nb_delete') {
      applyItemToState(st, itemKey, value, true, undefined);
    } else if (action === 'nb_restore') {
      const nbId = itemKey.replace(/^nb:/, '');
      const prev = st.notebookTombstones[nbId] || st.notebook.find((x) => x.id === nbId) || { id: nbId };
      applyItemToState(st, itemKey, Object.assign({}, prev, { status: 'active', streak: 0 }), false, undefined);
    } else if (action === 'nb_upsert') {
      const nbId = itemKey.replace(/^nb:/, '');
      const prev = st.notebook.find((x) => x.id === nbId) || {};
      applyItemToState(st, itemKey, Object.assign({}, prev, value, { id: nbId }), false, undefined);
    } else {
      applyItemToState(st, itemKey, value, false, undefined);
    }

    persistLocalSnapshot();

    // 2. 若启用了细粒度同步（supabase_v2 / cloudbase_v2 / mock_v2），将该单项操作持久化入队
    let queuedOp = null;
    if ((cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2' || cfg.provider === 'mock_v2') && YW.OpQueue && !opts.localOnly) {
      queuedOp = YW.OpQueue.enqueue(cfg.accountId, cfg.roomId, {
        opId: opts.opId,
        itemKey,
        action,
        value,
        baseRevision,
        clientTs,
        force: !!opts.force,
        label: opts.label || describeItemKey(itemKey)
      });
    }

    notify({ type: 'local_op', itemKey, action, op: queuedOp });
    return queuedOp;
  }

  // ---------------- 应用服务端返回的增量变更（绝不回传，绝不覆盖有待传/冲突的本地输入） ----------------
  function applyServerItems(items, newRoomRevision, opts = {}) {
    const st = getState();
    const cfg = loadSyncConfig();
    const changedKeys = [];
    const skipPending = opts.skipPending !== false;

    (items || []).forEach((it) => {
      if (!it || !it.itemKey) return;
      const hasPending = skipPending && YW.OpQueue && YW.OpQueue.hasPendingForKey(cfg.accountId, cfg.roomId, it.itemKey);
      if (hasPending) {
        // 保留本机未提交编辑，交由队列发送时做服务端冲突检测，仅记录最新房间版本
        return;
      }
      applyItemToState(st, it.itemKey, it.value, !!it.isDeleted, Number(it.revision || 0), {
        updatedAt: it.updatedAt,
        updatedBy: it.updatedBy
      });
      changedKeys.push(it.itemKey);
    });

    if (newRoomRevision !== undefined && Number(newRoomRevision) > Number(st.roomRevision || 0)) {
      st.roomRevision = Number(newRoomRevision);
    }
    persistLocalSnapshot();
    notify({ type: 'remote_applied', changedKeys, roomRevision: st.roomRevision });
    return changedKeys;
  }

  function applyOpReceipt(receipt) {
    if (!receipt || !receipt.itemKey) return;
    const st = getState();
    const cfg = loadSyncConfig();
    // 只有当该 itemKey 队列里没有更新的本地输入时，才把服务端确认值回写到状态树，防止旧回执清掉更新的本地输入
    const stillPending = YW.OpQueue && YW.OpQueue.hasPendingForKey(cfg.accountId, cfg.roomId, receipt.itemKey);
    if (!stillPending) {
      applyItemToState(st, receipt.itemKey, receipt.value, !!receipt.isDeleted, Number(receipt.itemRevision || 0), {
        updatedAt: receipt.serverTime,
        updatedBy: receipt.updatedBy
      });
    } else if (receipt.itemRevision !== undefined) {
      st.itemRevisions[receipt.itemKey] = Object.assign({}, st.itemRevisions[receipt.itemKey], {
        rev: Number(receipt.itemRevision)
      });
    }
    if (receipt.roomRevision !== undefined && Number(receipt.roomRevision) > Number(st.roomRevision || 0)) {
      st.roomRevision = Number(receipt.roomRevision);
    }
    persistLocalSnapshot();
    notify({ type: 'op_confirmed', itemKey: receipt.itemKey, roomRevision: st.roomRevision });
  }

  // 人类可读的字段名（用于冲突弹窗与日志展示）
  function describeItemKey(itemKey) {
    if (!itemKey) return '';
    if (itemKey === 'profile:studentName') return '学生昵称';
    if (itemKey === 'profile:streakTarget') return '积累本连对毕业目标';
    if (itemKey === 'profile:scheduleMode') return '每晚排程模式';
    if (itemKey === 'tts:settings') return 'AI 语音朗读设置';
    let m = itemKey.match(/^tts:pronunciation:(.+)$/);
    if (m) return `生字「${m[1]}」发音纠错`;
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):block:(.+)$/);
    if (m) return `今日打卡（${m[1]} · 任务 ${m[2]}）`;
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):minutes$/);
    if (m) return `今日专注时长（${m[1]}）`;
    m = itemKey.match(/^daily:(\d{4}-\d{2}-\d{2}):dictationCount$/);
    if (m) return `今日听写词数（${m[1]}）`;
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):step:(step\dDone)$/);
    if (m) return `字词四步法步骤（${m[1]} · ${m[2]}）`;
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):copy:(.+)$/);
    if (m) return `抄写次数（${m[1]} · ${m[2]}）`;
    m = itemKey.match(/^lesson:([A-Za-z0-9_-]+):char:(.+):(w1|w2|w3|sentence)$/);
    if (m) return `说文解字${m[3] === 'sentence' ? '造句' : '组词' + m[3].slice(1)}（${m[1]} · ${m[2]}）`;
    m = itemKey.match(/^qj:([^:]+):(.+)$/);
    if (m) return `教材全解过关（${m[1]} · ${m[2]}）`;
    m = itemKey.match(/^nb:(.+)$/);
    if (m) {
      const st = getState();
      const hit = st.notebook.find((x) => x.id === m[1]) || st.notebookTombstones[m[1]];
      return `语文积累本词条${hit && hit.text ? '「' + hit.text + '」' : ' (' + m[1] + ')'}`;
    }
    m = itemKey.match(/^final:essay:([^:]+):(status|draft)$/);
    if (m) return `单元习作${m[2] === 'status' ? '状态' : '范文'}（${m[1]}）`;
    return itemKey;
  }

  // ---------------- 便捷业务方法（全部转成最小粒度 commitOp） ----------------
  function addToNotebook({ text, type = 'word', lessonTitle = '', detail = '', reason = '' }) {
    const cleanText = String(text || '').trim();
    if (!cleanText) return null;
    const st = getState();
    const now = Date.now();
    const existing = st.notebook.find((x) => x.text === cleanText && x.type === type);
    if (existing) {
      // 已存在的错词：发送原子 nb_attempt(isCorrect: false) 或字段补丁
      commitOp(`nb:${existing.id}`, 'nb_attempt', {
        isCorrect: false,
        today: todayStr(),
        reason: reason || '再次出错，回炉巩固'
      }, { label: `积累本回炉「${cleanText}」` });
      return existing;
    }
    const id = uid('nb');
    const item = {
      id,
      text: cleanText,
      type,
      lessonTitle,
      detail,
      wrongCount: 1,
      streak: 0,
      status: 'active',
      reason: reason || '听写/自测筛出，回炉巩固',
      lastWrongDate: todayStr(),
      lastTestedAt: now,
      createdAt: now
    };
    commitOp(`nb:${id}`, 'nb_upsert', item, { baseRevision: 0, label: `新增积累本「${cleanText}」` });
    return item;
  }

  function recordNotebookAttempt(id, isCorrect, reason) {
    const st = getState();
    const item = st.notebook.find((x) => x.id === id);
    if (!item) return false;
    const target = st.profile.streakTarget || 3;
    const willGraduate = isCorrect && ((item.streak || 0) + 1 >= target);
    commitOp(`nb:${id}`, 'nb_attempt', {
      isCorrect: !!isCorrect,
      today: todayStr(),
      reason: reason || ''
    }, { label: `积累本抽测「${item.text}」` });
    return willGraduate;
  }

  function deleteNotebookItem(id) {
    const st = getState();
    const item = st.notebook.find((x) => x.id === id);
    commitOp(`nb:${id}`, 'nb_delete', item || { id }, { label: `删除积累本${item ? '「' + item.text + '」' : ''}` });
  }

  function restoreNotebookItem(id) {
    const st = getState();
    const item = st.notebookTombstones[id] || st.notebook.find((x) => x.id === id);
    commitOp(`nb:${id}`, 'nb_restore', { id }, { label: `恢复积累本${item && item.text ? '「' + item.text + '」' : ''}` });
  }

  // ---------------- 旧版 v1 档案导出 & 差异预览导入（不再参与日常云同步） ----------------
  function stateToItemMap(rawState) {
    const map = {};
    if (!rawState || typeof rawState !== 'object') return map;
    const p = rawState.profile || {};
    if (p.studentName) map['profile:studentName'] = { action: 'set', value: p.studentName };
    if (p.grade) map['profile:grade'] = { action: 'set', value: p.grade };
    if (p.streakTarget) map['profile:streakTarget'] = { action: 'set', value: Number(p.streakTarget) };
    if (p.scheduleMode) map['profile:scheduleMode'] = { action: 'set', value: p.scheduleMode };

    Object.entries(rawState.dailyLogs || {}).forEach(([dt, log]) => {
      if (!log) return;
      if (log.blocksMap) {
        Object.entries(log.blocksMap).forEach(([bid, val]) => {
          map[`daily:${dt}:block:${bid}`] = { action: 'set', value: !!val };
        });
      } else {
        (log.completedBlocks || []).forEach((bid) => {
          map[`daily:${dt}:block:${bid}`] = { action: 'set', value: true };
        });
      }
      if (log.minutes > 0) map[`daily:${dt}:minutes`] = { action: 'set', value: Number(log.minutes) };
      if (log.dictationCount > 0) map[`daily:${dt}:dictationCount`] = { action: 'set', value: Number(log.dictationCount) };
    });

    Object.entries(rawState.lessonProgress || {}).forEach(([lid, lp]) => {
      if (!lp) return;
      ['step1Done', 'step2Done', 'step3Done', 'step4Done'].forEach((sk) => {
        if (lp[sk] !== undefined) map[`lesson:${lid}:step:${sk}`] = { action: 'set', value: !!lp[sk] };
      });
      Object.entries(lp.copiedWords || {}).forEach(([w, cnt]) => {
        map[`lesson:${lid}:copy:${w}`] = { action: 'set', value: Number(cnt) || 0 };
      });
      Object.entries(lp.customCharNotes || {}).forEach(([ch, cn]) => {
        if (!cn) return;
        const wArr = Array.isArray(cn.words) ? cn.words : [cn.w1 || '', cn.w2 || '', cn.w3 || ''];
        if (wArr[0]) map[`lesson:${lid}:char:${ch}:w1`] = { action: 'set', value: wArr[0] };
        if (wArr[1]) map[`lesson:${lid}:char:${ch}:w2`] = { action: 'set', value: wArr[1] };
        if (wArr[2]) map[`lesson:${lid}:char:${ch}:w3`] = { action: 'set', value: wArr[2] };
        if (cn.sentence) map[`lesson:${lid}:char:${ch}:sentence`] = { action: 'set', value: cn.sentence };
      });
    });

    const qp = rawState.quanjieProgress || {};
    ['passedQuestions', 'passedPoly', 'passedSyn', 'passedAnt', 'passedMisread', 'passedYuandi'].forEach((b) => {
      Object.entries(qp[b] || {}).forEach(([id, obj]) => {
        map[`qj:${b}:${id}`] = { action: 'set', value: !!(obj && obj.passed) };
      });
    });

    (rawState.notebook || []).forEach((item) => {
      if (item && item.id && !item.deleted) {
        map[`nb:${item.id}`] = { action: 'nb_upsert', value: item };
      }
    });

    const fr = rawState.finalReview || {};
    if (fr.planDays) map['final:planDays'] = { action: 'set', value: Number(fr.planDays) };
    if (fr.startDate) map['final:startDate'] = { action: 'set', value: fr.startDate };
    Object.entries(fr.recitations || {}).forEach(([id, obj]) => {
      map[`final:recite:${id}`] = { action: 'set', value: !!(obj && obj.passed) };
    });
    Object.entries(fr.extras || {}).forEach(([k, v]) => {
      map[`final:extra:${k}`] = { action: 'set', value: !!v };
    });
    Object.entries(fr.passedTemplates || {}).forEach(([id, v]) => {
      map[`final:tplPass:${id}`] = { action: 'set', value: !!v };
    });
    (fr.customTemplates || []).forEach((t) => {
      if (t && t.id) map[`final:customTpl:${t.id}`] = { action: 'set', value: t };
    });
    Object.entries(fr.essays || {}).forEach(([uidKey, es]) => {
      if (!es) return;
      if (es.status) map[`final:essay:${uidKey}:status`] = { action: 'set', value: es.status };
      if (es.draft) map[`final:essay:${uidKey}:draft`] = { action: 'set', value: es.draft };
    });
    return map;
  }

  function previewLegacyImport(jsonStr) {
    const parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    if (!parsed || typeof parsed !== 'object') throw new Error('备份文件格式不正确');
    const incomingMap = stateToItemMap(parsed);
    const diffs = [];
    Object.entries(incomingMap).forEach(([itemKey, spec]) => {
      const curVal = getItemCurrentValue(itemKey);
      const same = JSON.stringify(curVal) === JSON.stringify(spec.value);
      if (!same) {
        diffs.push({
          itemKey,
          label: describeItemKey(itemKey),
          action: spec.action,
          currentValue: curVal,
          incomingValue: spec.value
        });
      }
    });
    return {
      totalItems: Object.keys(incomingMap).length,
      diffCount: diffs.length,
      diffs,
      raw: parsed
    };
  }

  function applyLegacyImportConfirmed(preview, selectedKeys) {
    const list = (preview && preview.diffs) || [];
    const allow = selectedKeys ? new Set(selectedKeys) : null;
    let count = 0;
    list.forEach((d) => {
      if (allow && !allow.has(d.itemKey)) return;
      commitOp(d.itemKey, d.action, d.incomingValue, { label: '导入：' + d.label });
      count += 1;
    });
    return count;
  }

  function getLegacyLocalBackupIfAny() {
    try {
      const raw = global.localStorage.getItem(LS_LEGACY_V1);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function exportJSON() {
    return JSON.stringify(getState(), null, 2);
  }

  function resetLocalOnly() {
    _state = createEmptyState();
    persistLocalSnapshot();
    const cfg = loadSyncConfig();
    if (YW.OpQueue) YW.OpQueue.clearScope(cfg.accountId, cfg.roomId);
    notify({ type: 'reset' });
    return _state;
  }

  YW.Storage = {
    todayStr,
    uid,
    loadLocalPrefs,
    saveLocalPrefs,
    loadSyncConfig,
    saveSyncConfig,
    computeScope,
    getState,
    subscribe,
    hydrateFromIDB,
    getItemRevision,
    getItemCurrentValue,
    describeItemKey,
    commitOp,
    applyServerItems,
    applyOpReceipt,
    addToNotebook,
    recordNotebookAttempt,
    deleteNotebookItem,
    restoreNotebookItem,
    previewLegacyImport,
    applyLegacyImportConfirmed,
    getLegacyLocalBackupIfAny,
    exportJSON,
    resetLocalOnly
  };
})(window);
