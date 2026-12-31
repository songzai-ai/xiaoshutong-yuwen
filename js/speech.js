/* ==========================================================================
 * 离线语音听写 & 分段高亮「语音说文解字」引擎
 * 基于浏览器内置 Web Speech API（zh-CN）+ Web Audio 柔和提示音
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});

  let _audioCtx = null;
  let _seqToken = 0;

  function playTone(freq = 528, duration = 0.16, type = 'sine', gainVal = 0.12) {
    try {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return;
      if (!_audioCtx) _audioCtx = new AudioCtx();
      if (_audioCtx.state === 'suspended') _audioCtx.resume();
      const osc = _audioCtx.createOscillator();
      const gain = _audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, _audioCtx.currentTime);
      gain.gain.setValueAtTime(gainVal, _audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, _audioCtx.currentTime + duration);
      osc.connect(gain);
      gain.connect(_audioCtx.destination);
      osc.start();
      osc.stop(_audioCtx.currentTime + duration);
    } catch (_) {}
  }

  function playSuccessChime() {
    playTone(523.25, 0.12, 'triangle', 0.12);
    setTimeout(() => playTone(659.25, 0.12, 'triangle', 0.12), 110);
    setTimeout(() => playTone(783.99, 0.22, 'triangle', 0.14), 220);
  }

  function playBellChime() {
    playTone(587.33, 0.25, 'sine', 0.15);
    setTimeout(() => playTone(880, 0.4, 'sine', 0.15), 220);
  }

  function pickZhVoice() {
    if (!global.speechSynthesis) return null;
    const voices = global.speechSynthesis.getVoices() || [];
    return (
      voices.find((v) => /zh[-_]?CN/i.test(v.lang) && /Xiaoxiao|Yunjian|Xiaoyi|Tingting|Microsoft|Google/i.test(v.name)) ||
      voices.find((v) => /zh[-_]?CN/i.test(v.lang)) ||
      voices.find((v) => /^zh/i.test(v.lang)) ||
      null
    );
  }

  function speakSystemText(text, opts = {}) {
    return new Promise((resolve) => {
      if (!global.speechSynthesis || !text) {
        resolve(false);
        return;
      }
      try {
        if (opts.cancelPrev !== false) global.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(String(text));
        utter.lang = 'zh-CN';
        utter.rate = opts.rate || 0.88;
        utter.pitch = opts.pitch || 1.0;
        const voice = pickZhVoice();
        if (voice) utter.voice = voice;
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          resolve(ok);
        };
        utter.onend = () => finish(true);
        utter.onerror = () => finish(false);
        setTimeout(() => finish(true), Math.max(3000, String(text).length * 460));
        global.speechSynthesis.speak(utter);
      } catch (_) {
        resolve(false);
      }
    });
  }

  function speakText(text, opts = {}) {
    if (YW.AudioPlayerService) {
      return YW.AudioPlayerService.play(Object.assign({ text }, opts));
    }
    return speakSystemText(text, opts);
  }

  // 分段语音播报器（专用于「语音版说文解字」，每播一段触发 onSegment(segKey, segIndex) 高亮界面）
  async function speakSegments(segments, opts = {}) {
    if (YW.AudioPlayerService) {
      const onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : () => {};
      const onDone = typeof opts.onDone === 'function' ? opts.onDone : () => {};
      const items = (segments || []).filter((s) => s && s.text).map((s) => ({
        key: s.key,
        text: s.text,
        contentType: s.contentType || 'sentence',
        pinyin: s.pinyin || '',
        voiceType: s.voiceType,
        ratePreset: opts.ratePreset,
        lessonId: opts.lessonId,
        unitId: opts.unitId
      }));
      return YW.AudioPlayerService.playSequence(items, {
        ownerId: opts.ownerId || 'shuowen',
        pauseMs: opts.pauseMs !== undefined ? opts.pauseMs : 280,
        onItem: (idx, seg) => onSegment(seg.key, idx, seg),
        onDone: () => onDone(true)
      });
    }

    const myToken = ++_seqToken;
    const rate = opts.rate || 0.88;
    const pauseMs = opts.pauseMs || 320;
    const onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : () => {};
    const onDone = typeof opts.onDone === 'function' ? opts.onDone : () => {};

    for (let i = 0; i < segments.length; i++) {
      if (myToken !== _seqToken) return false;
      const seg = segments[i];
      if (!seg || !seg.text) continue;
      onSegment(seg.key, i, seg);
      await speakSystemText(seg.text, { rate, cancelPrev: true });
      if (myToken !== _seqToken) return false;
      if (i < segments.length - 1 && pauseMs > 0) {
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
    if (myToken === _seqToken) {
      onDone(true);
      return true;
    }
    return false;
  }

  function stop() {
    _seqToken += 1;
    if (YW.AudioPlayerService) {
      YW.AudioPlayerService.stop();
    } else {
      try {
        if (global.speechSynthesis) global.speechSynthesis.cancel();
      } catch (_) {}
    }
  }

  function isSupported() {
    return !!(YW.AudioPlayerService || (global.speechSynthesis && global.SpeechSynthesisUtterance));
  }

  if (global.speechSynthesis) {
    global.speechSynthesis.getVoices();
    global.speechSynthesis.onvoiceschanged = () => {
      global.speechSynthesis.getVoices();
    };
  }

  YW.Speech = {
    speakText,
    speakSystemText,
    speakSegments,
    stop,
    isSupported,
    playTone,
    playSuccessChime,
    playBellChime
  };
})(window);
