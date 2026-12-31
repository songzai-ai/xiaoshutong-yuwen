/* ==========================================================================
 * 小书童语文工作台 v2.2 — 全局统一自然语音播放器 AudioPlayerService
 * --------------------------------------------------------------------------
 * 1. 全局唯一 HTMLAudioElement：杜绝连点重叠、异步乱序覆盖、切页继续发声
 * 2. 兼容 iOS / iPad / Android / 华为 / Windows / Mac 浏览器与 PWA 首次交互解锁
 * 3. 三级缓存链路：本地 IndexedDB -> CloudBase 云端缓存 -> 腾讯云 TextToVoice
 * 4. 临时链接过期自动续签，断网/未配置/达额度上限时优雅降级系统原生语音
 * 5. 自然断句（<=150字）+ 下一句预加载 + 暂停/继续/上一句/下一句 + 同步高亮
 * 6. 单课 / 单单元离线音频下载、进度回调、取消与失败重试（绝不自动整本合成）
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});

  const DEFAULT_TTS_SETTINGS = {
    aiEnabled: true,             // AI 高清自然语音开关
    audioSourceMode: 'local_ai_cloud', // local_ai_cloud(默认：本地VoiceStudio生成+云存储共享，0费用) | system_only
    localVoiceId: 'teacher_xiaoshutong', // 默认小学语文女老师统一音色
    charVoice: 501002,           // 兼容旧版云端缓存字段
    articleVoice: 403005,        // 兼容旧版云端缓存字段
    ratePreset: 1.0,             // 全局快捷倍速：0.75 / 1.0 / 1.25 / 1.5 / 2.0 / 3.0
    charRate: 0.85,              // 生字/多音字推荐初始语速 0.85×
    wordRate: 0.90,              // 词语/听写推荐初始语速 0.90×
    articleRate: 0.95,           // 句子/课文推荐初始语速 0.95×
    poemRate: 0.88,              // 古诗推荐初始语速 0.88×
    volume: 1.0,                 // 朗读音量（0.2 ~ 1.0）
    repeatCount: 2,              // 听写默认每个词语播放 2 遍
    repeatGapSec: 1.5,           // 听写两遍之间间隔 1.5 秒
    dictationWaitSec: 8,         // 听写等待学生书写 8 秒
    autoCache: true,             // 播放后自动保存到本地 IndexedDB
    fallbackSystemSpeech: true   // 离线/尚未生成时允许系统原生语音临时兜底
  };

  let _audio = null;
  let _currentObjectUrl = '';
  let _playToken = 0;
  let _unlocked = false;

  // 序列播放状态（支持全文朗读、逐句朗读、单句循环、暂停、继续、上一句、下一句）
  let _seqState = {
    active: false,
    paused: false,
    loopCurrent: false,
    ownerId: '',
    items: [],
    index: -1,
    onItem: null,
    onDone: null
  };

  // 离线下载任务状态
  let _downloadState = {
    running: false,
    cancelled: false,
    label: '',
    total: 0,
    done: 0,
    cached: 0,
    synthesized: 0,
    queued: 0,
    failedItems: [],
    currentText: '',
    lastError: ''
  };

  let _cloudUsage = null;
  let _pendingStats = null;
  const _listeners = new Set();
  const _downloadListeners = new Set();

  function emitPlayerState() {
    const snap = getPlayerState();
    _listeners.forEach((fn) => { try { fn(snap); } catch (_) {} });
  }

  function emitDownloadState() {
    const snap = Object.assign({}, _downloadState, { failedItems: _downloadState.failedItems.slice() });
    _downloadListeners.forEach((fn) => { try { fn(snap); } catch (_) {} });
  }

  function subscribe(fn) {
    _listeners.add(fn);
    return () => _listeners.delete(fn);
  }

  function subscribeDownload(fn) {
    _downloadListeners.add(fn);
    return () => _downloadListeners.delete(fn);
  }

  function getPlayerState() {
    return {
      active: _seqState.active,
      paused: _seqState.paused,
      loopCurrent: !!_seqState.loopCurrent,
      ownerId: _seqState.ownerId,
      index: _seqState.index,
      total: _seqState.items.length
    };
  }

  function getDownloadState() {
    return Object.assign({}, _downloadState, { failedItems: _downloadState.failedItems.slice() });
  }

  function getSettings() {
    const st = YW.Storage ? YW.Storage.getState() : {};
    return Object.assign({}, DEFAULT_TTS_SETTINGS, st.ttsSettings || {});
  }

  function getPronunciations() {
    const st = YW.Storage ? YW.Storage.getState() : {};
    return Object.assign({}, st.ttsPronunciations || {});
  }

  function getCustomPinyinForChar(ch) {
    const map = getPronunciations();
    return (map && map[ch]) || '';
  }

  function ensureAudioEl() {
    if (!_audio) {
      _audio = new Audio();
      _audio.preload = 'auto';
      _audio.playsInline = true;
      try { _audio.setAttribute('playsinline', ''); _audio.setAttribute('webkit-playsinline', ''); } catch (_) {}
    }
    return _audio;
  }

  function revokeCurrentUrl() {
    if (_currentObjectUrl) {
      try { URL.revokeObjectURL(_currentObjectUrl); } catch (_) {}
      _currentObjectUrl = '';
    }
  }

  // iOS / Android / Huawei 首次用户交互解锁音频权限（绝不在无交互时自动播放）
  function bindFirstGestureUnlock() {
    const unlock = () => {
      if (_unlocked) return;
      _unlocked = true;
      try {
        const a = ensureAudioEl();
        // 极短静音 data URI 激活媒体元素权限而不发声
        a.muted = true;
        a.src = 'data:audio/mpeg;base64,//uQxAAAAAAAAAAAAAAAAAAAAAAAWGluZwAAAA8AAAACAAACcQCA//////////////////////////////8=';
        const p = a.play();
        if (p && p.then) {
          p.then(() => { a.pause(); a.muted = false; a.removeAttribute('src'); }).catch(() => { a.muted = false; });
        } else {
          a.muted = false;
        }
      } catch (_) {}
    };
    ['pointerdown', 'touchstart', 'click'].forEach((ev) => {
      global.addEventListener(ev, unlock, { once: true, passive: true });
    });
    // 页面隐藏/卸载时立即停止发声
    global.addEventListener('pagehide', () => stop());
  }

  // ---------------- 清理页面杂质 + 150字自然句切分（不读拼音、按钮和说明文字） ----------------
  function cleanSpeechText(raw) {
    let s = String(raw || '').trim();
    // 剔除括号里的纯拼音标注如（bó/báo/bò）或（xíng），保留中文说明
    s = s.replace(/[（(]\s*[a-zA-Zāáǎàōóǒòēéěèīíǐìūúǔùǖǘǚǜü/\s·,，0-9]+\s*[)）]/g, '');
    // 剔除按钮/表情符号
    s = s.replace(/[🔊📢⚠️★☆✓✗▶⏹⏮⏭⏸📻🌱🔥💡📌✏️🎧📘🗂️🎯☁️☀]+/g, '');
    return s.replace(/\s+/g, ' ').trim();
  }

  function splitTextIntoNaturalChunks(rawText, maxChars = 145) {
    const cleaned = cleanSpeechText(rawText);
    if (!cleaned) return [];
    const paragraphs = cleaned.split(/\n+/).map((x) => x.trim()).filter(Boolean);
    const chunks = [];

    paragraphs.forEach((para) => {
      if (para.length <= maxChars) {
        chunks.push(para);
        return;
      }
      // 优先按句号、问号、感叹号切分
      const sentences = para.match(/[^。！？!?]+[。！？!?]?/g) || [para];
      let buf = '';
      sentences.forEach((sent) => {
        const s = sent.trim();
        if (!s) return;
        if (s.length > maxChars) {
          if (buf) { chunks.push(buf); buf = ''; }
          // 单句超长再按分号、逗号切分
          const subParts = s.match(/[^；;，,]+[；;，,]?/g) || [s];
          let subBuf = '';
          subParts.forEach((sp) => {
            if ((subBuf + sp).length <= maxChars) {
              subBuf += sp;
            } else {
              if (subBuf) chunks.push(subBuf);
              if (sp.length > maxChars) {
                for (let k = 0; k < sp.length; k += maxChars) {
                  chunks.push(sp.slice(k, k + maxChars));
                }
                subBuf = '';
              } else {
                subBuf = sp;
              }
            }
          });
          if (subBuf) chunks.push(subBuf);
        } else if ((buf + s).length <= maxChars) {
          buf += s;
        } else {
          if (buf) chunks.push(buf);
          buf = s;
        }
      });
      if (buf) chunks.push(buf);
    });

    return chunks;
  }

  // ---------------- Supabase 直连音频存储与索引（免云函数、零跨域限制、严格家庭 RLS） ----------------
  async function supabaseAudioReq(cfg, relPath, opts = {}, _retried = false) {
    if (cfg.refreshToken && cfg.tokenExpiresAt && Date.now() >= cfg.tokenExpiresAt && !_retried && YW.Sync && YW.Sync.refreshToken) {
      await YW.Sync.refreshToken();
      cfg = YW.Storage.loadSyncConfig();
    }
    const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
    const headers = Object.assign({
      apikey: cfg.supabaseKey || '',
      Authorization: `Bearer ${cfg.accessToken}`
    }, opts.headers || {});
    const res = await fetch(`${base}${relPath}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body
    });
    if (res.status === 401 && !_retried && cfg.refreshToken && YW.Sync && YW.Sync.refreshToken) {
      const ok = await YW.Sync.refreshToken();
      if (ok) return supabaseAudioReq(YW.Storage.loadSyncConfig(), relPath, opts, true);
    }
    return res;
  }

  async function signSupabaseObject(cfg, objectPath) {
    const cleanPath = String(objectPath || '').replace(/^supabase:\/\/tts\//, '').replace(/^pgstore:\/\/tts\//, '').replace(/^\/+/, '');
    if (!cleanPath) return '';
    const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
    const res = await supabaseAudioReq(cfg, `/storage/v1/object/sign/tts/${encodedPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: 3600 })
    });
    if (!res.ok) return '';
    const data = await res.json().catch(() => ({}));
    if (!data || !data.signedURL) return '';
    const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
    return data.signedURL.startsWith('http') ? data.signedURL : `${base}/storage/v1${data.signedURL}`;
  }

  function parseContentRangeTotal(res, fallbackLen) {
    const cr = res.headers && res.headers.get ? res.headers.get('content-range') : '';
    const m = cr && cr.match(/\/(\d+)$/);
    return m ? Number(m[1]) : fallbackLen;
  }

  async function callSupabaseAudioAction(cfg, data) {
    const act = data && data.action;
    if (act === 'getSignedUrl') {
      const signedUrl = await signSupabaseObject(cfg, data.objectPath || data.fileID || '');
      return { ok: !!signedUrl, signedUrl };
    }

    if (act === 'listPending') {
      const [readyRes, pendRes] = await Promise.all([
        supabaseAudioReq(cfg, '/rest/v1/tts_audio_cache?source=eq.local_voicestudio&status=eq.ready&select=id', {
          headers: { Prefer: 'count=exact', Range: '0-0' }
        }),
        supabaseAudioReq(cfg, `/rest/v1/tts_pending_queue?room_id=eq.${encodeURIComponent(cfg.roomId)}&status=eq.pending&select=id`, {
          headers: { Prefer: 'count=exact', Range: '0-0' }
        })
      ]);
      const readyArr = readyRes.ok ? await readyRes.json().catch(() => []) : [];
      const pendArr = pendRes.ok ? await pendRes.json().catch(() => []) : [];
      return {
        ok: true,
        localReadyCount: parseContentRangeTotal(readyRes, Array.isArray(readyArr) ? readyArr.length : 0),
        pendingCount: parseContentRangeTotal(pendRes, Array.isArray(pendArr) ? pendArr.length : 0)
      };
    }

    if (act === 'enqueuePending') {
      const row = {
        id: data.cacheKey,
        room_id: cfg.roomId,
        text: String(data.text || ''),
        pinyin: String(data.pinyin || ''),
        content_type: String(data.contentType || 'sentence'),
        voice_id: String(data.voiceId || 'teacher_xiaoshutong'),
        lesson_id: String(data.lessonId || ''),
        unit_id: String(data.unitId || ''),
        priority: Number(data.priority || 10),
        status: 'pending',
        requested_by: String(cfg.username || cfg.accountId || ''),
        updated_at: new Date().toISOString()
      };
      const r = await supabaseAudioReq(cfg, '/rest/v1/tts_pending_queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(row)
      });
      return { ok: r.ok, queued: r.ok };
    }

    if (act === 'lookupLocalAudio') {
      let row = null;
      // 1. 精准按 cacheKey 查询
      if (data.cacheKey) {
        const r1 = await supabaseAudioReq(cfg, `/rest/v1/tts_audio_cache?id=eq.${encodeURIComponent(data.cacheKey)}&status=eq.ready&limit=1`);
        if (r1.ok) {
          const arr = await r1.json().catch(() => []);
          if (Array.isArray(arr) && arr[0]) row = arr[0];
        }
      }
      // 2. 兜底按 text_hash + pinyin 查询（兼容不同 contentType 复用相同词语/生字音频）
      if (!row && data.textHash) {
        const pyQ = data.pinyin ? `&pinyin=eq.${encodeURIComponent(data.pinyin)}` : '';
        const r2 = await supabaseAudioReq(cfg, `/rest/v1/tts_audio_cache?text_hash=eq.${encodeURIComponent(data.textHash)}${pyQ}&status=eq.ready&order=audio_version.desc&limit=1`);
        if (r2.ok) {
          const arr = await r2.json().catch(() => []);
          if (Array.isArray(arr) && arr[0]) row = arr[0];
        }
      }
      if (row && row.object_path) {
        const signedUrl = await signSupabaseObject(cfg, row.object_path);
        if (signedUrl) {
          return {
            ok: true,
            hit: true,
            signedUrl,
            fileID: row.file_id || `supabase://tts/${row.object_path}`,
            objectPath: row.object_path,
            audioVersion: Number(row.audio_version || 1),
            modelName: row.model_name || '',
            sampleRate: Number(row.sample_rate || 24000),
            durationSec: Number(row.duration_sec || 0),
            source: 'supabase_cache'
          };
        }
      }
      let queued = false;
      if (data.enqueueIfMissing && data.cacheKey && data.text) {
        const qRes = await callSupabaseAudioAction(cfg, Object.assign({}, data, { action: 'enqueuePending' })).catch(() => ({ queued: false }));
        queued = !!(qRes && qRes.queued);
      }
      return { ok: true, hit: false, queued };
    }

    if (act === 'getUsage') {
      return { ok: true, usage: null };
    }

    return { ok: false, error: 'Unsupported audio action' };
  }

  // ---------------- 调用云端音频服务（支持 Supabase 直连 & CloudBase 云函数，不暴露任何服务端密钥） ----------------
  async function callGenerateSpeech(data, _retried) {
    const cfg = YW.Storage ? YW.Storage.loadSyncConfig() : {};
    if (cfg.provider !== 'supabase_v2' && cfg.provider !== 'cloudbase_v2') {
      throw Object.assign(new Error('当前未启用云端音频共享模式'), { code: 'NOT_CLOUDBASE' });
    }
    if (!cfg.accessToken || !cfg.accountId) {
      throw Object.assign(new Error('请先在「离线与云同步」登录家庭账号'), { code: 'UNAUTHORIZED' });
    }
    if (!cfg.roomId) {
      throw Object.assign(new Error('请先绑定家庭房间'), { code: 'NO_ROOM' });
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw Object.assign(new Error('当前处于离线状态'), { code: 'OFFLINE' });
    }
    if (cfg.provider === 'supabase_v2') {
      return callSupabaseAudioAction(cfg, data);
    }

    const payload = Object.assign({}, data, {
      roomId: cfg.roomId,
      _authToken: cfg.accessToken
    });

    // 若页面已显式引入官方 @cloudbase/js-sdk 实例，优先走 SDK callFunction
    if (global.__ywCloudbaseApp && typeof global.__ywCloudbaseApp.callFunction === 'function') {
      const res = await global.__ywCloudbaseApp.callFunction({
        name: 'generateSpeech',
        data: payload,
        parse: true
      });
      const parsed = typeof res.result === 'string' ? JSON.parse(res.result) : res.result;
      return parsed;
    }

    // 否则走 CloudBase 官方 Event Function 网关接口（支持静默刷新 2 小时 JWT）
    if (cfg.refreshToken && cfg.tokenExpiresAt && Date.now() >= cfg.tokenExpiresAt && !_retried && YW.Sync && YW.Sync.refreshToken) {
      await YW.Sync.refreshToken();
    }
    const latestCfg = YW.Storage.loadSyncConfig();
    payload._authToken = latestCfg.accessToken;

    const envId = String(latestCfg.cloudbaseEnvId || '').trim();
    const url = `https://${envId}.api.tcloudbasegateway.com/v1/functions/generateSpeech`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${latestCfg.accessToken}`
      },
      body: JSON.stringify(payload)
    });

    if (res.status === 401 && !_retried && YW.Sync && YW.Sync.refreshToken) {
      const ok = await YW.Sync.refreshToken();
      if (ok) return callGenerateSpeech(data, true);
    }

    const rawText = await res.text();
    let json = null;
    try { json = rawText ? JSON.parse(rawText) : {}; } catch (_) { json = { ok: false, error: rawText }; }

    // 兼容网关外层包装 { result: ... } 或直接返回函数 JSON
    let body = json;
    if (json && json.result !== undefined) {
      body = typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
    }
    if (!res.ok && (!body || body.ok !== true)) {
      throw Object.assign(
        new Error((body && (body.error || body.message)) || `语音云函数调用失败 (${res.status})`),
        { code: (body && body.errorCode) || `HTTP_${res.status}`, status: res.status }
      );
    }
    if (body && body.usage) {
      _cloudUsage = body.usage;
    }
    return body;
  }

  function resolveVoiceForType(contentType, explicitVoice) {
    const s = getSettings();
    if (explicitVoice && YW.AudioCache.VOICE_MAP[Number(explicitVoice)]) {
      return Number(explicitVoice);
    }
    if (['character', 'word', 'polyphone', 'dictation'].includes(contentType)) {
      return Number(s.charVoice || 501002);
    }
    return Number(s.articleVoice || 403005);
  }

  // 解析并准备某段文本的本地 MP3 Blob（严格四级获取优先级，绝不自动调用收费云端 TTS API）：
  //   第一级：设备本地 IndexedDB 缓存
  //   第二级：腾讯云 CloudBase 已有音频（电脑关机也能正常播放！）
  //   第三级：云端尚无音频时自动加入 tts_pending_queue 待电脑下次启动生成
  //   第四级：由调用方按用户设置回退系统原生语音临时朗读
  async function resolveAudioBlob(reqOpts) {
    const settings = getSettings();
    const contentType = reqOpts.contentType || 'sentence';
    const rawText = cleanSpeechText(reqOpts.text);
    if (!rawText) return null;

    // 运用四级发音词典（家长纠错 > 教材拼音 > 多音字/一不变调/轻声/古诗上下文 > 模型自动）
    const parentOverrides = getPronunciations();
    let pinyin = reqOpts.pinyin || '';
    if (YW.PronunciationDict) {
      const plan = YW.PronunciationDict.resolvePronunciationPlan({
        text: rawText,
        contentType,
        pinyin,
        parentOverrides,
        textbookPinyinMap: YW.PINYIN_MAP || {}
      });
      if (!pinyin && plan.pinyin) pinyin = plan.pinyin;
    } else if (!pinyin && (contentType === 'character' || contentType === 'polyphone') && rawText.length === 1) {
      pinyin = getCustomPinyinForChar(rawText) || (YW.PINYIN_MAP && YW.PINYIN_MAP[rawText]) || '';
    }

    const voiceId = reqOpts.localVoiceId || settings.localVoiceId || 'teacher_xiaoshutong';
    const localSpec = YW.AudioCache.computeLocalSpec({
      text: rawText,
      pinyin,
      contentType,
      voiceId
    });

    // ① 第一级：优先检查设备本地 IndexedDB 缓存（本地 AI 新版 key）
    const localHit = await YW.AudioCache.get(localSpec.cacheKey);
    if (localHit && localHit.blob && localHit.blob.size > 0 && !reqOpts.bypassLocal) {
      return {
        blob: localHit.blob,
        source: 'local',
        spec: localSpec,
        fileID: localHit.fileID,
        audioVersion: localHit.audioVersion || 1,
        modelName: localHit.modelName || localSpec.modelName
      };
    }

    // 兼容检查旧版缓存 key（保留用户已缓存离线音频，不浪费流量）
    const voiceType = resolveVoiceForType(contentType, reqOpts.voiceType);
    const legacySpec = YW.AudioCache.computeSpec({
      text: rawText,
      contentType,
      voiceType,
      pinyin,
      ssml: reqOpts.ssml || '',
      speed: 0
    });
    const legacyLocalHit = await YW.AudioCache.get(legacySpec.cacheKey);
    if (legacyLocalHit && legacyLocalHit.blob && legacyLocalHit.blob.size > 0 && !reqOpts.bypassLocal && !navigator.onLine) {
      return { blob: legacyLocalHit.blob, source: 'local_legacy', spec: legacySpec, fileID: legacyLocalHit.fileID };
    }

    // 若用户关闭了 AI 高清语音或当前离线，不调云端
    if ((!settings.aiEnabled || settings.audioSourceMode === 'system_only') && !reqOpts.forceAI) {
      return null;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return null;
    }

    // ② 第二级：查询云端已有音频（Supabase / CloudBase，电脑关机也能播；无音频时自动入待生成队列）
    const resp = await callGenerateSpeech({
      action: 'lookupLocalAudio',
      cacheKey: localSpec.cacheKey,
      text: localSpec.text,
      textHash: localSpec.textHash,
      contentType: localSpec.contentType,
      pinyin: localSpec.pinyin,
      voiceId: localSpec.voiceId,
      lessonId: reqOpts.lessonId || '',
      unitId: reqOpts.unitId || '',
      enqueueIfMissing: reqOpts.enqueueIfMissing !== false,
      allowAnySource: true
    });

    if (!resp || !resp.ok || !resp.hit || !resp.signedUrl) {
      // 云端暂无音频（已自动加入 tts_pending_queue 等电脑下次生成）；若本机有旧版缓存先兜底，否则返回 null 进入第四级系统语音
      if (legacyLocalHit && legacyLocalHit.blob && legacyLocalHit.blob.size > 0) {
        return { blob: legacyLocalHit.blob, source: 'local_legacy', spec: legacySpec, fileID: legacyLocalHit.fileID };
      }
      return { blob: null, queued: !!(resp && resp.queued), source: 'pending_queue', spec: localSpec };
    }

    // ③ 下载 MP3 字节流（临时链接过期自动续签重试 1 次）
    let audioRes = await fetch(resp.signedUrl);
    if ((audioRes.status === 401 || audioRes.status === 403 || audioRes.status === 404) && (resp.objectPath || resp.fileID)) {
      const refreshed = await callGenerateSpeech({ action: 'getSignedUrl', fileID: resp.fileID, objectPath: resp.objectPath });
      if (refreshed && refreshed.ok && refreshed.signedUrl) {
        audioRes = await fetch(refreshed.signedUrl);
      }
    }
    if (!audioRes.ok) {
      throw Object.assign(new Error(`音频下载失败 (${audioRes.status})`), { code: 'AUDIO_DOWNLOAD_FAILED' });
    }
    const blob = await audioRes.blob();

    // ④ 播放前/后自动保存到本地 IndexedDB 离线缓存（记录版本号与模型信息）
    if (settings.autoCache || reqOpts.saveToCache) {
      await YW.AudioCache.put({
        cacheKey: localSpec.cacheKey,
        blob,
        fileID: resp.fileID || '',
        text: localSpec.text,
        contentType: localSpec.contentType,
        voiceId: localSpec.voiceId,
        modelName: resp.modelName || localSpec.modelName,
        audioVersion: Number(resp.audioVersion || 1),
        sampleRate: Number(resp.sampleRate || 24000),
        durationSec: Number(resp.durationSec || 0),
        pinyin: localSpec.pinyin,
        byteSize: blob.size,
        lessonId: reqOpts.lessonId || '',
        unitId: reqOpts.unitId || ''
      });
    }

    return {
      blob,
      source: resp.source || 'cloud_cache',
      spec: localSpec,
      fileID: resp.fileID,
      audioVersion: Number(resp.audioVersion || 1),
      modelName: resp.modelName || localSpec.modelName
    };
  }

  function clampPlaybackRate(rate) {
    const r = Number(rate);
    if (Number.isNaN(r) || r <= 0) return 1.0;
    return Math.max(0.5, Math.min(3.5, r));
  }

  function clampVolume(vol) {
    const v = Number(vol);
    if (Number.isNaN(v)) return 1.0;
    return Math.max(0.1, Math.min(1.0, v));
  }

  function getEffectiveRateForType(contentType, explicitRate) {
    const s = getSettings();
    if (explicitRate !== undefined && explicitRate !== null && explicitRate !== '') {
      return clampPlaybackRate(explicitRate);
    }
    // 组合全局倍速（0.75~3.0×）与按内容类型微调（若音频已按本地基准语速生成，这里以 1.0 为基准或用户显式调整为准）
    const base = Number(s.ratePreset || 1.0);
    if (contentType === 'character' || contentType === 'polyphone') {
      return clampPlaybackRate(base * (Number(s.charRate || 0.85) / 0.85));
    }
    if (contentType === 'word' || contentType === 'dictation') {
      return clampPlaybackRate(base * (Number(s.wordRate || 0.90) / 0.90));
    }
    if (contentType === 'poem') {
      return clampPlaybackRate(base * (Number(s.poemRate || 0.88) / 0.88));
    }
    return clampPlaybackRate(base * (Number(s.articleRate || 0.95) / 0.95));
  }

  function applyPlaybackRate(audioEl, rate) {
    const r = clampPlaybackRate(rate);
    try {
      audioEl.preservesPitch = true;
      audioEl.mozPreservesPitch = true;
      audioEl.webkitPreservesPitch = true;
      audioEl.defaultPlaybackRate = r;
      audioEl.playbackRate = r;
      audioEl.volume = clampVolume(getSettings().volume);
    } catch (_) {}
  }

  function setLivePlaybackRate(rate) {
    if (_audio) applyPlaybackRate(_audio, rate);
  }

  function setLiveVolume(vol) {
    if (_audio) {
      try { _audio.volume = clampVolume(vol); } catch (_) {}
    }
  }

  // ---------------- 播放单段 Blob MP3（受 _playToken 严格保护，支持 0.75~3.0× 保调变速） ----------------
  function playBlobWithToken(blob, token, ratePreset) {
    return new Promise((resolve) => {
      if (token !== _playToken) { resolve(false); return; }
      const a = ensureAudioEl();
      try { a.pause(); } catch (_) {}
      revokeCurrentUrl();

      const rate = clampPlaybackRate(ratePreset !== undefined ? ratePreset : getSettings().ratePreset);
      const url = URL.createObjectURL(blob);
      _currentObjectUrl = url;
      a.src = url;
      a.currentTime = 0;
      applyPlaybackRate(a, rate);

      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        a.onended = null;
        a.onerror = null;
        a.onloadedmetadata = null;
        resolve(ok);
      };

      a.onloadedmetadata = () => applyPlaybackRate(a, rate);
      a.onended = () => done(token === _playToken);
      a.onerror = () => done(false);

      const playPromise = a.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(() => applyPlaybackRate(a, rate)).catch((err) => {
          console.warn('[AudioPlayerService] audio.play() blocked or failed:', err && err.message);
          done(false);
        });
      }
    });
  }

  // ---------------- 公开播放入口：单条朗读（自动按 150 字切分） ----------------
  async function play(reqOpts) {
    const token = ++_playToken;
    stopPlaybackMediaOnly();
    resetSequenceStateSilent();

    const text = cleanSpeechText(reqOpts && reqOpts.text);
    if (!text) return false;

    const chunks = text.length > 145 ? splitTextIntoNaturalChunks(text, 145) : [text];
    if (chunks.length > 1) {
      return playSequence(
        chunks.map((c, idx) => ({
          key: `chunk_${idx}`,
          text: c,
          contentType: reqOpts.contentType || 'sentence',
          voiceType: reqOpts.voiceType,
          ratePreset: reqOpts.ratePreset,
          lessonId: reqOpts.lessonId,
          unitId: reqOpts.unitId
        })),
        { ownerId: reqOpts.ownerId || 'single_long', pauseMs: 180 }
      );
    }

    const settings = getSettings();
    const targetRate = getEffectiveRateForType(reqOpts.contentType || 'sentence', reqOpts.ratePreset);
    try {
      const resolved = await resolveAudioBlob(Object.assign({}, reqOpts, { text: chunks[0] }));
      if (token !== _playToken) return false;
      if (resolved && resolved.blob) {
        return await playBlobWithToken(resolved.blob, token, targetRate);
      }
    } catch (err) {
      if (token !== _playToken) return false;
      if (typeof reqOpts.onError === 'function') reqOpts.onError(err);
      if (reqOpts.noFallback) return false;
    }

    // 第四级：优雅降级系统原生语音（仅当用户开启系统语音兜底时）
    if (token !== _playToken) return false;
    if (settings.fallbackSystemSpeech && YW.Speech && YW.Speech.speakSystemText) {
      const sysRate = Math.max(0.5, Math.min(3.0, Number(targetRate || 1.0)));
      return await YW.Speech.speakSystemText(chunks[0], { rate: sysRate, cancelPrev: true });
    }
    return false;
  }

  // ---------------- 序列朗读（全文/逐句/单句循环/说文解字分段 + 预加载下一句 + 暂停/继续/上下句） ----------------
  async function playSequence(items, opts = {}) {
    const cleanItems = (items || []).filter((x) => x && cleanSpeechText(x.text));
    if (!cleanItems.length) return false;

    const startIndex = Math.max(0, Math.min(cleanItems.length - 1, Number(opts.startIndex || 0)));
    _seqState = {
      active: true,
      paused: false,
      loopCurrent: !!opts.loopCurrent,
      ownerId: opts.ownerId || 'seq',
      items: cleanItems,
      index: startIndex,
      pauseMs: opts.pauseMs !== undefined ? opts.pauseMs : 260,
      onItem: typeof opts.onItem === 'function' ? opts.onItem : null,
      onDone: typeof opts.onDone === 'function' ? opts.onDone : null
    };

    return runSequenceFromIndex(startIndex);
  }

  async function runSequenceFromIndex(startIdx) {
    const token = ++_playToken;
    stopPlaybackMediaOnly();
    _seqState.active = true;
    _seqState.paused = false;

    for (let i = startIdx; i < _seqState.items.length; ) {
      if (token !== _playToken || !_seqState.active) return false;
      _seqState.index = i;
      const item = _seqState.items[i];
      if (_seqState.onItem) _seqState.onItem(i, item);
      emitPlayerState();

      // 预加载下一句（不阻塞当前播放）
      const nextItem = _seqState.items[i + 1];
      if (nextItem && getSettings().aiEnabled && navigator.onLine) {
        resolveAudioBlob(nextItem).catch(() => {});
      }

      // 播放当前句（支持内部超 145 字自动再切）
      const subChunks = cleanSpeechText(item.text).length > 145
        ? splitTextIntoNaturalChunks(item.text, 145)
        : [cleanSpeechText(item.text)];

      for (let j = 0; j < subChunks.length; j++) {
        if (token !== _playToken || !_seqState.active) return false;
        while (_seqState.paused && token === _playToken && _seqState.active) {
          await new Promise((r) => setTimeout(r, 120));
        }
        if (token !== _playToken || !_seqState.active) return false;

        let played = false;
        const curRate = getEffectiveRateForType(item.contentType || 'sentence', item.ratePreset);
        try {
          const resolved = await resolveAudioBlob(Object.assign({}, item, { text: subChunks[j] }));
          if (token !== _playToken) return false;
          if (resolved && resolved.blob) {
            played = await playBlobWithToken(resolved.blob, token, curRate);
          }
        } catch (_) {}

        if (token !== _playToken) return false;
        if (!played && getSettings().fallbackSystemSpeech && YW.Speech && YW.Speech.speakSystemText) {
          const sysRate = Math.max(0.5, Math.min(3.0, Number(curRate || 1.0)));
          await YW.Speech.speakSystemText(subChunks[j], { rate: sysRate, cancelPrev: true });
        }
      }

      if (token !== _playToken || !_seqState.active) return false;
      if (_seqState.loopCurrent) {
        await new Promise((r) => setTimeout(r, Math.max(350, _seqState.pauseMs || 350)));
        continue; // 单句循环：重复当前句直到取消循环或切换下一句
      }
      if (i < _seqState.items.length - 1 && _seqState.pauseMs > 0) {
        await new Promise((r) => setTimeout(r, _seqState.pauseMs));
      }
      i += 1;
    }

    if (token === _playToken) {
      const cb = _seqState.onDone;
      resetSequenceStateSilent();
      emitPlayerState();
      if (cb) cb(true);
      return true;
    }
    return false;
  }

  function setLoopCurrent(flag) {
    _seqState.loopCurrent = !!flag;
    emitPlayerState();
  }

  function pause() {
    if (!_seqState.active || _seqState.paused) return;
    _seqState.paused = true;
    try { if (_audio && !_audio.paused) _audio.pause(); } catch (_) {}
    try { if (global.speechSynthesis && global.speechSynthesis.speaking) global.speechSynthesis.pause(); } catch (_) {}
    emitPlayerState();
  }

  function resume() {
    if (!_seqState.active || !_seqState.paused) return;
    _seqState.paused = false;
    try {
      if (_audio && _audio.src && _audio.paused && _audio.currentTime > 0) {
        _audio.play().catch(() => {});
      }
    } catch (_) {}
    try { if (global.speechSynthesis && global.speechSynthesis.paused) global.speechSynthesis.resume(); } catch (_) {}
    emitPlayerState();
  }

  function prev() {
    if (!_seqState.active || !_seqState.items.length) return;
    const nextIdx = Math.max(0, _seqState.index - 1);
    runSequenceFromIndex(nextIdx);
  }

  function next() {
    if (!_seqState.active || !_seqState.items.length) return;
    const nextIdx = Math.min(_seqState.items.length - 1, _seqState.index + 1);
    runSequenceFromIndex(nextIdx);
  }

  function stopPlaybackMediaOnly() {
    try {
      if (_audio) {
        _audio.onended = null;
        _audio.onerror = null;
        _audio.pause();
        _audio.removeAttribute('src');
        _audio.load();
      }
    } catch (_) {}
    revokeCurrentUrl();
    try { if (global.speechSynthesis) global.speechSynthesis.cancel(); } catch (_) {}
  }

  function resetSequenceStateSilent() {
    _seqState.active = false;
    _seqState.paused = false;
    _seqState.ownerId = '';
    _seqState.items = [];
    _seqState.index = -1;
    _seqState.onItem = null;
    _seqState.onDone = null;
  }

  function stop() {
    _playToken += 1;
    stopPlaybackMediaOnly();
    resetSequenceStateSilent();
    emitPlayerState();
  }

  // ---------------- 听写专用：整词一次合成，复播直接复用本地音频 ----------------
  async function playDictationWord(word, opts = {}) {
    const token = ++_playToken;
    stopPlaybackMediaOnly();
    resetSequenceStateSilent();

    const s = getSettings();
    const repeatCount = Math.max(1, Math.min(5, Number(opts.repeatCount || s.repeatCount || 2)));
    const repeatGapMs = Math.max(500, Math.round(Number(opts.repeatGapSec !== undefined ? opts.repeatGapSec : s.repeatGapSec) * 1000));
    const cleanWord = cleanSpeechText(word);
    if (!cleanWord) return false;

    let cachedBlob = null;
    try {
      const resolved = await resolveAudioBlob({
        text: cleanWord,
        contentType: 'dictation',
        voiceType: opts.voiceType,
        ratePreset: opts.ratePreset,
        lessonId: opts.lessonId,
        unitId: opts.unitId,
        saveToCache: true
      });
      if (token !== _playToken) return false;
      if (resolved && resolved.blob) cachedBlob = resolved.blob;
    } catch (_) {}

    const targetRate = opts.ratePreset !== undefined ? opts.ratePreset : s.ratePreset;
    for (let r = 0; r < repeatCount; r++) {
      if (token !== _playToken) return false;
      if (cachedBlob) {
        await playBlobWithToken(cachedBlob, token, targetRate);
      } else if (s.fallbackSystemSpeech && YW.Speech && YW.Speech.speakSystemText) {
        const sysRate = Math.max(0.5, Math.min(3.0, Number(targetRate || 1.0)));
        await YW.Speech.speakSystemText(cleanWord, { rate: sysRate, cancelPrev: true });
      }
      if (token !== _playToken) return false;
      if (r < repeatCount - 1) {
        await new Promise((res) => setTimeout(res, repeatGapMs));
      }
    }
    return token === _playToken;
  }

  // ---------------- 云端本地音频就绪数 & 待电脑生成队列统计 + 家长纠错重生成入队 ----------------
  async function fetchPendingStats() {
    try {
      const resp = await callGenerateSpeech({ action: 'listPending' });
      if (resp && resp.ok) {
        _pendingStats = resp;
        return _pendingStats;
      }
    } catch (_) {}
    return _pendingStats;
  }

  function getCachedPendingStats() {
    return _pendingStats;
  }

  async function requestPronunciationRegenerate({ text, pinyin = '', contentType = 'character' }) {
    const cleanText = cleanSpeechText(text);
    if (!cleanText) return false;
    const s = getSettings();
    const spec = YW.AudioCache.computeLocalSpec({
      text: cleanText,
      pinyin,
      contentType,
      voiceId: s.localVoiceId || 'teacher_xiaoshutong'
    });
    // 清除本机旧缓存，避免继续播放旧发音
    await YW.AudioCache.remove(spec.cacheKey);
    try {
      await callGenerateSpeech({
        action: 'enqueuePending',
        cacheKey: spec.cacheKey,
        text: spec.text,
        pinyin: spec.pinyin,
        contentType: spec.contentType,
        voiceId: spec.voiceId,
        priority: 100
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------------- 当月云端语音合成额度统计 ----------------
  async function fetchCloudUsage() {
    try {
      const resp = await callGenerateSpeech({ action: 'getUsage' });
      if (resp && resp.ok && resp.usage) {
        _cloudUsage = resp.usage;
        return _cloudUsage;
      }
    } catch (_) {}
    return _cloudUsage;
  }

  function getCachedCloudUsage() {
    return _cloudUsage;
  }

  // ---------------- 单课 / 单单元离线音频打包下载（带进度、取消、失败重试） ----------------
  function collectLessonAudioTasks(lessonId) {
    const lesson = (YW.INDEX && YW.INDEX.lessonMap && YW.INDEX.lessonMap[lessonId]) || null;
    if (!lesson) return [];
    const tasks = [];
    const seen = new Set();
    const pushTask = (item) => {
      const t = cleanSpeechText(item.text);
      if (!t) return;
      const key = `${item.contentType}|${item.pinyin || ''}|${t}`;
      if (seen.has(key)) return;
      seen.add(key);
      tasks.push(Object.assign({}, item, { text: t, lessonId: lesson.id, unitId: lesson.unitId }));
    };

    const readMap = {};
    (lesson.readChars || []).forEach((r) => { readMap[r.c] = r; });
    const allChars = [];
    (lesson.writeChars || []).forEach((c) => allChars.push(c));
    (lesson.readChars || []).forEach((r) => { if (!allChars.includes(r.c)) allChars.push(r.c); });

    // 1. 生字 + 多音字读音 + 词语表
    allChars.forEach((ch) => {
      const py = getCustomPinyinForChar(ch) || (readMap[ch] && readMap[ch].p) || (YW.PINYIN_MAP && YW.PINYIN_MAP[ch]) || '';
      pushTask({ text: ch, contentType: 'character', pinyin: py, label: `生字「${ch}」` });
      const dict = YW.CHAR_DICT && YW.CHAR_DICT[ch];
      if (dict && Array.isArray(dict.polyphones)) {
        dict.polyphones.forEach((pp) => {
          pushTask({ text: ch, contentType: 'polyphone', pinyin: pp.p, label: `多音字「${ch}(${pp.p})」` });
        });
      }
      if (dict && Array.isArray(dict.meanings) && dict.meanings[0]) {
        const m0 = dict.meanings[0];
        pushTask({ text: m0.w, contentType: 'word', label: `重点词「${m0.w}」` });
        if (m0.ex) pushTask({ text: m0.ex, contentType: 'sentence', label: `造句「${m0.w}」` });
      }
    });
    (lesson.words || []).forEach((w) => {
      pushTask({ text: w, contentType: 'dictation', label: `听写词「${w}」` });
    });

    return tasks;
  }

  function collectUnitAudioTasks(unitId) {
    const unit = (YW.UNITS || []).find((u) => u.id === unitId);
    if (!unit) return [];
    const tasks = [];
    (unit.lessons || []).forEach((l) => {
      collectLessonAudioTasks(l.id).forEach((t) => tasks.push(t));
    });
    // 加上本单元必背课文/古诗段落
    const unitLabel = `第${['', '一', '二', '三', '四', '五', '六', '七', '八'][unit.num] || unit.num}单元`;
    (YW.RECITATIONS || []).forEach((rec) => {
      if (rec.unit === unitLabel) {
        (rec.lines || []).forEach((ln, idx) => {
          splitTextIntoNaturalChunks(ln, 145).forEach((ch) => {
            tasks.push({ text: ch, contentType: rec.author === '课文必背' ? 'article' : 'poem', unitId: unit.id, label: `${rec.title} 第${idx + 1}句` });
          });
        });
      }
    });
    return tasks;
  }

  function collectTextbookAudioTasks() {
    const tasks = [];
    const seen = new Set();
    (YW.UNITS || []).forEach((u) => {
      collectUnitAudioTasks(u.id).forEach((t) => {
        const k = `${t.contentType}|${t.pinyin || ''}|${t.text}`;
        if (!seen.has(k)) {
          seen.add(k);
          tasks.push(t);
        }
      });
    });
    return tasks;
  }

  async function runDownloadTasks(label, tasks) {
    if (_downloadState.running) return false;
    _downloadState = {
      running: true,
      cancelled: false,
      label,
      total: tasks.length,
      done: 0,
      cached: 0,
      synthesized: 0,
      queued: 0,
      failedItems: [],
      currentText: '',
      lastError: ''
    };
    emitDownloadState();

    for (let i = 0; i < tasks.length; i++) {
      if (_downloadState.cancelled) break;
      const t = tasks[i];
      _downloadState.currentText = t.label || t.text;
      emitDownloadState();
      try {
        const res = await resolveAudioBlob(Object.assign({}, t, { forceAI: true, saveToCache: true, enqueueIfMissing: true }));
        if (res && res.source === 'local') _downloadState.cached += 1;
        else if (res && res.blob) _downloadState.synthesized += 1;
        else if (res && res.queued) _downloadState.queued += 1;
      } catch (err) {
        _downloadState.failedItems.push(Object.assign({}, t, { error: err.message }));
        _downloadState.lastError = err.message || '下载失败';
        if (['UNAUTHORIZED', 'NO_ROOM', 'CONFIG_MISSING'].includes(err.code)) {
          _downloadState.done = i + 1;
          break;
        }
      }
      _downloadState.done = i + 1;
      emitDownloadState();
      await new Promise((r) => setTimeout(r, 60));
    }

    _downloadState.running = false;
    _downloadState.currentText = '';
    emitDownloadState();
    return _downloadState.failedItems.length === 0;
  }

  function downloadLessonAudio(lessonId, title) {
    const tasks = collectLessonAudioTasks(lessonId);
    return runDownloadTasks(`本课离线音频（${title || lessonId}）`, tasks);
  }

  function downloadUnitAudio(unitId, title) {
    const tasks = collectUnitAudioTasks(unitId);
    return runDownloadTasks(`本单元离线音频（${title || unitId}）`, tasks);
  }

  function downloadTextbookAudio() {
    const tasks = collectTextbookAudioTasks();
    return runDownloadTasks('整册教材离线音频（四年级上册）', tasks);
  }

  function retryFailedDownload() {
    if (_downloadState.running || !_downloadState.failedItems.length) return false;
    const retryList = _downloadState.failedItems.slice();
    return runDownloadTasks(`重试失败项（${retryList.length} 条）`, retryList);
  }

  function cancelDownload() {
    if (_downloadState.running) {
      _downloadState.cancelled = true;
      emitDownloadState();
    }
  }

  bindFirstGestureUnlock();

  YW.AudioPlayerService = {
    DEFAULT_TTS_SETTINGS,
    play,
    playSequence,
    playDictationWord,
    setLivePlaybackRate,
    setLiveVolume,
    setLoopCurrent,
    pause,
    resume,
    prev,
    next,
    stop,
    getPlayerState,
    getSettings,
    getPronunciations,
    getCustomPinyinForChar,
    cleanSpeechText,
    splitTextIntoNaturalChunks,
    fetchCloudUsage,
    getCachedCloudUsage,
    fetchPendingStats,
    getCachedPendingStats,
    requestPronunciationRegenerate,
    downloadLessonAudio,
    downloadUnitAudio,
    downloadTextbookAudio,
    retryFailedDownload,
    cancelDownload,
    getDownloadState,
    subscribe,
    subscribeDownload
  };
})(window);
