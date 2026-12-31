/* ==========================================================================
 * 互动田字格书空/描红画板 + 离线真实笔顺矢量动画引擎
 * 支持：
 *   1. 鼠标/触屏/Apple Pencil 自由书空描红、撤销、清空
 *   2. 100% 离线播放 MakeMeAHanzi / hanzi-writer 矢量逐笔动画（带当前笔画高亮与单步跳转）
 *   3. 渲染「分步笔顺拆解图」SVG（逐笔累加展示，对照《教材全解》笔顺栏）
 * ========================================================================== */
(function (global) {
  'use strict';

  const YW = (global.YW = global.YW || {});

  function cleanStrokeName(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/\|.*$/, '')
      .replace(/\d+$/, '');
  }

  // 把 MakeMeAHanzi 的 1024×1024 坐标系（Y轴向上，范围 -124..900）映射到 canvas size×size
  function applyHanziTransform(ctx, size) {
    const pad = size * 0.09;
    const scale = (size - pad * 2) / 1024;
    ctx.translate(pad, pad + 900 * scale);
    ctx.scale(scale, -scale);
  }

  // 渲染小尺寸分步笔顺拆解图 SVG HTML（每一格展示写到第 k 笔，第 k 笔标朱红色！）
  function buildStrokeStepsHTML(ch, activeStepIdx = -1) {
    const data = YW.HANZI_STROKES && YW.HANZI_STROKES[ch];
    const meta = YW.HANZI_META && YW.HANZI_META[ch];
    if (!data || !Array.isArray(data.s) || !data.s.length) return '';
    const names = (meta && meta.orderNames) || [];
    const total = data.s.length;

    return data.s.map((_, idx) => {
      const prevPaths = data.s
        .slice(0, idx)
        .map((d) => `<path d="${d}" fill="#2b3d35"></path>`)
        .join('');
      const curPath = `<path d="${data.s[idx]}" fill="#d6453a"></path>`;
      const ghostPaths = data.s
        .slice(idx + 1)
        .map((d) => `<path d="${d}" fill="#ece7dc"></path>`)
        .join('');
      const sName = cleanStrokeName(names[idx] || '');
      const isCur = idx === activeStepIdx;
      return `
        <button class="stroke-step-box ${isCur ? 'active' : ''}" data-action="tz-step-to" data-idx="${idx}" title="点击演示第 ${idx + 1} 笔：${sName}">
          <svg viewBox="0 0 1024 1024" class="stroke-step-svg">
            <rect x="16" y="16" width="992" height="992" rx="64" fill="#fffdf8" stroke="${isCur ? '#1e7f5c' : '#e5d8c8'}" stroke-width="24"/>
            <line x1="512" y1="20" x2="512" y2="1004" stroke="#f0e4d6" stroke-width="14" stroke-dasharray="36 28"/>
            <line x1="20" y1="512" x2="1004" y2="512" stroke="#f0e4d6" stroke-width="14" stroke-dasharray="36 28"/>
            <g transform="translate(56, 868) scale(0.89, -0.89)">
              ${ghostPaths}
              ${prevPaths}
              ${curPath}
            </g>
          </svg>
          <div class="stroke-step-label">${idx + 1}. ${sName || ('第' + (idx + 1) + '笔')}</div>
        </button>
      `;
    }).join('');
  }

  class TianziPad {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.char = opts.char || '';
      this.showGuide = opts.showGuide !== false;
      this.inkColor = opts.inkColor || '#1f2d27';
      this.lineWidth = opts.lineWidth || 7;
      this.onStrokeStep = typeof opts.onStrokeStep === 'function' ? opts.onStrokeStep : null;
      this.strokes = [];
      this.currentStroke = null;
      this.drawing = false;

      // 笔顺动画状态
      this.animating = false;
      this.animRaf = null;
      this.animStrokeIdx = -1; // 当前正在播放或停驻的第几笔（-1 表示未处于笔顺播放态）
      this.animProgress = 1; // 当前笔画绘制进度 0..1

      this._resize();
      this._bindEvents();
      this.render();
    }

    _resize() {
      const dpr = Math.min(global.devicePixelRatio || 1, 2);
      const rect = this.canvas.getBoundingClientRect();
      const size = Math.max(180, Math.round(rect.width || 240));
      this.size = size;
      this.canvas.width = size * dpr;
      this.canvas.height = size * dpr;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    _getPoint(e) {
      const rect = this.canvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: ((clientX - rect.left) / rect.width) * this.size,
        y: ((clientY - rect.top) / rect.height) * this.size
      };
    }

    _bindEvents() {
      const start = (e) => {
        e.preventDefault();
        if (this.animating) this.stopAnimation(true);
        else if (this.animStrokeIdx >= 0) this.animStrokeIdx = -1;
        this.drawing = true;
        const pt = this._getPoint(e);
        this.currentStroke = [pt];
        this.strokes.push(this.currentStroke);
        this.render();
      };
      const move = (e) => {
        if (!this.drawing || !this.currentStroke) return;
        e.preventDefault();
        const pt = this._getPoint(e);
        this.currentStroke.push(pt);
        this.render();
      };
      const end = () => {
        this.drawing = false;
        this.currentStroke = null;
      };

      this.canvas.addEventListener('pointerdown', start);
      this.canvas.addEventListener('pointermove', move);
      global.addEventListener('pointerup', end);
      this.canvas.addEventListener('pointercancel', end);
      this._cleanup = () => {
        this.stopAnimation(false);
        global.removeEventListener('pointerup', end);
      };
    }

    setChar(ch) {
      this.stopAnimation(false);
      this.char = ch || '';
      this.strokes = [];
      this.animStrokeIdx = -1;
      this.render();
    }

    setShowGuide(flag) {
      this.showGuide = !!flag;
      this.render();
    }

    clear() {
      this.stopAnimation(false);
      this.strokes = [];
      this.animStrokeIdx = -1;
      this.render();
      if (this.onStrokeStep) this.onStrokeStep(-1, false);
    }

    undo() {
      this.strokes.pop();
      this.render();
    }

    stopAnimation(clearOverlay = false) {
      this.animating = false;
      if (this.animRaf) {
        cancelAnimationFrame(this.animRaf);
        this.animRaf = null;
      }
      if (clearOverlay) {
        this.animStrokeIdx = -1;
        this.render();
      }
      if (this.onStrokeStep) this.onStrokeStep(this.animStrokeIdx, false);
    }

    // 播放完整逐笔笔顺动画（支持 startIdx 从指定某笔开始，或 singleOnly 只演这一笔）
    playStrokeAnimation(opts = {}) {
      const data = YW.HANZI_STROKES && YW.HANZI_STROKES[this.char];
      if (!data || !data.s || !data.s.length) return false;
      this.stopAnimation(false);
      this.strokes = [];
      this.animating = true;

      const total = data.s.length;
      const singleOnly = !!opts.singleOnly;
      const strokeDuration = opts.durationMs || 540;
      const pauseBetween = opts.pauseMs || 180;
      let idx = Math.max(0, Math.min(total - 1, opts.startIdx || 0));
      let stageStart = performance.now();

      const step = (now) => {
        if (!this.animating) return;
        const elapsed = now - stageStart;
        if (elapsed <= strokeDuration) {
          this.animStrokeIdx = idx;
          this.animProgress = Math.min(1, elapsed / strokeDuration);
          this.render();
          if (this.onStrokeStep) this.onStrokeStep(idx, true);
          this.animRaf = requestAnimationFrame(step);
        } else if (elapsed <= strokeDuration + pauseBetween) {
          this.animStrokeIdx = idx;
          this.animProgress = 1;
          this.render();
          this.animRaf = requestAnimationFrame(step);
        } else {
          if (singleOnly || idx >= total - 1) {
            this.animating = false;
            this.animRaf = null;
            this.animStrokeIdx = idx;
            this.animProgress = 1;
            this.render();
            if (this.onStrokeStep) this.onStrokeStep(idx, false);
            return;
          }
          idx += 1;
          stageStart = now;
          this.animRaf = requestAnimationFrame(step);
        }
      };

      this.animRaf = requestAnimationFrame(step);
      return true;
    }

    _drawAnimatedStroke(ctx, data, strokeIdx, progress) {
      const pathStr = data.s[strokeIdx];
      const median = data.m && data.m[strokeIdx];
      const p2d = new Path2D(pathStr);

      ctx.save();
      applyHanziTransform(ctx, this.size);

      if (!median || median.length < 2 || progress >= 0.99) {
        ctx.fillStyle = '#d6453a';
        ctx.fill(p2d);
        ctx.restore();
        return;
      }

      // 用真实笔画轮廓裁剪，再沿中心线 median 渐进涂抹，呈现毛笔顺着笔锋书写的真实动画！
      ctx.clip(p2d);
      let totalLen = 0;
      const segLens = [];
      for (let i = 1; i < median.length; i++) {
        const dx = median[i][0] - median[i - 1][0];
        const dy = median[i][1] - median[i - 1][1];
        const len = Math.hypot(dx, dy);
        segLens.push(len);
        totalLen += len;
      }
      const targetLen = totalLen * progress;

      ctx.strokeStyle = '#d6453a';
      ctx.lineWidth = 220;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(median[0][0], median[0][1]);
      let acc = 0;
      for (let i = 1; i < median.length; i++) {
        const seg = segLens[i - 1];
        if (acc + seg <= targetLen) {
          ctx.lineTo(median[i][0], median[i][1]);
          acc += seg;
        } else {
          const t = seg > 0 ? (targetLen - acc) / seg : 0;
          const x = median[i - 1][0] + (median[i][0] - median[i - 1][0]) * t;
          const y = median[i - 1][1] + (median[i][1] - median[i - 1][1]) * t;
          ctx.lineTo(x, y);
          break;
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    render() {
      const ctx = this.ctx;
      const s = this.size;
      ctx.clearRect(0, 0, s, s);

      // 宣纸底色
      ctx.fillStyle = '#fffdf8';
      ctx.fillRect(0, 0, s, s);

      // 外框
      ctx.strokeStyle = '#d99b82';
      ctx.lineWidth = 2;
      ctx.strokeRect(2, 2, s - 4, s - 4);

      // 田字格虚线（十字+米字辅助）
      ctx.save();
      ctx.strokeStyle = '#ecc8b8';
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(s / 2, 2);
      ctx.lineTo(s / 2, s - 2);
      ctx.moveTo(2, s / 2);
      ctx.lineTo(s - 2, s / 2);
      ctx.stroke();

      ctx.strokeStyle = '#f4ded4';
      ctx.setLineDash([3, 6]);
      ctx.beginPath();
      ctx.moveTo(2, 2);
      ctx.lineTo(s - 2, s - 2);
      ctx.moveTo(s - 2, 2);
      ctx.lineTo(2, s - 2);
      ctx.stroke();
      ctx.restore();

      const strokeData = YW.HANZI_STROKES && YW.HANZI_STROKES[this.char];

      // 淡色描红底字（优先使用精确矢量轮廓，降级为系统楷体）
      if (this.showGuide && this.char) {
        if (strokeData && strokeData.s && strokeData.s.length) {
          ctx.save();
          applyHanziTransform(ctx, s);
          ctx.fillStyle = 'rgba(205, 92, 68, 0.15)';
          strokeData.s.forEach((d) => ctx.fill(new Path2D(d)));
          ctx.restore();
        } else {
          ctx.save();
          ctx.fillStyle = 'rgba(205, 92, 68, 0.16)';
          ctx.font = `${Math.round(s * 0.72)}px "KaiTi", "STKaiti", "Kaiti SC", "FangSong", serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(this.char, s / 2, s / 2 + s * 0.04);
          ctx.restore();
        }
      }

      // 若正在播放或停驻笔顺演示，绘制已完成笔画 + 当前动态朱红笔画
      if (this.animStrokeIdx >= 0 && strokeData && strokeData.s) {
        ctx.save();
        applyHanziTransform(ctx, s);
        ctx.fillStyle = '#1f2d27';
        for (let i = 0; i < this.animStrokeIdx; i++) {
          ctx.fill(new Path2D(strokeData.s[i]));
        }
        ctx.restore();
        if (this.animStrokeIdx < strokeData.s.length) {
          this._drawAnimatedStroke(ctx, strokeData, this.animStrokeIdx, this.animProgress);
        }
      }

      // 绘制孩子手写笔迹
      ctx.save();
      ctx.strokeStyle = this.inkColor;
      ctx.fillStyle = this.inkColor;
      ctx.lineWidth = this.lineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      this.strokes.forEach((pts) => {
        if (!pts.length) return;
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0].x, pts[0].y, this.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
          return;
        }
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          const midX = (pts[i - 1].x + pts[i].x) / 2;
          const midY = (pts[i - 1].y + pts[i].y) / 2;
          ctx.quadraticCurveTo(pts[i - 1].x, pts[i - 1].y, midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      });
      ctx.restore();
    }

    destroy() {
      if (this._cleanup) this._cleanup();
    }
  }

  YW.TianziPad = TianziPad;
  YW.HanziHelper = {
    cleanStrokeName,
    buildStrokeStepsHTML
  };
})(window);
