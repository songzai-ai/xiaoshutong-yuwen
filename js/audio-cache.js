/* ==========================================================================
 * 小书童语文工作台 v2.2 — 本地离线音频缓存（IndexedDB）与 TTS 规则镜像
 * --------------------------------------------------------------------------
 * - 纯 JS SHA-256（与服务端 Node crypto 100% 一致，兼容 HTTPS / HTTP / file://）
 * - 缓存标识由：文本 + 指定拼音 + 实际音色ID + 腾讯云Speed + SSML + 规则版本 共同决定
 * - 同字不同读音（如 行 xing2 / 行 hang2）严格分别缓存
 * - 支持查看占用空间、按课/单元统计、离线直读与一键清理
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});

  const DB_NAME = 'yw_tts_audio_cache_v1';
  const STORE_NAME = 'audios';
  const RULE_VERSION = 'v1';
  const LOCAL_RULE_VERSION = 'v3_local_ai';

  const LOCAL_MODEL_BY_TYPE = {
    character: 'cosyvoice',
    polyphone: 'cosyvoice',
    word: 'cosyvoice',
    dictation: 'cosyvoice',
    sentence: 'voxcpm2',
    poem: 'voxcpm2',
    article: 'voxcpm2',
    story: 'voxcpm2'
  };

  const LOCAL_VOICES = [
    {
      id: 'teacher_xiaoshutong',
      name: '小学语文老师·小书童',
      desc: '温柔清晰自然女老师（CosyVoice 3 字词 + VoxCPM2 课文古诗统一音色）',
      models: 'CosyVoice 3 + VoxCPM2'
    }
  ];

  const VOICES = [
    { id: 403005, name: '云雅琴', desc: '沉稳女老师', supportsSSML: false, group: 'article' },
    { id: 403004, name: '云大川', desc: '活力男老师', supportsSSML: false, group: 'article' },
    { id: 402001, name: '云小团', desc: '温柔甜美女声', supportsSSML: false, group: 'article' },
    { id: 501002, name: '智菊', desc: '阅读女声（支持拼音SSML）', supportsSSML: true, group: 'char' },
    { id: 501000, name: '智斌', desc: '阅读男声（支持拼音SSML）', supportsSSML: true, group: 'char' },
    { id: 501003, name: '智宇', desc: '阅读男声（支持拼音SSML）', supportsSSML: true, group: 'char' }
  ];

  const VOICE_MAP = {};
  VOICES.forEach((v) => { VOICE_MAP[v.id] = v; });

  const SSML_FALLBACK_VOICE = 501002; // 智菊

  const DEFAULT_VOICE_BY_TYPE = {
    character: 501002,
    word: 501002,
    polyphone: 501002,
    dictation: 501002,
    sentence: 403005,
    article: 403005,
    story: 403005,
    poem: 403005
  };

  const TONE_MAP = {
    'ā': ['a', 1], 'á': ['a', 2], 'ǎ': ['a', 3], 'à': ['a', 4],
    'ō': ['o', 1], 'ó': ['o', 2], 'ǒ': ['o', 3], 'ò': ['o', 4],
    'ē': ['e', 1], 'é': ['e', 2], 'ě': ['e', 3], 'è': ['e', 4],
    'ī': ['i', 1], 'í': ['i', 2], 'ǐ': ['i', 3], 'ì': ['i', 4],
    'ū': ['u', 1], 'ú': ['u', 2], 'ǔ': ['u', 3], 'ù': ['u', 4],
    'ǖ': ['v', 1], 'ǘ': ['v', 2], 'ǚ': ['v', 3], 'ǜ': ['v', 4],
    'ü': ['v', 0]
  };

  // ---------------- 纯 JS UTF-8 SHA-256（与 Node crypto 100% 比特等价） ----------------
  function sha256Hex(str) {
    const utf8 = unescape(encodeURIComponent(String(str)));
    const len = utf8.length;
    const words = [];
    for (let i = 0; i < len; i++) {
      words[i >> 2] |= utf8.charCodeAt(i) << (24 - (i % 4) * 8);
    }
    words[len >> 2] |= 0x80 << (24 - (len % 4) * 8);
    words[(((len + 8) >> 6) << 4) + 15] = len * 8;

    const H = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const w = new Array(64);
    for (let i = 0; i < words.length; i += 16) {
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let j = 0; j < 64; j++) {
        if (j < 16) {
          w[j] = words[i + j] | 0;
        } else {
          const w15 = w[j - 15], w2 = w[j - 2];
          const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
          const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
          w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
        }
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[j] + w[j]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map((v) => ('00000000' + (v >>> 0).toString(16)).slice(-8)).join('');
  }

  function normalizePinyinToNumTone(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (/^[a-z]{1,6}[1-5]$/.test(s)) return s;
    let tone = 5;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (TONE_MAP[ch]) {
        out += TONE_MAP[ch][0];
        if (TONE_MAP[ch][1] > 0) tone = TONE_MAP[ch][1];
      } else if (/[a-z]/.test(ch)) {
        out += ch;
      }
    }
    return out ? `${out}${tone}` : '';
  }

  const SPEED_OPTIONS = [
    { value: 0.75, label: '0.75× 慢速陪读' },
    { value: 1.0, label: '1.0× 正常语速（推荐）' },
    { value: 1.25, label: '1.25× 轻快复习' },
    { value: 1.5, label: '1.5× 快速复习' },
    { value: 2.0, label: '2.0× 双倍速刷听' },
    { value: 3.0, label: '3.0× 极速过一遍' }
  ];

  function mapRateToTencentSpeed(ratePreset) {
    const r = Number(ratePreset);
    if (Number.isNaN(r)) return 0;
    if (r <= 0.65) return -2;
    if (r <= 0.88) return -1;
    if (r <= 1.1) return 0;
    if (r <= 1.35) return 1;
    if (r <= 1.75) return 2;
    if (r <= 2.25) return 4;
    return 6;
  }

  function escapeXml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function computeSpec({ text, contentType = 'sentence', voiceType, pinyin = '', ssml = '', ratePreset = 1.0, speed }) {
    const cleanText = String(text || '').trim();
    const cType = DEFAULT_VOICE_BY_TYPE[contentType] ? contentType : 'sentence';
    const numPinyin = normalizePinyinToNumTone(pinyin);
    const requestedVoice = VOICE_MAP[Number(voiceType)] ? Number(voiceType) : DEFAULT_VOICE_BY_TYPE[cType];

    let finalSSML = String(ssml || '').trim();
    if (!finalSSML && numPinyin && cleanText.length <= 4) {
      finalSSML = `<speak><phoneme alphabet="py" ph="${escapeXml(numPinyin)}">${escapeXml(cleanText)}</phoneme></speak>`;
    }
    const needsSSML = !!finalSSML;

    let effectiveVoice = requestedVoice;
    let autoSwitchedForSSML = false;
    if (needsSSML && !VOICE_MAP[effectiveVoice].supportsSSML) {
      effectiveVoice = SSML_FALLBACK_VOICE;
      autoSwitchedForSSML = true;
    }

    const tencentSpeed = speed !== undefined && speed !== null ? Number(speed) : mapRateToTencentSpeed(ratePreset);
    const cacheIdentity = JSON.stringify({
      text: cleanText,
      pinyin: numPinyin,
      voiceType: effectiveVoice,
      speed: tencentSpeed,
      ssml: finalSSML,
      ruleVersion: RULE_VERSION
    });
    const cacheKey = sha256Hex(cacheIdentity);

    return {
      text: cleanText,
      contentType: cType,
      pinyin: numPinyin,
      ssml: finalSSML,
      requestedVoice,
      voiceType: effectiveVoice,
      autoSwitchedForSSML,
      speed: tencentSpeed,
      ruleVersion: RULE_VERSION,
      cacheKey
    };
  }

  /**
   * 本地 AI（VoiceStudio + CosyVoice 3 + VoxCPM2）统一缓存标识
   * 与 local-tts-studio/lib/textbook-extractor.js 100% 比特一致，保证本地生成一次、多端共享命中！
   */
  function computeLocalSpec({ text, pinyin = '', contentType = 'sentence', voiceId = 'teacher_xiaoshutong', modelName = '' }) {
    const cleanText = String(text || '').trim();
    const cType = LOCAL_MODEL_BY_TYPE[contentType] ? contentType : 'sentence';
    const model = modelName || LOCAL_MODEL_BY_TYPE[cType] || 'cosyvoice';
    const normPy = pinyin && !String(pinyin).includes(':')
      ? normalizePinyinToNumTone(pinyin)
      : String(pinyin || '').trim().toLowerCase();
    const textHash = sha256Hex(cleanText).slice(0, 32);
    const canonicalIdentity = JSON.stringify({
      text: cleanText,
      pinyin: normPy,
      contentType: cType,
      voiceId: String(voiceId || 'teacher_xiaoshutong'),
      modelName: model,
      ruleVersion: LOCAL_RULE_VERSION
    });
    const cacheKey = sha256Hex(canonicalIdentity);
    return {
      text: cleanText,
      textHash,
      pinyin: normPy,
      contentType: cType,
      voiceId: String(voiceId || 'teacher_xiaoshutong'),
      modelName: model,
      ruleVersion: LOCAL_RULE_VERSION,
      cacheKey
    };
  }

  // ---------------- IndexedDB 存储实现 ----------------
  let _dbPromise = null;

  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB 不可用'));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' });
          store.createIndex('lessonId', 'lessonId', { unique: false });
          store.createIndex('unitId', 'unitId', { unique: false });
          store.createIndex('contentType', 'contentType', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _dbPromise;
  }

  async function get(cacheKey) {
    if (!cacheKey) return null;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(cacheKey);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function has(cacheKey) {
    const rec = await get(cacheKey);
    return !!(rec && rec.blob);
  }

  async function put(record) {
    if (!record || !record.cacheKey || !record.blob) return false;
    try {
      const db = await openDB();
      const now = Date.now();
      const payload = Object.assign({
        createdAt: now,
        lastAccessedAt: now,
        byteSize: record.blob.size || 0,
        lessonId: '',
        unitId: ''
      }, record, { lastAccessedAt: now });
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(payload);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (_) {
      return false;
    }
  }

  async function remove(cacheKey) {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(cacheKey);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (_) {
      return false;
    }
  }

  async function getStats() {
    const stats = { count: 0, totalBytes: 0, byType: {}, byLesson: {}, byUnit: {} };
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) { resolve(); return; }
          const v = cursor.value;
          const sz = Number(v.byteSize || (v.blob && v.blob.size) || 0);
          stats.count += 1;
          stats.totalBytes += sz;
          const ct = v.contentType || 'other';
          stats.byType[ct] = (stats.byType[ct] || 0) + 1;
          if (v.lessonId) stats.byLesson[v.lessonId] = (stats.byLesson[v.lessonId] || 0) + 1;
          if (v.unitId) stats.byUnit[v.unitId] = (stats.byUnit[v.unitId] || 0) + 1;
          cursor.continue();
        };
        req.onerror = () => resolve();
      });
    } catch (_) {}
    return stats;
  }

  async function clearAll() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (_) {
      return false;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  YW.AudioCache = {
    VOICES,
    VOICE_MAP,
    LOCAL_VOICES,
    LOCAL_MODEL_BY_TYPE,
    LOCAL_RULE_VERSION,
    SPEED_OPTIONS,
    DEFAULT_VOICE_BY_TYPE,
    SSML_FALLBACK_VOICE,
    RULE_VERSION,
    sha256Hex,
    normalizePinyinToNumTone,
    mapRateToTencentSpeed,
    computeSpec,
    computeLocalSpec,
    get,
    has,
    put,
    remove,
    getStats,
    clearAll,
    formatBytes
  };
})(window);
