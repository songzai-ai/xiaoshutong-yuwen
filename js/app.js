/* ==========================================================================
 * 小学生语文预习·复习网页工作台 — 主应用逻辑
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = global.YW;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  // 本地 UI 临时状态（无需持久化到云端）
  const ui = {
    tab: 'desk', // desk | words | dictation | quanjie | notebook | final | sync
    wordStep: 1, // 1..4
    selectedChar: null,
    selectedCopyWord: null,
    shuowenSpeaking: false,
    shuowenAutoLesson: false,
    shuowenRate: 1.0,
    shuowenActiveSeg: null,
    activeStrokeStep: -1,
    quanjieSub: 'questions', // questions | poly | syn | misread | yuandi
    polyQuizMode: true,
    synRevealMap: {},
    qaRevealMap: {},
    yuandiMask: false,
    misreadPicked: {},
    notebookFilterStatus: 'active', // active | graduated | all
    notebookFilterType: 'all',
    finalSub: 'base', // base | recite | reading | essay | extra
    reciteMaskMap: {},
    recitePlay: { recId: '', lineIdx: -1, paused: false, loopCurrent: false },
    tplRevealMap: {},
    // 听写会话状态（默认每词 2 遍，两遍间隔 1.5 秒，书写等待 8 秒）
    dict: {
      source: 'lesson', // lesson | unit | notebook | half1 | half2 | all20
      lessonId: 'l1',
      unitId: 'u1',
      blindMode: true,
      rate: 1.0,
      repeats: 2,
      intervalSec: 8, // 0 = 手动下一个；默认 8 秒书写等待
      queue: [], // [{ word, lessonTitle, notebookId? }]
      index: 0,
      revealed: false,
      running: false,
      paused: false,
      results: {}, // index -> 'right' | 'wrong'
      autoTimer: null
    },
    voiceCacheStats: null,
    voiceUsage: null,
    voicePendingStats: null,
    voiceDlLessonId: 'l1',
    voiceDlUnitId: 'u1',
    // 专注计时器
    timer: {
      totalSec: 25 * 60,
      remainSec: 25 * 60,
      running: false,
      intervalId: null
    },
    tianziPad: null,
    morningModal: {
      open: false,
      items: [],
      index: 0,
      pad: null
    },
    conflictModalOpen: false,
    fontPopoverOpen: false,
    importPreview: null,
    isComposing: false,
    pendingRemoteRefresh: false,
    autoSaveTimers: {}
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg, type = '') {
    const root = $('#toastRoot');
    if (!root) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 0.2s';
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  function getUnit(unitId) {
    const prefs = YW.Storage.loadLocalPrefs();
    const id = unitId || prefs.currentUnitId || 'u1';
    return YW.INDEX.unitsById[id] || YW.UNITS[0];
  }

  function getLesson(lessonId) {
    const prefs = YW.Storage.loadLocalPrefs();
    const id = lessonId || prefs.currentLessonId || 'l1';
    return YW.INDEX.lessonsById[id] || YW.INDEX.allLessons[0];
  }

  function updateNavBadges() {
    const st = YW.Storage.getState();
    const activeNb = st.notebook.filter((x) => x.status === 'active').length;
    const badge = $('#navNotebookBadge');
    if (badge) {
      badge.textContent = String(activeNb);
      badge.style.display = activeNb > 0 ? 'inline-block' : 'none';
    }
    $$('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === ui.tab);
    });
  }

  function updateSyncPill(status) {
    const pill = $('#syncStatusPill');
    const txt = $('#syncStatusText');
    if (pill && txt) {
      pill.dataset.mode = status.mode || 'local';
      txt.textContent = status.message || '本地离线就绪';
    }
    const cfBtn = $('#btnConflictPill');
    if (cfBtn) {
      const cnt = Number(status.conflictCount || 0);
      cfBtn.style.display = cnt > 0 ? 'inline-flex' : 'none';
      cfBtn.textContent = `⚠️ 冲突 (${cnt})`;
    }
  }

  function switchTab(tabName) {
    stopShuowenVoice();
    stopDictationAuto();
    if (YW.AudioPlayerService) YW.AudioPlayerService.stop();
    ui.recitePlay = { recId: '', lineIdx: -1, paused: false };
    if (ui.tianziPad) {
      ui.tianziPad.destroy();
      ui.tianziPad = null;
    }
    ui.tab = tabName;
    if (tabName === 'voice') {
      refreshVoicePanelData();
    }
    updateNavBadges();
    renderMain();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ========================================================================
  // 语音版「说文解字」分段播报与高亮控制
  // ========================================================================
  function stopShuowenVoice() {
    ui.shuowenSpeaking = false;
    ui.shuowenAutoLesson = false;
    ui.shuowenActiveSeg = null;
    YW.Speech.stop();
    updateShuowenHighlightDOM();
  }

  function updateShuowenHighlightDOM() {
    $$('[data-seg]').forEach((el) => {
      el.classList.toggle('speaking-active', el.dataset.seg === ui.shuowenActiveSeg);
    });
    const bar = $('#voiceStoryBar');
    if (bar) bar.classList.toggle('playing', ui.shuowenSpeaking);
    const btn = $('#btnSpeakShuowen');
    if (btn) btn.textContent = ui.shuowenSpeaking ? '⏹ 停止讲解' : '🔊 语音说文解字（听老师讲）';
    const autoBtn = $('#btnSpeakLessonAll');
    if (autoBtn) autoBtn.textContent = ui.shuowenAutoLesson ? '⏹ 停止连讲' : '📻 连讲本课全部生字';
  }

  function updateStrokeStepDOM(idx) {
    ui.activeStrokeStep = idx;
    $$('.stroke-step-box').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.idx) === idx);
    });
    const badge = $('#strokeLiveBadge');
    if (badge && ui.selectedChar) {
      const meta = YW.HANZI_META && YW.HANZI_META[ui.selectedChar];
      const names = (meta && meta.orderNames) || [];
      if (idx >= 0 && idx < names.length) {
        const nm = YW.HanziHelper ? YW.HanziHelper.cleanStrokeName(names[idx]) : names[idx];
        badge.textContent = `当前第 ${idx + 1} / ${names.length} 笔：${nm}`;
      } else if (meta && meta.strokes) {
        badge.textContent = `共 ${meta.strokes} 画 · 点击播放笔顺动画或单步笔画`;
      }
    }
  }

  function getCharFullInfo(ch, lesson, unit) {
    const meta = (YW.HANZI_META && YW.HANZI_META[ch]) || {};
    const dict = (YW.CHAR_DICT && YW.CHAR_DICT[ch]) || null;
    const presetNote = lesson && lesson.charNotes && lesson.charNotes[ch];
    const cleanOrder = (meta.orderNames || []).map((n) => (YW.HanziHelper ? YW.HanziHelper.cleanStrokeName(n) : n));
    const miswriteTip = unit ? (unit.easyMiswrite || []).find((m) => m.char === ch) : null;
    const misreadTip = unit ? (unit.easyMisread || []).find((m) => m.target === ch) : null;

    const meanings = (dict && Array.isArray(dict.meanings) && dict.meanings.length)
      ? dict.meanings
      : (presetNote && presetNote.words ? presetNote.words.map((w) => ({ s: '常用义项', w, m: `包含“${ch}”字的常用词语` })) : []);
    const polyphones = (dict && Array.isArray(dict.polyphones) && dict.polyphones.length)
      ? dict.polyphones
      : [];

    return {
      radical: meta.radical || (presetNote && presetNote.radical) || '',
      struct: meta.struct || (presetNote && presetNote.struct) || '',
      strokes: meta.strokes || (presetNote && presetNote.strokes) || 0,
      orderNames: cleanOrder,
      shuowen: (dict && dict.shuowen) || (presetNote && presetNote.hint) || '',
      meanings,
      polyphones,
      sentence: (dict && dict.sentence) || (presetNote && presetNote.sentence) || '',
      miswriteTip,
      misreadTip
    };
  }

  function buildShuowenSegments(ch, py, info, customNote) {
    const segs = [];
    const headerParts = [`我们来学习这个字：${ch}。`];
    if (info.struct) headerParts.push(`它是${info.struct}`);
    if (info.radical) headerParts.push(`部首是“${info.radical}”`);
    if (info.strokes) headerParts.push(`一共有${info.strokes}画`);
    segs.push({ key: 'head', text: headerParts.join('，') + '。' });

    if (info.shuowen) {
      segs.push({ key: 'shuowen', text: `说文解字：${info.shuowen}` });
    }
    if (info.orderNames && info.orderNames.length) {
      const briefOrder = info.orderNames.length <= 12
        ? info.orderNames.join('、')
        : info.orderNames.slice(0, 6).join('、') + '……总共' + info.orderNames.length + '画，可以跟着田字格笔顺动画书空一遍';
      segs.push({ key: 'strokes', text: `写的时候注意笔顺：${briefOrder}。` });
    }
    if (info.polyphones && info.polyphones.length) {
      const pLines = info.polyphones.map((it) => `读${it.p}时，意思是${it.s}，可以组词：${it.w}。`);
      segs.push({ key: 'polyphones', text: `注意，“${ch}”是个多音字，共有${info.polyphones.length}个常见读音：${pLines.join('')}` });
    }
    if (info.meanings && info.meanings.length) {
      const mLines = info.meanings.map((it, i) => {
        const tbNote = it.tb === 'ciyu' ? '课本词语表重点词' : it.tb ? '课本重点词' : '组词';
        const exPart = it.ex ? `造句：${it.ex}` : '';
        return `第${i + 1}个意思：${it.s}，${tbNote}“${it.w}”，意思是${it.m}。${exPart}`;
      });
      segs.push({ key: 'meanings', text: `这个字的词义、组词和造句：${mLines.join('')}` });
    }
    const sent = (customNote && customNote.sentence) || info.sentence;
    if (sent) {
      segs.push({ key: 'sentence', text: `口头造句示范：${sent}` });
    }
    if (info.miswriteTip) {
      segs.push({ key: 'tips', text: `特别提醒，这个字容易写错：${info.miswriteTip.tip}` });
    } else if (info.misreadTip) {
      segs.push({ key: 'tips', text: `读音提醒：${info.misreadTip.word}里的“${ch}”，千万别读错哦！` });
    }
    return segs;
  }

  async function speakCurrentCharShuowen(autoNextInLesson = false) {
    const ch = ui.selectedChar;
    if (!ch) return;
    const lesson = getLesson();
    const unit = getUnit();
    const st = YW.Storage.getState();
    const prog = st.lessonProgress[lesson.id] || { customCharNotes: {} };
    const info = getCharFullInfo(ch, lesson, unit);
    const customNote = prog.customCharNotes && prog.customCharNotes[ch];
    const readObj = (lesson.readChars || []).find((r) => r.c === ch);
    const py = (readObj && readObj.p) || (YW.PINYIN_MAP && YW.PINYIN_MAP[ch]) || '';

    const segs = buildShuowenSegments(ch, py, info, customNote);
    ui.shuowenSpeaking = true;
    ui.shuowenAutoLesson = !!autoNextInLesson;
    updateShuowenHighlightDOM();

    // 播报说文解字的同时自动在田字格播放一遍笔顺动画！
    if (ui.tianziPad && YW.HANZI_STROKES && YW.HANZI_STROKES[ch]) {
      ui.tianziPad.playStrokeAnimation({ durationMs: 520, pauseMs: 160 });
    }

    const finished = await YW.Speech.speakSegments(segs, {
      ratePreset: ui.shuowenRate || 1.0,
      rate: ui.shuowenRate || 1.0,
      pauseMs: 300,
      lessonId: lesson.id,
      unitId: unit.id,
      onSegment: (segKey) => {
        ui.shuowenActiveSeg = segKey;
        updateShuowenHighlightDOM();
      },
      onDone: () => {
        ui.shuowenActiveSeg = null;
      }
    });

    if (!finished) return;

    if (ui.shuowenAutoLesson && ui.tab === 'words' && ui.wordStep === 1) {
      // 自动切换下一个生字继续语音说文解字
      const writeSet = new Set(lesson.writeChars || []);
      const allList = [...(lesson.writeChars || [])];
      (lesson.readChars || []).forEach((r) => { if (!writeSet.has(r.c)) allList.push(r.c); });
      const idx = allList.indexOf(ch);
      if (idx >= 0 && idx < allList.length - 1) {
        ui.selectedChar = allList[idx + 1];
        ui.activeStrokeStep = -1;
        renderMain();
        setTimeout(() => {
          if (ui.shuowenAutoLesson) speakCurrentCharShuowen(true);
        }, 500);
        return;
      } else {
        toast('本课全部生字的语音说文解字已讲完！🎉', 'ok');
      }
    }
    ui.shuowenSpeaking = false;
    ui.shuowenAutoLesson = false;
    ui.shuowenActiveSeg = null;
    updateShuowenHighlightDOM();
  }

  // ========================================================================
  // 专注计时器逻辑
  // ========================================================================
  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function setTimerMinutes(min) {
    stopTimer();
    ui.timer.totalSec = min * 60;
    ui.timer.remainSec = min * 60;
    refreshTimerDOM();
  }

  function toggleTimer() {
    if (ui.timer.running) {
      stopTimer();
    } else {
      ui.timer.running = true;
      ui.timer.intervalId = setInterval(() => {
        if (ui.timer.remainSec > 0) {
          ui.timer.remainSec -= 1;
          refreshTimerDOM();
        } else {
          stopTimer();
          YW.Speech.playBellChime();
          const addedMin = Math.max(1, Math.round(ui.timer.totalSec / 60));
          YW.Storage.commitOp(`daily:${YW.Storage.todayStr()}:minutes`, 'increment', { delta: addedMin }, {
            label: `专注计时 +${addedMin} 分钟`
          });
          toast(`专注计时完成！已计入今日学习 +${addedMin} 分钟 🎉`, 'ok');
          if (ui.tab === 'desk') renderMain();
        }
      }, 1000);
      refreshTimerDOM();
    }
  }

  function stopTimer() {
    ui.timer.running = false;
    if (ui.timer.intervalId) {
      clearInterval(ui.timer.intervalId);
      ui.timer.intervalId = null;
    }
    refreshTimerDOM();
  }

  function refreshTimerDOM() {
    const disp = $('#deskTimerDisplay');
    const btn = $('#deskTimerToggle');
    if (disp) disp.textContent = formatTime(ui.timer.remainSec);
    if (btn) btn.textContent = ui.timer.running ? '暂停' : '开始专注';
  }

  // ========================================================================
  // 视图 1：今日书桌（每晚语文一小时排程中心）
  // ========================================================================
  function renderDesk() {
    const st = YW.Storage.getState();
    const today = YW.Storage.todayStr();
    const log = st.dailyLogs[today] || { completedBlocks: [], minutes: 0, dictationCount: 0 };
    const mode = st.profile.scheduleMode || 'sync';
    const sched = YW.METHOD_TIPS.eveningSchedules[mode] || YW.METHOD_TIPS.eveningSchedules.sync;
    const activeNb = st.notebook.filter((x) => x.status === 'active');
    const graduatedNb = st.notebook.filter((x) => x.status === 'graduated');
    const studiedLessons = YW.INDEX.allLessons.filter((l) => {
      const p = st.lessonProgress[l.id];
      return p && (p.step1Done || p.step3Done || p.step4Done);
    }).length;
    const curLesson = getLesson();
    const curUnit = getUnit(curLesson.unitId);
    const totalDays = Object.keys(st.dailyLogs).filter((d) => {
      const l = st.dailyLogs[d];
      return l && ((l.completedBlocks && l.completedBlocks.length > 0) || l.minutes > 0 || l.dictationCount > 0);
    }).length;

    return `
      <section class="hero-desk">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
            <span class="pill" style="background:rgba(255,255,255,0.18);border-color:rgba(255,255,255,0.3);color:#fff;">
              ${esc(st.profile.grade)}
            </span>
            <span style="font-size:13px;opacity:0.9;">今天是 ${today} · 累计打卡 ${totalDays} 天</span>
          </div>
          <h1>你好，${esc(st.profile.studentName)}！今晚先攻克语文一小时</h1>
          <p>当前跟课进度：<strong>${esc(curUnit.title)} → 第${curLesson.num}课《${esc(curLesson.title)}》</strong>（学校两天一课，稳扎稳打不欠账）</p>
          <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
            <button class="btn sm" style="background:#fff;color:var(--jade-dark);border:none;" data-action="goto-tab" data-tab="words">✍️ 进入本课四步法</button>
            <button class="btn sm" style="background:rgba(255,255,255,0.18);color:#fff;border-color:rgba(255,255,255,0.35);" data-action="quick-nb-dict">🎧 先盲听积累本 (${activeNb.length})</button>
            <button class="btn sm" style="background:rgba(255,255,255,0.18);color:#fff;border-color:rgba(255,255,255,0.35);" data-action="goto-tab" data-tab="quanjie">📘 课后教材全解</button>
          </div>
        </div>
        <div class="timer-box">
          <div style="font-size:12px;opacity:0.88;margin-bottom:4px;">语文专注计时器</div>
          <div class="timer-display" id="deskTimerDisplay">${formatTime(ui.timer.remainSec)}</div>
          <div class="timer-btns">
            <button id="deskTimerToggle" data-action="timer-toggle">${ui.timer.running ? '暂停' : '开始专注'}</button>
            <button data-action="timer-set" data-min="10">10分</button>
            <button data-action="timer-set" data-min="25">25分</button>
            <button data-action="timer-set" data-min="30">30分</button>
          </div>
        </div>
      </section>

      <section class="grid-4">
        <div class="stat-card">
          <span class="stat-label">本学期跟课进度</span>
          <span class="stat-val" style="color:var(--jade);">${studiedLessons} <small style="font-size:14px;font-weight:600;color:var(--text-light);">/ 27 课</small></span>
          <span class="stat-sub">不追到学校前面，也不落下</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">积累本待消灭水位</span>
          <span class="stat-val" style="color:${activeNb.length > 0 ? 'var(--coral)' : 'var(--jade)'};">${activeNb.length} <small style="font-size:14px;font-weight:600;color:var(--text-light);">条</small></span>
          <span class="stat-sub">连对 ${st.profile.streakTarget || 3} 次自动划掉放水</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">已彻底消灭毕业</span>
          <span class="stat-val" style="color:var(--sky);">${graduatedNb.length} <small style="font-size:14px;font-weight:600;color:var(--text-light);">条</small></span>
          <span class="stat-sub">实打实学会的硬骨头</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">今日已专注 / 听写</span>
          <span class="stat-val" style="color:var(--amber);">${log.minutes || 0}<small style="font-size:13px;">分</small> · ${log.dictationCount || 0}<small style="font-size:13px;">词</small></span>
          <span class="stat-sub">每晚一小时，好菌占满时间</span>
        </div>
      </section>

      <section class="card">
        <div class="section-head">
          <h2 class="section-title">每晚语文一小时排程</h2>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn sm ${mode === 'sync' ? 'primary' : ''}" data-action="set-sched-mode" data-mode="sync">同步跟课模式</button>
            <button class="btn sm ${mode === 'advanced' ? 'primary' : ''}" data-action="set-sched-mode" data-mode="advanced">假期已过字词模式</button>
          </div>
        </div>
        <div class="banner jade" style="margin-bottom:14px;">
          <span>💡</span>
          <div>
            <strong>${esc(sched.name)}</strong>：第一门课是语文，第一项是听写！每晚只抓「一二类字 + 教材全解」，简单、固定、健康，自然没空搞花哨低效的事。
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${sched.blocks.map((blk) => {
            const done = (log.completedBlocks || []).includes(blk.id);
            return `
              <div class="schedule-item ${done ? 'done' : ''}">
                <input type="checkbox" class="schedule-check" ${done ? 'checked' : ''} data-action="toggle-sched-block" data-block="${blk.id}" />
                <div style="flex:1;">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <strong style="font-size:15px;${done ? 'text-decoration:line-through;color:var(--jade-dark);' : ''}">${esc(blk.title)}</strong>
                    <span class="pill amber">约 ${blk.minutes} 分钟</span>
                  </div>
                  <div class="muted" style="margin-top:3px;">${esc(blk.desc)}</div>
                </div>
                <button class="btn sm" data-action="goto-tab" data-tab="${blk.targetTab}">去执行 →</button>
              </div>
            `;
          }).join('')}
        </div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="section-head">
            <h2 class="section-title">语文三阶核心体系</h2>
            <span class="pill jade">严禁跳级</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            <div class="card-soft" style="border-left:4px solid var(--amber);">
              <strong>第一级：一二类字（保底 90~95 分）</strong>
              <div class="muted">《小学搞定字词》四步法：说文解字 → 抄一个词十遍 → 马上听写 → 次日盲听写进积累本。</div>
            </div>
            <div class="card-soft" style="border-left:4px solid var(--sky);">
              <strong>第二级：教材全解（冲刺 96~99 分）</strong>
              <div class="muted">课后用、不预习！砍掉精讲和杂题，只背课后题原话 + 过关多音字、近反义词、形近字、日积月累。</div>
            </div>
            <div class="card-soft" style="border-left:4px solid var(--jade);">
              <strong>第三级：期末全面扫雷（往 100 分准备）</strong>
              <div class="muted">基础四样 + 课内课外阅读复盘 + 八篇单元习作背熟九成，不心存侥幸、不留漏洞。</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2 class="section-title">书童档案与快捷设置</h2>
          </div>
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">学生昵称</label>
              <div style="display:flex;gap:8px;">
                <input class="input" id="profileNameInput" value="${esc(st.profile.studentName)}" placeholder="例如：乐乐" />
                <button class="btn primary" data-action="save-profile">保存</button>
              </div>
            </div>
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">积累本“连对几次”自动划掉毕业</label>
              <select class="select" id="profileStreakSelect" data-action="change-streak-target">
                ${[2, 3, 4, 5].map((n) => `<option value="${n}" ${(st.profile.streakTarget || 3) === n ? 'selected' : ''}>连对 ${n} 次划掉毕业${n === 3 ? '（推荐）' : ''}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">当前正在学的课文（全局联动）</label>
              <select class="select" data-action="select-current-lesson">
                ${YW.UNITS.map((u) => `
                  <optgroup label="${esc(u.title)}">
                    ${u.lessons.map((l) => `<option value="${l.id}" ${l.id === curLesson.id ? 'selected' : ''}>第${l.num}课 ${esc(l.title)}${l.isStar ? '（略读）' : ''}</option>`).join('')}
                  </optgroup>
                `).join('')}
              </select>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  // ========================================================================
  // 视图 2：字词四步法（《小学搞定字词》）
  // ========================================================================
  function renderUnitLessonBar(showYuandi = false) {
    const st = YW.Storage.getState();
    const curUnit = getUnit();
    const curLesson = getLesson();
    return `
      <div class="card" style="padding:14px 18px;">
        <div class="unit-tabs">
          ${YW.UNITS.map((u) => `
            <button class="unit-tab ${u.id === curUnit.id ? 'active' : ''}" data-action="pick-unit" data-unit="${u.id}">
              第${u.num}单元
            </button>
          `).join('')}
        </div>
        <div class="lesson-pills">
          ${curUnit.lessons.map((l) => {
            const p = st.lessonProgress[l.id] || {};
            const doneCnt = [p.step1Done, p.step2Done, p.step3Done, p.step4Done].filter(Boolean).length;
            return `
              <button class="lesson-pill ${l.id === curLesson.id ? 'active' : ''}" data-action="pick-lesson" data-lesson="${l.id}">
                <span>${l.num}. ${esc(l.title)}${l.isStar ? '*' : ''}</span>
                ${doneCnt > 0 ? `<span class="pill jade" style="padding:1px 6px;font-size:11px;">${doneCnt}/4</span>` : ''}
              </button>
            `;
          }).join('')}
          ${showYuandi && curUnit.yuandi && curUnit.yuandi.extraWriteChars ? `
            <span class="pill purple">含本单元语文园地识字表 ${curUnit.yuandi.extraWriteChars.length} 字</span>
          ` : ''}
        </div>
      </div>
    `;
  }

  function renderWords() {
    const st = YW.Storage.getState();
    const unit = getUnit();
    const lesson = getLesson();
    const prog = st.lessonProgress[lesson.id] || { copiedWords: {}, customCharNotes: {} };

    // 合并本课全部一类字 + 二类字（标明类别）
    const writeSet = new Set(lesson.writeChars || []);
    const readMap = {};
    (lesson.readChars || []).forEach((r) => { readMap[r.c] = r; });

    const allChars = [];
    (lesson.writeChars || []).forEach((ch) => {
      const py = (readMap[ch] && readMap[ch].p) || (YW.PINYIN_MAP && YW.PINYIN_MAP[ch]) || '';
      allChars.push({ c: ch, p: py, isWrite: true, isRead: !!readMap[ch], blue: !!(readMap[ch] && readMap[ch].blue) });
    });
    (lesson.readChars || []).forEach((r) => {
      if (!writeSet.has(r.c)) {
        allChars.push({ c: r.c, p: r.p, isWrite: false, isRead: true, blue: !!r.blue });
      }
    });

    if (!ui.selectedChar || !allChars.some((x) => x.c === ui.selectedChar)) {
      ui.selectedChar = allChars.length ? allChars[0].c : null;
    }
    const selObj = allChars.find((x) => x.c === ui.selectedChar) || allChars[0];

    // 词语列表（如略读课文无词语表，则允许自定义或用二类字组词）
    const lessonWords = lesson.words && lesson.words.length ? lesson.words : [];
    if (!ui.selectedCopyWord || !lessonWords.includes(ui.selectedCopyWord)) {
      ui.selectedCopyWord = lessonWords[0] || '';
    }

    // 匹配完整字理、笔画、字义与组词释义
    const fullInfo = selObj ? getCharFullInfo(selObj.c, lesson, unit) : null;
    const miswriteTip = fullInfo ? fullInfo.miswriteTip : null;
    const misreadTip = fullInfo ? fullInfo.misreadTip : null;
    const customNote = selObj && prog.customCharNotes && prog.customCharNotes[selObj.c];
    const presetWords = fullInfo && fullInfo.meanings ? fullInfo.meanings.map((m) => m.w) : [];
    const displayWords = (customNote && customNote.words) || (presetWords.length ? presetWords : (selObj ? lessonWords.filter((w) => w.includes(selObj.c)).slice(0, 3) : []));
    const displaySentence = (customNote && customNote.sentence) || (fullInfo && fullInfo.sentence) || '';
    const strokeStepsHtml = selObj && YW.HanziHelper ? YW.HanziHelper.buildStrokeStepsHTML(selObj.c, ui.activeStrokeStep) : '';

    let stepBody = '';
    if (ui.wordStep === 1) {
      stepBody = `
        <div class="banner jade" style="margin-bottom:14px;">
          <span>🌱</span>
          <div>
            <strong>第一步 · 说文解字（理解了才记得牢，绝不能跳过！）</strong><br/>
            流程：①听语音说文解字 → ②看笔顺动画+田字格书空 → ③懂不同字义与组词意思 → ④选1个词<strong>口头造1句（只说不写！）</strong>。
          </div>
        </div>
        <div style="margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
            <strong style="font-size:14px;">本课生字（一类写字表 ${lesson.writeChars.length} 字 + 二类识字表 ${lesson.readChars.length} 字，蓝色为必考多音字）</strong>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
              <input type="checkbox" ${prog.step1Done ? 'checked' : ''} data-action="toggle-lesson-step" data-step="step1Done" style="accent-color:var(--jade);width:16px;height:16px;" />
              标记本课「说文解字」已完成
            </label>
          </div>
          <div class="char-grid">
            ${allChars.length ? allChars.map((item) => `
              <button class="char-chip ${item.c === ui.selectedChar ? 'active' : ''} ${item.blue ? 'poly' : ''}" data-action="pick-char" data-char="${esc(item.c)}">
                ${item.blue ? '<span class="c-tag">多</span>' : item.isWrite ? '<span class="c-tag" style="color:var(--jade);">写</span>' : '<span class="c-tag" style="color:var(--amber);">认</span>'}
                <span class="c-py">${esc(item.p || (item.isWrite ? '一类' : '二类'))}</span>
                <span class="c-hz">${esc(item.c)}</span>
              </button>
            `).join('') : '<div class="muted">本课为略读/无生字表课目。</div>'}
          </div>
        </div>

        ${selObj && fullInfo ? `
          <!-- 语音说文解字主控条 -->
          <div class="voice-story-bar ${ui.shuowenSpeaking ? 'playing' : ''}" id="voiceStoryBar" style="margin-bottom:14px;">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <button class="btn primary" id="btnSpeakShuowen" data-action="toggle-shuowen-voice">
                ${ui.shuowenSpeaking ? '⏹ 停止讲解' : '🔊 语音说文解字（听老师讲）'}
              </button>
              <button class="btn amber" id="btnSpeakLessonAll" data-action="toggle-lesson-shuowen">
                ${ui.shuowenAutoLesson ? '⏹ 停止连讲' : '📻 连讲本课全部生字'}
              </button>
              <select class="select" style="width:auto;padding:6px 10px;font-size:13px;" data-action="shuowen-rate" title="讲解语速（支持 0.75~3.0 倍速）">
                ${[0.75, 1.0, 1.25, 1.5, 2.0, 3.0].map((v) => `<option value="${v}" ${Number(ui.shuowenRate) === v ? 'selected' : ''}>${v === 1 ? '1.0× 正常' : v + '× 倍速'}</option>`).join('')}
              </select>
              <button class="btn sm" data-action="download-lesson-audio" data-lesson="${lesson.id}" data-title="第${lesson.num}课《${esc(lesson.title)}》">📥 缓存本课音频</button>
            </div>
            <div class="muted" style="font-size:12.5px;">点击即同步播放：读音字形 + 笔顺动画 + 说文解字 + 词义组词 + 造句（优先本机缓存，支持离线）</div>
          </div>

          <div class="char-studio card-soft">
            <div class="tianzi-wrap">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center;">
                <span class="pill ${selObj.isWrite ? 'jade' : 'amber'}">${selObj.isWrite ? '一类字（会写）' : '二类字（会认）'}</span>
                ${selObj.blue || (fullInfo.polyphones && fullInfo.polyphones.length) ? '<span class="pill sky">多音字</span>' : ''}
                ${fullInfo.strokes ? `<span class="pill purple">${fullInfo.strokes}画</span>` : ''}
              </div>
              <canvas id="tianziCanvas" class="tianzi-canvas"></canvas>
              <div id="strokeLiveBadge" class="pill jade" style="font-size:12px;">
                ${fullInfo.strokes ? `共 ${fullInfo.strokes} 画 · 点击播放笔顺动画或单步笔画` : '田字格书空区'}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:center;">
                <button class="btn sm primary" data-action="tz-play-anim">▶ 笔顺动画</button>
                <button class="btn sm" data-action="speak-text" data-text="${esc(selObj.c)}" data-type="character" data-pinyin="${esc(selObj.p || '')}" data-lesson="${lesson.id}" data-unit="${unit.id}">🔊 读字</button>
                <button class="btn sm" data-action="tz-toggle-guide">👁 描红</button>
                <button class="btn sm" data-action="tz-undo">↩ 撤销</button>
                <button class="btn sm" data-action="tz-clear">🧹 清空</button>
              </div>
              <div class="muted" style="font-size:12px;text-align:center;">可直接用鼠标或 iPad 手写笔在田字格描红书空</div>
            </div>

            <div style="display:flex;flex-direction:column;gap:12px;min-width:0;">
              <!-- ① 字形与构字说文解字 -->
              <div class="card speaking-block" data-seg="head" style="padding:14px;">
                <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                  <div style="font-size:20px;font-weight:800;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span>「<span style="font-family:var(--font-kai);font-size:28px;color:var(--jade-dark);">${esc(selObj.c)}</span>」</span>
                    ${selObj.p ? `<span style="font-size:16px;color:var(--jade);font-weight:700;">${esc(selObj.p)}</span>` : ''}
                    ${fullInfo.radical ? `<span class="pill">部首：${esc(fullInfo.radical)}</span>` : ''}
                    ${fullInfo.struct ? `<span class="pill">${esc(fullInfo.struct)}</span>` : ''}
                    ${fullInfo.strokes ? `<span class="pill amber">共 ${fullInfo.strokes} 画</span>` : ''}
                  </div>
                  <button class="btn sm danger" data-action="add-char-nb" data-char="${esc(selObj.c)}">📌 收进积累本</button>
                </div>

                ${fullInfo.shuowen ? `
                  <div class="speaking-block" data-seg="shuowen" style="padding:10px 12px;border-radius:10px;background:var(--jade-soft);border:1px solid #bfe4d3;display:flex;align-items:flex-start;justify-content:space-between;gap:10px;">
                    <div class="shuowen-text">
                      <strong>📖 说文解字（造字巧记）：</strong>${esc(fullInfo.shuowen)}
                    </div>
                    <button class="btn sm" style="flex-shrink:0;" data-action="speak-text" data-text="${esc('说文解字：' + fullInfo.shuowen)}" title="单独朗读说文解字">🔊</button>
                  </div>
                ` : ''}
              </div>

              <!-- 易错提醒 -->
              ${miswriteTip || misreadTip ? `
                <div class="speaking-block" data-seg="tips" style="display:flex;flex-direction:column;gap:8px;">
                  ${miswriteTip ? `<div class="banner coral" style="padding:9px 12px;"><span>⚠️</span><div><strong>教材全解易写错提醒：</strong>${esc(miswriteTip.tip)}</div></div>` : ''}
                  ${misreadTip ? `<div class="banner amber" style="padding:9px 12px;"><span>📢</span><div><strong>易读错提醒：</strong>${esc(misreadTip.word)} 中的「${esc(misreadTip.target)}」读 <strong>${esc(misreadTip.right)}</strong>，不要误读成 ${esc(misreadTip.wrong)}！</div></div>` : ''}
                </div>
              ` : ''}

              <!-- ② 汉字笔画与逐笔笔顺拆解 -->
              ${strokeStepsHtml ? `
                <div class="stroke-panel speaking-block" data-seg="strokes">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
                    <strong style="font-size:14.5px;">✍️ 汉字笔画与逐笔笔顺（点击任意一格即可在田字格单步演示该笔）</strong>
                    <button class="btn sm" data-action="speak-strokes" data-char="${esc(selObj.c)}">🔊 报读笔顺</button>
                  </div>
                  ${fullInfo.orderNames.length ? `
                    <div class="stroke-names-line">
                      <strong>笔顺名称：</strong>${fullInfo.orderNames.map((nm, i) => `<span style="margin-right:4px;">${i + 1}.${esc(nm)}</span>`).join(' → ')}
                    </div>
                  ` : ''}
                  <div class="stroke-order-strip">
                    ${strokeStepsHtml}
                  </div>
                </div>
              ` : ''}

              <!-- ②-B 多音字全读音辨析（依据课本 + 字词句手册 + 教材全解） -->
              ${fullInfo.polyphones && fullInfo.polyphones.length ? `
                <div class="poly-panel speaking-block" data-seg="polyphones">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
                    <strong style="font-size:14.5px;color:#1b4d82;">🔵 多音字辨析（共 ${fullInfo.polyphones.length} 个读音 · 课本 + 字词句手册 + 教材全解）</strong>
                    <button class="btn sm" data-action="speak-text" data-text="${esc(selObj.c + '是多音字。' + fullInfo.polyphones.map((p) => '读' + p.p + '，' + p.s + '，组词：' + p.w + '。').join(''))}">🔊 朗读多音字</button>
                  </div>
                  <div class="poly-detail-list">
                    ${fullInfo.polyphones.map((p) => `
                      <div class="poly-detail-row">
                        <div class="poly-detail-head">
                          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <span class="poly-py-badge">${esc(p.p)}</span>
                            <span class="poly-words-text">${esc(p.w)}</span>
                          </div>
                          <button class="btn sm" data-action="speak-text" data-text="${esc(selObj.c)}" data-type="polyphone" data-pinyin="${esc(p.p)}" data-lesson="${lesson.id}" data-unit="${unit.id}" title="标准发音朗读该读音">🔊 读音</button>
                          <button class="btn sm" data-action="speak-text" data-text="${esc(p.w + '。' + (p.ex || ''))}" data-type="sentence" data-lesson="${lesson.id}" data-unit="${unit.id}" title="朗读该读音组词与例句">🔊 读词句</button>
                        </div>
                        <div><strong>字义：</strong>${esc(p.s)}</div>
                        ${p.ex ? `<div class="poly-ex-line"><strong>例句：</strong>${esc(p.ex)}</div>` : ''}
                      </div>
                    `).join('')}
                  </div>
                </div>
              ` : ''}

              <!-- ③ 字义与不同角度组词、词义及逐词造句 -->
              <div class="card speaking-block" data-seg="meanings" style="padding:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
                  <strong style="font-size:14.5px;">📚 字义、组词、词义与逐词造句（课本优先 · 结合字词句手册与教材全解）</strong>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <span class="tb-source-tag">★ 朱红高亮 = 课本三表词</span>
                    <span class="pill jade">词义 + 逐词造句</span>
                  </div>
                </div>
                ${fullInfo.meanings && fullInfo.meanings.length ? `
                  <div class="meaning-list">
                    ${fullInfo.meanings.map((item, idx) => {
                      const isTb = !!item.tb;
                      const tbLabel = item.tb === 'ciyu' ? '★ 课本词语表' : item.tb === 'write' ? '★ 写字表课词' : item.tb === 'read' ? '★ 识字表课词' : '';
                      const exHtml = item.ex
                        ? esc(item.ex).split(esc(item.w)).join(`<mark class="ex-word-hl">${esc(item.w)}</mark>`)
                        : '';
                      const speakPayload = item.ex
                        ? `${item.w}。意思是：${item.m}。造句：${item.ex}`
                        : `${item.w}。意思是：${item.m}`;
                      return `
                      <div class="meaning-row ${isTb ? 'is-tb' : ''}">
                        <div class="meaning-top">
                          <div class="meaning-top-left">
                            <span class="meaning-idx">${idx + 1}</span>
                            <span class="meaning-word-badge ${isTb ? 'is-tb' : ''}">${esc(item.w)}</span>
                            ${tbLabel ? `<span class="tb-source-tag">${tbLabel}</span>` : ''}
                          </div>
                          <button class="btn sm" data-action="speak-text" data-text="${esc(speakPayload)}" title="朗读这个词语的意思和造句">🔊 听词义造句</button>
                        </div>
                        <div class="meaning-sense"><strong>字义：</strong>${esc(item.s)}</div>
                        <div class="meaning-word-desc"><strong>词义：</strong>${esc(item.m)}</div>
                        ${exHtml ? `<div class="meaning-word-ex"><strong>造句：</strong>${exHtml}</div>` : ''}
                      </div>
                    `;
                    }).join('')}
                  </div>
                ` : '<div class="muted">可在下方自定义输入该字的三个组词。</div>'}
              </div>

              <!-- ④ 口头造句与家长自定义补充 -->
              <div class="card speaking-block" data-seg="sentence" style="padding:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
                  <strong style="font-size:14.5px;">💬 口头造句示范（只说不写！减轻孩子负担）</strong>
                  ${displaySentence ? `<button class="btn sm" data-action="speak-text" data-text="${esc(displaySentence)}">🔊 朗读例句</button>` : ''}
                </div>
                ${displaySentence ? `
                  <div style="padding:9px 12px;border-radius:10px;background:var(--amber-soft);color:#7a440a;font-size:14px;margin-bottom:10px;">
                    「${esc(displaySentence)}」
                  </div>
                ` : ''}
                <details>
                  <summary style="cursor:pointer;font-size:13px;color:var(--jade-dark);font-weight:600;">✏️ 记录孩子自己组的词和造的句子（选填，支持云同步 · 停止输入自动保存）</summary>
                  <div style="margin-top:10px;">
                    <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:8px;">
                      <input class="input" id="charWord1" data-autosave-key="lesson:${lesson.id}:char:${esc(selObj.c)}:w1" data-autosave-label="「${esc(selObj.c)}」组词1" placeholder="${esc(presetWords[0] ? '角度1组词（默认：' + presetWords[0] + '）' : '角度1组词')}" value="${esc((customNote && customNote.w1) || '')}" />
                      <input class="input" id="charWord2" data-autosave-key="lesson:${lesson.id}:char:${esc(selObj.c)}:w2" data-autosave-label="「${esc(selObj.c)}」组词2" placeholder="${esc(presetWords[1] ? '角度2组词（默认：' + presetWords[1] + '）' : '角度2组词')}" value="${esc((customNote && customNote.w2) || '')}" />
                      <input class="input" id="charWord3" data-autosave-key="lesson:${lesson.id}:char:${esc(selObj.c)}:w3" data-autosave-label="「${esc(selObj.c)}」组词3" placeholder="${esc(presetWords[2] ? '角度3组词（默认：' + presetWords[2] + '）' : '角度3组词')}" value="${esc((customNote && customNote.w3) || '')}" />
                    </div>
                    <div style="display:flex;gap:8px;">
                      <input class="input" id="charSentence" data-autosave-key="lesson:${lesson.id}:char:${esc(selObj.c)}:sentence" data-autosave-label="「${esc(selObj.c)}」造句" placeholder="${esc(fullInfo && fullInfo.sentence ? '孩子口头造出的句子（示范：' + fullInfo.sentence.slice(0, 18) + '…）' : '孩子口头造出的句子')}" value="${esc((customNote && customNote.sentence) || '')}" />
                      <button class="btn primary" data-action="save-char-note" data-char="${esc(selObj.c)}">保存笔记</button>
                    </div>
                  </div>
                </details>
              </div>
            </div>
          </div>
        ` : ''}
      `;
    } else if (ui.wordStep === 2) {
      const copyCount = (prog.copiedWords && prog.copiedWords[ui.selectedCopyWord]) || 0;
      stepBody = `
        <div class="banner amber" style="margin-bottom:14px;">
          <span>✏️</span>
          <div>
            <strong>第二步 · 抄十遍：只抄「一个核心词」！</strong><br/>
            不是抄单字，也不是三个词各抄十遍。每抄一遍心里想一遍字形，<strong>五遍真会了可以五遍，一遍绝对不行！</strong>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
          <strong>本课词语表（点击任一词语进入 10 遍打卡）：</strong>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
            <input type="checkbox" ${prog.step2Done ? 'checked' : ''} data-action="toggle-lesson-step" data-step="step2Done" style="accent-color:var(--jade);width:16px;height:16px;" />
            标记本课「抄词十遍」已完成
          </label>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;">
          ${lessonWords.length ? lessonWords.map((w) => {
            const c = (prog.copiedWords && prog.copiedWords[w]) || 0;
            return `
              <button class="lesson-pill ${w === ui.selectedCopyWord ? 'active' : ''}" data-action="pick-copy-word" data-word="${esc(w)}">
                <span>${esc(w)}</span>
                ${c >= 5 ? `<span class="pill jade" style="padding:0 6px;font-size:11px;">${c}/10 ✓</span>` : c > 0 ? `<span class="pill amber" style="padding:0 6px;font-size:11px;">${c}/10</span>` : ''}
              </button>
            `;
          }).join('') : '<div class="muted">本课课本词语表为空（可直接在听写台或积累本中练习二类字组词）。</div>'}
        </div>

        ${ui.selectedCopyWord ? `
          <div class="card-soft">
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
              <div>
                <span class="muted">当前抄写核心词：</span>
                <strong style="font-family:var(--font-kai);font-size:26px;color:var(--jade-dark);margin:0 8px;">${esc(ui.selectedCopyWord)}</strong>
                <span class="pill ${copyCount >= 5 ? 'jade' : 'amber'}">已抄 ${copyCount} / 10 遍${copyCount >= 5 ? '（满5遍达标）' : ''}</span>
              </div>
              <div style="display:flex;gap:6px;">
                <button class="btn sm" data-action="speak-text" data-text="${esc(ui.selectedCopyWord)}">🔊 朗读</button>
                <button class="btn sm primary" data-action="set-copy-count" data-word="${esc(ui.selectedCopyWord)}" data-count="10">一键标10遍</button>
                <button class="btn sm" data-action="set-copy-count" data-word="${esc(ui.selectedCopyWord)}" data-count="0">清零</button>
              </div>
            </div>
            <div class="copy-10-grid">
              ${Array.from({ length: 10 }, (_, idx) => {
                const n = idx + 1;
                const done = n <= copyCount;
                return `
                  <button class="copy-slot ${done ? 'done' : ''}" data-action="set-copy-count" data-word="${esc(ui.selectedCopyWord)}" data-count="${done && n === copyCount ? n - 1 : n}">
                    <div class="slot-word">${esc(ui.selectedCopyWord)}</div>
                    <div class="slot-idx">第 ${n} 遍 ${done ? '✓' : ''}</div>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}
      `;
    } else if (ui.wordStep === 3) {
      stepBody = `
        <div class="banner sky" style="margin-bottom:14px;">
          <span>🎧</span>
          <div>
            <strong>第三步 · 马上听写（整课讲完、抄完 → 合上书！）</strong><br/>
            听写<strong>词语</strong>不写单字；写对了不算真正过关（靠瞬时记忆），刚抄完还写错的 = <strong>硬骨头</strong>！千万别当场罚抄十遍引起叛逆，温和复讲 + 睡前聊天再说两句，明天再滚动听写。
          </div>
        </div>
        <div class="card-soft" style="text-align:center;padding:24px;">
          <div style="font-size:17px;font-weight:700;margin-bottom:8px;">第 ${lesson.num} 课《${esc(lesson.title)}》共 ${lessonWords.length} 个课本核心词</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center;margin-bottom:16px;">
            ${lessonWords.map((w) => `<span class="pill">${esc(w)}</span>`).join('') || '<span class="muted">本课无课本词语表，可去语音听写台选择单元听写</span>'}
          </div>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
            <button class="btn lg primary" data-action="launch-lesson-dict" data-lesson="${lesson.id}" data-blind="1">🎧 立即开始本课语音听写</button>
            <label class="btn lg" style="cursor:pointer;">
              <input type="checkbox" ${prog.step3Done ? 'checked' : ''} data-action="toggle-lesson-step" data-step="step3Done" style="accent-color:var(--jade);" />
              标记「马上听写」完成
            </label>
          </div>
        </div>
      `;
    } else {
      const activeNbCount = st.notebook.filter((x) => x.status === 'active').length;
      stepBody = `
        <div class="banner coral" style="margin-bottom:14px;">
          <span>🔥</span>
          <div>
            <strong>第四步 · 第二天盲听写 · 滚动消灭（绝不许先看一遍再听写 = 作弊记假账！）</strong><br/>
            昨天全对的今天冒出几个错太正常了！听写是为了<strong>找问题</strong>，错了平静回炉 → 记进《语文积累本》→ 次日早背书空 → 连对 ${st.profile.streakTarget || 3} 次才划掉！
          </div>
        </div>
        <div class="card-soft" style="text-align:center;padding:24px;">
          <div style="font-size:17px;font-weight:700;margin-bottom:10px;">
            当前《语文积累本》待消灭词数：<span style="color:var(--coral);font-size:24px;">${activeNbCount}</span> 条
          </div>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
            <button class="btn lg primary" data-action="quick-nb-dict">🎧 直接盲听积累本全部错词</button>
            <button class="btn lg amber" data-action="launch-lesson-dict" data-lesson="${lesson.id}" data-blind="1">🎧 复测本课盲听写</button>
            <label class="btn lg" style="cursor:pointer;">
              <input type="checkbox" ${prog.step4Done ? 'checked' : ''} data-action="toggle-lesson-step" data-step="step4Done" style="accent-color:var(--jade);" />
              标记「次日盲听写」过关
            </label>
          </div>
        </div>
      `;
    }

    return `
      ${renderUnitLessonBar(true)}
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">第 ${lesson.num} 课《${esc(lesson.title)}》· 字词四步法</h2>
          ${lesson.mustRecite ? `<span class="pill coral">★ 必背默写课</span>` : ''}
        </div>
        <div class="step-flow" style="margin-bottom:16px;">
          ${YW.METHOD_TIPS.fourSteps.map((s) => {
            const done = !!prog[`step${s.step}Done`];
            return `
              <button class="step-btn ${ui.wordStep === s.step ? 'active' : ''} ${done ? 'completed' : ''}" data-action="pick-word-step" data-step="${s.step}">
                <div class="step-num">第 ${s.step} 步 ${done ? '✓' : ''}</div>
                <div class="step-name">${esc(s.title)}</div>
                <div class="step-desc">${esc(s.desc.slice(0, 22))}…</div>
              </button>
            `;
          }).join('')}
        </div>
        ${stepBody}
      </section>
    `;
  }

  // ========================================================================
  // 视图 3：语音听写台（课课听 / 单元听 / 积累本盲听 / 期末大听写）
  // ========================================================================
  function buildDictationQueue() {
    const st = YW.Storage.getState();
    const d = ui.dict;
    let list = [];
    if (d.source === 'lesson') {
      const l = getLesson(d.lessonId);
      list = (l.words || []).map((w) => ({ word: w, lessonTitle: `${l.num} ${l.title}` }));
      if (!list.length) {
        // 略读课按二类字提示
        list = (l.readChars || []).map((r) => ({ word: r.c, lessonTitle: `${l.num} ${l.title}（识字）` }));
      }
    } else if (d.source === 'unit') {
      const u = getUnit(d.unitId);
      list = YW.INDEX.allWords.filter((x) => x.unitId === u.id).map((x) => ({ word: x.word, lessonTitle: x.lessonTitle }));
    } else if (d.source === 'notebook') {
      list = st.notebook
        .filter((x) => x.status === 'active')
        .map((x) => ({ word: x.text, lessonTitle: x.lessonTitle || '语文积累本', notebookId: x.id, detail: x.detail }));
    } else if (d.source === 'half1') {
      list = YW.INDEX.allWords.filter((x) => ['u1', 'u2', 'u3', 'u4'].includes(x.unitId)).map((x) => ({ word: x.word, lessonTitle: x.lessonTitle }));
    } else if (d.source === 'half2') {
      list = YW.INDEX.allWords.filter((x) => ['u5', 'u6', 'u7', 'u8'].includes(x.unitId)).map((x) => ({ word: x.word, lessonTitle: x.lessonTitle }));
    } else if (d.source === 'all20') {
      const pool = YW.INDEX.allWords.slice();
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      list = pool.slice(0, 20).map((x) => ({ word: x.word, lessonTitle: x.lessonTitle }));
    }
    d.queue = list;
    d.index = 0;
    d.revealed = false;
    d.results = {};
    stopDictationAuto();
  }

  function stopDictationAuto() {
    ui.dict.running = false;
    ui.dict.paused = false;
    if (ui.dict.autoTimer) {
      clearTimeout(ui.dict.autoTimer);
      ui.dict.autoTimer = null;
    }
    YW.Speech.stop();
  }

  function pauseDictationAuto() {
    if (!ui.dict.running || ui.dict.paused) return;
    ui.dict.paused = true;
    if (ui.dict.autoTimer) {
      clearTimeout(ui.dict.autoTimer);
      ui.dict.autoTimer = null;
    }
    YW.Speech.stop();
    renderMain();
  }

  function resumeDictationAuto() {
    if (!ui.dict.paused) return;
    ui.dict.paused = false;
    playDictationAuto();
  }

  async function speakCurrentDictWord() {
    const d = ui.dict;
    const item = d.queue[d.index];
    if (!item) return false;
    const cleanSpeak = item.word.replace(/（.*?）|\(.*?\)/g, '').trim() || item.word;
    const ttsSet = YW.AudioPlayerService ? YW.AudioPlayerService.getSettings() : { repeatCount: 2, repeatGapSec: 1.5 };
    const times = d.repeats || ttsSet.repeatCount || 2;
    const gapSec = ttsSet.repeatGapSec !== undefined ? ttsSet.repeatGapSec : 1.5;
    if (YW.AudioPlayerService) {
      return YW.AudioPlayerService.playDictationWord(cleanSpeak, {
        repeatCount: times,
        repeatGapSec: gapSec,
        ratePreset: d.rate || ttsSet.ratePreset || 1.0,
        lessonId: d.source === 'lesson' ? d.lessonId : '',
        unitId: d.source === 'unit' ? d.unitId : ''
      });
    }
    for (let i = 0; i < times; i++) {
      if (ui.tab !== 'dictation') return false;
      await YW.Speech.speakText(cleanSpeak, { rate: d.rate || 0.85 });
      if (i < times - 1) await new Promise((r) => setTimeout(r, gapSec * 1000));
    }
    return true;
  }

  async function playDictationAuto() {
    const d = ui.dict;
    if (!d.queue.length) return;
    d.running = true;
    renderMain();
    const ok = await speakCurrentDictWord();
    if (!d.running || !ok) {
      if (!d.running) return;
      d.running = false;
      renderMain();
      return;
    }
    if (d.intervalSec > 0 && d.index < d.queue.length - 1) {
      d.autoTimer = setTimeout(() => {
        if (!d.running) return;
        d.index += 1;
        d.revealed = false;
        playDictationAuto();
      }, d.intervalSec * 1000);
    } else {
      d.running = false;
      renderMain();
    }
  }

  function renderDictation() {
    const d = ui.dict;
    if (!d.queue.length && d.source !== 'notebook') {
      buildDictationQueue();
    }
    const cur = d.queue[d.index];
    const rightCnt = Object.values(d.results).filter((v) => v === 'right').length;
    const wrongCnt = Object.values(d.results).filter((v) => v === 'wrong').length;

    return `
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">语音听写台（听写词语，自动回炉进积累本）</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn sm no-print" data-action="print-page">🖨 打印听写单</button>
          </div>
        </div>

        <div class="grid-3 no-print" style="margin-bottom:14px;">
          <div>
            <label class="muted" style="display:block;margin-bottom:4px;">听写范围</label>
            <select class="select" id="dictSourceSelect" data-action="dict-change-source">
              <option value="lesson" ${d.source === 'lesson' ? 'selected' : ''}>按单课听写（同步/马上听写）</option>
              <option value="notebook" ${d.source === 'notebook' ? 'selected' : ''}>语文积累本待消灭盲听写（强烈推荐）</option>
              <option value="unit" ${d.source === 'unit' ? 'selected' : ''}>按单元整测</option>
              <option value="half1" ${d.source === 'half1' ? 'selected' : ''}>上半学期大听写（1~4单元）</option>
              <option value="half2" ${d.source === 'half2' ? 'selected' : ''}>下半学期大听写（5~8单元）</option>
              <option value="all20" ${d.source === 'all20' ? 'selected' : ''}>全册随机抽测 20 词</option>
            </select>
          </div>

          ${d.source === 'lesson' ? `
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">选择课文</label>
              <select class="select" data-action="dict-change-lesson">
                ${YW.INDEX.allLessons.map((l) => `<option value="${l.id}" ${l.id === d.lessonId ? 'selected' : ''}>第${l.num}课 ${esc(l.title)} (${(l.words || []).length}词)</option>`).join('')}
              </select>
            </div>
          ` : d.source === 'unit' ? `
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">选择单元</label>
              <select class="select" data-action="dict-change-unit">
                ${YW.UNITS.map((u) => `<option value="${u.id}" ${u.id === d.unitId ? 'selected' : ''}>${esc(u.title)}</option>`).join('')}
              </select>
            </div>
          ` : `
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">当前队列词数</label>
              <div class="input" style="background:var(--surface-soft);">共 <strong>${d.queue.length}</strong> 条</div>
            </div>
          `}

          <div>
            <label class="muted" style="display:block;margin-bottom:4px;">朗读参数（语速 / 重复 / 书写等待）</label>
            <div style="display:flex;gap:6px;">
              <select class="select" data-action="dict-opt" data-key="rate" title="朗读倍速（0.75~3.0×）">
                ${[0.75, 1.0, 1.25, 1.5, 2.0, 3.0].map((v) => `<option value="${v}" ${Number(d.rate) === v ? 'selected' : ''}>${v === 1 ? '1.0× 正常' : v + '×'}</option>`).join('')}
              </select>
              <select class="select" data-action="dict-opt" data-key="repeats" title="重复次数（两遍间自动停顿1.5秒）">
                <option value="1" ${d.repeats === 1 ? 'selected' : ''}>读1遍</option>
                <option value="2" ${d.repeats === 2 ? 'selected' : ''}>读2遍</option>
                <option value="3" ${d.repeats === 3 ? 'selected' : ''}>读3遍</option>
              </select>
              <select class="select" data-action="dict-opt" data-key="intervalSec" title="每词后等待学生书写时间">
                <option value="0" ${d.intervalSec === 0 ? 'selected' : ''}>手动切</option>
                <option value="5" ${d.intervalSec === 5 ? 'selected' : ''}>等5秒</option>
                <option value="8" ${d.intervalSec === 8 ? 'selected' : ''}>等8秒(默认)</option>
                <option value="12" ${d.intervalSec === 12 ? 'selected' : ''}>等12秒</option>
                <option value="15" ${d.intervalSec === 15 ? 'selected' : ''}>等15秒</option>
              </select>
            </div>
          </div>
        </div>

        ${d.queue.length === 0 ? `
          <div class="dictation-stage">
            <div style="font-size:36px;margin-bottom:8px;">🎉</div>
            <div style="font-size:17px;font-weight:700;">当前范围没有待听写的词语！</div>
            <div class="muted" style="margin-top:4px;">如果是在「积累本盲听写」中，恭喜说明水池已经清空啦！可以切换其他课文或单元继续听写。</div>
          </div>
        ` : `
          <div class="dictation-stage no-print">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
              <span class="pill jade">进度：第 ${d.index + 1} / ${d.queue.length} 词</span>
              <span class="pill">${esc(cur.lessonTitle)}</span>
              <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
                <input type="checkbox" ${d.blindMode ? 'checked' : ''} data-action="dict-toggle-blind" style="accent-color:var(--jade);" />
                盲听遮挡模式（不给提前看）
              </label>
            </div>

            <div class="dictation-word-big">
              ${(!d.blindMode || d.revealed)
                ? `<span>${esc(cur.word)}</span>`
                : `<span class="dictation-masked">🎧 盲听进行中 · 第 ${d.index + 1} 词（点击下方朗读或揭晓）</span>`
              }
            </div>
            ${cur.detail && (!d.blindMode || d.revealed) ? `<div class="muted" style="margin-bottom:10px;">💡 ${esc(cur.detail)}</div>` : ''}

            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin:14px 0;">
              <button class="btn lg primary" data-action="dict-play">${d.running && !d.paused ? '🔊 正在连播…' : '🔊 开始/朗读本词'}</button>
              ${d.running ? `<button class="btn lg amber" data-action="dict-pause-resume">${d.paused ? '▶ 继续听写' : '⏸ 暂停'}</button>` : ''}
              <button class="btn lg" data-action="dict-replay" title="直接复用已缓存音频重听本词">🔁 重听</button>
              ${d.running ? `<button class="btn lg danger" data-action="dict-stop">⏹ 停止</button>` : ''}
              <button class="btn lg" data-action="dict-reveal">${d.revealed ? '🙈 重新遮挡' : '👁 揭晓答案'}</button>
              <button class="btn lg" data-action="dict-prev" ${d.index === 0 ? 'disabled' : ''}>← 上一词</button>
              <button class="btn lg" data-action="dict-skip" ${d.index >= d.queue.length - 1 ? 'disabled' : ''}>⏭ 跳过/下一词 →</button>
            </div>

            <div style="border-top:1px dashed #c8dfd2;padding-top:14px;margin-top:14px;display:flex;gap:12px;justify-content:center;align-items:center;flex-wrap:wrap;">
              <span class="muted">批改本词：</span>
              <button class="btn primary" data-action="dict-grade" data-res="right">✓ 写对了${cur.notebookId ? '（连对+1）' : ''}</button>
              <button class="btn danger" data-action="dict-grade" data-res="wrong">✗ 写错了（自动回炉进积累本）</button>
              <span class="pill jade">本轮对 ${rightCnt}</span>
              <span class="pill coral">本轮错 ${wrongCnt}</span>
            </div>
          </div>

          <div style="margin-top:16px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>本轮听写词表核对（${d.blindMode ? '盲听时可隐藏，听完点开一键批量批改' : '已全部显示'}）：</strong>
              <button class="btn sm no-print" data-action="dict-reveal-all">${d.blindMode ? '👁 听写完毕 · 全部揭晓批改' : '🙈 恢复盲听遮挡'}</button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:8px;">
              ${d.queue.map((item, i) => {
                const res = d.results[i];
                const show = !d.blindMode || i === d.index && d.revealed || res;
                return `
                  <button class="lesson-pill ${i === d.index ? 'active' : ''}" style="${res === 'right' ? 'background:var(--jade-soft);border-color:var(--jade);' : res === 'wrong' ? 'background:var(--coral-soft);border-color:var(--coral);' : ''}" data-action="dict-jump" data-idx="${i}">
                    <span>${i + 1}. ${show ? esc(item.word) : '（盲听）'}</span>
                    ${res === 'right' ? ' ✓' : res === 'wrong' ? ' ✗' : ''}
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        `}
      </section>
    `;
  }

  // ========================================================================
  // 视图 4：教材全解过关（《教材全解使用方法》三堆法）
  // ========================================================================
  function renderQuanjie() {
    const st = YW.Storage.getState();
    const unit = getUnit();
    const qp = st.quanjieProgress;

    const unitQuestions = [];
    unit.lessons.forEach((l) => {
      (l.questions || []).forEach((q, idx) => {
        unitQuestions.push({ id: `${l.id}-q-${idx}`, lessonTitle: `第${l.num}课《${l.title}》`, q: q.q, a: q.a });
      });
    });

    let body = '';
    if (ui.quanjieSub === 'questions') {
      body = `
        <div class="banner amber" style="margin-bottom:14px;">
          <span>★</span>
          <div>
            <strong>第二堆 · 课后重点题原话背诵（卷子里3~5分必拿！）</strong><br/>
            不要“用自己的话大概说一说”，标准答案采分点都在原话里！学到哪课背哪课，先遮住答案口答/默写，再核对原话。
          </div>
        </div>
        ${unitQuestions.map((item) => {
          const passed = !!(qp.passedQuestions[item.id] && qp.passedQuestions[item.id].passed);
          const revealed = !!ui.qaRevealMap[item.id];
          return `
            <div class="qa-card ${passed ? 'passed' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
                <div>
                  <span class="pill jade">${esc(item.lessonTitle)}</span>
                  <div style="font-weight:700;font-size:15px;margin-top:6px;">${esc(item.q)}</div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button class="btn sm ${passed ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedQuestions" data-id="${item.id}">
                    ${passed ? '✓ 原话已过关' : '标记过关'}
                  </button>
                  <button class="btn sm danger" data-action="qj-bug" data-type="question" data-text="${esc(item.lessonTitle + '：' + item.q.slice(0, 18) + '…')}" data-lesson="${esc(item.lessonTitle)}" data-detail="${esc(item.a)}">🐛 抓虫</button>
                </div>
              </div>
              <div class="qa-answer ${revealed ? '' : 'hidden-mask'}" data-action="toggle-qa-reveal" data-id="${item.id}">
                ${revealed ? esc(item.a) : '👁 答案已遮挡 — 请孩子先口答/默写，点击此处核对《教材全解》原话答案'}
              </div>
            </div>
          `;
        }).join('')}
      `;
    } else if (ui.quanjieSub === 'poly') {
      body = `
        <div class="banner sky" style="margin-bottom:14px;">
          <span>🔵</span>
          <div>
            <strong>多音字过关三动作：①讲 → ②背（先背几个音，再逐个列词）→ ③花括号挑着写！</strong><br/>
            开启“花括号抽测模式”后，隐藏读音和组词，让孩子迅速口答或写出几个音和组词，答不出立刻抓虫！
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
          <button class="btn sm ${ui.polyQuizMode ? 'primary' : ''}" data-action="toggle-poly-quiz">
            ${ui.polyQuizMode ? '👁 当前：花括号抽测模式（点击显示全部答案）' : '🙈 切换为花括号抽测模式'}
          </button>
        </div>
        <div class="grid-2">
          ${(unit.polyphones || []).map((p, idx) => {
            const pid = `${unit.id}-poly-${idx}`;
            const passed = !!(qp.passedPoly[pid] && qp.passedPoly[pid].passed);
            const revealed = !ui.polyQuizMode || !!ui.qaRevealMap[pid];
            const summary = p.items.map((it) => `${it.p} ${it.w}`).join(' | ');
            return `
              <div class="poly-card" style="${passed ? 'border-color:#93d3b6;background:#f4fbf7;' : ''}">
                <div class="poly-char-box">${esc(p.char)}</div>
                <div class="poly-brace">{</div>
                <div class="poly-list">
                  <div style="display:flex;align-items:center;gap:6px;margin-bottom:2px;">
                    <span class="pill ${p.isTextbookBlue ? 'sky' : ''}">共 ${p.items.length} 个音${p.isTextbookBlue ? ' · 识字表必考' : ''}</span>
                  </div>
                  ${p.items.map((it) => `
                    <div class="poly-row">
                      ${revealed
                        ? `<span class="poly-py">${esc(it.p)}</span><span>${esc(it.w)}</span>`
                        : `<span class="muted" style="border-bottom:1.5px solid #bbb;min-width:130px;display:inline-block;">&nbsp;</span>`
                      }
                    </div>
                  `).join('')}
                  <div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;">
                    ${ui.polyQuizMode ? `<button class="btn sm" data-action="toggle-qa-reveal" data-id="${pid}">${revealed ? '遮挡' : '核对'}</button>` : ''}
                    <button class="btn sm ${passed ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedPoly" data-id="${pid}">${passed ? '✓ 已过' : '过关'}</button>
                    <button class="btn sm danger" data-action="qj-bug" data-type="polyphone" data-text="${esc(p.char)}（${p.items.map((x) => x.p).join('/')}）" data-lesson="${esc(unit.title)}" data-detail="${esc(summary)}">🐛 抓虫</button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else if (ui.quanjieSub === 'syn') {
      body = `
        <div class="banner jade" style="margin-bottom:14px;">
          <span>🔄</span>
          <div>
            <strong>近反义词过关：先口头瞬间对答！会的不用写，不会或含生僻字的点击「挑着写」进积累本！</strong><br/>
            《教材全解》给的都是高质量书面语（如静谧、巍峨、岿然），每天拓几个，词汇量飞速膨胀。
          </div>
        </div>
        <div class="grid-2">
          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;color:var(--jade-dark);">近义词口头抽测（点击遮挡条揭晓）</h3>
            <div style="display:flex;flex-direction:column;gap:8px;">
              ${(unit.synonyms || []).map((pair, idx) => {
                const sid = `${unit.id}-syn-${idx}`;
                const passed = !!(qp.passedSyn[sid] && qp.passedSyn[sid].passed);
                const rev = !!ui.synRevealMap[sid];
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:#fff;border:1px solid ${passed ? '#93d3b6' : 'var(--border)'};">
                    <div style="display:flex;align-items:center;gap:8px;flex:1;">
                      <strong>${esc(pair[0])}</strong>
                      <span class="muted">→</span>
                      <button class="btn sm ${rev ? 'ghost' : ''}" style="min-width:74px;" data-action="toggle-syn-reveal" data-id="${sid}">
                        ${rev ? `<strong style="color:var(--jade-dark);">${esc(pair[1])}</strong>` : '点击核对'}
                      </button>
                    </div>
                    <div style="display:flex;gap:4px;">
                      <button class="btn sm ${passed ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedSyn" data-id="${sid}">${passed ? '✓' : '会'}</button>
                      <button class="btn sm danger" data-action="qj-bug" data-type="synonym" data-text="${esc(pair[0])}→${esc(pair[1])}" data-lesson="${esc(unit.title)} · 近义词" data-detail="近义词对答不会或含生僻字，挑着写">挑着写</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>

          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;color:var(--amber);">反义词口头抽测（点击遮挡条揭晓）</h3>
            <div style="display:flex;flex-direction:column;gap:8px;">
              ${(unit.antonyms || []).map((pair, idx) => {
                const aid = `${unit.id}-ant-${idx}`;
                const passed = !!(qp.passedAnt[aid] && qp.passedAnt[aid].passed);
                const rev = !!ui.synRevealMap[aid];
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:#fff;border:1px solid ${passed ? '#93d3b6' : 'var(--border)'};">
                    <div style="display:flex;align-items:center;gap:8px;flex:1;">
                      <strong>${esc(pair[0])}</strong>
                      <span class="muted">⇄</span>
                      <button class="btn sm ${rev ? 'ghost' : ''}" style="min-width:74px;" data-action="toggle-syn-reveal" data-id="${aid}">
                        ${rev ? `<strong style="color:var(--amber);">${esc(pair[1])}</strong>` : '点击核对'}
                      </button>
                    </div>
                    <div style="display:flex;gap:4px;">
                      <button class="btn sm ${passed ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedAnt" data-id="${aid}">${passed ? '✓' : '会'}</button>
                      <button class="btn sm danger" data-action="qj-bug" data-type="antonym" data-text="${esc(pair[0])}⇄${esc(pair[1])}" data-lesson="${esc(unit.title)} · 反义词" data-detail="反义词对答不会或含生僻字，挑着写">挑着写</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>
      `;
    } else if (ui.quanjieSub === 'misread') {
      body = `
        <div class="grid-2">
          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;">📢 易读错字即时注音小测（点击选出正确读音）</h3>
            <div style="display:flex;flex-direction:column;gap:8px;">
              ${(unit.easyMisread || []).map((m, idx) => {
                const mid = `${unit.id}-mr-${idx}`;
                const picked = ui.misreadPicked[mid];
                const swap = idx % 2 === 1;
                const opt1 = swap ? m.wrong : m.right;
                const opt2 = swap ? m.right : m.wrong;
                const passed = !!(qp.passedMisread[mid] && qp.passedMisread[mid].passed);
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:10px;background:#fff;border:1px solid ${passed ? '#93d3b6' : 'var(--border)'};">
                    <div>
                      <strong style="font-size:16px;">${esc(m.word).replace(esc(m.target), `<span style="color:var(--coral);text-decoration:underline;">${esc(m.target)}</span>`)}</strong>
                    </div>
                    <div style="display:flex;gap:6px;">
                      ${[opt1, opt2].map((opt) => {
                        const isPicked = picked === opt;
                        const isRight = opt === m.right;
                        let cls = '';
                        if (isPicked) cls = isRight ? 'primary' : 'danger';
                        return `<button class="btn sm ${cls}" data-action="pick-misread" data-id="${mid}" data-opt="${esc(opt)}" data-right="${esc(m.right)}" data-word="${esc(m.word)}" data-target="${esc(m.target)}">${esc(opt)}${isPicked ? (isRight ? ' ✓' : ' ✗') : ''}</button>`;
                      }).join('')}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>

          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;">✍️ 易写错字笔顺结构排雷（《教材全解》原版）</h3>
            <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px;">
              ${(unit.easyMiswrite || []).map((ew) => `
                <div style="display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:10px;background:#fff;border:1px solid var(--border);">
                  <div style="width:44px;height:44px;border-radius:10px;background:var(--amber-soft);color:var(--amber);font-family:var(--font-kai);font-size:26px;font-weight:700;display:grid;place-items:center;flex-shrink:0;">${esc(ew.char)}</div>
                  <div style="flex:1;font-size:13.5px;">${esc(ew.tip)}</div>
                  <button class="btn sm danger" data-action="qj-bug" data-type="char" data-text="${esc(ew.char)}" data-lesson="${esc(unit.title)} · 易错字" data-detail="${esc(ew.tip)}">收本子</button>
                </div>
              `).join('')}
            </div>
            <h3 style="margin:0 0 8px;font-size:15px;">📚 本单元必背成语盘点</h3>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${(unit.idioms || []).map((id) => `<span class="pill jade">${esc(id)}</span>`).join('')}
            </div>
          </div>
        </div>
      `;
    } else {
      const yd = unit.yuandi;
      const ydPassed = !!(qp.passedYuandi[unit.id] && qp.passedYuandi[unit.id].passed);
      body = `
        <div class="banner purple" style="margin-bottom:14px;">
          <span>🌸</span>
          <div>
            <strong>语文园地 · 日积月累（卷子拔高题的出处！三步法：①先背下来 → ②挑生僻字单独写 → ③放进晨背早上滚）</strong>
          </div>
        </div>
        <div class="card-soft">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
            <div>
              <span class="pill purple">${esc(yd.title)}</span>
              <strong style="font-size:18px;margin-left:8px;">${esc(yd.rjmTitle)}</strong>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn sm" data-action="toggle-yuandi-mask">${ui.yuandiMask ? '👁 显示全文核对' : '🙈 遮挡默写自测'}</button>
              <button class="btn sm ${ydPassed ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedYuandi" data-id="${unit.id}">${ydPassed ? '✓ 园地已过关' : '标记过关'}</button>
              <button class="btn sm amber" data-action="qj-bug" data-type="recitation" data-text="${esc(yd.rjmTitle)}" data-lesson="${esc(yd.title)}" data-detail="${esc(yd.rjmContent.join(' '))}">☀ 加入早背池</button>
            </div>
          </div>

          <div style="background:#fffdf8;border:1px solid #e3dac8;border-radius:14px;padding:18px;text-align:center;font-family:var(--font-kai);font-size:23px;line-height:2;margin-bottom:12px;">
            ${yd.rjmContent.map((line) => `
              <div>${ui.yuandiMask ? esc(line.slice(0, 2)) + '＿＿＿＿＿＿＿' : esc(line)}</div>
            `).join('')}
          </div>

          <div class="muted" style="margin-bottom:10px;"><strong>释义与理解：</strong>${esc(yd.rjmExplain)}</div>
          <div style="margin-bottom:10px;">
            <strong style="font-size:13.5px;">挑出易错生僻字（点击即可加入积累本单练）：</strong>
            <div style="display:inline-flex;gap:6px;flex-wrap:wrap;margin-left:6px;">
              ${(yd.rjmHardChars || []).map((hc) => `<button class="btn sm" style="font-family:var(--font-kai);font-size:16px;" data-action="qj-bug" data-type="char" data-text="${esc(hc)}" data-lesson="${esc(yd.rjmTitle)}" data-detail="日积月累易错生僻字">${esc(hc)} +</button>`).join('')}
            </div>
          </div>
          <div class="card" style="padding:12px 14px;">
            <strong>词句段运用核心考点：</strong>
            <div class="muted" style="margin-top:4px;">${esc(yd.cjdy)}</div>
          </div>
        </div>
      `;
    }

    return `
      <div class="card" style="padding:14px 18px;">
        <div class="unit-tabs">
          ${YW.UNITS.map((u) => `
            <button class="unit-tab ${u.id === unit.id ? 'active' : ''}" data-action="pick-unit" data-unit="${u.id}">
              第${u.num}单元
            </button>
          `).join('')}
        </div>
      </div>

      <section class="card">
        <div class="section-head">
          <h2 class="section-title">${esc(unit.title)} · 《教材全解》高效过关</h2>
          <span class="pill coral">课后用 · 绝不拿来预习</span>
        </div>

        <div class="grid-3" style="margin-bottom:16px;">
          <div style="padding:10px 12px;border-radius:10px;background:var(--coral-soft);font-size:12.5px;color:#8c2822;">
            <strong>❌ 第一堆已砍掉：</strong>课文逐段精讲、课前导读、书里练习题（一道不做！）
          </div>
          <div style="padding:10px 12px;border-radius:10px;background:var(--amber-soft);font-size:12.5px;color:#7a440a;">
            <strong>★ 第二堆背下来：</strong>课后题详解原话背诵，学到哪课背哪课
          </div>
          <div style="padding:10px 12px;border-radius:10px;background:var(--jade-soft);font-size:12.5px;color:#154e38;">
            <strong>✓ 第三堆每晚过关：</strong>多音字、近反义词、易错辨析、语文园地日积月累
          </div>
        </div>

        <div class="subtabs">
          <button class="subtab ${ui.quanjieSub === 'questions' ? 'active' : ''}" data-action="qj-sub" data-sub="questions">★ 课后题原话 (${unitQuestions.length})</button>
          <button class="subtab ${ui.quanjieSub === 'poly' ? 'active' : ''}" data-action="qj-sub" data-sub="poly">🔵 多音字 (${(unit.polyphones || []).length})</button>
          <button class="subtab ${ui.quanjieSub === 'syn' ? 'active' : ''}" data-action="qj-sub" data-sub="syn">🔄 近反义词 (${(unit.synonyms || []).length + (unit.antonyms || []).length})</button>
          <button class="subtab ${ui.quanjieSub === 'misread' ? 'active' : ''}" data-action="qj-sub" data-sub="misread">⚠️ 易读错/易写错</button>
          <button class="subtab ${ui.quanjieSub === 'yuandi' ? 'active' : ''}" data-action="qj-sub" data-sub="yuandi">🌸 语文园地·日积月累</button>
        </div>

        ${body}
      </section>
    `;
  }

  // ========================================================================
  // 视图 5：语文积累本（活水水池 + 捉虫本 + 早背）
  // ========================================================================
  const TYPE_LABELS = {
    word: '听写错词',
    char: '难写生字',
    polyphone: '多音字',
    synonym: '近义词',
    antonym: '反义词',
    question: '课后题',
    recitation: '早背/默写',
    extra: '课外生词'
  };

  function renderNotebook() {
    const st = YW.Storage.getState();
    const target = st.profile.streakTarget || 3;
    const activeItems = st.notebook.filter((x) => x.status === 'active');
    const gradItems = st.notebook.filter((x) => x.status === 'graduated');
    const deletedItems = Object.values(st.notebookTombstones || {});

    const filtered = ui.notebookFilterStatus === 'deleted'
      ? deletedItems
      : st.notebook.filter((item) => {
          if (ui.notebookFilterStatus !== 'all' && item.status !== ui.notebookFilterStatus) return false;
          if (ui.notebookFilterType !== 'all' && item.type !== ui.notebookFilterType) return false;
          return true;
        });

    return `
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">语文积累本（活水水池：一边进水，连对 ${target} 次划掉放水）</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;" class="no-print">
            <button class="btn primary" data-action="quick-nb-dict">🎧 盲听全部待消灭 (${activeItems.length})</button>
            <button class="btn amber" data-action="open-morning">☀ 次日早背模式</button>
            <button class="btn" data-action="print-page">🖨 打印错词卡</button>
          </div>
        </div>

        <div class="grid-3" style="margin-bottom:14px;">
          <div class="stat-card" style="background:var(--coral-soft);border-color:#f2c6c2;">
            <span class="stat-label" style="color:var(--coral);">水池待消灭（今晚要听 + 明早晨背）</span>
            <span class="stat-val" style="color:var(--coral);">${activeItems.length}</span>
          </div>
          <div class="stat-card" style="background:var(--jade-soft);border-color:#bfe4d3;">
            <span class="stat-label" style="color:var(--jade-dark);">连对 ${target} 次已划掉毕业 ✓</span>
            <span class="stat-val" style="color:var(--jade-dark);">${gradItems.length}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">累计收录条目</span>
            <span class="stat-val">${st.notebook.length}</span>
          </div>
        </div>

        <div class="card-soft no-print" style="margin-bottom:16px;">
          <strong style="display:block;margin-bottom:8px;">+ 随时录入新错词 / 路上看到的课外生字（学霸的完全体！）</strong>
          <div class="nb-add-grid" style="display:grid;grid-template-columns:1.2fr 0.8fr 1.5fr auto;gap:8px;">
            <input class="input" id="nbNewText" placeholder="词语或汉字（如：山崩地裂）" />
            <select class="select" id="nbNewType">
              <option value="word">听写错词</option>
              <option value="char">难写生字</option>
              <option value="polyphone">多音字</option>
              <option value="synonym">近义词</option>
              <option value="antonym">反义词</option>
              <option value="extra">课外生词</option>
            </select>
            <input class="input" id="nbNewDetail" placeholder="易错点/回炉原因（选填，如：抄得不够）" />
            <button class="btn primary" data-action="nb-add-manual">记进本子</button>
          </div>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;" class="no-print">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn sm ${ui.notebookFilterStatus === 'active' ? 'primary' : ''}" data-action="nb-filter-status" data-val="active">待消灭 (${activeItems.length})</button>
            <button class="btn sm ${ui.notebookFilterStatus === 'graduated' ? 'primary' : ''}" data-action="nb-filter-status" data-val="graduated">已划掉 (${gradItems.length})</button>
            <button class="btn sm ${ui.notebookFilterStatus === 'all' ? 'primary' : ''}" data-action="nb-filter-status" data-val="all">全部 (${st.notebook.length})</button>
            ${deletedItems.length > 0 ? `<button class="btn sm ${ui.notebookFilterStatus === 'deleted' ? 'danger' : ''}" data-action="nb-filter-status" data-val="deleted">🗑 已删除 (${deletedItems.length})</button>` : ''}
          </div>
          <select class="select" style="width:auto;" data-action="nb-filter-type">
            <option value="all" ${ui.notebookFilterType === 'all' ? 'selected' : ''}>全部分类</option>
            ${Object.keys(TYPE_LABELS).map((k) => `<option value="${k}" ${ui.notebookFilterType === k ? 'selected' : ''}>${TYPE_LABELS[k]}</option>`).join('')}
          </select>
        </div>

        <div style="display:flex;flex-direction:column;gap:10px;">
          ${filtered.length === 0 ? `
            <div class="card-soft" style="text-align:center;padding:28px;color:var(--text-muted);">
              水池里目前空空如也！听写或教材全解抽测时点「✗ 写错了 / 抓虫」，就会自动进入这里滚动消灭。
            </div>
          ` : filtered.map((item) => `
            <div class="pool-item ${item.status === 'graduated' ? 'graduated' : ''}">
              <div style="flex:1;min-width:220px;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span class="pool-text">${esc(item.text)}</span>
                  <span class="pill ${item.type === 'polyphone' ? 'sky' : item.type === 'word' ? 'coral' : 'amber'}">${TYPE_LABELS[item.type] || '错词'}</span>
                  ${item.lessonTitle ? `<span class="pill">${esc(item.lessonTitle)}</span>` : ''}
                  <span class="muted" style="font-size:12px;">错 ${item.wrongCount || 1} 次 · 最近 ${esc(item.lastWrongDate || '')}</span>
                </div>
                ${item.detail ? `<div class="muted" style="margin-top:3px;">💡 ${esc(item.detail)}</div>` : ''}
                ${item.reason ? `<div class="muted" style="font-size:12px;">回炉备注：${esc(item.reason)}</div>` : ''}
              </div>
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;" class="no-print">
                <div style="display:flex;align-items:center;gap:6px;">
                  <span class="muted" style="font-size:12px;">连对 ${item.streak || 0}/${target}</span>
                  <span class="streak-dots">
                    ${Array.from({ length: target }, (_, i) => `<span class="streak-dot ${i < (item.streak || 0) ? 'filled' : ''}"></span>`).join('')}
                  </span>
                </div>
                <button class="btn sm" data-action="speak-text" data-text="${esc(item.text.replace(/（.*?）/g, ''))}">🔊</button>
                ${ui.notebookFilterStatus === 'deleted' ? `
                  <button class="btn sm primary" data-action="nb-restore-deleted" data-id="${item.id}">↺ 显式恢复词条</button>
                ` : item.status === 'active' ? `
                  <button class="btn sm primary" data-action="nb-attempt" data-id="${item.id}" data-ok="1">✓ 对了(+1)</button>
                  <button class="btn sm danger" data-action="nb-attempt" data-id="${item.id}" data-ok="0">✗ 又错(回炉)</button>
                ` : `
                  <button class="btn sm" data-action="nb-revive" data-id="${item.id}">↺ 重新回池</button>
                `}
                ${ui.notebookFilterStatus !== 'deleted' ? `<button class="btn sm ghost" data-action="nb-delete" data-id="${item.id}" title="删除（带版本标记，不会在旧端复活）">🗑</button>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      </section>
    `;
  }

  // ========================================================================
  // 视图 6：期末冲刺作战图（《语文期末复习》三大板块）
  // ========================================================================
  function renderFinal() {
    const st = YW.Storage.getState();
    const fr = st.finalReview;
    const qp = st.quanjieProgress;

    const totalRec = YW.RECITATIONS.length;
    const passedRec = YW.RECITATIONS.filter((r) => fr.recitations[r.id] && fr.recitations[r.id].passed).length;

    const totalQ = YW.INDEX.allQuestions.length;
    const passedQ = YW.INDEX.allQuestions.filter((q) => qp.passedQuestions[q.id] && qp.passedQuestions[q.id].passed).length;

    const totalPoly = YW.INDEX.allPolyphones.length;
    const passedPoly = YW.INDEX.allPolyphones.filter((p) => qp.passedPoly[p.id] && qp.passedPoly[p.id].passed).length;

    const totalYd = YW.UNITS.length;
    const passedYd = YW.UNITS.filter((u) => qp.passedYuandi[u.id] && qp.passedYuandi[u.id].passed).length;

    const essaysMem = YW.UNITS.filter((u) => fr.essays[u.id] && fr.essays[u.id].status === 'memorized').length;
    const extrasDone = Object.values(fr.extras || {}).filter(Boolean).length;

    const totalScore = totalRec + totalQ + totalPoly + totalYd + 8 + 4;
    const curScore = passedRec + passedQ + passedPoly + passedYd + essaysMem + extrasDone;
    const overallPct = Math.round((curScore / Math.max(1, totalScore)) * 100);

    let subBody = '';
    if (ui.finalSub === 'base') {
      subBody = `
        <div class="grid-2">
          <div class="card-soft">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>1. 一二类字 · 整个听写一遍</strong>
              <span class="pill coral">不给提前看</span>
            </div>
            <div class="muted" style="margin-bottom:10px;">
              课后三张表（250写字+250识字+220词语）+ 积累本。半个学期的量一个晚上半小时~一小时，只筛不会的滚几天滚干净！
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn sm primary" data-action="final-dict" data-source="half1">🎧 盲听1~4单元</button>
              <button class="btn sm primary" data-action="final-dict" data-source="half2">🎧 盲听5~8单元</button>
              <button class="btn sm amber" data-action="final-dict" data-source="notebook">🎧 只滚积累本</button>
            </div>
          </div>

          <div class="card-soft">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>2. 多音字与近反义词 · 口头过关</strong>
              <span class="pill sky">多音字 ${passedPoly}/${totalPoly}</span>
            </div>
            <div class="muted" style="margin-bottom:10px;">
              会的不用写！直接口头报原词对答，说不出或有生僻字的单独挑出来写。
            </div>
            <button class="btn sm primary" data-action="goto-qj-sub" data-sub="poly">📘 进入多音字/近反义抽测 →</button>
          </div>

          <div class="card-soft">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>3. 语文园地 · 拔高题出处全过</strong>
              <span class="pill purple">${passedYd}/${totalYd} 单元</span>
            </div>
            <div class="muted" style="margin-bottom:10px;">
              日积月累、名言、成语、古诗、修辞手法术语必须背准！不能只用眼睛看。
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${YW.UNITS.map((u) => {
                const ok = !!(qp.passedYuandi[u.id] && qp.passedYuandi[u.id].passed);
                return `<button class="btn sm ${ok ? 'primary' : ''}" data-action="qj-toggle" data-bucket="passedYuandi" data-id="${u.id}">第${u.num}单元 ${ok ? '✓' : ''}</button>`;
              }).join('')}
            </div>
          </div>

          <div class="card-soft">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>4. 背诵与默写 · 能默才算过！</strong>
              <span class="pill jade">${passedRec}/${totalRec} 篇</span>
            </div>
            <div class="muted" style="margin-bottom:10px;">
              考试要的是写！高年级古诗和小古文还要过关注释、实词虚词和讲什么。
            </div>
            <button class="btn sm primary" data-action="final-sub" data-sub="recite">✍️ 去逐篇默写自测 →</button>
          </div>
        </div>
      `;
    } else if (ui.finalSub === 'recite') {
      subBody = `
        <div class="banner jade" style="margin-bottom:14px;">
          <span>✍️</span>
          <div style="flex:1;"><strong>必背古诗、文言文与课文段落（共 ${totalRec} 篇，已能默写 ${passedRec} 篇）</strong>：支持全文自然朗读（自动预加载下一句）、逐句点读、暂停/继续与上一句/下一句切换；点击「遮挡默写」只留每句开头提示。</div>
          <select class="select" style="width:auto;padding:5px 10px;font-size:13px;" data-action="tts-select-num" data-key="ratePreset" title="切换朗读倍速">
            ${[0.75, 1.0, 1.25, 1.5, 2.0, 3.0].map((v) => `<option value="${v}" ${Number(YW.AudioPlayerService ? YW.AudioPlayerService.getSettings().ratePreset : 1.0) === v ? 'selected' : ''}>${v === 1 ? '1.0× 正常' : v + '× 倍速'}</option>`).join('')}
          </select>
        </div>
        <div class="grid-2">
          ${YW.RECITATIONS.map((rec) => {
            const ok = !!(fr.recitations[rec.id] && fr.recitations[rec.id].passed);
            const masked = !!ui.reciteMaskMap[rec.id];
            const isPlayingThis = ui.recitePlay.recId === rec.id;
            return `
              <div class="qa-card ${ok ? 'passed' : ''}" style="margin-bottom:0;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
                  <div>
                    <span class="pill">${esc(rec.unit)}</span>
                    <strong style="margin-left:6px;">${esc(rec.title)}</strong>
                    <span class="muted" style="font-size:12px;"> ${esc(rec.author)}</span>
                  </div>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button class="btn sm primary" data-action="recite-play-all" data-id="${rec.id}">${isPlayingThis ? '⏹ 停止' : '🔊 全文朗读'}</button>
                    ${isPlayingThis ? `
                      <button class="btn sm" data-action="recite-pause-resume">${ui.recitePlay.paused ? '▶ 继续' : '⏸ 暂停'}</button>
                      <button class="btn sm ${ui.recitePlay.loopCurrent ? 'amber' : ''}" data-action="recite-toggle-loop" title="单句循环跟读">🔁 ${ui.recitePlay.loopCurrent ? '循环中' : '单句循环'}</button>
                      <button class="btn sm" data-action="recite-prev" title="上一句">⏮</button>
                      <button class="btn sm" data-action="recite-next" title="下一句">⏭</button>
                    ` : ''}
                    <button class="btn sm" data-action="toggle-recite-mask" data-id="${rec.id}">${masked ? '👁 核对' : '🙈 默写'}</button>
                    <button class="btn sm ${ok ? 'primary' : ''}" data-action="toggle-recite-pass" data-id="${rec.id}">${ok ? '✓ 能默过关' : '标记能默'}</button>
                  </div>
                </div>
                <div style="font-family:var(--font-kai);font-size:19px;line-height:1.85;background:#fff;padding:10px 14px;border-radius:10px;border:1px solid var(--border);">
                  ${rec.lines.map((ln, idx) => `
                    <div class="recite-line ${isPlayingThis && ui.recitePlay.lineIdx === idx ? 'speaking-line' : ''}" data-action="recite-play-line" data-id="${rec.id}" data-idx="${idx}" title="点击朗读这一句">
                      ${masked ? esc(ln.slice(0, 2)) + '＿＿＿＿＿＿' : esc(ln)}
                    </div>
                  `).join('')}
                </div>
                <div class="muted" style="font-size:12.5px;margin-top:8px;">📌 ${esc(rec.notes)}</div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else if (ui.finalSub === 'reading') {
      const allTpls = [...YW.READING_TEMPLATES, ...(fr.customTemplates || [])];
      subBody = `
        <div class="banner sky" style="margin-bottom:14px;">
          <span>📖</span>
          <div>
            <strong>第二大块 · 阅读：课内唤醒课后题原话 + 课外复盘答题模板（不做新题！）</strong><br/>
            翻出老师讲过的题、遮住答案想想能不能说出来、再核对到脱口而出！
          </div>
        </div>
        <div class="card-soft" style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
          <div>
            <strong>课内阅读唤醒进度：全册重点课后题已原话过关 ${passedQ} / ${totalQ} 题</strong>
            <div class="muted">赏析批注笔记基本不考，考前重点唤醒每一课的课后题标准原话。</div>
          </div>
          <button class="btn primary" data-action="goto-qj-sub" data-sub="questions">📘 去逐单元唤醒课后题 →</button>
        </div>

        <h3 style="margin:0 0 10px;font-size:15.5px;">课外阅读必背答题模板（点击遮挡条复盘）</h3>
        ${allTpls.map((t) => {
          const rev = !!ui.tplRevealMap[t.id];
          const ok = !!(fr.passedTemplates && fr.passedTemplates[t.id]);
          return `
            <div class="qa-card ${ok ? 'passed' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div>
                  <span class="pill sky">${esc(t.type)}</span>
                  <strong style="margin-left:8px;">${esc(t.question)}</strong>
                </div>
                <button class="btn sm ${ok ? 'primary' : ''}" data-action="toggle-tpl-pass" data-id="${t.id}">${ok ? '✓ 已脱口而出' : '标记背熟'}</button>
              </div>
              <div class="qa-answer ${rev ? '' : 'hidden-mask'}" style="white-space:pre-line;" data-action="toggle-tpl-reveal" data-id="${t.id}">
                ${rev ? esc(t.template) : '👁 遮住模板复盘 — 先让孩子口述答题套路，再点击核对'}
              </div>
            </div>
          `;
        }).join('')}

        <div class="card-soft" style="margin-top:14px;">
          <strong style="display:block;margin-bottom:8px;">+ 录入老师讲过的课外阅读错题 / 新增答题模板</strong>
          <div style="display:grid;grid-template-columns:1fr 2fr;gap:8px;margin-bottom:8px;">
            <input class="input" id="tplNewType" placeholder="题型（如：过渡句作用）" />
            <input class="input" id="tplNewQ" placeholder="典型提问（如：第3自然段在文中起什么作用？）" />
          </div>
          <div style="display:flex;gap:8px;">
            <textarea class="textarea" id="tplNewAns" style="min-height:66px;" placeholder="标准答题模板或错题复盘要点…"></textarea>
            <button class="btn primary" data-action="add-custom-tpl">保存模板</button>
          </div>
        </div>
      `;
    } else if (ui.finalSub === 'essay') {
      const STATUS_MAP = {
        todo: { label: '未开始', cls: '' },
        drafting: { label: '精批精改中', cls: 'amber' },
        polished: { label: '已精修定稿', cls: 'sky' },
        memorized: { label: '背熟九成+ ✓', cls: 'jade' }
      };
      subBody = `
        <div class="banner amber" style="margin-bottom:14px;">
          <span>📝</span>
          <div>
            <strong>第三大块 · 作文（八篇单元习作：精批精修 → 打印出来背到九成以上 → 考场换题套写！）</strong><br/>
            当前已背熟九成以上：<strong>${essaysMem} / 8 篇</strong>。可将孩子的精修定稿直接保存在这里，离线和云端同步不丢失！
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;">
          ${YW.UNITS.map((u) => {
            const es = (fr.essays && fr.essays[u.id]) || { draft: '', examPlan: '', status: 'todo' };
            const sm = STATUS_MAP[es.status] || STATUS_MAP.todo;
            return `
              <div class="card-soft" style="${es.status === 'memorized' ? 'border-color:#93d3b6;background:#f4fbf7;' : ''}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
                  <div>
                    <span class="pill">第${u.num}单元习作</span>
                    <strong style="font-size:16px;margin-left:6px;">《${esc(u.essay.title)}》</strong>
                    <span class="pill ${sm.cls}" style="margin-left:6px;">${sm.label}</span>
                  </div>
                  <select class="select" style="width:auto;" data-action="essay-status" data-unit="${u.id}">
                    <option value="todo" ${es.status === 'todo' ? 'selected' : ''}>未开始</option>
                    <option value="drafting" ${es.status === 'drafting' ? 'selected' : ''}>精批精改中</option>
                    <option value="polished" ${es.status === 'polished' ? 'selected' : ''}>已精修定稿</option>
                    <option value="memorized" ${es.status === 'memorized' ? 'selected' : ''}>背熟九成+ ✓</option>
                  </select>
                </div>
                <div class="muted" style="font-size:13px;margin-bottom:6px;"><strong>习作要求：</strong>${esc(u.essay.prompt)}</div>
                <div class="muted" style="font-size:13px;color:#7a440a;margin-bottom:8px;"><strong>考场换题提示：</strong>${esc(u.essay.examTips)}</div>
                <textarea class="textarea" id="essayDraft_${u.id}" data-autosave-key="final:essay:${u.id}:draft" data-autosave-label="${u.id} 单元习作范文" placeholder="在这里粘贴或输入孩子精修后的定稿范文（停止输入约0.6秒或失焦自动保存，支持随时打印背诵）…">${esc(es.draft || '')}</textarea>
                <div style="display:flex;justify-content:flex-end;margin-top:8px;">
                  <button class="btn sm primary" data-action="save-essay" data-unit="${u.id}">💾 保存范文定稿</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else {
      const EXTRA_LIST = [
        { key: 'workbook', title: '校内练习册（错题全过一遍）', desc: '老师出题时它就在手边，把整学期打叉的题彻底重做过关。' },
        { key: 'weeklyPlan', title: '周计划 / 平时做过的阅读拓展复盘', desc: '只复盘做过的，不买新练习册乱刷。' },
        { key: 'midtermErrors', title: '期中试卷与单元测验错题清零', desc: '期中卷上错的，期末再错概率极大，务必彻底搞懂！' },
        { key: 'schoolPapers', title: '学校发的那几张期末复习卷', desc: '不用额外买一套套期末卷，结硬寨、打呆仗，学校那几张吃透就够了！' }
      ];
      subBody = `
        <div class="banner coral" style="margin-bottom:14px;">
          <span>🛡️</span>
          <div><strong>边角料也要过 · 不讨价还价、不打折扣、不心存侥幸！</strong>好学生平时 95~96，认真全面过一遍就能稳上 98~99！</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${EXTRA_LIST.map((ex) => {
            const done = !!(fr.extras && fr.extras[ex.key]);
            return `
              <label class="schedule-item ${done ? 'done' : ''}" style="cursor:pointer;">
                <input type="checkbox" class="schedule-check" ${done ? 'checked' : ''} data-action="toggle-final-extra" data-key="${ex.key}" />
                <div>
                  <strong>${esc(ex.title)}</strong>
                  <div class="muted">${esc(ex.desc)}</div>
                </div>
              </label>
            `;
          }).join('')}
        </div>
      `;
    }

    return `
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">语文期末冲刺作战图（往 100 分准备 · 全面扫雷）</h2>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${[3, 7, 14, 30].map((days) => `
              <button class="btn sm ${fr.planDays === days ? 'primary' : ''}" data-action="set-final-days" data-days="${days}">
                ${days === 3 ? '3天极速' : days === 7 ? '7天标准' : days === 14 ? '14天稳扎' : '30天夯实'}
              </button>
            `).join('')}
          </div>
        </div>

        <div style="margin-bottom:16px;">
          <div style="display:flex;justify-content:space-between;font-size:13.5px;margin-bottom:6px;">
            <strong>全册复习扫雷总进度（当前计划：${fr.planDays || 14} 天冲刺）</strong>
            <strong style="color:var(--jade-dark);">${overallPct}%</strong>
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${overallPct}%;"></div></div>
        </div>

        <div class="subtabs">
          <button class="subtab ${ui.finalSub === 'base' ? 'active' : ''}" data-action="final-sub" data-sub="base">1️⃣ 基础四样总览</button>
          <button class="subtab ${ui.finalSub === 'recite' ? 'active' : ''}" data-action="final-sub" data-sub="recite">✍️ 必背默写 (${passedRec}/${totalRec})</button>
          <button class="subtab ${ui.finalSub === 'reading' ? 'active' : ''}" data-action="final-sub" data-sub="reading">📖 课内课外阅读</button>
          <button class="subtab ${ui.finalSub === 'essay' ? 'active' : ''}" data-action="final-sub" data-sub="essay">📝 八篇作文库 (${essaysMem}/8)</button>
          <button class="subtab ${ui.finalSub === 'extra' ? 'active' : ''}" data-action="final-sub" data-sub="extra">🛡️ 边角料清零 (${extrasDone}/4)</button>
        </div>

        ${subBody}
      </section>
    `;
  }

  // ========================================================================
  // 视图 7：多人多设备实时/增量同步中心（v2.0 细粒度同步）
  // ========================================================================
  function formatValPreview(val, isDeleted) {
    if (isDeleted) return '（已删除）';
    if (val === true) return '已勾选 ✓';
    if (val === false) return '未勾选 ✗';
    if (val === null || val === undefined || val === '') return '（空）';
    if (typeof val === 'object') {
      if (val.text) return `${val.text}（连对 ${val.streak || 0} / 错 ${val.wrongCount || 1}）`;
      return JSON.stringify(val);
    }
    return String(val);
  }

  function renderSync() {
    const cfg = YW.Storage.loadSyncConfig();
    const status = YW.Sync.getStatus();
    const st = YW.Storage.getState();
    const outbox = YW.OpQueue ? YW.OpQueue.listOutbox(cfg.accountId, cfg.roomId) : [];
    const conflicts = YW.OpQueue ? YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId) : [];
    const isFileProto = location.protocol === 'file:';
    const hasSW = 'serviceWorker' in navigator && !isFileProto;
    const isV2 = cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2' || cfg.provider === 'mock_v2';
    const loggedIn = !!(cfg.accessToken && cfg.accountId);
    const legacyLocal = YW.Storage.getLegacyLocalBackupIfAny();

    return `
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">多人多设备细粒度同步中心（v2.0）</h2>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="pill ${status.online ? 'jade' : 'amber'}">${status.online ? '🌐 已联网' : '📴 离线模式'}</span>
            <span class="pill sky">传输：${esc(status.transportLabel || '定时刷新 (3s)')}</span>
            <span class="pill">房间版本：v${Number(st.roomRevision || 0)}</span>
          </div>
        </div>

        <div class="banner ${status.mode === 'conflict' || status.mode === 'error' ? 'coral' : status.mode === 'synced' ? 'jade' : 'sky'}" style="margin-bottom:14px;">
          <span>☁️</span>
          <div style="flex:1;">
            <strong>当前状态：</strong>${esc(status.message)}
            ${status.lastLatencyMs != null ? `<span class="pill" style="margin-left:6px;">最近延迟 ${status.lastLatencyMs}ms</span>` : ''}<br/>
            <span style="font-size:12.5px;">
              核心规则：<strong>不同操作分别保留，同一项以最后被服务器确认的修改为准</strong>；禁止整份档案互相覆盖。
              设备标识：<code>${esc(YW.OpQueue ? YW.OpQueue.getDeviceId() : 'local')}</code> · 待传队列：<strong>${outbox.length}</strong> 条 · 冲突：<strong>${conflicts.length}</strong> 条
              ${!isFileProto && hasSW ? ' · 已启用 PWA v2.0 离线缓存' : ''}
            </span>
          </div>
          ${conflicts.length > 0 ? `<button class="btn sm danger" data-action="open-conflicts">⚠️ 立即处理冲突 (${conflicts.length})</button>` : ''}
        </div>

        ${conflicts.length > 0 ? `
          <div class="conflict-box">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
              <strong style="color:var(--coral);">⚠️ 发现 ${conflicts.length} 项离线修改与云端存在冲突（其他无冲突项已照常自动同步）</strong>
              <button class="btn sm danger" data-action="open-conflicts">打开逐项对比处理</button>
            </div>
            <div class="muted">云端数据保持不变，您的本机离线修改也已完整保留，请在确认对比后选择「保留云端」或「使用本机修改」。</div>
          </div>
        ` : ''}

        <!-- 1. 选择同步服务与传输模式 -->
        <div class="card-soft" style="margin-bottom:14px;">
          <h3 style="margin:0 0 10px;font-size:15.5px;">第一步：选择同步服务与刷新方式</h3>
          <div class="grid-2" style="margin-bottom:10px;">
            <div>
              <label class="muted" style="display:block;margin-bottom:4px;">同步后端</label>
              <select class="select" id="syncProviderSelect" data-action="sync-provider-change">
                <option value="supabase_v2" ${cfg.provider === 'supabase_v2' ? 'selected' : ''}>Supabase 免费实时同步（推荐 · 手机直开不下载）</option>
                <option value="cloudbase_v2" ${cfg.provider === 'cloudbase_v2' ? 'selected' : ''}>腾讯云开发 CloudBase v2（需自配域名或原生环境）</option>
                <option value="mock_v2" ${cfg.provider === 'mock_v2' ? 'selected' : ''}>本地测试模拟服务端（test-room 并发/离线验收专用）</option>
                <option value="none" ${cfg.provider === 'none' ? 'selected' : ''}>仅本机离线使用（不连接云端）</option>
                <option value="gist" ${cfg.provider === 'gist' ? 'selected' : ''}>GitHub Gist（第三方手动整包备份 · 非逐项协同）</option>
              </select>
            </div>
            ${isV2 ? `
              <div>
                <label class="muted" style="display:block;margin-bottom:4px;">同步刷新模式</label>
                <select class="select" id="syncTransportSelect" data-action="sync-transport-change">
                  <option value="poll" ${cfg.transport !== 'realtime' ? 'selected' : ''}>定时刷新（每3秒前台轻量查版本号 · 共享型 PG 默认）</option>
                  <option value="realtime" ${cfg.transport === 'realtime' ? 'selected' : ''}>实时连接（Realtime 推送 · 需独享型 PG 或本地模拟服务）</option>
                </select>
              </div>
            ` : '<div></div>'}
          </div>

          ${cfg.provider === 'mock_v2' ? `
            <div style="margin-bottom:10px;">
              <label class="muted" style="display:block;margin-bottom:4px;">本地模拟测试服务地址</label>
              <div style="display:flex;gap:8px;">
                <input class="input" id="mockUrlInput" value="${esc(cfg.mockUrl || 'http://127.0.0.1:8777')}" />
                <button class="btn sm primary" data-action="sync-save-endpoint">保存地址</button>
              </div>
              <div class="muted" style="font-size:12px;margin-top:4px;">内置测试账号：<code>mom</code> / <code>kid</code> / <code>dad</code>（成员）与 <code>outsider</code>（非成员），密码均为 <code>123456</code>；预置测试房间：<code>test-room</code>（口令 <code>2026</code>）。</div>
            </div>
          ` : cfg.provider === 'supabase_v2' ? `
            <details style="margin-bottom:8px;">
              <summary style="cursor:pointer;font-size:13px;color:var(--jade-dark);font-weight:600;">⚙️ Supabase 免费云端参数（已预设家庭同步环境 · 零费用）</summary>
              <div class="grid-2" style="margin-top:8px;">
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">Supabase URL</label>
                  <input class="input" id="sbUrlInput" value="${esc(cfg.supabaseUrl || '')}" />
                </div>
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">Publishable Key（公开公钥，配合严格 RLS）</label>
                  <input class="input" id="sbPubKeyInput" type="password" value="${esc(cfg.supabaseKey || '')}" />
                </div>
              </div>
              <div style="margin-top:8px;">
                <button class="btn sm primary" data-action="sync-save-endpoint">保存环境参数</button>
              </div>
            </details>
          ` : cfg.provider === 'cloudbase_v2' ? `
            <details style="margin-bottom:8px;">
              <summary style="cursor:pointer;font-size:13px;color:var(--jade-dark);font-weight:600;">⚙️ CloudBase 环境参数（已预设上海环境 ${esc(cfg.cloudbaseEnvId)}）</summary>
              <div class="grid-2" style="margin-top:8px;">
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">EnvId</label>
                  <input class="input" id="cbEnvInput" value="${esc(cfg.cloudbaseEnvId || '')}" />
                </div>
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">Publishable Key（匿名公钥，非管理员密钥）</label>
                  <input class="input" id="cbPubKeyInput" type="password" value="${esc(cfg.cloudbasePublishKey || '')}" />
                </div>
              </div>
              <div style="margin-top:8px;">
                <button class="btn sm primary" data-action="sync-save-endpoint">保存环境参数</button>
              </div>
            </details>
          ` : ''}
        </div>

        ${isV2 ? `
          <!-- 2. 家庭账号登录 & 成员房间绑定 -->
          <div class="grid-2" style="margin-bottom:14px;">
            <div class="card-soft">
              <h3 style="margin:0 0 10px;font-size:15px;">第二步：家庭成员身份登录</h3>
              ${loggedIn ? `
                <div class="banner jade" style="padding:10px 12px;margin-bottom:10px;">
                  <span>👤</span>
                  <div>
                    <strong>已登录：${esc(cfg.displayName || cfg.username)}</strong>（UID: <code>${esc(cfg.accountId)}</code>）
                  </div>
                </div>
                <button class="btn sm danger" data-action="sync-logout">退出账号（切换将隔离本地数据）</button>
              ` : `
                <div style="display:flex;flex-direction:column;gap:8px;">
                  <input class="input" id="loginUserInput" placeholder="家庭成员账号（如 mom / dad / kid）" value="${esc(cfg.username || '')}" />
                  <input class="input" id="loginPassInput" type="password" placeholder="家庭账号密码" />
                  <button class="btn primary" data-action="sync-login">🔐 登录家庭账号</button>
                </div>
              `}
            </div>

            <div class="card-soft">
              <h3 style="margin:0 0 10px;font-size:15px;">第三步：绑定家庭房间（成员校验）</h3>
              <div style="display:flex;flex-direction:column;gap:8px;">
                <input class="input" id="roomIdInput" placeholder="家庭房间号（如 test-room）" value="${esc(cfg.roomId || '')}" />
                <input class="input" id="roomInviteInput" type="password" placeholder="家庭邀请口令（如 2026，至少4位）" value="${esc(cfg.inviteCode || '')}" />
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="btn primary" data-action="sync-join-room" ${!loggedIn ? 'disabled' : ''}>🤝 加入/切换房间</button>
                  <button class="btn amber" data-action="sync-create-room" ${!loggedIn ? 'disabled' : ''}>➕ 新建家庭房间</button>
                  <button class="btn sm" data-action="sync-manual-pull" ${!loggedIn || !cfg.roomId ? 'disabled' : ''}>🔄 立即拉取校准</button>
                </div>
              </div>
              <div class="muted" style="font-size:12px;margin-top:6px;">
                新设备进入房间时只拉取云端档案，绝不用空白默认值覆盖云端；非房间成员将被服务器拒绝读写与订阅。
              </div>
            </div>
          </div>
        ` : cfg.provider === 'gist' ? `
          <div class="card-soft" style="margin-bottom:14px;">
            <h3 style="margin:0 0 8px;font-size:15px;">GitHub Gist 手动快照备份（非实时逐项协同）</h3>
            <div class="grid-2" style="margin-bottom:8px;">
              <input class="input" id="ghTokenInput" type="password" value="${esc(cfg.githubToken)}" placeholder="GitHub Token (gist 权限)" />
              <input class="input" id="ghGistInput" value="${esc(cfg.gistId)}" placeholder="Gist ID（首次留空自动创建）" />
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn sm primary" data-action="sync-save-endpoint">保存配置</button>
              <button class="btn sm" data-action="gist-manual-push">⬆ 手动上传只读快照</button>
              <button class="btn sm" data-action="gist-manual-pull">⬇ 拉取并预览差异导入</button>
            </div>
          </div>
        ` : ''}

        <!-- 3. 本地备份导出 & 带差异预览的旧档案/JSON安全导入（已移除“强制覆盖云端”） -->
        <div class="card-soft">
          <h3 style="margin:0 0 10px;font-size:15.5px;">📦 安全备份导出与「差异预览」导入（兼容旧版 v1 档案）</h3>
          <div class="muted" style="margin-bottom:10px;">
            已按安全规范移除“强制覆盖云端”按钮。导入 JSON 或迁移旧版档案时，会先逐项对比差异并由您确认，再拆分为细粒度变更安全入队。
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <button class="btn primary" data-action="export-json">⬇ 导出当前档案 (.json)</button>
            <label class="btn" style="cursor:pointer;">
              🔍 选择备份文件并预览差异
              <input type="file" id="importJsonInput" accept=".json,application/json" style="display:none;" />
            </label>
            ${legacyLocal ? `<button class="btn amber" data-action="preview-legacy-local">📋 检测到本机 v1 旧档案 · 预览迁移</button>` : ''}
            <button class="btn danger" style="margin-left:auto;" data-action="reset-all">⚠️ 仅清空本机缓存</button>
          </div>

          ${ui.importPreview ? `
            <div class="conflict-box" style="margin-top:12px;border-color:#bfe4d3;background:#f7fcf9;">
              <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                <strong>🔍 导入差异预览：共解析 ${ui.importPreview.totalItems} 项，其中 ${ui.importPreview.diffCount} 项与当前不同</strong>
                <div style="display:flex;gap:6px;">
                  <button class="btn sm primary" data-action="confirm-import-preview" ${ui.importPreview.diffCount === 0 ? 'disabled' : ''}>✓ 确认逐项导入 (${ui.importPreview.diffCount})</button>
                  <button class="btn sm ghost" data-action="cancel-import-preview">取消</button>
                </div>
              </div>
              <div style="max-height:200px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;font-size:13px;">
                ${ui.importPreview.diffs.slice(0, 30).map((d) => `
                  <div style="padding:6px 10px;background:#fff;border:1px solid var(--border);border-radius:8px;">
                    <strong>${esc(d.label)}</strong>：
                    <span class="muted">${esc(formatValPreview(d.currentValue, false))}</span>
                    → <strong style="color:var(--jade-dark);">${esc(formatValPreview(d.incomingValue, false))}</strong>
                  </div>
                `).join('') || '<div class="muted">与当前档案完全一致，无需变更。</div>'}
                ${ui.importPreview.diffs.length > 30 ? `<div class="muted">……还有 ${ui.importPreview.diffs.length - 30} 项差异</div>` : ''}
              </div>
            </div>
          ` : ''}
        </div>
      </section>
    `;
  }

  // ========================================================================
  // 冲突逐项对比处理弹窗（保留两份内容：保留云端 / 使用本机修改）
  // ========================================================================
  function openConflictModal() {
    ui.conflictModalOpen = true;
    renderConflictModal();
  }

  function closeConflictModal() {
    ui.conflictModalOpen = false;
    $('#modalRoot').innerHTML = '';
  }

  function renderConflictModal() {
    const root = $('#modalRoot');
    if (!ui.conflictModalOpen) {
      if (!ui.morningModal.open) root.innerHTML = '';
      return;
    }
    const cfg = YW.Storage.loadSyncConfig();
    const list = YW.OpQueue ? YW.OpQueue.listConflicts(cfg.accountId, cfg.roomId) : [];

    root.innerHTML = `
      <div class="modal-backdrop" data-action="close-conflict-bg">
        <div class="modal-card">
          <div class="section-head">
            <h2 class="section-title">⚠️ 同步冲突对比处理（${list.length} 项）</h2>
            <button class="btn sm ghost" data-action="close-conflict">✕ 关闭</button>
          </div>
          ${list.length === 0 ? `
            <div style="text-align:center;padding:26px;">
              <div style="font-size:36px;">✅</div>
              <div style="font-size:16px;font-weight:700;margin-top:6px;">所有同步冲突已处理完毕！</div>
            </div>
          ` : `
            <div class="banner amber" style="margin-bottom:12px;">
              <span>🛡️</span>
              <div>离线期间另一台设备也修改了同一项。云端和本机两份内容均已保留，请逐项选择保留哪一份（选择「使用本机修改」将生成一次新的确认提交）。</div>
            </div>
            ${list.map((cf) => `
              <div class="conflict-box">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>${esc(cf.label)}</strong>
                  <span class="pill coral">${cf.reason === 'deleted_on_server' ? '云端已删除该项' : `原版本 v${cf.baseRevision} → 云端已更新至 v${cf.serverRevision}`}</span>
                </div>
                <div class="conflict-diff-grid">
                  <div class="conflict-side cloud">
                    <div style="font-weight:700;color:var(--sky);margin-bottom:4px;">☁️ 云端最新内容（v${cf.serverRevision}）</div>
                    <div>${esc(formatValPreview(cf.serverValue, cf.serverDeleted))}</div>
                    ${cf.serverUpdatedAt ? `<div class="muted" style="font-size:11.5px;margin-top:4px;">服务端确认：${esc(cf.serverUpdatedAt)}</div>` : ''}
                  </div>
                  <div class="conflict-side local">
                    <div style="font-weight:700;color:var(--amber);margin-bottom:4px;">📱 本机离线修改</div>
                    <div>${esc(formatValPreview(cf.localValue, cf.localAction === 'nb_delete' || cf.localAction === 'delete'))}</div>
                    <div class="muted" style="font-size:11.5px;margin-top:4px;">本机操作时间：${new Date(cf.localClientTs || cf.createdAt).toLocaleString()}</div>
                  </div>
                </div>
                <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
                  <button class="btn sm" data-action="conflict-keep-cloud" data-id="${cf.id}">☁️ 保留云端</button>
                  <button class="btn sm primary" data-action="conflict-use-local" data-id="${cf.id}">📱 使用本机修改</button>
                </div>
              </div>
            `).join('')}
          `}
        </div>
      </div>
    `;
  }

  // ========================================================================
  // 全屏「次日早背」弹层（早上3-5分钟快速书空昨晚错词+日积月累）
  // ========================================================================
  function openMorningModal() {
    const st = YW.Storage.getState();
    const items = [];
    st.notebook
      .filter((x) => x.status === 'active')
      .forEach((x) => {
        items.push({ kind: 'nb', id: x.id, title: x.text, sub: `${x.lessonTitle || '语文积累本'} · 连对 ${x.streak || 0}/${st.profile.streakTarget || 3}`, detail: x.detail || x.reason || '' });
      });
    const curUnit = getUnit();
    if (curUnit && curUnit.yuandi) {
      items.push({
        kind: 'yd',
        title: curUnit.yuandi.rjmTitle,
        sub: `${curUnit.title} · 日积月累晨背`,
        detail: curUnit.yuandi.rjmContent.join('\n')
      });
    }
    ui.morningModal.open = true;
    ui.morningModal.items = items;
    ui.morningModal.index = 0;
    renderMorningModal();
  }

  function closeMorningModal() {
    if (ui.morningModal.pad) {
      ui.morningModal.pad.destroy();
      ui.morningModal.pad = null;
    }
    ui.morningModal.open = false;
    $('#modalRoot').innerHTML = '';
  }

  function renderMorningModal() {
    const root = $('#modalRoot');
    if (!ui.morningModal.open) {
      root.innerHTML = '';
      return;
    }
    if (ui.morningModal.pad) {
      ui.morningModal.pad.destroy();
      ui.morningModal.pad = null;
    }
    const items = ui.morningModal.items;
    const cur = items[ui.morningModal.index];
    const firstChar = cur && cur.kind === 'nb' ? cur.title.replace(/[^一-龥]/g, '').charAt(0) : '';

    root.innerHTML = `
      <div class="modal-backdrop" data-action="close-morning-bg">
        <div class="modal-card">
          <div class="section-head">
            <h2 class="section-title">☀ 次日早背 · 3~5分钟书空唤醒</h2>
            <button class="btn sm ghost" data-action="close-morning">✕ 关闭</button>
          </div>
          ${!cur ? `
            <div style="text-align:center;padding:30px;">
              <div style="font-size:40px;">🌅</div>
              <div style="font-size:17px;font-weight:700;margin-top:8px;">积累本已全部清零，太棒了！</div>
            </div>
          ` : `
            <div style="text-align:center;margin-bottom:14px;">
              <span class="pill amber">第 ${ui.morningModal.index + 1} / ${items.length} 张</span>
              <span class="pill" style="margin-left:6px;">${esc(cur.sub)}</span>
            </div>
            <div style="background:#fffdf8;border:1.5px solid #e6dbc7;border-radius:16px;padding:18px;text-align:center;margin-bottom:14px;">
              <div style="font-family:var(--font-kai);font-size:${cur.kind === 'yd' ? '24px' : '40px'};font-weight:700;color:var(--jade-dark);line-height:1.4;">
                ${esc(cur.title)}
              </div>
              ${cur.detail ? `<div style="margin-top:10px;white-space:pre-line;font-size:${cur.kind === 'yd' ? '18px' : '14px'};color:var(--text-muted);font-family:${cur.kind === 'yd' ? 'var(--font-kai)' : 'inherit'};">${esc(cur.detail)}</div>` : ''}
            </div>

            ${cur.kind === 'nb' && firstChar ? `
              <div class="tianzi-wrap" style="margin-bottom:14px;">
                <canvas id="morningTianzi" class="tianzi-canvas" style="width:190px;height:190px;"></canvas>
                <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:center;">
                  ${cur.title.replace(/[^一-龥]/g, '').split('').slice(0, 4).map((ch) => `
                    <button class="btn sm" style="font-family:var(--font-kai);font-size:16px;" data-action="morning-pick-char" data-char="${esc(ch)}">书空「${esc(ch)}」</button>
                  `).join('')}
                  <button class="btn sm" data-action="morning-clear-pad">🧹 清空</button>
                </div>
              </div>
            ` : ''}

            <div style="display:flex;justify-content:center;gap:10px;flex-wrap:wrap;">
              <button class="btn" data-action="speak-text" data-text="${esc(cur.title.replace(/（.*?）/g, ''))}">🔊 朗读</button>
              ${cur.kind === 'nb' ? `<button class="btn primary" data-action="morning-pass" data-id="${cur.id}">✓ 记住啦（连对+1）</button>` : ''}
              <button class="btn" data-action="morning-prev" ${ui.morningModal.index === 0 ? 'disabled' : ''}>← 上一张</button>
              <button class="btn amber" data-action="morning-next">${ui.morningModal.index >= items.length - 1 ? '早背完成 ✓' : '下一张 →'}</button>
            </div>
          `}
        </div>
      </div>
    `;

    const c = $('#morningTianzi');
    if (c && firstChar) {
      ui.morningModal.pad = new YW.TianziPad(c, { char: firstChar, showGuide: true });
    }
  }

  // ========================================================================
  // 视图 8：AI 自然语音朗读设置中心（含音色/语速/试听/离线下载/缓存管理/发音纠错/月度统计）
  // ========================================================================
  async function refreshVoicePanelData() {
    if (YW.AudioCache) {
      ui.voiceCacheStats = await YW.AudioCache.getStats();
    }
    if (YW.AudioPlayerService) {
      ui.voicePendingStats = await YW.AudioPlayerService.fetchPendingStats();
    }
    if (ui.tab === 'voice') renderMain();
  }

  function updateTtsSettings(patch) {
    const cur = YW.AudioPlayerService ? YW.AudioPlayerService.getSettings() : {};
    const next = Object.assign({}, cur, patch || {});
    YW.Storage.commitOp('tts:settings', 'set', next, { label: '更新 AI 语音朗读设置' });
    // 同步更新听写台默认参数与实时音量
    ui.dict.rate = Number(next.ratePreset || 1.0);
    ui.dict.repeats = Number(next.repeatCount || 2);
    ui.dict.intervalSec = Number(next.dictationWaitSec !== undefined ? next.dictationWaitSec : 8);
    ui.shuowenRate = Number(next.ratePreset || 1.0);
    if (YW.AudioPlayerService && patch && patch.volume !== undefined) {
      YW.AudioPlayerService.setLiveVolume(patch.volume);
    }
    renderMain();
  }

  function renderVoiceSettings() {
    const s = YW.AudioPlayerService ? YW.AudioPlayerService.getSettings() : {};
    const localVoices = (YW.AudioCache && YW.AudioCache.LOCAL_VOICES) || [];
    const dl = YW.AudioPlayerService ? YW.AudioPlayerService.getDownloadState() : { running: false, total: 0, done: 0, queued: 0, failedItems: [] };
    const stats = ui.voiceCacheStats || { count: 0, totalBytes: 0 };
    const pStats = ui.voicePendingStats || (YW.AudioPlayerService ? YW.AudioPlayerService.getCachedPendingStats() : null);
    const pronMap = YW.AudioPlayerService ? YW.AudioPlayerService.getPronunciations() : {};
    const pronEntries = Object.entries(pronMap);
    const cfg = YW.Storage.loadSyncConfig();
    const isCloudReady = (cfg.provider === 'supabase_v2' || cfg.provider === 'cloudbase_v2') && cfg.accessToken && cfg.roomId;
    const dlPct = dl.total > 0 ? Math.round((dl.done / dl.total) * 100) : 0;
    const volPct = Math.round(Number(s.volume !== undefined ? s.volume : 1.0) * 100);

    return `
      <section class="card">
        <div class="section-head">
          <h2 class="section-title">🔊 AI 自然语音设置中心（本地免费模型生成 · 腾讯云共享离线播放）</h2>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="pill ${s.aiEnabled ? 'jade' : 'amber'}">${s.aiEnabled ? '✨ 小学语文老师 AI 语音' : '🔈 仅使用系统语音'}</span>
            <span class="pill sky">CosyVoice 3 + VoxCPM2 · 0 费用</span>
          </div>
        </div>

        <div class="banner jade" style="margin-bottom:14px;">
          <span>👩‍🏫</span>
          <div style="flex:1;">
            <strong>一次生成 · 关机可播 · 多端一致：</strong>
            生字/词语/听写由电脑端 <strong>CosyVoice 3</strong> 精准生成，句子/课文/古诗由 <strong>VoxCPM2</strong> 富有感情地范读并统一响度后存入家庭 CloudBase 云存储。
            <strong>电脑关机后，手机、平板和其它电脑均可直接播放并自动离线缓存！</strong>
          </div>
        </div>

        ${!isCloudReady ? `
          <div class="banner amber" style="margin-bottom:14px;">
            <span>🔐</span>
            <div style="flex:1;">
              <strong>提示：</strong>请先在「离线与云同步」登录家庭账号并加入家庭房间，即可拉取家庭云端的高清自然语音；断网或未登录时将优先播放本机离线缓存。
            </div>
            <button class="btn sm primary" data-action="goto-tab" data-tab="sync">去登录同步 →</button>
          </div>
        ` : ''}

        <!-- 1. 总开关、默认音色与音量调节 -->
        <div class="grid-2" style="margin-bottom:14px;">
          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;">① AI 高清朗读开关与音色试听</h3>
            <div style="display:flex;flex-direction:column;gap:10px;">
              <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                <div>
                  <strong>AI 高清自然朗读开关</strong>
                  <div class="muted" style="font-size:12px;">四级优先级：本机缓存 → 腾讯云已有音频 → 自动入待生成队列 → 系统临时朗读</div>
                </div>
                <input type="checkbox" ${s.aiEnabled ? 'checked' : ''} data-action="tts-toggle" data-key="aiEnabled" style="width:18px;height:18px;accent-color:var(--jade);" />
              </label>
              <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                <div>
                  <strong>自动缓存已播放音频到本机</strong>
                  <div class="muted" style="font-size:12px;">听过一遍自动存进 IndexedDB，后续断网/无信号照样秒播</div>
                </div>
                <input type="checkbox" ${s.autoCache ? 'checked' : ''} data-action="tts-toggle" data-key="autoCache" style="width:18px;height:18px;accent-color:var(--jade);" />
              </label>
              <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                <div>
                  <strong>未生成内容允许系统语音临时朗读</strong>
                  <div class="muted" style="font-size:12px;">同时自动加入云端待生成队列，电脑下次开机自动补全高清音频</div>
                </div>
                <input type="checkbox" ${s.fallbackSystemSpeech ? 'checked' : ''} data-action="tts-toggle" data-key="fallbackSystemSpeech" style="width:18px;height:18px;accent-color:var(--jade);" />
              </label>

              <div style="border-top:1px dashed var(--border);padding-top:10px;">
                <label class="muted" style="display:block;margin-bottom:4px;">默认朗读音色（全模块统一小学语文女老师）</label>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                  <select class="select" style="flex:1;" data-action="tts-select-str" data-key="localVoiceId">
                    ${localVoices.map((v) => `<option value="${v.id}" ${(s.localVoiceId || 'teacher_xiaoshutong') === v.id ? 'selected' : ''}>${esc(v.name)}（${esc(v.models)}）</option>`).join('')}
                  </select>
                  <button class="btn sm primary" data-action="tts-audition-teacher" data-type="word">🔊 试听词语</button>
                  <button class="btn sm sky" data-action="tts-audition-teacher" data-type="sentence">🔊 试听课文</button>
                </div>
              </div>

              <div>
                <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;">
                  <span class="muted">朗读音量调节</span>
                  <strong>${volPct}%</strong>
                </div>
                <input type="range" min="0.2" max="1.0" step="0.05" value="${Number(s.volume !== undefined ? s.volume : 1.0)}" data-action="tts-volume-range" style="width:100%;accent-color:var(--jade);" />
              </div>
            </div>
          </div>

          <div class="card-soft">
            <h3 style="margin:0 0 10px;font-size:15px;">② 分场景朗读速度与听写节奏（云端同步）</h3>
            <div style="display:flex;flex-direction:column;gap:10px;">
              <div>
                <label class="muted" style="display:block;margin-bottom:4px;">全局倍速调节（0.75× ~ 3.0× 实时保调变速，100% 复用缓存）</label>
                <select class="select" data-action="tts-select-num" data-key="ratePreset">
                  <option value="0.75" ${Number(s.ratePreset) === 0.75 ? 'selected' : ''}>0.75× 慢速陪读</option>
                  <option value="1" ${Number(s.ratePreset) === 1 ? 'selected' : ''}>1.0× 标准倍速（推荐）</option>
                  <option value="1.25" ${Number(s.ratePreset) === 1.25 ? 'selected' : ''}>1.25× 轻快复习</option>
                  <option value="1.5" ${Number(s.ratePreset) === 1.5 ? 'selected' : ''}>1.5× 快速复习</option>
                  <option value="2" ${Number(s.ratePreset) === 2 ? 'selected' : ''}>2.0× 双倍速刷听</option>
                  <option value="3" ${Number(s.ratePreset) === 3 ? 'selected' : ''}>3.0× 极速过一遍</option>
                </select>
              </div>
              <div class="grid-3">
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">生字朗读速度</label>
                  <select class="select" data-action="tts-select-num" data-key="charRate">
                    ${[0.75, 0.85, 0.95, 1.0, 1.15].map((r) => `<option value="${r}" ${Number(s.charRate || 0.85) === r ? 'selected' : ''}>${r}×${r === 0.85 ? '(默认)' : ''}</option>`).join('')}
                  </select>
                </div>
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">词语朗读速度</label>
                  <select class="select" data-action="tts-select-num" data-key="wordRate">
                    ${[0.75, 0.85, 0.9, 1.0, 1.15].map((r) => `<option value="${r}" ${Number(s.wordRate || 0.9) === r ? 'selected' : ''}>${r}×${r === 0.9 ? '(默认)' : ''}</option>`).join('')}
                  </select>
                </div>
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">课文/古诗速度</label>
                  <select class="select" data-action="tts-select-num" data-key="articleRate">
                    ${[0.8, 0.88, 0.95, 1.0, 1.15].map((r) => `<option value="${r}" ${Number(s.articleRate || 0.95) === r ? 'selected' : ''}>${r}×${r === 0.95 ? '(默认)' : ''}</option>`).join('')}
                  </select>
                </div>
              </div>
              <div class="grid-2">
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">听写重复次数（默认2遍）</label>
                  <select class="select" data-action="tts-select-num" data-key="repeatCount">
                    ${[1, 2, 3, 4].map((n) => `<option value="${n}" ${Number(s.repeatCount) === n ? 'selected' : ''}>每个词读 ${n} 遍${n === 2 ? '（推荐）' : ''}</option>`).join('')}
                  </select>
                </div>
                <div>
                  <label class="muted" style="display:block;margin-bottom:4px;">听写等待书写时间（默认8秒）</label>
                  <select class="select" data-action="tts-select-num" data-key="dictationWaitSec">
                    ${[0, 5, 8, 10, 12, 15, 20].map((sec) => `<option value="${sec}" ${Number(s.dictationWaitSec) === sec ? 'selected' : ''}>${sec === 0 ? '手动切换下一词' : `等待 ${sec} 秒${sec === 8 ? '（默认）' : ''}`}</option>`).join('')}
                  </select>
                </div>
              </div>
              <div class="muted" style="font-size:12px;">听写同一词语两遍之间自动停顿 1.5 秒，复播直接复用已有音频，确保上一条结束后再播下一条。</div>
            </div>
          </div>
        </div>

        <!-- 2. 离线音频下载（单课 / 单单元 / 整册教材） & 本地缓存与云端队列统计 -->
        <div class="grid-2" style="margin-bottom:14px;">
          <div class="card-soft">
            <h3 style="margin:0 0 8px;font-size:15px;">③ 离线音频下载（支持无网络离线播放）</h3>
            <div class="muted" style="font-size:12.5px;margin-bottom:10px;">
              从家庭 CloudBase 云存储下载已生成的高清 MP3 到本机离线缓存（<strong>绝不触发任何收费云端合成</strong>）；云端尚未生成的词条会自动登记到待生成队列。
            </div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
              <select class="select" data-action="tts-dl-lesson-pick">
                ${YW.INDEX.allLessons.map((l) => `<option value="${l.id}" ${l.id === ui.voiceDlLessonId ? 'selected' : ''}>第${l.num}课 ${esc(l.title)}</option>`).join('')}
              </select>
              <button class="btn sm primary" style="white-space:nowrap;" data-action="tts-dl-lesson" ${dl.running ? 'disabled' : ''}>📥 下载本课音频</button>
            </div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
              <select class="select" data-action="tts-dl-unit-pick">
                ${YW.UNITS.map((u) => `<option value="${u.id}" ${u.id === ui.voiceDlUnitId ? 'selected' : ''}>${esc(u.title)}</option>`).join('')}
              </select>
              <button class="btn sm amber" style="white-space:nowrap;" data-action="tts-dl-unit" ${dl.running ? 'disabled' : ''}>📦 下载本单元</button>
            </div>
            <div style="margin-bottom:10px;">
              <button class="btn sm sky" data-action="tts-dl-textbook" ${dl.running ? 'disabled' : ''}>📚 下载整册教材已有音频（四年级上册）</button>
            </div>

            ${dl.total > 0 ? `
              <div style="padding:10px 12px;border-radius:10px;background:#fff;border:1px solid var(--border);">
                <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px;">
                  <strong>${esc(dl.label)} ${dl.running ? '下载中…' : '已完成'}</strong>
                  <span>${dl.done} / ${dl.total} (${dlPct}%)</span>
                </div>
                <div class="progress-bar" style="margin-bottom:6px;"><div class="progress-fill" style="width:${dlPct}%;"></div></div>
                <div class="muted" style="font-size:12px;">
                  本机已缓存：${dl.cached} · 云端新下载：${dl.synthesized} · 待电脑生成：${dl.queued || 0} · 失败：${dl.failedItems.length}
                  ${dl.currentText ? `<br/>当前处理：${esc(dl.currentText)}` : ''}
                  ${dl.lastError && dl.failedItems.length ? `<br/><span style="color:var(--coral);">最近错误：${esc(dl.lastError)}</span>` : ''}
                </div>
                <div style="display:flex;gap:8px;margin-top:8px;">
                  ${dl.running ? `<button class="btn sm danger" data-action="tts-dl-cancel">⏹ 停止下载</button>` : ''}
                  ${!dl.running && dl.failedItems.length > 0 ? `<button class="btn sm primary" data-action="tts-dl-retry">🔄 重试失败项 (${dl.failedItems.length})</button>` : ''}
                </div>
              </div>
            ` : ''}
          </div>

          <div class="card-soft">
            <h3 style="margin:0 0 8px;font-size:15px;">④ 本机缓存空间 & 云端本地音频状态</h3>
            <div class="grid-2" style="margin-bottom:10px;">
              <div class="stat-card">
                <span class="stat-label">本机已缓存离线音频</span>
                <span class="stat-val" style="color:var(--jade);font-size:22px;">${stats.count} <small style="font-size:12px;">条</small></span>
                <span class="stat-sub">占用空间：${YW.AudioCache ? YW.AudioCache.formatBytes(stats.totalBytes) : '0 B'}</span>
              </div>
              <div class="stat-card">
                <span class="stat-label">云端本地AI音频 / 待生成</span>
                <span class="stat-val" style="color:var(--sky);font-size:22px;">${pStats ? pStats.localReadyCount : '--'} <small style="font-size:12px;">/ 待生 ${pStats ? pStats.pendingCount : '--'}</small></span>
                <span class="stat-sub">电脑打开本地生成工具即可补全待生成项</span>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn sm" data-action="tts-refresh-stats">🔄 刷新缓存与云端状态</button>
              <button class="btn sm danger" data-action="tts-clear-cache">🗑 清理本机音频缓存</button>
            </div>
          </div>
        </div>

        <!-- 3. 多音字及家长发音纠错管理（四级优先级最高，保存后同步多端并触发重新生成队列） -->
        <div class="card-soft">
          <h3 style="margin:0 0 8px;font-size:15px;">⑤ 发音纠错管理（优先级最高 · 多端同步 · 自动更新缓存版本）</h3>
          <div class="muted" style="font-size:12.5px;margin-bottom:10px;">
            系统已内置常见多音字（行/长/重/乐/好/得/着/地）、一不变调、轻声词、儿化音与古诗特读（如《鹿柴》zhài、《出塞》jiàng/jiào）。
            家长也可手动指定单字或词语读音（如 <code>行</code> → <code>hang2</code>），保存后会自动清除旧缓存并加入电脑重生成队列。
          </div>
          <div style="display:grid;grid-template-columns:0.8fr 1.2fr auto auto;gap:8px;margin-bottom:10px;" class="nb-add-grid">
            <input class="input" id="ttsPronChar" maxlength="6" placeholder="汉字或词语（如：行）" />
            <input class="input" id="ttsPronPinyin" placeholder="正确拼音和声调（如：hang2 或 háng）" />
            <button class="btn sm" data-action="tts-pron-test">🔊 试听</button>
            <button class="btn sm primary" data-action="tts-pron-save">💾 保存并重新生成</button>
          </div>
          ${pronEntries.length ? `
            <div style="display:flex;flex-wrap:wrap;gap:8px;">
              ${pronEntries.map(([ch, py]) => `
                <div class="pill sky" style="padding:4px 10px;gap:6px;">
                  <strong>「${esc(ch)}」→ ${esc(py)}</strong>
                  <button class="btn sm" style="padding:1px 6px;font-size:11px;" data-action="speak-text" data-text="${esc(ch)}" data-type="character" data-pinyin="${esc(py)}">🔊</button>
                  <button class="btn sm" style="padding:1px 6px;font-size:11px;" data-action="tts-pron-regen" data-char="${esc(ch)}" data-pinyin="${esc(py)}" title="加入电脑高优先级重生成队列">🔄</button>
                  <button class="btn sm ghost" style="padding:1px 6px;font-size:11px;" data-action="tts-pron-del" data-char="${esc(ch)}">✕</button>
                </div>
              `).join('')}
            </div>
          ` : '<div class="muted" style="font-size:12.5px;">当前暂无自定义纠错记录，已启用四级智能发音词典（教材标注 + 多音字上下文词典）。</div>'}
        </div>
      </section>
    `;
  }

  // ========================================================================
  // 主渲染 & 动态组件挂载
  // ========================================================================
  function renderMain() {
    if (ui.tianziPad) {
      ui.tianziPad.destroy();
      ui.tianziPad = null;
    }
    const root = $('#mainView');
    if (!root) return;

    let html = '';
    if (ui.tab === 'desk') html = renderDesk();
    else if (ui.tab === 'words') html = renderWords();
    else if (ui.tab === 'dictation') html = renderDictation();
    else if (ui.tab === 'quanjie') html = renderQuanjie();
    else if (ui.tab === 'notebook') html = renderNotebook();
    else if (ui.tab === 'final') html = renderFinal();
    else if (ui.tab === 'sync') html = renderSync();
    else if (ui.tab === 'voice') html = renderVoiceSettings();

    root.innerHTML = html;
    updateNavBadges();

    // 挂载字词四步法田字格（含逐笔动画回调）
    const tzCanvas = $('#tianziCanvas');
    if (tzCanvas && ui.selectedChar) {
      ui.tianziPad = new YW.TianziPad(tzCanvas, {
        char: ui.selectedChar,
        showGuide: true,
        onStrokeStep: (idx) => updateStrokeStepDOM(idx)
      });
    }

    // 绑定导入 JSON 差异预览监听（绝不直接覆盖）
    const importInput = $('#importJsonInput');
    if (importInput) {
      importInput.onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            ui.importPreview = YW.Storage.previewLegacyImport(String(reader.result));
            renderMain();
          } catch (err) {
            toast(`解析失败：${err.message}`, 'warn');
          }
        };
        reader.readAsText(file, 'utf-8');
      };
    }
  }

  // 安全刷新远程同步视图：绝不打断输入焦点、草稿、听写会话或田字格手写笔迹
  function handleRemoteStateApplied(ev) {
    updateNavBadges();
    if (ui.conflictModalOpen) renderConflictModal();
    if (!ev || ev.type !== 'remote_applied' || !ev.changedKeys || !ev.changedKeys.length) return;

    const activeEl = document.activeElement;
    const isEditing = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
    const isDrawing = ui.tianziPad && ui.tianziPad.strokes && ui.tianziPad.strokes.length > 0;
    const inDictation = ui.tab === 'dictation' && ui.dict.queue && ui.dict.queue.length > 0;

    if (isEditing || isDrawing || inDictation || ui.isComposing || ui.morningModal.open) {
      ui.pendingRemoteRefresh = true;
      return;
    }
    renderMain();
  }

  // ========================================================================
  // 全局事件委托
  // ========================================================================
  function bindEvents() {
    // 顶部与侧边导航
    $$('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $('#syncStatusPill').addEventListener('click', () => switchTab('sync'));
    $('#btnQuickMorning').addEventListener('click', openMorningModal);
    const voiceBtn = $('#btnVoiceSettings');
    if (voiceBtn) voiceBtn.addEventListener('click', () => switchTab('voice'));
    const cfPill = $('#btnConflictPill');
    if (cfPill) cfPill.addEventListener('click', openConflictModal);
    const fontBtn = $('#btnFontSize');
    if (fontBtn) {
      fontBtn.addEventListener('click', toggleFontPopover);
    }
    const autoSaveTimers = {};
    function commitAutoSaveInput(el, immediate) {
      if (!el || !el.dataset || !el.dataset.autosaveKey) return;
      if (ui.isComposing) return;
      const key = el.dataset.autosaveKey;
      const label = el.dataset.autosaveLabel || key;
      const run = () => {
        delete autoSaveTimers[key];
        if (ui.isComposing) return;
        const val = el.tagName === 'TEXTAREA' ? el.value : el.value.trim();
        const prev = YW.Storage.getItemCurrentValue(key) || '';
        if (val !== prev) {
          YW.Storage.commitOp(key, 'set', val, { label });
        }
      };
      if (autoSaveTimers[key]) {
        clearTimeout(autoSaveTimers[key]);
        delete autoSaveTimers[key];
      }
      if (immediate) run();
      else autoSaveTimers[key] = setTimeout(run, 600);
    }

    document.addEventListener('compositionstart', () => { ui.isComposing = true; });
    document.addEventListener('compositionend', (e) => {
      ui.isComposing = false;
      const el = e.target && e.target.closest && e.target.closest('[data-autosave-key]');
      if (el) commitAutoSaveInput(el, false);
    });
    document.addEventListener('input', (e) => {
      const el = e.target && e.target.closest && e.target.closest('[data-autosave-key]');
      if (el) commitAutoSaveInput(el, false);
    });
    document.addEventListener('focusout', (e) => {
      const el = e.target && e.target.closest && e.target.closest('[data-autosave-key]');
      if (el) commitAutoSaveInput(el, true);
      if (ui.pendingRemoteRefresh) {
        ui.pendingRemoteRefresh = false;
        setTimeout(() => {
          const ae = document.activeElement;
          if (!ae || (ae.tagName !== 'INPUT' && ae.tagName !== 'TEXTAREA')) renderMain();
        }, 80);
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (ui.morningModal.open) closeMorningModal();
        if (ui.conflictModalOpen) closeConflictModal();
        if (ui.fontPopoverOpen) closeFontPopover();
      }
    });

    // 点击事件委托
    document.body.addEventListener('click', async (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const act = target.dataset.action;

      if (act === 'goto-tab') {
        switchTab(target.dataset.tab);
      } else if (act === 'goto-qj-sub') {
        ui.quanjieSub = target.dataset.sub;
        switchTab('quanjie');
      } else if (act === 'timer-toggle') {
        toggleTimer();
      } else if (act === 'timer-set') {
        setTimerMinutes(Number(target.dataset.min) || 25);
      } else if (act === 'set-sched-mode') {
        YW.Storage.commitOp('profile:scheduleMode', 'set', target.dataset.mode, { label: '切换每晚排程模式' });
        renderMain();
      } else if (act === 'save-profile') {
        const name = ($('#profileNameInput') && $('#profileNameInput').value.trim()) || '小书童';
        YW.Storage.commitOp('profile:studentName', 'set', name, { label: '修改学生昵称' });
        toast('学生昵称已保存', 'ok');
        renderMain();
      } else if (act === 'pick-unit') {
        const uid = target.dataset.unit;
        const u = getUnit(uid);
        YW.Storage.saveLocalPrefs({
          currentUnitId: uid,
          currentLessonId: (u.lessons && u.lessons.length) ? u.lessons[0].id : getLesson().id
        });
        ui.selectedChar = null;
        ui.selectedCopyWord = null;
        renderMain();
      } else if (act === 'pick-lesson') {
        const lid = target.dataset.lesson;
        const l = getLesson(lid);
        YW.Storage.saveLocalPrefs({ currentLessonId: lid, currentUnitId: l.unitId });
        ui.selectedChar = null;
        ui.selectedCopyWord = null;
        renderMain();
      } else if (act === 'pick-word-step') {
        ui.wordStep = Number(target.dataset.step) || 1;
        renderMain();
      } else if (act === 'pick-char') {
        stopShuowenVoice();
        ui.selectedChar = target.dataset.char;
        ui.activeStrokeStep = -1;
        renderMain();
      } else if (act === 'toggle-shuowen-voice') {
        if (ui.shuowenSpeaking) stopShuowenVoice();
        else speakCurrentCharShuowen(false);
      } else if (act === 'toggle-lesson-shuowen') {
        if (ui.shuowenAutoLesson) stopShuowenVoice();
        else speakCurrentCharShuowen(true);
      } else if (act === 'tz-play-anim') {
        if (ui.tianziPad) {
          const ok = ui.tianziPad.playStrokeAnimation({ durationMs: 520, pauseMs: 180 });
          if (!ok) toast('该字暂无笔顺动画数据', 'warn');
        }
      } else if (act === 'tz-step-to') {
        const idx = Number(target.dataset.idx);
        if (ui.tianziPad && !Number.isNaN(idx)) {
          ui.tianziPad.playStrokeAnimation({ startIdx: idx, singleOnly: true, durationMs: 420, pauseMs: 80 });
          const meta = YW.HANZI_META && YW.HANZI_META[ui.selectedChar];
          const rawNm = meta && meta.orderNames && meta.orderNames[idx];
          if (rawNm) {
            const nm = YW.HanziHelper ? YW.HanziHelper.cleanStrokeName(rawNm) : rawNm;
            YW.Speech.speakText(`第${idx + 1}笔，${nm}`, { rate: 0.92 });
          }
        }
      } else if (act === 'speak-strokes') {
        const ch = target.dataset.char;
        const meta = YW.HANZI_META && YW.HANZI_META[ch];
        if (meta && meta.orderNames && meta.orderNames.length) {
          const cleaned = meta.orderNames.map((n) => (YW.HanziHelper ? YW.HanziHelper.cleanStrokeName(n) : n));
          YW.Speech.speakText(`${ch}字，共${meta.strokes}画，笔顺是：${cleaned.join('、')}`, { rate: 0.85 });
          if (ui.tianziPad) ui.tianziPad.playStrokeAnimation({ durationMs: 560, pauseMs: 220 });
        }
      } else if (act === 'speak-text') {
        YW.Speech.speakText(target.dataset.text, {
          contentType: target.dataset.type || (String(target.dataset.text || '').length <= 1 ? 'character' : String(target.dataset.text || '').length <= 4 ? 'word' : 'sentence'),
          pinyin: target.dataset.pinyin || '',
          lessonId: target.dataset.lesson || '',
          unitId: target.dataset.unit || '',
          ratePreset: YW.AudioPlayerService ? YW.AudioPlayerService.getSettings().ratePreset : 1.0
        });
      } else if (act === 'download-lesson-audio') {
        const lid = target.dataset.lesson || getLesson().id;
        const lTitle = target.dataset.title || lid;
        ui.voiceDlLessonId = lid;
        switchTab('voice');
        if (YW.AudioPlayerService) {
          YW.AudioPlayerService.downloadLessonAudio(lid, lTitle).then(() => refreshVoicePanelData());
        }
      } else if (act === 'recite-play-all') {
        const rid = target.dataset.id;
        const rec = (YW.RECITATIONS || []).find((r) => r.id === rid);
        if (!rec || !YW.AudioPlayerService) return;
        if (ui.recitePlay.recId === rid) {
          YW.AudioPlayerService.stop();
          ui.recitePlay = { recId: '', lineIdx: -1, paused: false };
          renderMain();
          return;
        }
        const cType = rec.author === '课文必背' ? 'article' : 'poem';
        const items = (rec.lines || []).map((ln, idx) => ({ key: `line_${idx}`, text: ln, contentType: cType }));
        ui.recitePlay = { recId: rid, lineIdx: 0, paused: false };
        renderMain();
        YW.AudioPlayerService.playSequence(items, {
          ownerId: `recite_${rid}`,
          pauseMs: 260,
          onItem: (idx) => {
            ui.recitePlay = { recId: rid, lineIdx: idx, paused: false };
            if (ui.tab === 'final' && ui.finalSub === 'recite') renderMain();
          },
          onDone: () => {
            ui.recitePlay = { recId: '', lineIdx: -1, paused: false };
            if (ui.tab === 'final' && ui.finalSub === 'recite') renderMain();
          }
        });
      } else if (act === 'recite-play-line') {
        const rid = target.dataset.id;
        const idx = Number(target.dataset.idx) || 0;
        const rec = (YW.RECITATIONS || []).find((r) => r.id === rid);
        if (!rec || !YW.AudioPlayerService) return;
        const cType = rec.author === '课文必背' ? 'article' : 'poem';
        const items = (rec.lines || []).map((ln, i) => ({ key: `line_${i}`, text: ln, contentType: cType }));
        ui.recitePlay = { recId: rid, lineIdx: idx, paused: false };
        renderMain();
        YW.AudioPlayerService.playSequence(items, {
          ownerId: `recite_${rid}`,
          startIndex: idx,
          pauseMs: 260,
          onItem: (i) => {
            ui.recitePlay = { recId: rid, lineIdx: i, paused: false };
            if (ui.tab === 'final' && ui.finalSub === 'recite') renderMain();
          },
          onDone: () => {
            ui.recitePlay = { recId: '', lineIdx: -1, paused: false };
            if (ui.tab === 'final' && ui.finalSub === 'recite') renderMain();
          }
        });
      } else if (act === 'recite-pause-resume') {
        if (!YW.AudioPlayerService) return;
        if (ui.recitePlay.paused) {
          YW.AudioPlayerService.resume();
          ui.recitePlay.paused = false;
        } else {
          YW.AudioPlayerService.pause();
          ui.recitePlay.paused = true;
        }
        renderMain();
      } else if (act === 'recite-toggle-loop') {
        if (!YW.AudioPlayerService) return;
        ui.recitePlay.loopCurrent = !ui.recitePlay.loopCurrent;
        YW.AudioPlayerService.setLoopCurrent(ui.recitePlay.loopCurrent);
        toast(ui.recitePlay.loopCurrent ? '已开启单句循环跟读 🔁' : '已恢复顺序连读');
        renderMain();
      } else if (act === 'recite-prev') {
        if (YW.AudioPlayerService) YW.AudioPlayerService.prev();
      } else if (act === 'recite-next') {
        if (YW.AudioPlayerService) YW.AudioPlayerService.next();
      } else if (act === 'tts-audition-teacher') {
        const cType = target.dataset.type || 'sentence';
        const sampleText = cType === 'word'
          ? '观潮'
          : '午后一点左右，从远处传来隆隆的响声，好像闷雷滚动。';
        if (YW.AudioPlayerService) {
          YW.AudioPlayerService.play({
            text: sampleText,
            contentType: cType,
            onError: (err) => toast(err.message || '试听失败', 'warn')
          });
          toast(`正在试听小学语文老师（${cType === 'word' ? '词语' : '课文句子'}）`, 'ok');
        }
      } else if (act === 'tts-dl-lesson') {
        const l = getLesson(ui.voiceDlLessonId);
        if (YW.AudioPlayerService && l) {
          YW.AudioPlayerService.downloadLessonAudio(l.id, `第${l.num}课《${l.title}》`).then(() => refreshVoicePanelData());
        }
      } else if (act === 'tts-dl-unit') {
        const u = getUnit(ui.voiceDlUnitId);
        if (YW.AudioPlayerService && u) {
          YW.AudioPlayerService.downloadUnitAudio(u.id, u.title).then(() => refreshVoicePanelData());
        }
      } else if (act === 'tts-dl-textbook') {
        if (YW.AudioPlayerService) {
          YW.AudioPlayerService.downloadTextbookAudio().then(() => refreshVoicePanelData());
        }
      } else if (act === 'tts-dl-cancel') {
        if (YW.AudioPlayerService) YW.AudioPlayerService.cancelDownload();
      } else if (act === 'tts-dl-retry') {
        if (YW.AudioPlayerService) {
          YW.AudioPlayerService.retryFailedDownload().then(() => refreshVoicePanelData());
        }
      } else if (act === 'tts-refresh-stats') {
        refreshVoicePanelData().then(() => toast('已刷新本地缓存与云端待生成状态', 'ok'));
      } else if (act === 'tts-clear-cache') {
        if (global.confirm('确定清理本机已下载的全部离线朗读音频吗？（不会删除云端缓存和学习记录）')) {
          if (YW.AudioCache) {
            await YW.AudioCache.clearAll();
            await refreshVoicePanelData();
            toast('已清理本机离线音频缓存', 'ok');
          }
        }
      } else if (act === 'tts-pron-test') {
        const ch = ($('#ttsPronChar') && $('#ttsPronChar').value.trim()) || '';
        const py = ($('#ttsPronPinyin') && $('#ttsPronPinyin').value.trim()) || '';
        if (!ch || !py) { toast('请先输入汉字/词语和正确拼音（如：行 + hang2）', 'warn'); return; }
        if (YW.AudioPlayerService) {
          YW.AudioPlayerService.play({
            text: ch,
            contentType: ch.length === 1 ? 'polyphone' : 'word',
            pinyin: py,
            onError: (err) => toast(err.message || '试听失败', 'warn')
          });
        }
      } else if (act === 'tts-pron-save') {
        const ch = ($('#ttsPronChar') && $('#ttsPronChar').value.trim()) || '';
        const rawPy = ($('#ttsPronPinyin') && $('#ttsPronPinyin').value.trim()) || '';
        const normPy = YW.AudioCache ? YW.AudioCache.normalizePinyinToNumTone(rawPy) : rawPy;
        if (!ch || !normPy) { toast('请输入有效汉字与拼音（如 xing2 / hang2 / bó）', 'warn'); return; }
        YW.Storage.commitOp(`tts:pronunciation:${ch}`, 'set', normPy, { label: `设置「${ch}」读音为 ${normPy}` });
        if (YW.AudioPlayerService) {
          await YW.AudioPlayerService.requestPronunciationRegenerate({
            text: ch,
            pinyin: normPy,
            contentType: ch.length === 1 ? 'polyphone' : 'word'
          });
        }
        toast(`已保存「${ch}」发音纠错：${normPy}，已清旧缓存并加入重生成队列（多端同步）`, 'ok');
        refreshVoicePanelData();
        renderMain();
      } else if (act === 'tts-pron-regen') {
        const ch = target.dataset.char;
        const py = target.dataset.pinyin || '';
        if (ch && YW.AudioPlayerService) {
          await YW.AudioPlayerService.requestPronunciationRegenerate({
            text: ch,
            pinyin: py,
            contentType: ch.length === 1 ? 'polyphone' : 'word'
          });
          toast(`已将「${ch}(${py})」加入电脑高优先级重生成队列`, 'ok');
          refreshVoicePanelData();
        }
      } else if (act === 'tts-pron-del') {
        const ch = target.dataset.char;
        if (ch) {
          YW.Storage.commitOp(`tts:pronunciation:${ch}`, 'set', '', { label: `移除「${ch}」自定义发音` });
          toast(`已恢复「${ch}」默认教材读音`);
          renderMain();
        }
      } else if (act === 'close-font-popover') {
        closeFontPopover();
      } else if (act === 'close-font-popover-bg') {
        if (e.target === target) closeFontPopover();
      } else if (act === 'font-step') {
        const delta = Number(target.dataset.delta) || 0;
        setCustomFontPx(getCurrentFontPx() + delta);
      } else if (act === 'font-preset') {
        setCustomFontPx(Number(target.dataset.px) || 18);
      } else if (act === 'font-reset-default') {
        try {
          global.localStorage.removeItem('yw_font_px');
          global.localStorage.removeItem('yw_font_mode');
        } catch (_) {}
        const defPx = getDefaultFontPxForDevice();
        applyFontPx(defPx);
        renderFontPopover();
        toast(`已恢复当前设备推荐字号（${defPx}px）`, 'ok');
      } else if (act === 'font-apply-input') {
        const inp = $('#fontCustomPxInput');
        if (inp) setCustomFontPx(Number(inp.value) || 20);
      } else if (act === 'tz-toggle-guide') {
        if (ui.tianziPad) ui.tianziPad.setShowGuide(!ui.tianziPad.showGuide);
      } else if (act === 'tz-undo') {
        if (ui.tianziPad) ui.tianziPad.undo();
      } else if (act === 'tz-clear') {
        if (ui.tianziPad) ui.tianziPad.clear();
      } else if (act === 'save-char-note') {
        if (ui.isComposing) return;
        const ch = target.dataset.char;
        const lid = getLesson().id;
        const w1 = ($('#charWord1') && $('#charWord1').value.trim()) || '';
        const w2 = ($('#charWord2') && $('#charWord2').value.trim()) || '';
        const w3 = ($('#charWord3') && $('#charWord3').value.trim()) || '';
        const sentence = ($('#charSentence') && $('#charSentence').value.trim()) || '';
        // 仅提交实际发生变化的独立槽位（清空也保存），同字改组词与改造句互不覆盖！
        let changed = 0;
        [['w1', w1], ['w2', w2], ['w3', w3], ['sentence', sentence]].forEach(([field, val]) => {
          const key = `lesson:${lid}:char:${ch}:${field}`;
          const prevVal = YW.Storage.getItemCurrentValue(key) || '';
          if (prevVal !== val) {
            YW.Storage.commitOp(key, 'set', val, { label: `「${ch}」${field === 'sentence' ? '造句' : '组词' + field.slice(1)}` });
            changed += 1;
          }
        });
        toast(changed > 0 ? `「${ch}」已保存 ${changed} 项变动！` : `「${ch}」内容无变化`, 'ok');
      } else if (act === 'add-char-nb') {
        const ch = target.dataset.char;
        const l = getLesson();
        YW.Storage.addToNotebook({
          text: ch,
          type: 'char',
          lessonTitle: `${l.num} ${l.title}`,
          detail: '说文解字标记的重点难字',
          reason: '重点生字提前防错'
        });
        toast(`已将「${ch}」收进语文积累本！`, 'ok');
        updateNavBadges();
      } else if (act === 'pick-copy-word') {
        ui.selectedCopyWord = target.dataset.word;
        renderMain();
      } else if (act === 'set-copy-count') {
        const w = target.dataset.word;
        const cnt = Math.max(0, Math.min(10, Number(target.dataset.count) || 0));
        const lid = getLesson().id;
        YW.Storage.commitOp(`lesson:${lid}:copy:${w}`, 'set', cnt, { label: `抄写「${w}」设为 ${cnt} 遍` });
        if (cnt === 10) YW.Speech.playSuccessChime();
        renderMain();
      } else if (act === 'launch-lesson-dict') {
        ui.dict.source = 'lesson';
        ui.dict.lessonId = target.dataset.lesson;
        ui.dict.blindMode = target.dataset.blind !== '0';
        buildDictationQueue();
        switchTab('dictation');
      } else if (act === 'quick-nb-dict') {
        ui.dict.source = 'notebook';
        ui.dict.blindMode = true;
        buildDictationQueue();
        switchTab('dictation');
      } else if (act === 'final-dict') {
        ui.dict.source = target.dataset.source;
        ui.dict.blindMode = true;
        buildDictationQueue();
        switchTab('dictation');
      } else if (act === 'dict-play') {
        if (ui.dict.intervalSec > 0) playDictationAuto();
        else speakCurrentDictWord();
      } else if (act === 'dict-stop') {
        stopDictationAuto();
        renderMain();
      } else if (act === 'dict-reveal') {
        ui.dict.revealed = !ui.dict.revealed;
        renderMain();
      } else if (act === 'dict-reveal-all') {
        ui.dict.blindMode = !ui.dict.blindMode;
        renderMain();
      } else if (act === 'dict-prev') {
        if (ui.dict.index > 0) {
          ui.dict.index -= 1;
          ui.dict.revealed = false;
          renderMain();
        }
      } else if (act === 'dict-pause-resume') {
        if (ui.dict.paused) resumeDictationAuto();
        else pauseDictationAuto();
      } else if (act === 'dict-replay') {
        speakCurrentDictWord();
      } else if (act === 'dict-skip' || act === 'dict-next') {
        stopDictationAuto();
        if (ui.dict.index < ui.dict.queue.length - 1) {
          ui.dict.index += 1;
          ui.dict.revealed = false;
          renderMain();
        }
      } else if (act === 'dict-jump') {
        ui.dict.index = Number(target.dataset.idx) || 0;
        ui.dict.revealed = false;
        renderMain();
      } else if (act === 'dict-grade') {
        const res = target.dataset.res;
        const d = ui.dict;
        const item = d.queue[d.index];
        if (!item) return;
        d.results[d.index] = res;
        d.revealed = true;
        YW.Storage.commitOp(`daily:${YW.Storage.todayStr()}:dictationCount`, 'increment', { delta: 1 }, {
          label: `听写「${item.word}」计数 +1`
        });
        if (res === 'right') {
          if (item.notebookId) {
            const grad = YW.Storage.recordNotebookAttempt(item.notebookId, true);
            if (grad) {
              YW.Speech.playSuccessChime();
              toast(`太棒了！「${item.word}」连对达标，已从积累本自动划掉毕业 ✓`, 'ok');
            } else {
              toast(`「${item.word}」答对！积累本连对 +1`, 'ok');
            }
          } else {
            YW.Speech.playTone(660, 0.12);
          }
        } else {
          if (item.notebookId) {
            YW.Storage.recordNotebookAttempt(item.notebookId, false, '听写再错，继续回炉');
          } else {
            YW.Storage.addToNotebook({
              text: item.word,
              type: 'word',
              lessonTitle: item.lessonTitle,
              reason: '听写错词自动回炉（今晚复讲+睡前聊两句+明早晨背）'
            });
          }
          toast(`「${item.word}」已平静收进语文积累本，明早晨背再消灭！`, 'warn');
        }
        // 自动跳下一词方便连贯批改
        if (d.index < d.queue.length - 1) {
          setTimeout(() => {
            if (ui.tab === 'dictation') {
              d.index += 1;
              d.revealed = false;
              renderMain();
            }
          }, 420);
        } else {
          renderMain();
        }
      } else if (act === 'qj-sub') {
        ui.quanjieSub = target.dataset.sub;
        renderMain();
      } else if (act === 'toggle-qa-reveal') {
        const id = target.dataset.id;
        ui.qaRevealMap[id] = !ui.qaRevealMap[id];
        renderMain();
      } else if (act === 'toggle-poly-quiz') {
        ui.polyQuizMode = !ui.polyQuizMode;
        ui.qaRevealMap = {};
        renderMain();
      } else if (act === 'toggle-syn-reveal') {
        const id = target.dataset.id;
        ui.synRevealMap[id] = !ui.synRevealMap[id];
        renderMain();
      } else if (act === 'toggle-yuandi-mask') {
        ui.yuandiMask = !ui.yuandiMask;
        renderMain();
      } else if (act === 'qj-toggle') {
        const bucket = target.dataset.bucket;
        const id = target.dataset.id;
        const st = YW.Storage.getState();
        const prev = st.quanjieProgress[bucket][id];
        const nextPassed = !(prev && prev.passed);
        YW.Storage.commitOp(`qj:${bucket}:${id}`, 'set', nextPassed, { label: `教材全解 ${id}` });
        if (nextPassed) YW.Speech.playTone(660, 0.1);
        renderMain();
      } else if (act === 'qj-bug') {
        YW.Storage.addToNotebook({
          text: target.dataset.text,
          type: target.dataset.type || 'word',
          lessonTitle: target.dataset.lesson || '',
          detail: target.dataset.detail || '',
          reason: '教材全解抽测捉虫'
        });
        toast(`已捉虫「${target.dataset.text}」进语文积累本！🐛`, 'warn');
        updateNavBadges();
      } else if (act === 'pick-misread') {
        const id = target.dataset.id;
        const opt = target.dataset.opt;
        const right = target.dataset.right;
        ui.misreadPicked[id] = opt;
        if (opt === right) {
          YW.Speech.playTone(720, 0.1);
          YW.Storage.commitOp(`qj:passedMisread:${id}`, 'set', true, { label: `易读错字 ${target.dataset.word}` });
        } else {
          YW.Storage.addToNotebook({
            text: `${target.dataset.word}（${target.dataset.target}：${right}）`,
            type: 'char',
            lessonTitle: `${getUnit().title} · 易读错字`,
            detail: `正确读音是 ${right}，容易误读成 ${opt}`,
            reason: '易读错字自测出错'
          });
          toast(`注意！「${target.dataset.word}」正确读音是 ${right}，已收进积累本`, 'warn');
        }
        renderMain();
      } else if (act === 'nb-add-manual') {
        const text = ($('#nbNewText') && $('#nbNewText').value.trim()) || '';
        const type = ($('#nbNewType') && $('#nbNewType').value) || 'word';
        const detail = ($('#nbNewDetail') && $('#nbNewDetail').value.trim()) || '';
        if (!text) {
          toast('请先输入词语或汉字', 'warn');
          return;
        }
        YW.Storage.addToNotebook({ text, type, lessonTitle: '手动录入', detail, reason: '主动收集进积累本' });
        toast(`已把「${text}」记进语文积累本！`, 'ok');
        renderMain();
      } else if (act === 'nb-filter-status') {
        ui.notebookFilterStatus = target.dataset.val;
        renderMain();
      } else if (act === 'nb-attempt') {
        const ok = target.dataset.ok === '1';
        const grad = YW.Storage.recordNotebookAttempt(target.dataset.id, ok);
        if (grad) {
          YW.Speech.playSuccessChime();
          toast('连对达标！已自动划掉毕业 🎉', 'ok');
        } else {
          toast(ok ? '答对一次，离划掉更近一步！' : '已重置连对，继续滚两天！', ok ? 'ok' : 'warn');
        }
        renderMain();
      } else if (act === 'nb-revive') {
        YW.Storage.commitOp(`nb:${target.dataset.id}`, 'nb_upsert', { status: 'active', streak: 0 }, { label: '积累本重新回池' });
        renderMain();
      } else if (act === 'nb-restore-deleted') {
        YW.Storage.restoreNotebookItem(target.dataset.id);
        toast('已显式恢复该错词到积累本！', 'ok');
        renderMain();
      } else if (act === 'nb-delete') {
        YW.Storage.deleteNotebookItem(target.dataset.id);
        toast('已删除词条（保留版本标记，不会在其它设备复活）', 'ok');
        renderMain();
      } else if (act === 'final-sub') {
        ui.finalSub = target.dataset.sub;
        renderMain();
      } else if (act === 'set-final-days') {
        YW.Storage.commitOp('final:planDays', 'set', Number(target.dataset.days) || 14, { label: '修改期末冲刺天数' });
        renderMain();
      } else if (act === 'toggle-recite-mask') {
        const id = target.dataset.id;
        ui.reciteMaskMap[id] = !ui.reciteMaskMap[id];
        renderMain();
      } else if (act === 'toggle-recite-pass') {
        const id = target.dataset.id;
        const st = YW.Storage.getState();
        const prev = st.finalReview.recitations[id];
        YW.Storage.commitOp(`final:recite:${id}`, 'set', !(prev && prev.passed), { label: `必背默写 ${id}` });
        renderMain();
      } else if (act === 'toggle-tpl-reveal') {
        const id = target.dataset.id;
        ui.tplRevealMap[id] = !ui.tplRevealMap[id];
        renderMain();
      } else if (act === 'toggle-tpl-pass') {
        const id = target.dataset.id;
        const st = YW.Storage.getState();
        YW.Storage.commitOp(`final:tplPass:${id}`, 'set', !st.finalReview.passedTemplates[id], { label: `阅读模板 ${id}` });
        renderMain();
      } else if (act === 'add-custom-tpl') {
        const type = ($('#tplNewType') && $('#tplNewType').value.trim()) || '校内阅读复盘';
        const question = ($('#tplNewQ') && $('#tplNewQ').value.trim()) || '';
        const template = ($('#tplNewAns') && $('#tplNewAns').value.trim()) || '';
        if (!question || !template) {
          toast('请填写典型提问和答题模板要点', 'warn');
          return;
        }
        const tplId = YW.Storage.uid('rt');
        YW.Storage.commitOp(`final:customTpl:${tplId}`, 'set', { id: tplId, type, question, template }, { label: `新增阅读模板「${type}」` });
        toast('已新增课外阅读复盘模板！', 'ok');
        renderMain();
      } else if (act === 'save-essay') {
        if (ui.isComposing) return;
        const uid = target.dataset.unit;
        const draft = ($('#essayDraft_' + uid) && $('#essayDraft_' + uid).value) || '';
        YW.Storage.commitOp(`final:essay:${uid}:draft`, 'set', draft, { label: `保存 ${uid} 单元习作范文` });
        toast('习作范文定稿已保存（与状态分离提交）！', 'ok');
      } else if (act === 'sync-save-endpoint') {
        const patch = {};
        if ($('#mockUrlInput')) patch.mockUrl = $('#mockUrlInput').value.trim();
        if ($('#sbUrlInput')) patch.supabaseUrl = $('#sbUrlInput').value.trim();
        if ($('#sbPubKeyInput')) patch.supabaseKey = $('#sbPubKeyInput').value.trim();
        if ($('#cbEnvInput')) patch.cloudbaseEnvId = $('#cbEnvInput').value.trim();
        if ($('#cbPubKeyInput')) patch.cloudbasePublishKey = $('#cbPubKeyInput').value.trim();
        if ($('#ghTokenInput')) patch.githubToken = $('#ghTokenInput').value.trim();
        if ($('#ghGistInput')) patch.gistId = $('#ghGistInput').value.trim();
        YW.Storage.saveSyncConfig(patch);
        toast('服务参数已保存', 'ok');
        renderMain();
      } else if (act === 'sync-login') {
        const u = ($('#loginUserInput') && $('#loginUserInput').value.trim()) || '';
        const p = ($('#loginPassInput') && $('#loginPassInput').value) || '';
        if (!u || !p) { toast('请输入家庭成员账号和密码', 'warn'); return; }
        try {
          await YW.Sync.loginAccount(u, p);
          toast(`欢迎回来，${u}！`, 'ok');
          renderMain();
        } catch (err) {
          toast(err.message || '登录失败', 'warn');
        }
      } else if (act === 'sync-logout') {
        YW.Sync.logoutAccount();
        toast('已退出账号，本地缓存已隔离');
        renderMain();
      } else if (act === 'sync-create-room') {
        const rid = ($('#roomIdInput') && $('#roomIdInput').value.trim()) || '';
        const inv = ($('#roomInviteInput') && $('#roomInviteInput').value.trim()) || '';
        if (!rid || !inv) { toast('请输入房间号和至少4位家庭口令', 'warn'); return; }
        try {
          await YW.Sync.createRoom(rid, inv);
          toast(`家庭房间「${rid}」已创建并绑定！`, 'ok');
          renderMain();
        } catch (err) {
          toast(err.message || '创建房间失败', 'warn');
        }
      } else if (act === 'sync-join-room') {
        const rid = ($('#roomIdInput') && $('#roomIdInput').value.trim()) || '';
        const inv = ($('#roomInviteInput') && $('#roomInviteInput').value.trim()) || '';
        if (!rid) { toast('请输入要加入的房间号', 'warn'); return; }
        try {
          await YW.Sync.joinRoom(rid, inv);
          toast(`已加入并同步家庭房间「${rid}」！`, 'ok');
          renderMain();
        } catch (err) {
          toast(err.message || '加入房间失败', 'warn');
        }
      } else if (act === 'sync-manual-pull') {
        try {
          await YW.Sync.pullChanges();
          await YW.Sync.flushOutbox();
          toast('已完成增量拉取与队列校准 ☁️', 'ok');
          renderMain();
        } catch (err) {
          toast(err.message || '拉取失败', 'warn');
        }
      } else if (act === 'gist-manual-push') {
        try {
          await YW.Sync.manualThirdPartyBackup('push');
          toast('已上传手动快照至 GitHub Gist', 'ok');
        } catch (err) {
          toast(err.message, 'warn');
        }
      } else if (act === 'gist-manual-pull') {
        try {
          const content = await YW.Sync.manualThirdPartyBackup('pull');
          if (!content) { toast('Gist 中无备份内容', 'warn'); return; }
          ui.importPreview = YW.Storage.previewLegacyImport(content);
          renderMain();
        } catch (err) {
          toast(err.message, 'warn');
        }
      } else if (act === 'preview-legacy-local') {
        const old = YW.Storage.getLegacyLocalBackupIfAny();
        if (!old) { toast('未检测到旧版档案', 'warn'); return; }
        ui.importPreview = YW.Storage.previewLegacyImport(old);
        renderMain();
      } else if (act === 'confirm-import-preview') {
        if (!ui.importPreview) return;
        const cnt = YW.Storage.applyLegacyImportConfirmed(ui.importPreview);
        ui.importPreview = null;
        toast(`已将 ${cnt} 项差异转为细粒度变更并安全入队！`, 'ok');
        renderMain();
      } else if (act === 'cancel-import-preview') {
        ui.importPreview = null;
        renderMain();
      } else if (act === 'open-conflicts') {
        openConflictModal();
      } else if (act === 'close-conflict') {
        closeConflictModal();
      } else if (act === 'close-conflict-bg') {
        if (e.target === target) closeConflictModal();
      } else if (act === 'conflict-keep-cloud') {
        await YW.Sync.resolveConflictKeepCloud(target.dataset.id);
        toast('已保留云端最新内容', 'ok');
        renderConflictModal();
        renderMain();
      } else if (act === 'conflict-use-local') {
        await YW.Sync.resolveConflictUseLocal(target.dataset.id);
        toast('已按您的确认用本机修改重新提交到云端', 'ok');
        renderConflictModal();
        renderMain();
      } else if (act === 'export-json') {
        const json = YW.Storage.exportJSON();
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `语文工作台备份_${YW.Storage.todayStr()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast('已导出学习档案 JSON 文件！', 'ok');
      } else if (act === 'reset-all') {
        if (global.confirm('确定清空当前本机缓存与待传队列吗？（不会删除云端已确认的数据）')) {
          YW.Storage.resetLocalOnly();
          toast('已清空本机缓存');
          renderMain();
        }
      } else if (act === 'print-page') {
        global.print();
      } else if (act === 'open-morning') {
        openMorningModal();
      } else if (act === 'close-morning') {
        closeMorningModal();
      } else if (act === 'close-morning-bg') {
        if (e.target === target) closeMorningModal();
      } else if (act === 'morning-pick-char') {
        if (ui.morningModal.pad) ui.morningModal.pad.setChar(target.dataset.char);
      } else if (act === 'morning-clear-pad') {
        if (ui.morningModal.pad) ui.morningModal.pad.clear();
      } else if (act === 'morning-pass') {
        const grad = YW.Storage.recordNotebookAttempt(target.dataset.id, true);
        toast(grad ? '连对达标，已自动划掉毕业 🎉' : '早背记忆巩固，连对 +1 ✓', 'ok');
        if (ui.morningModal.index < ui.morningModal.items.length - 1) {
          ui.morningModal.index += 1;
          renderMorningModal();
        } else {
          closeMorningModal();
          renderMain();
        }
      } else if (act === 'morning-prev') {
        if (ui.morningModal.index > 0) {
          ui.morningModal.index -= 1;
          renderMorningModal();
        }
      } else if (act === 'morning-next') {
        if (ui.morningModal.index < ui.morningModal.items.length - 1) {
          ui.morningModal.index += 1;
          renderMorningModal();
        } else {
          YW.Speech.playSuccessChime();
          toast('早背打卡完成，开启元气满满的一天！☀', 'ok');
          closeMorningModal();
          renderMain();
        }
      }
    });

    // Change 事件委托（复选框 & 下拉框）
    document.body.addEventListener('change', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const act = el.dataset.action;

      if (act === 'toggle-sched-block') {
        const bid = el.dataset.block;
        YW.Storage.commitOp(`daily:${YW.Storage.todayStr()}:block:${bid}`, 'set', !!el.checked, {
          label: `今日打卡 ${bid}`
        });
        renderMain();
      } else if (act === 'change-streak-target') {
        YW.Storage.commitOp('profile:streakTarget', 'set', Number(el.value) || 3, { label: '连对毕业目标' });
        toast(`已设为连对 ${el.value} 次自动划掉毕业`, 'ok');
        renderMain();
      } else if (act === 'select-current-lesson') {
        const l = getLesson(el.value);
        YW.Storage.saveLocalPrefs({ currentLessonId: l.id, currentUnitId: l.unitId });
        renderMain();
      } else if (act === 'toggle-lesson-step') {
        const stepKey = el.dataset.step;
        const lid = getLesson().id;
        YW.Storage.commitOp(`lesson:${lid}:step:${stepKey}`, 'set', !!el.checked, { label: `${lid} ${stepKey}` });
        renderMain();
      } else if (act === 'shuowen-rate') {
        const rate = Number(el.value) || 1.0;
        ui.shuowenRate = rate;
        if (YW.AudioPlayerService) YW.AudioPlayerService.setLivePlaybackRate(rate);
        updateTtsSettings({ ratePreset: rate });
        toast(`朗读倍速已切换为 ${rate}×`, 'ok');
      } else if (act === 'dict-change-source') {
        ui.dict.source = el.value;
        buildDictationQueue();
        renderMain();
      } else if (act === 'dict-change-lesson') {
        ui.dict.lessonId = el.value;
        buildDictationQueue();
        renderMain();
      } else if (act === 'dict-change-unit') {
        ui.dict.unitId = el.value;
        buildDictationQueue();
        renderMain();
      } else if (act === 'dict-opt') {
        const v = Number(el.value);
        ui.dict[el.dataset.key] = v;
        if (el.dataset.key === 'rate' && YW.AudioPlayerService) {
          YW.AudioPlayerService.setLivePlaybackRate(v);
        }
      } else if (act === 'dict-toggle-blind') {
        ui.dict.blindMode = !!el.checked;
        renderMain();
      } else if (act === 'nb-filter-type') {
        ui.notebookFilterType = el.value;
        renderMain();
      } else if (act === 'essay-status') {
        const uid = el.dataset.unit;
        YW.Storage.commitOp(`final:essay:${uid}:status`, 'set', el.value, { label: `${uid} 习作状态` });
        renderMain();
      } else if (act === 'toggle-final-extra') {
        const k = el.dataset.key;
        YW.Storage.commitOp(`final:extra:${k}`, 'set', !!el.checked, { label: `期末边角料 ${k}` });
        renderMain();
      } else if (act === 'sync-provider-change') {
        YW.Storage.saveSyncConfig({ provider: el.value });
        renderMain();
      } else if (act === 'sync-transport-change') {
        YW.Storage.saveSyncConfig({ transport: el.value });
        YW.Sync.startSession();
        renderMain();
      } else if (act === 'tts-toggle') {
        updateTtsSettings({ [el.dataset.key]: !!el.checked });
      } else if (act === 'tts-select-num') {
        const v = Number(el.value);
        if (el.dataset.key === 'ratePreset' && YW.AudioPlayerService) {
          YW.AudioPlayerService.setLivePlaybackRate(v);
        }
        updateTtsSettings({ [el.dataset.key]: v });
        toast('语音设置已保存并同步', 'ok');
      } else if (act === 'tts-select-str') {
        updateTtsSettings({ [el.dataset.key]: String(el.value || '') });
        toast('默认音色已保存并同步', 'ok');
      } else if (act === 'tts-volume-range') {
        const vol = Number(el.value);
        if (YW.AudioPlayerService) YW.AudioPlayerService.setLiveVolume(vol);
        updateTtsSettings({ volume: vol });
      } else if (act === 'tts-dl-lesson-pick') {
        ui.voiceDlLessonId = el.value;
      } else if (act === 'tts-dl-unit-pick') {
        ui.voiceDlUnitId = el.value;
      }
    });
  }

  // 自由自定义护眼字号系统（14px ~ 32px，平板默认 22px，本机独立记忆）
  const FONT_MIN_PX = 14;
  const FONT_MAX_PX = 32;
  const FONT_PRESETS = [
    { px: 16, label: '标准 16px' },
    { px: 19, label: '大字 19px' },
    { px: 22, label: '平板舒适 22px' },
    { px: 26, label: '特大 26px' },
    { px: 30, label: '超大护眼 30px' }
  ];

  function getDefaultFontPxForDevice() {
    const w = global.innerWidth || 1024;
    const isTouch = ('ontouchstart' in global) || (navigator.maxTouchPoints > 0);
    // 平板（iPad / 安卓平板 / 华为平板，含横屏触屏）默认 22px，清晰护眼
    if ((w >= 641 && w <= 1180) || (isTouch && w >= 641)) return 22;
    // 手机小屏默认 18px
    if (w <= 640) return 18;
    // 桌面电脑默认 17px
    return 17;
  }

  function clampFontPx(px) {
    const n = Math.round(Number(px));
    if (Number.isNaN(n)) return getDefaultFontPxForDevice();
    return Math.max(FONT_MIN_PX, Math.min(FONT_MAX_PX, n));
  }

  function getSavedFontPx() {
    try {
      const savedPx = global.localStorage.getItem('yw_font_px');
      if (savedPx) return clampFontPx(Number(savedPx));
      // 兼容旧版 3 档设置
      const oldMode = global.localStorage.getItem('yw_font_mode');
      if (oldMode === 'xlarge') return 24;
      if (oldMode === 'large') return 20;
      if (oldMode === 'normal') return 16;
    } catch (_) {}
    return getDefaultFontPxForDevice();
  }

  function getCurrentFontPx() {
    const cur = Number(document.documentElement.dataset.fontPx);
    return !Number.isNaN(cur) && cur >= FONT_MIN_PX ? cur : getSavedFontPx();
  }

  function applyFontPx(px) {
    const val = clampFontPx(px);
    const scale = +(val / 16).toFixed(4);
    document.documentElement.dataset.fontPx = String(val);
    document.documentElement.style.setProperty('--fs', String(scale));
    const btn = $('#btnFontSize');
    if (btn) btn.textContent = `A 字号 ${val}px`;
  }

  function setCustomFontPx(px) {
    const val = clampFontPx(px);
    try {
      global.localStorage.setItem('yw_font_px', String(val));
      global.localStorage.removeItem('yw_font_mode');
    } catch (_) {}
    applyFontPx(val);
    if (ui.fontPopoverOpen) syncFontPopoverValues(val);
  }

  function syncFontPopoverValues(val) {
    const pct = Math.round((val / 16) * 100);
    const badge = $('#fontLiveLabel');
    if (badge) badge.textContent = `${val}px（${pct}%）`;
    const slider = $('#fontRangeSlider');
    if (slider) slider.value = String(val);
    const numInp = $('#fontCustomPxInput');
    if (numInp && document.activeElement !== numInp) numInp.value = String(val);
    $$('[data-action="font-preset"]').forEach((b) => {
      b.classList.toggle('primary', Number(b.dataset.px) === val);
    });
  }

  function toggleFontPopover() {
    if (ui.fontPopoverOpen) closeFontPopover();
    else openFontPopover();
  }

  function openFontPopover() {
    ui.fontPopoverOpen = true;
    renderFontPopover();
  }

  function closeFontPopover() {
    ui.fontPopoverOpen = false;
    const el = $('#fontPopoverOverlay');
    if (el) el.remove();
  }

  function renderFontPopover() {
    const old = $('#fontPopoverOverlay');
    if (old) old.remove();
    if (!ui.fontPopoverOpen) return;

    const cur = getCurrentFontPx();
    const pct = Math.round((cur / 16) * 100);
    const wrap = document.createElement('div');
    wrap.id = 'fontPopoverOverlay';
    wrap.className = 'font-popover-backdrop';
    wrap.dataset.action = 'close-font-popover-bg';
    wrap.innerHTML = `
      <div class="font-popover-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <strong style="font-size:17px;">🔠 自定义页面字号（实时生效）</strong>
          <button class="btn sm ghost" data-action="close-font-popover">✕ 完成</button>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;background:var(--jade-soft);padding:8px 12px;border-radius:10px;">
          <span style="font-size:14px;color:var(--jade-dark);">当前正文字号：</span>
          <strong id="fontLiveLabel" style="font-size:17px;color:var(--jade-dark);">${cur}px（${pct}%）</strong>
        </div>

        <div class="font-slider-row">
          <button class="btn sm" data-action="font-step" data-delta="-1" title="缩小 1px">A−</button>
          <input type="range" class="font-range-input" id="fontRangeSlider" min="${FONT_MIN_PX}" max="${FONT_MAX_PX}" step="1" value="${cur}" />
          <button class="btn sm primary" data-action="font-step" data-delta="1" title="放大 1px">A+</button>
        </div>

        <div class="font-custom-input-row">
          <span style="font-size:13.5px;color:var(--text-muted);">直接输入字号（${FONT_MIN_PX}~${FONT_MAX_PX}px）：</span>
          <input type="number" class="font-px-input" id="fontCustomPxInput" min="${FONT_MIN_PX}" max="${FONT_MAX_PX}" value="${cur}" />
          <button class="btn sm primary" data-action="font-apply-input">应用</button>
          <button class="btn sm" style="margin-left:auto;" data-action="font-reset-default">恢复推荐</button>
        </div>

        <div>
          <div style="font-size:13px;color:var(--text-muted);margin-bottom:6px;">常用快捷档位（平板建议 22px~26px）：</div>
          <div class="font-preset-row">
            ${FONT_PRESETS.map((p) => `
              <button class="btn sm ${cur === p.px ? 'primary' : ''}" data-action="font-preset" data-px="${p.px}">${p.label}</button>
            `).join('')}
          </div>
        </div>
        <div style="font-size:12px;color:var(--text-light);">字号仅保存在当前设备，平板、手机、电脑可分别设置最舒适的大小。</div>
      </div>
    `;
    document.body.appendChild(wrap);

    const slider = $('#fontRangeSlider');
    if (slider) {
      slider.addEventListener('input', (e) => setCustomFontPx(Number(e.target.value)));
    }
    const numInp = $('#fontCustomPxInput');
    if (numInp) {
      numInp.addEventListener('change', (e) => setCustomFontPx(Number(e.target.value)));
      numInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') setCustomFontPx(Number(e.target.value));
      });
    }
  }

  // 注册 PWA Service Worker（新版本接管时提醒旧标签页刷新，防止旧客户端滞留）
  function registerPWA() {
    if ('serviceWorker' in navigator && (location.protocol === 'http:' || location.protocol === 'https:')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        toast('检测到工作台已更新至新版，建议刷新页面以启用最新同步规则', 'ok');
      });
    }
  }

  // 启动入口（先恢复本机 IndexedDB，再由 Sync 按“先拉云端再补传队列”衔接）
  async function boot() {
    applyFontPx(getSavedFontPx());
    YW.Storage.getState();
    await YW.Storage.hydrateFromIDB();
    if (YW.AudioPlayerService) {
      const ts = YW.AudioPlayerService.getSettings();
      ui.dict.rate = Number(ts.ratePreset || 1.0);
      ui.dict.repeats = Number(ts.repeatCount || 2);
      ui.dict.intervalSec = Number(ts.dictationWaitSec !== undefined ? ts.dictationWaitSec : 8);
      ui.shuowenRate = Number(ts.ratePreset || 1.0);
      YW.AudioPlayerService.subscribeDownload(() => {
        if (ui.tab === 'voice') renderMain();
      });
    }
    YW.Storage.subscribe((_st, ev) => handleRemoteStateApplied(ev));
    YW.Sync.subscribe(updateSyncPill);
    bindEvents();
    renderMain();
    YW.Sync.init();
    registerPWA();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
