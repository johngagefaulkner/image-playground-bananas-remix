/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — mask + annotate editor (owned by editor builder).
 * Classic script. Exposes window.GP3.editor.open({src, name, onSubmit, onClose}) -> {close()}.
 * Full-screen focus mode with Build-style annotate tools, numbered marks and a strict-mask brush.
 * All marks and the mask are stored in ORIGINAL image pixel coordinates.
 */
(function () {
  'use strict';
  const GP3 = (window.GP3 = window.GP3 || {});

  const MASK_COLOR = '#c597ff';       // accent-2 (dark) — reserved for masks
  const MAX_MASK_EDGE = 4096;         // internal mask resolution cap (exported at original dims)
  const MAX_HISTORY = 60;
  const COLORS = ['#4c8dff', '#ff5a5f', '#ffc533', '#3ddb85', '#ffffff', '#1b1b1e'];
  const TYPE_NAME = { point: 'Point', box: 'Box', arrow: 'Arrow', pen: 'Sketch', text: 'Text' };
  const ANNOT_TOOLS = ['box', 'point', 'arrow', 'pen', 'text'];
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  const MOD = isMac ? '⌘' : 'Ctrl';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const circ = (n) => (n >= 1 && n <= 20 ? String.fromCharCode(0x2460 + n - 1) : `(${n})`);
  const icon = (n, cls = '') => `<span class="icon ${cls}">${n}</span>`;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function inkOn(hex) { // readable text color on a swatch
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return '#fff';
    const v = parseInt(m[1], 16); const r = v >> 16, g = (v >> 8) & 255, b = v & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#191919' : '#ffffff';
  }
  function segDist(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1]; const l2 = dx * dx + dy * dy;
    let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0; t = clamp(t, 0, 1);
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }
  function smoothPath(pts) { // quadratic midpoint smoothing → SVG path / canvas
    if (!pts.length) return '';
    if (pts.length < 3) return `M${pts[0][0]},${pts[0][1]}` + pts.slice(1).map((p) => `L${p[0]},${p[1]}`).join('') + (pts.length === 1 ? `l0.01,0` : '');
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) { const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2; d += `Q${pts[i][0]},${pts[i][1]} ${mx},${my}`; }
    const l = pts[pts.length - 1]; return d + `L${l[0]},${l[1]}`;
  }
  function tracePath(ctx, pts) {
    ctx.beginPath(); if (!pts.length) return;
    ctx.moveTo(pts[0][0], pts[0][1]);
    if (pts.length === 1) { ctx.lineTo(pts[0][0] + 0.01, pts[0][1]); return; }
    for (let i = 1; i < pts.length - 1; i++) { const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2; ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my); }
    const l = pts[pts.length - 1]; ctx.lineTo(l[0], l[1]);
  }

  // ---------- floating tooltips (shared helper; same impl in viewer.js) ----------
  GP3.uiTips = GP3.uiTips || function (root) {
    const tip = document.createElement('div'); tip.className = 'tooltip gp-tip'; document.body.appendChild(tip);
    let timer = 0, cur = null;
    const hide = () => { clearTimeout(timer); tip.classList.remove('show'); };
    const show = (el) => {
      if (!el.isConnected || !el.dataset.tip) return;
      tip.innerHTML = esc(el.dataset.tip) + (el.dataset.key ? `<span class="k">${esc(el.dataset.key)}</span>` : '');
      tip.classList.add('show');
      const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect(); const side = el.dataset.tipSide || 'bottom';
      let x = r.left + r.width / 2 - t.width / 2, y = r.bottom + 8;
      if (side === 'right') { x = r.right + 10; y = r.top + r.height / 2 - t.height / 2; }
      if (side === 'top') { y = r.top - t.height - 8; }
      tip.style.transform = `translate(${clamp(x, 8, innerWidth - t.width - 8)}px, ${clamp(y, 8, innerHeight - t.height - 8)}px)`;
    };
    const over = (e) => { const el = e.target.closest && e.target.closest('[data-tip]'); if (el === cur) return; cur = el; hide(); if (el && e.pointerType !== 'touch') timer = setTimeout(() => show(el), 380); };
    root.addEventListener('pointerover', over); root.addEventListener('pointerdown', hide); root.addEventListener('pointerleave', () => { cur = null; hide(); });
    return () => { hide(); tip.remove(); };
  };

  // ---------- instruction builder ----------
  function where(cx, cy) {
    const v = cy < 1 / 3 ? 'top' : cy > 2 / 3 ? 'bottom' : 'middle';
    const h = cx < 1 / 3 ? 'left' : cx > 2 / 3 ? 'right' : 'center';
    if (v === 'middle' && h === 'center') return 'the center';
    if (v === 'middle') return `the ${h} side`;
    if (h === 'center') return `the ${v} center`;
    return `the ${v}-${h} area`;
  }
  const pc = (v) => `${Math.round(clamp(v, 0, 1) * 100)}%`;
  const quote = (s) => `"${String(s).trim().replace(/\s+/g, ' ').replace(/"/g, "'")}"`;
  function describeMark(m, W, H) {
    const c = circ(m.n), lab = (m.label || '').trim();
    switch (m.type) {
      case 'box': {
        const cx = (m.x + m.w / 2) / W, cy = (m.y + m.h / 2) / H;
        return `${c} Box over ${where(cx, cy)} (x ${pc(m.x / W)}–${pc((m.x + m.w) / W)}, y ${pc(m.y / H)}–${pc((m.y + m.h) / H)})` +
          (lab ? ` — ${quote(lab)}` : ' — the content inside this box is what the request refers to') + '.';
      }
      case 'point':
        return `${c} Point on ${where(m.x / W, m.y / H)} (x ${pc(m.x / W)}, y ${pc(m.y / H)})` +
          (lab ? ` — ${quote(lab)}` : ' — the object under this point is what the request refers to') + '.';
      case 'arrow': {
        const hx = m.x2, hy = m.y2;
        return `${c} Arrow from ${where(m.x / W, m.y / H)} (x ${pc(m.x / W)}, y ${pc(m.y / H)}) to ${where(hx / W, hy / H)} (x ${pc(hx / W)}, y ${pc(hy / H)}) — move the object at the tail of the arrow to where the arrowhead points, and fill its old spot with matching background` +
          (lab ? `. Note: ${quote(lab)}` : '') + '.';
      }
      case 'pen': {
        const cx = (m.x + m.w / 2) / W, cy = (m.y + m.h / 2) / H;
        return `${c} Freehand sketch over ${where(cx, cy)} (x ${pc(m.x / W)}–${pc((m.x + m.w) / W)}, y ${pc(m.y / H)}–${pc((m.y + m.h) / H)}) — use it as a rough shape and placement guide, not literal strokes` +
          (lab ? `; ${quote(lab)}` : '') + '.';
      }
      case 'text':
        return `${c} Text note at ${where(m.x / W, m.y / H)} (x ${pc(m.x / W)}, y ${pc(m.y / H)}): ${quote(lab || '')} — apply this note to that spot.`;
    }
    return `${c} Mark.`;
  }
  function buildInstruction({ W, H, marks, maskPct, maskCenter, hasBrush, strict, boxesAsMask }) {
    if (strict) {
      const L = [];
      const labeledMarks = marks.filter((m) => (m.label || '').trim() || m.type === 'arrow' || m.type === 'point');
      if (labeledMarks.length) {
        L.push('Reference notes for the masked edit:');
        labeledMarks.forEach((m) => L.push(describeMark(m, W, H)));
      }
      void maskPct; void maskCenter; void hasBrush; void boxesAsMask;
      return L.join('\n');
    }
    if (!marks.length && !hasBrush) return 'Edit the image as requested. Keep everything the request does not mention exactly as it is, at the same framing and resolution.';
    const L = [];
    if (marks.length) {
      L.push('You are given the original photo and an annotated copy of it (the same photo with numbered edit marks drawn on top). Use the annotated copy only as a guide to where and what to change.');
      L.push('Numbered markers:');
      marks.forEach((m) => L.push(describeMark(m, W, H)));
    }
    if (hasBrush) {
      const area = `about ${Math.max(1, Math.round(maskPct))}% of the image, mostly over ${where(maskCenter[0], maskCenter[1])}`;
      L.push(`Focus the edit on ${area}; keep everything outside it as unchanged as possible.`);
    }
    L.push('Return the full edited photo (not the annotated version) at the same framing, perspective and resolution. Do not draw any of the annotations — no markers, numbers, boxes, arrows or labels — in the result.');
    return L.join('\n');
  }

  // ---------- templates ----------
  const TOOLS = [
    { id: 'select', icon: 'arrow_selector_tool', tip: 'Select & move', key: 'V' },
    null,
    { id: 'brush', icon: 'brush', tip: 'Mask brush', key: 'B' },
    { id: 'erase', icon: 'ink_eraser', tip: 'Erase mask', key: 'E' },
    null,
    { id: 'box', icon: 'crop_square', tip: 'Box', key: 'R' },
    { id: 'point', icon: 'location_on', tip: 'Numbered point', key: 'P' },
    { id: 'arrow', icon: 'north_east', tip: 'Arrow · move here', key: 'A' },
    { id: 'pen', icon: 'gesture', tip: 'Pen', key: 'D' },
    { id: 'text', icon: 'title', tip: 'Text label', key: 'T' },
  ];
  const HELP = {
    select: 'Drag to pan · drag a mark to move it · Delete removes it',
    box: 'Drag to draw a box around a region',
    point: 'Click to drop a numbered point',
    arrow: 'Drag from an object to where it should go',
    pen: 'Draw freely to sketch a shape',
    text: 'Click to place a text label',
  };
  const KEYS = [
    ['Select & move', 'V'], ['Mask brush', 'B'], ['Erase mask', 'E'], ['Brush size', '[  ]'], ['Invert mask', 'I'],
    ['Box', 'R'], ['Point', 'P'], ['Arrow', 'A'], ['Pen', 'D'], ['Text', 'T'],
    ['Pan', 'Space + drag'], ['Zoom', 'Wheel · + / −'], ['Fit / 100%', '0 / 1'],
    ['Undo / redo', `${MOD} Z / ${MOD} ⇧ Z`], ['Delete mark', 'Del'], ['Generate', `${MOD} ↵`], ['Close', 'Esc'],
  ];

  function template(name) {
    const rail = TOOLS.map((t) => t ? `<button data-tool="${t.id}" aria-label="${t.tip}" data-tip="${t.tip}" data-key="${t.key}" data-tip-side="right">${icon(t.icon)}</button>` : '<div class="separator"></div>').join('');
    return `
    <header class="gpe-top">
      <div class="l">
        <button class="btn borderless" data-act="back">${icon('arrow_back')}Back</button>
        <div class="gpe-vdiv"></div>
        <div class="gpe-fname">${icon('image', 'sm t-var')}<span class="nm">${esc(name)}</span><span class="dim"></span></div>
      </div>
      <div class="r">
        <button class="btn-icon" data-act="undo" aria-label="Undo" data-tip="Undo" data-key="${MOD} Z" disabled>${icon('undo')}</button>
        <button class="btn-icon" data-act="redo" aria-label="Redo" data-tip="Redo" data-key="${MOD} ⇧ Z" disabled>${icon('redo')}</button>
        <div class="gpe-vdiv"></div>
        <button class="btn-icon" data-act="zoomout" aria-label="Zoom out" data-tip="Zoom out" data-key="−">${icon('remove')}</button>
        <button class="btn borderless gpe-zoomval" data-act="zoomtoggle" data-tip="Toggle fit / 100%" data-key="0 · 1">100%</button>
        <button class="btn-icon" data-act="zoomin" aria-label="Zoom in" data-tip="Zoom in" data-key="+">${icon('add')}</button>
        <button class="btn-icon" data-act="fit" aria-label="Fit to screen" data-tip="Fit to screen" data-key="0">${icon('fit_screen')}</button>
        <div class="gpe-vdiv"></div>
        <button class="btn-icon" data-act="keys" aria-label="Keyboard shortcuts" data-tip="Keyboard shortcuts" data-key="?">${icon('keyboard')}</button>
        <button class="btn-icon" data-act="close" aria-label="Close" data-tip="Close" data-key="Esc">${icon('close')}</button>
      </div>
    </header>
    <div class="gpe-stage tool-brush">
      <div class="gpe-world">
        <img class="gpe-img" alt="" draggable="false">
        <canvas class="gpe-mask"></canvas>
        <div class="gpe-shimmer"></div>
      </div>
      <svg class="gpe-svg" xmlns="http://www.w3.org/2000/svg"></svg>
      <div class="gpe-ui"></div>
      <div class="gpe-cursor"></div>
      <div class="gpe-loading"><div class="sk"></div></div>
      <nav class="draw-controls gpe-rail" data-ui aria-label="Tools">${rail}</nav>
      <div class="draw-controls gpe-sub" data-ui></div>
      <div class="draw-controls gpe-status" data-ui hidden></div>
      <div class="gpe-note" data-ui hidden><span class="n"></span><input type="text" maxlength="140" autocomplete="off" spellcheck="false"><span class="kh">↵</span></div>
      <div class="gpe-dock" data-ui>
        <div class="gpe-err" hidden role="alert">${icon('error', 'sm')}<span class="msg"></span><button class="btn sm" data-act="retry">Try again</button><button class="btn-icon sm" data-act="dismiss" aria-label="Dismiss">${icon('close', 'sm')}</button></div>
        <div class="gpe-bar">
          <div class="gpe-chips"></div>
          <textarea rows="1" placeholder="Describe the change…" aria-label="Describe the change"></textarea>
          <div class="gpe-row">
            <div class="gpe-hint"></div>
            <div class="r">
              <div class="gpe-sizes" role="radiogroup" aria-label="Output resolution">
                ${['512', '1K', '2K', '4K', '8K'].map((sz) => `<button type="button" data-size="${sz}" role="radio" aria-checked="false">${sz}</button>`).join('')}
              </div>
              <div class="gpe-strict" data-tip="Native hard-masking locks every pixel outside the mask (max 2K)">
                ${icon('lock', 'xs')}<span>Strict mask</span><button class="toggle on" role="switch" aria-checked="true" aria-label="Strict mask"></button>
              </div>
              <button class="run-btn gpe-gen" data-act="gen" disabled><span class="lbl">Generate</span><span class="kbd">${MOD} ↵</span></button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="menu gpe-keys" hidden><div class="hdr">Keyboard shortcuts</div>${KEYS.map(([a, b]) => `<div class="kr"><span>${a}</span><span class="k">${b}</span></div>`).join('')}</div>
    <div class="gpe-confirm scrim" hidden><div class="dialog" role="alertdialog" aria-label="Discard edits">
      <div class="dialog-header">Discard your edits?</div>
      <div class="body t-var"></div>
      <div class="acts"><button class="btn" data-act="keep">Keep editing</button><button class="btn primary" data-act="discard">Discard</button></div>
    </div></div>`;
  }

  // =====================================================================
  function open(opts) {
    opts = opts || {};
    const src = opts.src, name = opts.name || 'image';
    const onSubmit = typeof opts.onSubmit === 'function' ? opts.onSubmit : () => Promise.resolve();
    const onClose = typeof opts.onClose === 'function' ? opts.onClose : () => {};
    const onSizeChange = typeof opts.onSizeChange === 'function' ? opts.onSizeChange : null;
    const onStrictChange = typeof opts.onStrictChange === 'function' ? opts.onStrictChange : null;

    const root = document.createElement('div');
    root.className = 'gpe enter';
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', `Edit ${name}`);
    root.innerHTML = template(name); root.tabIndex = -1;
    document.body.appendChild(root);
    const prevOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const prevFocus = document.activeElement;
    const q = (s) => root.querySelector(s);
    const stage = q('.gpe-stage'), world = q('.gpe-world'), imgEl = q('.gpe-img'), maskEl = q('.gpe-mask');
    const svg = q('.gpe-svg'), ui = q('.gpe-ui'), cursorEl = q('.gpe-cursor'), sub = q('.gpe-sub'), status = q('.gpe-status');
    const note = q('.gpe-note'), noteIn = note.querySelector('input'), bar = q('.gpe-bar'), ta = q('.gpe-bar textarea');
    const chipsEl = q('.gpe-chips'), hintEl = q('.gpe-hint'), genBtn = q('.gpe-gen'), strictEl = q('.gpe-strict'), strictTg = strictEl.querySelector('.toggle');
    const sizesEl = q('.gpe-sizes');
    const errEl = q('.gpe-err'), keysEl = q('.gpe-keys'), confirmEl = q('.gpe-confirm'), shimmer = q('.gpe-shimmer');
    const untip = GP3.uiTips(root);

    const S = {
      W: 0, H: 0, ms: 1, ready: false, tool: 'brush', z: 1, tx: 0, ty: 0, fitZ: 1,
      size: 40, hard: 70, color: COLORS[0], marks: [], nextId: 1, sel: null, hover: null,
      strict: true, imageSize: opts.imageSize || '2K', bakedSrc: src, aspectTooWide: false, maskDims: null,
      generating: false, closed: false, space: false, maskPct: 0, maskCenter: [0.5, 0.5], hasBrush: false,
      hist: [], fut: [], noteFor: null, textAt: null, t0: 0,
    };
    let mctx = null, strokeC = null, sctx = null, backupC = null, bctx = null;
    let action = null;               // current pointer interaction
    const pointers = new Map();      // for pinch
    let raf = 0, timerId = 0;

    // ---------- load image (bake EXIF orientation into pixel coordinates) ----------
    (GP3.img.bakeExifOrientation ? GP3.img.bakeExifOrientation(src) : GP3.img.loadImage(src).then((im) => ({ dataURL: src, w: im.naturalWidth, h: im.naturalHeight }))).then(async (baked) => {
      if (S.closed) return;
      S.bakedSrc = baked.dataURL;
      const im = await GP3.img.loadImage(S.bakedSrc);
      if (S.closed) return;
      S.W = im.naturalWidth || baked.w; S.H = im.naturalHeight || baked.h;
      const maxAspect = GP3.img.MASK_MAX_ASPECT || 8;
      S.aspectTooWide = Math.max(S.W / S.H, S.H / S.W) > maxAspect + 1e-6;
      if (!S.aspectTooWide && GP3.img.fitMaskDims) {
        try { S.maskDims = GP3.img.fitMaskDims(S.W, S.H); } catch (e) { S.aspectTooWide = true; S.maskDims = null; }
      }
      if (S.aspectTooWide) S.strict = false;
      S.ms = Math.min(1, MAX_MASK_EDGE / Math.max(S.W, S.H));
      imgEl.src = S.bakedSrc;
      world.style.width = S.W + 'px'; world.style.height = S.H + 'px';
      maskEl.width = Math.round(S.W * S.ms); maskEl.height = Math.round(S.H * S.ms);
      mctx = maskEl.getContext('2d', { willReadFrequently: false });
      strokeC = GP3.img.canvasOf(maskEl.width, maskEl.height); sctx = strokeC.getContext('2d');
      backupC = GP3.img.canvasOf(maskEl.width, maskEl.height); bctx = backupC.getContext('2d');
      S.size = clamp(Math.round(Math.max(S.W, S.H) / 24), 8, 400);
      q('.gpe-fname .dim').textContent = `${S.W} × ${S.H}`;
      S.ready = true; root.classList.add('ready');
      setTool('brush'); fit(false); refresh();
      setTimeout(() => root.classList.remove('enter'), 260);
    }).catch(() => {
      q('.gpe-loading').innerHTML = `<div class="gpe-empty">${icon('broken_image', 'lg')}<div>Couldn't load this image</div><button class="btn outline sm" data-act="close">Close</button></div>`;
    });

    // ---------- view transform ----------
    function stageRect() { return stage.getBoundingClientRect(); }
    function toImg(cx, cy) { const r = stageRect(); return [(cx - r.left - S.tx) / S.z, (cy - r.top - S.ty) / S.z]; }
    function toScr(x, y) { return [x * S.z + S.tx, y * S.z + S.ty]; }
    function safeArea() {
      const r = stageRect(); const barH = q('.gpe-dock').offsetHeight || 120;
      let top = 66, bottom = barH + 34, left = 76, right = 28;
      if (r.width <= 640) { // phones: tools strip + options sit above the image, prompt dock below
        const below = (el) => (el && !el.hidden && el.offsetParent ? el.getBoundingClientRect().bottom - r.top : 0);
        top = Math.max(below(q('.gpe-rail')), below(q('.gpe-sub')), below(q('.gpe-status')), 54) + 12;
        bottom = barH + 20; left = right = 10;
      } else if (r.height <= 460) { // short screens (landscape phones): compact chrome
        const below = (el) => (el && !el.hidden && el.offsetParent ? el.getBoundingClientRect().bottom - r.top : 0);
        top = Math.max(below(q('.gpe-sub')), below(q('.gpe-status')), 40) + 8;
        bottom = barH + 14; left = 52; right = 12;
      }
      return { x: left, y: top, w: Math.max(80, r.width - left - right), h: Math.max(80, r.height - top - bottom), r };
    }
    function fit(anim = true) {
      if (!S.W) return; const a = safeArea();
      const z = Math.min(a.w / S.W, a.h / S.H, 4);
      S.fitZ = z; setView(z, a.x + (a.w - S.W * z) / 2, a.y + (a.h - S.H * z) / 2, anim);
    }
    function zoomAt(nz, sx, sy, anim) {
      nz = clamp(nz, Math.min(0.05, S.fitZ), 32);
      const k = nz / S.z; setView(nz, sx - (sx - S.tx) * k, sy - (sy - S.ty) * k, anim);
    }
    function zoomCenter(nz, anim = true) { const a = safeArea(); zoomAt(nz, a.x + a.w / 2, a.y + a.h / 2, anim); }
    function setView(z, tx, ty, anim) {
      const r = stageRect(); const m = 60;
      // keep at least a sliver of the image reachable
      tx = clamp(tx, m - S.W * z, r.width - m); ty = clamp(ty, m - S.H * z, r.height - m);
      S.z = z; S.tx = tx; S.ty = ty;
      world.classList.toggle('anim', !!anim);
      world.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
      world.classList.toggle('px', z * (window.devicePixelRatio || 1) >= 2.5);
      q('.gpe-zoomval').textContent = `${Math.round(z * 100)}%`;
      if (anim) { svg.style.opacity = ui.style.opacity = '0'; clearTimeout(setView.t); setView.t = setTimeout(() => { svg.style.opacity = ui.style.opacity = ''; scheduleOverlay(); }, 200); }
      scheduleOverlay(); updateCursor();
    }

    // ---------- tools ----------
    function setTool(t) {
      if (S.generating) return;
      if (!t || !TOOLS.some((x) => x && x.id === t)) return;
      closeNote(true);
      S.tool = t;
      stage.className = `gpe-stage tool-${t}` + (S.space ? ' panning-ready' : '');
      root.querySelectorAll('.gpe-rail [data-tool]').forEach((b) => { const on = b.dataset.tool === t; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on); });
      renderSub(); updateCursor(); scheduleOverlay();
    }
    function renderSub() {
      const t = S.tool;
      if (t === 'brush' || t === 'erase') {
        const maxSize = clamp(Math.round(Math.max(S.W, S.H) / 3), 60, 1200);
        sub.innerHTML = `
          <div class="group"><span class="lbl">Size</span><input type="range" class="gpe-rng" data-k="size" min="2" max="${maxSize}" value="${S.size}" aria-label="Brush size"><span class="val" data-v="size">${S.size}</span></div>
          <div class="separator"></div>
          <div class="group"><span class="lbl">Hardness</span><input type="range" class="gpe-rng" data-k="hard" min="0" max="100" value="${S.hard}" aria-label="Brush hardness"><span class="val" data-v="hard">${S.hard}%</span></div>
          <div class="separator"></div>
          <div class="group"><button data-tool="brush" class="${t === 'brush' ? 'active' : ''}" aria-label="Add to mask" data-tip="Add to mask" data-key="B">${icon('add')}</button><button data-tool="erase" class="${t === 'erase' ? 'active' : ''}" aria-label="Erase from mask" data-tip="Erase from mask" data-key="E">${icon('remove')}</button></div>
          <div class="separator"></div>
          <button data-act="invert" data-tip="Invert mask" data-key="I">${icon('invert_colors')}Invert</button>
          <div class="separator"></div>
          <button data-act="clearmask" aria-label="Clear mask" data-tip="Clear mask" ${S.hasBrush ? '' : 'disabled'}>${icon('delete_sweep')}</button>`;
        sub.querySelectorAll('.gpe-rng').forEach(paintRange);
      } else {
        const sw = COLORS.map((c) => `<button class="sw ${c === S.color ? 'active' : ''}" data-color="${c}" aria-label="Color ${c}"><span class="color-circle" style="background:${c}"></span></button>`).join('');
        const custom = !COLORS.includes(S.color);
        sub.innerHTML = `
          ${t !== 'select' ? `<div class="group gpe-swatches">${sw}<label class="sw custom ${custom ? 'active' : ''}" data-tip="Custom color"><span class="color-circle" style="${custom ? `background:${S.color}` : ''}"></span><input type="color" value="${custom ? S.color : '#4c8dff'}" aria-label="Custom color"></label></div><div class="separator"></div>` : ''}
          <span class="help">${HELP[t]}</span>
          <div class="separator"></div>
          <button data-act="clearmarks" ${S.marks.length ? '' : 'disabled'}>${icon('delete_sweep')}Clear marks</button>`;
      }
    }
    function paintRange(el) { const p = ((el.value - el.min) / (el.max - el.min)) * 100; el.style.setProperty('--p', p + '%'); }
    sub.addEventListener('input', (e) => {
      const el = e.target;
      if (el.classList.contains('gpe-rng')) {
        const k = el.dataset.k; S[k] = +el.value; paintRange(el);
        const v = sub.querySelector(`[data-v="${k}"]`); if (v) v.textContent = k === 'hard' ? `${S.hard}%` : S.size;
        updateCursor(true);
      } else if (el.type === 'color') { S.color = el.value; recolorSel(); renderSub(); }
    });
    sub.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.color) { S.color = b.dataset.color; recolorSel(); renderSub(); }
    });
    function recolorSel() { const m = S.marks.find((x) => x.id === S.sel); if (m && m.color !== S.color) commitMarks(() => { m.color = S.color; }); }

    // ---------- cursor ----------
    let lastPtr = null;
    function updateCursor(center) {
      const brushy = (S.tool === 'brush' || S.tool === 'erase') && !S.space && !S.generating && S.ready;
      if (!brushy || (!lastPtr && !center)) { cursorEl.style.display = 'none'; return; }
      const d = Math.max(4, S.size * S.z);
      let x, y; if (lastPtr && !center) { [x, y] = lastPtr; } else { const a = safeArea(); x = a.x + a.w / 2; y = a.y + a.h / 2; }
      cursorEl.style.display = 'block'; cursorEl.style.width = cursorEl.style.height = d + 'px';
      cursorEl.style.transform = `translate(${x - d / 2}px, ${y - d / 2}px)`;
      cursorEl.classList.toggle('erase', S.tool === 'erase');
      if (center) { clearTimeout(updateCursor.t); updateCursor.t = setTimeout(() => { if (!lastPtr) cursorEl.style.display = 'none'; }, 900); }
    }

    // ---------- history ----------
    function pushHist(entry) { S.hist.push(entry); if (S.hist.length > MAX_HISTORY) S.hist.shift(); S.fut = []; refresh(); }
    function applyMaskPatch(e, which) { mctx.putImageData(e[which], e.x, e.y); }
    function undo() {
      if (S.generating || !S.hist.length) return; const e = S.hist.pop(); S.fut.push(e);
      if (e.k === 'mask') { applyMaskPatch(e, 'before'); afterMaskChange(); } else { S.marks = e.before.map((m) => ({ ...m })); renumber(); }
      S.sel = null; closeNote(true); refresh();
    }
    function redo() {
      if (S.generating || !S.fut.length) return; const e = S.fut.pop(); S.hist.push(e);
      if (e.k === 'mask') { applyMaskPatch(e, 'after'); afterMaskChange(); } else { S.marks = e.after.map((m) => ({ ...m })); renumber(); }
      S.sel = null; closeNote(true); refresh();
    }
    const cloneMarks = () => S.marks.map((m) => ({ ...m, points: m.points ? m.points.map((p) => p.slice()) : undefined }));
    function commitMarks(fn) { const before = cloneMarks(); fn(); renumber(); pushHist({ k: 'marks', before, after: cloneMarks() }); }
    function renumber() { S.marks.forEach((m, i) => { m.n = i + 1; }); }

    // ---------- mask ops ----------
    function snapshotMask() { bctx.globalCompositeOperation = 'copy'; bctx.drawImage(maskEl, 0, 0); bctx.globalCompositeOperation = 'source-over'; }
    function maskWhole(fn) {
      const w = maskEl.width, h = maskEl.height; const before = mctx.getImageData(0, 0, w, h);
      fn(); const after = mctx.getImageData(0, 0, w, h);
      pushHist({ k: 'mask', x: 0, y: 0, before, after }); afterMaskChange();
    }
    function invertMask() {
      if (!S.ready || S.generating) return;
      maskWhole(() => {
        const t = GP3.img.canvasOf(maskEl.width, maskEl.height), tx = t.getContext('2d');
        tx.fillStyle = MASK_COLOR; tx.fillRect(0, 0, t.width, t.height);
        tx.globalCompositeOperation = 'destination-out'; tx.drawImage(maskEl, 0, 0);
        mctx.globalCompositeOperation = 'copy'; mctx.drawImage(t, 0, 0); mctx.globalCompositeOperation = 'source-over';
      });
      toast(S.hasBrush ? 'Mask inverted' : 'Mask cleared');
    }
    function clearMask() { if (!S.hasBrush || S.generating) return; maskWhole(() => mctx.clearRect(0, 0, maskEl.width, maskEl.height)); }
    let statT = 0;
    function afterMaskChange() { clearTimeout(statT); statT = setTimeout(() => { maskStats(); refresh(); }, 30); }
    function maskStats() {
      const w = Math.max(1, Math.round(maskEl.width * Math.min(1, 200 / Math.max(maskEl.width, maskEl.height))));
      const h = Math.max(1, Math.round(maskEl.height * (w / maskEl.width)));
      const c = GP3.img.canvasOf(w, h), x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(maskEl, 0, 0, w, h);
      const d = x.getImageData(0, 0, w, h).data; let n = 0, sx = 0, sy = 0;
      for (let i = 0, p = 0; i < d.length; i += 4, p++) if (d[i + 3] >= 128) { n++; sx += p % w; sy += (p / w) | 0; }
      if (n === 0 && (maskEl.width > w || maskEl.height > h)) {
        const fw = maskEl.width, fh = maskEl.height;
        const fd = mctx.getImageData(0, 0, fw, fh).data;
        for (let i = 0, p = 0; i < fd.length; i += 4, p++) if (fd[i + 3] >= 128) { n++; sx += p % fw; sy += (p / fw) | 0; }
        S.maskPct = (n / (fw * fh)) * 100; S.hasBrush = n > 0;
        S.maskCenter = n ? [(sx / n + 0.5) / fw, (sy / n + 0.5) / fh] : [0.5, 0.5];
      } else {
        S.maskPct = (n / (w * h)) * 100; S.hasBrush = n > 0;
        S.maskCenter = n ? [(sx / n + 0.5) / w, (sy / n + 0.5) / h] : [0.5, 0.5];
      }
      S.maskThumb = c;
    }

    // brush stroke (direct onto mask with dirty-rect refresh, WYSIWYG for add and erase)
    function brushBegin(p) {
      snapshotMask();
      sctx.clearRect(0, 0, strokeC.width, strokeC.height);
      // Solid core = cursor diameter; hardness feathers around it so the 50% contour (exported mask edge) matches the cursor.
      const lw = Math.max(1, S.size * S.ms);
      const blur = S.size * S.ms * (1 - S.hard / 100) * 0.16;
      sctx.lineCap = 'round'; sctx.lineJoin = 'round'; sctx.lineWidth = lw; sctx.strokeStyle = sctx.fillStyle = MASK_COLOR;
      action = { k: 'brush', erase: S.tool === 'erase', pts: [p], lw, blur, bbox: null, dirty: null };
      brushSeg(action, 0); flushBrush();
    }
    function brushMove(p) {
      const a = action; const last = a.pts[a.pts.length - 1];
      if (dist(p, last) < Math.max(0.6, a.lw * 0.04)) return;
      a.pts.push(p); brushSeg(a, a.pts.length - 1);
    }
    function brushSeg(a, i) {
      const P = a.pts.map((p) => [p[0] * S.ms, p[1] * S.ms]); const n = P.length;
      sctx.beginPath();
      if (n === 1) { sctx.arc(P[0][0], P[0][1], a.lw / 2, 0, Math.PI * 2); sctx.fill(); grow(a, P[0], P[0]); return; }
      const mid = (u, v) => [(u[0] + v[0]) / 2, (u[1] + v[1]) / 2];
      if (n === 2) { const m1 = mid(P[0], P[1]); sctx.moveTo(P[0][0], P[0][1]); sctx.lineTo(m1[0], m1[1]); sctx.stroke(); grow(a, P[0], m1); return; }
      const a0 = mid(P[n - 3], P[n - 2]), a1 = mid(P[n - 2], P[n - 1]), c = P[n - 2];
      sctx.moveTo(a0[0], a0[1]); sctx.quadraticCurveTo(c[0], c[1], a1[0], a1[1]); sctx.stroke();
      grow(a, a0, a1, c);
    }
    function grow(a, ...pts) {
      const pad = a.lw / 2 + a.blur * 3 + 2;
      for (const p of pts) {
        const r = [p[0] - pad, p[1] - pad, p[0] + pad, p[1] + pad];
        a.dirty = a.dirty ? [Math.min(a.dirty[0], r[0]), Math.min(a.dirty[1], r[1]), Math.max(a.dirty[2], r[2]), Math.max(a.dirty[3], r[3])] : r;
      }
    }
    function flushBrush() {
      const a = action; if (!a || a.k !== 'brush' || !a.dirty) return;
      const W = maskEl.width, H = maskEl.height;
      const x0 = clamp(Math.floor(a.dirty[0]), 0, W), y0 = clamp(Math.floor(a.dirty[1]), 0, H);
      const x1 = clamp(Math.ceil(a.dirty[2]), 0, W), y1 = clamp(Math.ceil(a.dirty[3]), 0, H);
      a.bbox = a.bbox ? [Math.min(a.bbox[0], x0), Math.min(a.bbox[1], y0), Math.max(a.bbox[2], x1), Math.max(a.bbox[3], y1)] : [x0, y0, x1, y1];
      a.dirty = null;
      if (x1 <= x0 || y1 <= y0) return;
      const m = Math.ceil(a.blur * 3) + 1; // sample margin so blur at the rect edge is correct
      const sx = clamp(x0 - m, 0, W), sy = clamp(y0 - m, 0, H), sw = clamp(x1 + m, 0, W) - sx, sh = clamp(y1 + m, 0, H) - sy;
      mctx.save();
      mctx.beginPath(); mctx.rect(x0, y0, x1 - x0, y1 - y0); mctx.clip();
      mctx.clearRect(x0, y0, x1 - x0, y1 - y0);
      mctx.drawImage(backupC, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
      mctx.globalCompositeOperation = a.erase ? 'destination-out' : 'source-over';
      if (a.blur > 0.4) mctx.filter = `blur(${a.blur.toFixed(2)}px)`;
      mctx.drawImage(strokeC, sx, sy, sw, sh, sx, sy, sw, sh);
      mctx.restore();
    }
    function brushEnd() {
      const a = action; flushBrush(); action = null;
      if (!a.bbox) return;
      const [x0, y0, x1, y1] = a.bbox; const w = x1 - x0, h = y1 - y0; if (w <= 0 || h <= 0) return;
      pushHist({ k: 'mask', x: x0, y: y0, before: bctx.getImageData(x0, y0, w, h), after: mctx.getImageData(x0, y0, w, h) });
      afterMaskChange();
    }
    function brushCancel() { if (!action || action.k !== 'brush') return; mctx.globalCompositeOperation = 'copy'; mctx.drawImage(backupC, 0, 0); mctx.globalCompositeOperation = 'source-over'; action = null; }

    // ---------- marks ----------
    function addMark(m) {
      m.id = S.nextId++; m.color = m.color || S.color; m.label = m.label || '';
      commitMarks(() => S.marks.push(m));
      S.sel = m.id; refresh(); return m;
    }
    function removeMark(id) { const i = S.marks.findIndex((m) => m.id === id); if (i < 0) return; commitMarks(() => S.marks.splice(i, 1)); if (S.sel === id) S.sel = null; if (S.noteFor === id) closeNote(true); refresh(); }
    function moveMark(m, dx, dy) {
      m.x += dx; m.y += dy;
      if (m.type === 'arrow') { m.x2 += dx; m.y2 += dy; }
      if (m.points) m.points.forEach((p) => { p[0] += dx; p[1] += dy; });
    }
    function anchorOf(m) { // image-space anchor for the number badge
      switch (m.type) {
        case 'box': return [m.x, m.y];
        case 'pen': return m.points[0];
        default: return [m.x, m.y];
      }
    }
    function hitMark(sx, sy) {
      const P = [sx, sy];
      for (let i = S.marks.length - 1; i >= 0; i--) {
        const m = S.marks[i];
        if (m.type === 'box') { const [a, b] = toScr(m.x, m.y), [c, d] = toScr(m.x + m.w, m.y + m.h); if (sx >= a - 6 && sx <= c + 6 && sy >= b - 6 && sy <= d + 6) return m; }
        else if (m.type === 'arrow') { if (segDist(P, toScr(m.x, m.y), toScr(m.x2, m.y2)) < 9) return m; }
        else if (m.type === 'pen') { const s = m.points.map((p) => toScr(p[0], p[1])); for (let j = 1; j < s.length; j++) if (segDist(P, s[j - 1], s[j]) < 9) return m; if (s.length === 1 && dist(P, s[0]) < 9) return m; }
        else if (m.type === 'point') { const [a, b] = toScr(m.x, m.y); if (Math.hypot(sx - a, sy - (b - 22)) < 15 || Math.hypot(sx - a, sy - b) < 8) return m; }
        else if (m.type === 'text') { const el = ui.querySelector(`[data-id="${m.id}"]`); if (el) { const r = el.getBoundingClientRect(), sr = stageRect(); if (sx + sr.left >= r.left - 4 && sx + sr.left <= r.right + 4 && sy + sr.top >= r.top - 4 && sy + sr.top <= r.bottom + 4) return m; } }
      }
      return null;
    }

    // ---------- overlay rendering (screen space, crisp at any zoom) ----------
    function scheduleOverlay() { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; flushBrush(); renderOverlay(); }); }
    function renderOverlay() {
      if (!S.ready) return;
      const r = stageRect(); svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
      const focus = S.hover != null ? S.hover : null;
      let out = '';
      const all = S.marks.slice(); if (action && action.preview) all.push(action.preview);
      for (const m of all) {
        const c = m.color, cls = `mk${focus === m.id ? ' hov' : ''}${S.sel === m.id ? ' sel' : ''}${focus != null && focus !== m.id ? ' dim' : ''}`;
        if (m.type === 'box') {
          const [a, b] = toScr(m.x, m.y); const w = m.w * S.z, h = m.h * S.z;
          out += `<g class="${cls}"><rect class="halo" x="${a}" y="${b}" width="${w}" height="${h}" rx="3"/><rect x="${a}" y="${b}" width="${w}" height="${h}" rx="3" fill="${c}" fill-opacity=".1" stroke="${c}" stroke-width="2"/>` +
            (S.sel === m.id ? `<rect class="selbox" x="${a - 4}" y="${b - 4}" width="${w + 8}" height="${h + 8}" rx="5"/>` : '') + '</g>';
        } else if (m.type === 'arrow') {
          const t = toScr(m.x, m.y), hd = toScr(m.x2, m.y2); const ang = Math.atan2(hd[1] - t[1], hd[0] - t[0]); const L = 16, Wd = 7;
          const bx = hd[0] - Math.cos(ang) * L, by = hd[1] - Math.sin(ang) * L;
          const p1 = [bx + Math.sin(ang) * Wd, by - Math.cos(ang) * Wd], p2 = [bx - Math.sin(ang) * Wd, by + Math.cos(ang) * Wd];
          const lx = hd[0] - Math.cos(ang) * L * 0.6, ly = hd[1] - Math.sin(ang) * L * 0.6;
          const head = `M${hd[0]},${hd[1]}L${p1[0]},${p1[1]}L${p2[0]},${p2[1]}Z`;
          out += `<g class="${cls}"><line class="halo" x1="${t[0]}" y1="${t[1]}" x2="${lx}" y2="${ly}"/><path class="halo" d="${head}"/>` +
            `<line x1="${t[0]}" y1="${t[1]}" x2="${lx}" y2="${ly}" stroke="${c}" stroke-width="3" stroke-linecap="round"/><path d="${head}" fill="${c}" stroke="${c}" stroke-width="1.5" stroke-linejoin="round"/>` +
            `<circle cx="${t[0]}" cy="${t[1]}" r="4" fill="${c}"/></g>`;
        } else if (m.type === 'pen') {
          const d = smoothPath(m.points.map((p) => toScr(p[0], p[1]).map((v) => +v.toFixed(1))));
          out += `<g class="${cls}"><path class="halo" d="${d}"/><path d="${d}" fill="none" stroke="${c}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></g>`;
        }
      }
      svg.innerHTML = out;
      // badges (keyed DOM so hover state survives re-render)
      const seen = new Set();
      for (const m of S.marks) {
        seen.add(String(m.id));
        let el = ui.querySelector(`[data-id="${m.id}"]`);
        const kind = m.type === 'point' ? 'pin' : m.type === 'text' ? 'txt' : 'tag';
        if (!el || el.dataset.kind !== kind) {
          if (el) el.remove();
          el = document.createElement('div'); el.dataset.id = m.id; el.dataset.kind = kind; el.className = `gpe-badge ${kind}`;
          el.innerHTML = kind === 'pin' ? `<span class="dot"></span><span class="stem"></span><span class="lab"></span>`
            : kind === 'txt' ? `<span class="dot"></span><span class="tx"></span>` : `<span class="dot"></span><span class="lab"></span>`;
          if (m.id === S.justAdded) el.classList.add('pop');
          ui.appendChild(el);
        }
        const [ax, ay] = anchorOf(m); const [sx, sy] = toScr(ax, ay);
        el.style.transform = `translate(${Math.round(sx)}px, ${Math.round(sy)}px)`;
        el.style.setProperty('--c', m.color); el.style.setProperty('--ink', inkOn(m.color));
        el.querySelector('.dot').textContent = m.n;
        const lab = el.querySelector('.lab'); if (lab) { lab.textContent = m.label || ''; lab.hidden = !m.label || S.noteFor === m.id; }
        const tx = el.querySelector('.tx'); if (tx) tx.textContent = m.label;
        el.classList.toggle('hov', S.hover === m.id); el.classList.toggle('sel', S.sel === m.id);
        el.classList.toggle('dim', S.hover != null && S.hover !== m.id);
      }
      ui.querySelectorAll('.gpe-badge').forEach((el) => { if (!seen.has(el.dataset.id)) el.remove(); });
      S.justAdded = null;
      positionNote();
    }

    // ---------- note / text popover ----------
    function openNote(m) {
      S.noteFor = m.id; S.textAt = null;
      note.hidden = false; note.classList.remove('text');
      note.querySelector('.n').textContent = m.n; note.style.setProperty('--c', m.color); note.style.setProperty('--ink', inkOn(m.color));
      noteIn.value = m.label || ''; noteIn.placeholder = m.type === 'arrow' ? 'What should move here? (optional)' : 'What should change here? (optional)';
      positionNote(); requestAnimationFrame(() => noteIn.focus());
    }
    function openText(p) {
      S.textAt = p; S.noteFor = null;
      note.hidden = false; note.classList.add('text'); note.style.setProperty('--c', S.color); note.style.setProperty('--ink', inkOn(S.color));
      note.querySelector('.n').textContent = S.marks.length + 1;
      noteIn.value = ''; noteIn.placeholder = 'Type a label…';
      positionNote(); requestAnimationFrame(() => noteIn.focus());
    }
    function positionNote() {
      if (note.hidden) return; let p;
      if (S.textAt) p = S.textAt; else { const m = S.marks.find((x) => x.id === S.noteFor); if (!m) { closeNote(true); return; } p = anchorOf(m); if (m.type === 'point') p = [p[0], p[1]]; }
      const [sx, sy] = toScr(p[0], p[1]); const r = stageRect();
      const m = S.marks.find((x) => x.id === S.noteFor); const dy = m && m.type === 'point' ? -40 : -16;
      note.style.transform = `translate(${Math.round(clamp(sx + (m && m.type === 'point' ? 22 : 18), 8, r.width - 300))}px, ${Math.round(clamp(sy + dy, 70, r.height - 60))}px)`;
    }
    function closeNote(commit) {
      if (note.hidden) return;
      const val = noteIn.value.trim();
      if (commit) {
        if (S.textAt) { const p = S.textAt; S.textAt = null; note.hidden = true; if (val) addMark({ type: 'text', x: p[0], y: p[1], w: 0, h: 0, label: val }); }
        else { const m = S.marks.find((x) => x.id === S.noteFor); if (m && (m.label || '') !== val) commitMarks(() => { m.label = val; }); }
      }
      S.noteFor = null; S.textAt = null; note.hidden = true; refresh();
    }
    noteIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !(e.ctrlKey || e.metaKey)) { e.preventDefault(); closeNote(true); noteIn.blur(); root.focus({ preventScroll: true }); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (S.textAt) { S.textAt = null; note.hidden = true; } else closeNote(false); }
    });
    noteIn.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== noteIn) closeNote(true); }, 0));

    // ---------- prompt bar ----------
    function canGenerate() { return S.ready && !S.generating && (ta.value.trim().length > 0 || S.marks.some((m) => (m.label || '').trim())); }
    function boxes() { return S.marks.filter((m) => m.type === 'box'); }
    function strictAvailable() { return !S.aspectTooWide && (S.hasBrush || boxes().length > 0); }
    function isMaskModeActive() { return strictAvailable() && S.strict; }
    function effectiveSize() {
      if (isMaskModeActive()) return GP3.api && GP3.api.clampMaskSize ? GP3.api.clampMaskSize(S.imageSize) : (['512', '1K', '2K'].includes(S.imageSize) ? S.imageSize : '2K');
      return S.imageSize;
    }
    function refresh() {
      if (S.closed) return;
      q('[data-act="undo"]').disabled = !S.hist.length || S.generating;
      q('[data-act="redo"]').disabled = !S.fut.length || S.generating;
      // chips
      let html = '';
      const prev = refresh.seen || new Set(); const seen = new Set();
      const isNew = (k) => { seen.add(k); return prev.has(k) ? '' : ' new'; };
      if (S.hasBrush) html += `<div class="gpe-chip mask${isNew('mask')}"><span class="sw"><canvas></canvas></span><span>Mask · ${S.maskPct < 1 ? '<1' : Math.round(S.maskPct)}%</span><button class="x" data-act="clearmask" aria-label="Clear mask" data-tip="Clear mask">${icon('close')}</button></div>`;
      for (const m of S.marks) {
        html += `<div class="gpe-chip mark${isNew(m.id)}${S.hover === m.id ? ' hov' : ''}${S.sel === m.id ? ' sel' : ''}" data-mid="${m.id}" style="--c:${m.color};--ink:${inkOn(m.color)}">` +
          `<span class="n">${m.n}</span><span class="ty">${TYPE_NAME[m.type]}</span>` +
          `<input class="lbl" value="${esc(m.label)}" size="${clamp((m.label || '').length + 1, 8, 34)}" placeholder="${m.type === 'text' ? 'Label' : 'Add note'}" maxlength="140" aria-label="Note for mark ${m.n}" spellcheck="false">` +
          `<button class="x" data-act="rmmark" aria-label="Remove mark ${m.n}">${icon('close')}</button></div>`;
      }
      // keep focus in a chip input if the user is typing in it
      const act = document.activeElement; const focusId = act && act.classList && act.classList.contains('lbl') ? act.closest('.gpe-chip').dataset.mid : null;
      if (!focusId) {
        refresh.seen = seen;
        chipsEl.innerHTML = html;
        const cv = chipsEl.querySelector('.gpe-chip.mask canvas');
        if (cv && S.maskThumb) { cv.width = 52; cv.height = 40; const x = cv.getContext('2d'); x.drawImage(imgEl, 0, 0, 52, 40); x.globalAlpha = 0.85; x.drawImage(S.maskThumb, 0, 0, 52, 40); }
      } else {
        chipsEl.querySelectorAll('.gpe-chip.mark').forEach((c) => { c.classList.toggle('hov', +c.dataset.mid === S.hover); });
      }
      chipsEl.hidden = !html;
      // strict & mask-mode resolution guard (4K/8K disabled in Strict Mask mode)
      const avail = strictAvailable();
      const maskMode = isMaskModeActive();
      const activeSize = effectiveSize();
      if (sizesEl) {
        sizesEl.querySelectorAll('[data-size]').forEach((b) => {
          const sz = b.dataset.size;
          const dis = S.generating || (maskMode && (sz === '4K' || sz === '8K'));
          b.disabled = dis;
          b.classList.toggle('on', sz === activeSize);
          b.setAttribute('aria-checked', String(sz === activeSize));
          if (maskMode && (sz === '4K' || sz === '8K')) b.dataset.tip = `${sz} is disabled in Strict Mask mode (max 2K)`;
          else delete b.dataset.tip;
        });
      }
      strictEl.classList.toggle('disabled', !avail);
      strictTg.classList.toggle('on', S.strict && avail); strictTg.setAttribute('aria-checked', S.strict && avail); strictTg.disabled = !avail || S.generating;
      strictEl.dataset.tip = S.aspectTooWide
        ? 'Strict mask supports aspect ratios up to 8:1'
        : avail ? 'Native Interactions API hard mask · locks every pixel outside the mask (max 2K)'
          : 'Paint a mask or draw a box to enable native hard-masking';
      if (onStrictChange) onStrictChange(maskMode);
      // hint
      let hint;
      if (S.aspectTooWide) hint = `${icon('warning', 'xs')}Aspect ratio exceeds 8:1 · Strict mask unavailable`;
      else if (!S.hasBrush && !S.marks.length) hint = `${icon('ads_click', 'xs')}Paint a mask or drop marks to target the edit — or just describe it`;
      else if (avail && S.strict) {
        const dimNote = S.maskDims && S.maskDims.resized ? ` · matched to ${S.maskDims.w}×${S.maskDims.h}` : '';
        hint = `${icon('lock', 'xs')}Native hard mask · unmasked pixels stay locked · max 2K${dimNote}`;
      }
      else if (S.hasBrush) hint = `${icon('info', 'xs')}Strict mask off · nearby pixels may shift`;
      else hint = `${icon('draw', 'xs')}Sends the original plus an annotated copy as a guide`;
      hintEl.innerHTML = hint;
      genBtn.disabled = !canGenerate();
      ta.readOnly = S.generating;
      root.classList.toggle('generating', S.generating);
      if (sub.querySelector('[data-act="clearmask"]')) sub.querySelector('[data-act="clearmask"]').disabled = !S.hasBrush;
      if (sub.querySelector('[data-act="clearmarks"]')) sub.querySelector('[data-act="clearmarks"]').disabled = !S.marks.length;
      scheduleOverlay();
    }
    function autosize() { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 84) + 'px'; }
    ta.addEventListener('input', () => { autosize(); genBtn.disabled = !canGenerate(); hideErr(); });
    strictEl.addEventListener('click', () => { if (!strictAvailable() || S.generating) return; S.strict = !S.strict; refresh(); });
    if (sizesEl) sizesEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-size]'); if (!b || b.disabled || S.generating) return;
      S.imageSize = b.dataset.size; if (onSizeChange) onSizeChange(S.imageSize); refresh();
    });
    chipsEl.addEventListener('pointerover', (e) => { const c = e.target.closest('.gpe-chip.mark'); setHover(c ? +c.dataset.mid : null); });
    chipsEl.addEventListener('pointerleave', () => setHover(null));
    chipsEl.addEventListener('keydown', (e) => {
      if (!e.target.classList.contains('lbl')) return;
      if (e.key === 'Enter' && !(e.ctrlKey || e.metaKey)) { e.preventDefault(); e.target.blur(); ta.focus(); }
      if (e.key === 'Escape') { e.stopPropagation(); const m = S.marks.find((x) => x.id === +e.target.closest('.gpe-chip').dataset.mid); e.target.value = m ? m.label : ''; e.target.blur(); }
    });
    chipsEl.addEventListener('input', (e) => { if (e.target.classList.contains('lbl')) e.target.size = clamp(e.target.value.length + 1, 8, 34); if (e.target.classList.contains('lbl')) genBtn.disabled = !(ta.value.trim() || e.target.value.trim() || S.marks.some((m) => m.label)); });
    chipsEl.addEventListener('focusout', (e) => {
      if (!e.target.classList.contains('lbl')) return;
      const m = S.marks.find((x) => x.id === +e.target.closest('.gpe-chip').dataset.mid); const v = e.target.value.trim();
      if (m && (m.label || '') !== v) { if (m.type === 'text' && !v) { removeMark(m.id); return; } commitMarks(() => { m.label = v; }); }
      setTimeout(refresh, 0);
    });
    function setHover(id) { if (S.hover === id) return; S.hover = id; chipsEl.querySelectorAll('.gpe-chip.mark').forEach((c) => c.classList.toggle('hov', +c.dataset.mid === id)); scheduleOverlay(); }

    // ---------- errors / toast ----------
    function showErr(msg) { errEl.querySelector('.msg').textContent = msg; errEl.hidden = false; }
    function hideErr() { errEl.hidden = true; }
    let toastEl = null;
    function toast(msg) {
      if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'gpe-toast'; root.appendChild(toastEl); }
      toastEl.textContent = msg; toastEl.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => toastEl.classList.remove('show'), 1600);
    }

    // ---------- payload ----------
    function exportMask(includeBoxes) {
      const W = S.W, H = S.H; const c = GP3.img.canvasOf(W, H), x = c.getContext('2d', { willReadFrequently: true });
      x.clearRect(0, 0, W, H);
      x.imageSmoothingEnabled = true; x.drawImage(maskEl, 0, 0, W, H);
      const d = x.getImageData(0, 0, W, H); const p = d.data;
      // Opaque RGB white-on-black mask (R=G=B=255, A=255 editable; R=G=B=0, A=255 locked).
      for (let i = 0; i < p.length; i += 4) { const v = p[i + 3] >= 128 ? 255 : 0; p[i] = p[i + 1] = p[i + 2] = v; p[i + 3] = 255; }
      x.putImageData(d, 0, 0);
      if (includeBoxes) {
        x.fillStyle = '#ffffff';
        boxes().forEach((m) => {
          const rx = clamp(Math.round(m.x), 0, W), ry = clamp(Math.round(m.y), 0, H);
          const rw = clamp(Math.round(m.x + m.w), 0, W) - rx, rh = clamp(Math.round(m.y + m.h), 0, H) - ry;
          if (rw > 0 && rh > 0) x.fillRect(rx, ry, rw, rh);
        });
      }
      const fin = x.getImageData(0, 0, W, H).data;
      let editablePixels = 0;
      for (let i = 0; i < fin.length; i += 4) if (fin[i] > 127) editablePixels++;
      return { canvas: c, editablePixels };
    }
    function renderAnnotated() {
      const W = S.W, H = S.H; const c = GP3.img.canvasOf(W, H), x = c.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, H); // JPEG has no alpha: flatten transparent sources on white
      x.drawImage(imgEl, 0, 0, W, H);
      const u = Math.max(W, H) / 1000; const lw = Math.max(2, 3.2 * u), R = Math.max(10, 13 * u), fs = Math.max(12, 17 * u);
      x.lineCap = 'round'; x.lineJoin = 'round';
      const halo = (draw) => { x.save(); x.strokeStyle = 'rgba(0,0,0,.45)'; x.lineWidth = lw + 2.5 * u; draw(); x.restore(); };
      for (const m of S.marks) {
        x.strokeStyle = x.fillStyle = m.color; x.lineWidth = lw;
        if (m.type === 'box') {
          halo(() => x.strokeRect(m.x, m.y, m.w, m.h));
          x.save(); x.globalAlpha = 0.1; x.fillRect(m.x, m.y, m.w, m.h); x.restore(); x.strokeRect(m.x, m.y, m.w, m.h);
        } else if (m.type === 'arrow') {
          const ang = Math.atan2(m.y2 - m.y, m.x2 - m.x), L = Math.max(16, 26 * u), Wd = L * 0.45;
          const bx = m.x2 - Math.cos(ang) * L, by = m.y2 - Math.sin(ang) * L;
          const head = () => { x.beginPath(); x.moveTo(m.x2, m.y2); x.lineTo(bx + Math.sin(ang) * Wd, by - Math.cos(ang) * Wd); x.lineTo(bx - Math.sin(ang) * Wd, by + Math.cos(ang) * Wd); x.closePath(); };
          const line = () => { x.beginPath(); x.moveTo(m.x, m.y); x.lineTo(m.x2 - Math.cos(ang) * L * 0.6, m.y2 - Math.sin(ang) * L * 0.6); };
          halo(() => { line(); x.stroke(); head(); x.stroke(); });
          line(); x.stroke(); head(); x.fill();
        } else if (m.type === 'pen') {
          halo(() => { tracePath(x, m.points); x.stroke(); }); tracePath(x, m.points); x.stroke();
        } else if (m.type === 'text') {
          x.font = `600 ${fs * 1.25}px Inter, Arial, sans-serif`; x.textBaseline = 'middle';
          x.lineWidth = Math.max(2, 3 * u); x.strokeStyle = inkOn(m.color) === '#ffffff' ? '#fff' : 'rgba(0,0,0,.85)';
          x.strokeText(m.label, m.x + R * 1.3, m.y); x.fillStyle = m.color; x.fillText(m.label, m.x + R * 1.3, m.y);
        }
      }
      // numbered badges + short labels
      for (const m of S.marks) {
        let [ax, ay] = anchorOf(m);
        if (m.type === 'point') { // pin: dot above the point with a stem
          x.strokeStyle = '#fff'; x.lineWidth = Math.max(2, 2.4 * u); x.beginPath(); x.moveTo(ax, ay); x.lineTo(ax, ay - R * 0.9); x.stroke();
          ay -= R * 1.8;
        }
        x.beginPath(); x.arc(ax, ay, R, 0, Math.PI * 2); x.fillStyle = m.color; x.fill();
        x.lineWidth = Math.max(1.5, 2.2 * u); x.strokeStyle = '#fff'; x.stroke();
        x.fillStyle = inkOn(m.color); x.font = `700 ${fs}px Inter, Arial, sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillText(String(m.n), ax, ay + fs * 0.04); x.textAlign = 'left';
        if (m.label && m.type !== 'text') {
          const t = m.label.length > 48 ? m.label.slice(0, 47) + '…' : m.label;
          x.font = `500 ${fs}px Inter, Arial, sans-serif`; const tw = x.measureText(t).width; const ph = fs * 1.6, px = ax + R + 4 * u;
          x.fillStyle = 'rgba(20,20,20,.82)'; x.beginPath(); (x.roundRect ? x.roundRect(px, ay - ph / 2, tw + fs, ph, ph / 2) : x.rect(px, ay - ph / 2, tw + fs, ph)); x.fill();
          x.fillStyle = '#fff'; x.fillText(t, px + fs / 2, ay + fs * 0.04);
        }
      }
      return c;
    }
    function round(m) {
      const o = { n: m.n, type: m.type, label: m.label || '', color: m.color, x: Math.round(m.x), y: Math.round(m.y), w: Math.round(m.w || 0), h: Math.round(m.h || 0) };
      if (m.type === 'arrow') { o.x2 = Math.round(m.x2); o.y2 = Math.round(m.y2); }
      if (m.type === 'pen') o.points = m.points.map((p) => [Math.round(p[0]), Math.round(p[1])]);
      return o;
    }
    function buildPayload() {
      maskStats();
      const bx = boxes(); const avail = strictAvailable(); const strict = S.strict && avail;
      const hasMask = strict && (S.hasBrush || bx.length > 0);
      const marks = S.marks.map(round);
      const maskRes = hasMask ? exportMask(true) : null;
      if (strict && (!maskRes || maskRes.editablePixels < 1)) {
        throw new Error('Paint a mask or draw a box with at least one editable pixel for Strict Mask mode.');
      }
      return {
        prompt: ta.value.trim(), strict, hasMask,
        baseDataURL: S.bakedSrc,
        maskDataURL: maskRes ? maskRes.canvas.toDataURL('image/png') : null,
        annotatedDataURL: !strict && S.marks.length > 0 ? renderAnnotated().toDataURL('image/jpeg', 0.9) : null,
        marks,
        instruction: buildInstruction({ W: S.W, H: S.H, marks, maskPct: S.maskPct, maskCenter: S.maskCenter, hasBrush: S.hasBrush, strict, boxesAsMask: strict ? marks.filter((m) => m.type === 'box') : [] }),
        imageSize: effectiveSize(),
        width: S.W, height: S.H, maskCoverage: Math.round(S.maskPct * 10) / 10,
      };
    }

    // ---------- generate ----------
    async function generate() {
      if (!canGenerate()) { if (!ta.value.trim()) { ta.focus(); bar.classList.remove('nudge'); void bar.offsetWidth; bar.classList.add('nudge'); } return; }
      closeNote(true); hideErr(); S.sel = null;
      let payload;
      try { payload = buildPayload(); } catch (e) { showErr(`Couldn't prepare the edit: ${e.message || e}`); return; }
      S.generating = true; S.t0 = performance.now();
      // shimmer confined to the mask when strict, else whole image
      if (payload.strict && payload.maskDataURL) { shimmer.style.webkitMaskImage = shimmer.style.maskImage = `url(${payload.maskDataURL})`; shimmer.classList.add('masked'); }
      else { shimmer.style.webkitMaskImage = shimmer.style.maskImage = ''; shimmer.classList.remove('masked'); }
      status.innerHTML = `<div class="txt">${icon('progress_activity', 'sm spin')}<span>${payload.strict ? 'Editing masked area · native hard mask' : 'Generating edit'}</span><span class="t-var secs">0s</span></div>` +
        (payload.strict ? `<div class="separator"></div><div class="txt t-var">${icon('lock', 'xs')}Unmasked pixels stay locked</div>` : `<div class="separator"></div><div class="txt t-var">${S.marks.length ? `${S.marks.length} mark${S.marks.length > 1 ? 's' : ''} · ` : ''}Nano Banana 3</div>`);
      status.hidden = false; sub.hidden = true; cursorEl.style.display = 'none';
      genBtn.innerHTML = `${icon('progress_activity', 'sm spin')}<span class="lbl">Generating</span>`;
      timerId = setInterval(() => { const s = status.querySelector('.secs'); if (s) s.textContent = `${Math.round((performance.now() - S.t0) / 1000)}s`; }, 500);
      refresh();
      let ok = false, err = null;
      try { await onSubmit(payload); ok = true; } catch (e) { err = e; }
      if (S.closed) return;
      clearInterval(timerId);
      if (ok) { root.classList.add('done'); setTimeout(() => close('submitted'), 180); return; }
      S.generating = false; status.hidden = true; sub.hidden = false;
      genBtn.innerHTML = `<span class="lbl">Generate</span><span class="kbd">${MOD} ↵</span>`;
      const msg = (err && (err.message || String(err))) || 'Something went wrong.';
      showErr(msg); refresh(); updateCursor();
    }

    // ---------- pointer input ----------
    function startPan(e) { action = { k: 'pan', sx: e.clientX, sy: e.clientY, tx: S.tx, ty: S.ty }; stage.classList.add('panning'); }
    stage.addEventListener('pointerdown', (e) => {
      if (!S.ready || e.target.closest('[data-ui]')) return;
      if (isTyping(document.activeElement) && document.activeElement !== noteIn) document.activeElement.blur();
      if (!note.hidden) { closeNote(true); if (S.tool === 'text' || S.tool === 'select') { return; } }
      if (keysEl.hidden === false) keysEl.hidden = true;
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      try { stage.setPointerCapture(e.pointerId); } catch (_) { /* synthetic events */ }
      if (pointers.size === 2 && e.pointerType === 'touch') { // pinch
        if (action && action.k === 'brush') brushCancel();
        action = null; const [a, b] = [...pointers.values()];
        action = { k: 'pinch', d: dist(a, b), z: S.z, cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, tx: S.tx, ty: S.ty }; return;
      }
      if (S.generating) { if (e.button === 0 || e.button === 1) startPan(e); return; }
      e.preventDefault();
      if (e.button === 1 || S.space || (e.button === 0 && e.altKey && S.tool !== 'brush')) { startPan(e); return; }
      if (e.button !== 0) return;
      hideErr();
      const p = toImg(e.clientX, e.clientY); const r = stageRect(); const sp = [e.clientX - r.left, e.clientY - r.top];
      const t = S.tool;
      if (t === 'select') {
        const m = hitMark(sp[0], sp[1]);
        if (m) { S.sel = m.id; action = { k: 'move', id: m.id, last: p, before: cloneMarks(), moved: false }; stage.classList.add('moving'); refresh(); }
        else { S.sel = null; refresh(); startPan(e); }
        return;
      }
      S.sel = null;
      if (t === 'brush' || t === 'erase') { brushBegin(p); return; }
      if (t === 'point') { action = { k: 'point', p, sp }; return; }
      if (t === 'text') { openText(p); return; }
      if (t === 'box') { action = { k: 'box', p0: p, sp0: sp, preview: { id: -1, type: 'box', x: p[0], y: p[1], w: 0, h: 0, color: S.color } }; return; }
      if (t === 'arrow') { action = { k: 'arrow', p0: p, sp0: sp, preview: { id: -1, type: 'arrow', x: p[0], y: p[1], x2: p[0], y2: p[1], color: S.color } }; return; }
      if (t === 'pen') { action = { k: 'pen', preview: { id: -1, type: 'pen', points: [p], color: S.color } }; scheduleOverlay(); }
    });
    stage.addEventListener('pointermove', (e) => {
      const r = stageRect();
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, [e.clientX, e.clientY]);
      const inUi = !!e.target.closest('[data-ui]');
      lastPtr = inUi && !action ? null : [e.clientX - r.left, e.clientY - r.top];
      updateCursor();
      if (!action) {
        if (S.tool === 'select' && !inUi && S.ready) { const m = hitMark(lastPtr[0], lastPtr[1]); setHover(m ? m.id : null); stage.classList.toggle('over-mark', !!m); }
        return;
      }
      const a = action;
      if (a.k === 'pinch') {
        if (pointers.size < 2) return; const [p1, p2] = [...pointers.values()];
        const nz = clamp(a.z * dist(p1, p2) / a.d, 0.05, 32); const cx = (p1[0] + p2[0]) / 2 - r.left, cy = (p1[1] + p2[1]) / 2 - r.top;
        const k = nz / a.z; setView(nz, cx - (a.cx - r.left - a.tx) * k, cy - (a.cy - r.top - a.ty) * k, false); return;
      }
      if (a.k === 'pan') { setView(S.z, a.tx + e.clientX - a.sx, a.ty + e.clientY - a.sy, false); return; }
      const evs = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
      if (a.k === 'brush') { for (const ev of evs) brushMove(toImg(ev.clientX, ev.clientY)); scheduleOverlay(); return; }
      const p = toImg(e.clientX, e.clientY);
      if (a.k === 'move') {
        const m = S.marks.find((x) => x.id === a.id); if (!m) return;
        moveMark(m, p[0] - a.last[0], p[1] - a.last[1]); a.last = p; a.moved = true; scheduleOverlay(); return;
      }
      if (a.k === 'box') {
        let x0 = a.p0[0], y0 = a.p0[1], x1 = clamp(p[0], 0, S.W), y1 = clamp(p[1], 0, S.H);
        if (e.shiftKey) { const s = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)); x1 = x0 + Math.sign(x1 - x0 || 1) * s; y1 = y0 + Math.sign(y1 - y0 || 1) * s; }
        Object.assign(a.preview, { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) }); scheduleOverlay(); return;
      }
      if (a.k === 'arrow') { a.preview.x2 = p[0]; a.preview.y2 = p[1]; scheduleOverlay(); return; }
      if (a.k === 'pen') {
        const pts = a.preview.points;
        for (const ev of evs) { const q2 = toImg(ev.clientX, ev.clientY); if (dist(q2, pts[pts.length - 1]) * S.z >= 1.5) pts.push(q2); }
        scheduleOverlay();
      }
    });
    function endPointer(e) {
      pointers.delete(e.pointerId);
      const a = action; if (!a) return;
      if (a.k === 'pinch') { if (pointers.size < 2) action = null; return; }
      action = null; stage.classList.remove('panning', 'moving');
      const r = stageRect(); const sp = [e.clientX - r.left, e.clientY - r.top];
      if (a.k === 'brush') { action = a; brushEnd(); return; }
      if (a.k === 'move') { if (a.moved) { S.hist.push({ k: 'marks', before: a.before, after: cloneMarks() }); S.fut = []; } refresh(); return; }
      if (e.type === 'pointercancel') { scheduleOverlay(); return; }
      if (a.k === 'point') { if (dist(sp, a.sp) < 6) { const m = addMark({ type: 'point', x: clamp(a.p[0], 0, S.W), y: clamp(a.p[1], 0, S.H), w: 0, h: 0 }); S.justAdded = m.id; openNote(m); } return; }
      if (a.k === 'box') { const b = a.preview; if (b.w * S.z >= 6 && b.h * S.z >= 6) { const m = addMark({ type: 'box', x: b.x, y: b.y, w: b.w, h: b.h }); S.justAdded = m.id; openNote(m); } else scheduleOverlay(); return; }
      if (a.k === 'arrow') { const b = a.preview; if (Math.hypot(b.x2 - b.x, b.y2 - b.y) * S.z >= 14) { const m = addMark({ type: 'arrow', x: b.x, y: b.y, x2: b.x2, y2: b.y2, w: b.x2 - b.x, h: b.y2 - b.y }); S.justAdded = m.id; openNote(m); } else scheduleOverlay(); return; }
      if (a.k === 'pen') {
        const pts = a.preview.points; if (pts.length < 2) { scheduleOverlay(); return; }
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; pts.forEach(([x, y]) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); });
        const m = addMark({ type: 'pen', points: pts.map((p) => [+p[0].toFixed(1), +p[1].toFixed(1)]), x: x0, y: y0, w: x1 - x0, h: y1 - y0 }); S.justAdded = m.id; openNote(m);
      }
    }
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('pointerleave', () => { if (!action) { lastPtr = null; updateCursor(); } });
    stage.addEventListener('wheel', (e) => {
      if (!S.ready || e.target.closest('.gpe-dock, .gpe-sub')) return;
      e.preventDefault();
      const r = stageRect(); const sx = e.clientX - r.left, sy = e.clientY - r.top;
      const trackpadPan = !e.ctrlKey && !e.metaKey && (Math.abs(e.deltaX) > 0.5 || (e.deltaMode === 0 && Math.abs(e.deltaY) < 40 && !Number.isInteger(e.deltaY)));
      if (trackpadPan) { setView(S.z, S.tx - e.deltaX, S.ty - e.deltaY, false); return; }
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(S.z * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)), sx, sy, false);
    }, { passive: false });
    stage.addEventListener('dblclick', (e) => { if (S.tool === 'select' && !e.target.closest('[data-ui]')) { const r = stageRect(); zoomAt(Math.abs(S.z - 1) < 0.01 ? S.fitZ : 1, e.clientX - r.left, e.clientY - r.top, true); } });

    // ---------- clicks ----------
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act], [data-tool]'); if (!b || b.disabled) return;
      if (b.dataset.tool) { setTool(b.dataset.tool); return; }
      switch (b.dataset.act) {
        case 'back': case 'close': requestClose(); break;
        case 'undo': undo(); break;
        case 'redo': redo(); break;
        case 'zoomin': zoomCenter(S.z * 1.25); break;
        case 'zoomout': zoomCenter(S.z / 1.25); break;
        case 'zoomtoggle': if (Math.abs(S.z - 1) < 0.01) fit(); else zoomCenter(1); break;
        case 'fit': fit(); break;
        case 'keys': toggleKeys(b); break;
        case 'invert': invertMask(); break;
        case 'clearmask': clearMask(); break;
        case 'clearmarks': if (S.marks.length) { commitMarks(() => { S.marks = []; }); S.sel = null; closeNote(false); refresh(); toast('Marks cleared'); } break;
        case 'rmmark': removeMark(+b.closest('.gpe-chip').dataset.mid); break;
        case 'gen': generate(); break;
        case 'retry': generate(); break;
        case 'dismiss': hideErr(); break;
        case 'keep': confirmEl.hidden = true; break;
        case 'discard': close('cancel'); break;
      }
    });
    function toggleKeys(btn) {
      keysEl.hidden = !keysEl.hidden; if (keysEl.hidden) return;
      const r = btn.getBoundingClientRect(); keysEl.style.top = r.bottom + 6 + 'px'; keysEl.style.right = Math.max(8, innerWidth - r.right) + 'px';
    }
    root.addEventListener('pointerdown', (e) => { if (!keysEl.hidden && !e.target.closest('.gpe-keys, [data-act="keys"]')) keysEl.hidden = true; }, true);

    // ---------- keyboard ----------
    function isTyping(el) { return el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['range', 'color', 'checkbox'].includes(el.type)) || el.isContentEditable); }
    function onKey(e) {
      if (S.closed) return;
      const mod = e.ctrlKey || e.metaKey; const k = e.key; const typing = isTyping(document.activeElement);
      if (mod && k === 'Enter') { e.preventDefault(); if (!confirmEl.hidden) return; if (document.activeElement && document.activeElement.classList.contains('lbl')) document.activeElement.blur(); generate(); return; }
      if (k === 'Escape') {
        e.preventDefault();
        if (!confirmEl.hidden) { confirmEl.hidden = true; return; }
        if (!keysEl.hidden) { keysEl.hidden = true; return; }
        if (action && action.k === 'brush') { brushCancel(); return; }
        if (action) { action = null; scheduleOverlay(); return; }
        if (!note.hidden) { if (S.textAt) { S.textAt = null; note.hidden = true; } else closeNote(false); return; }
        if (typing) {
          const a = document.activeElement;
          if (a.classList.contains('lbl')) { const m = S.marks.find((x) => x.id === +a.closest('.gpe-chip').dataset.mid); a.value = m ? m.label : ''; }
          a.blur(); return;
        }
        if (S.sel != null) { S.sel = null; refresh(); return; }
        requestClose(); return;
      }
      if (!confirmEl.hidden) return;
      // Ctrl+Z in an empty prompt box undoes the last drawing action instead of doing nothing.
      if (typing && !(mod && /^[zZyY]$/.test(k) && document.activeElement === ta && !ta.value)) return;
      if (mod && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (mod && (k === 'y' || k === 'Y')) { e.preventDefault(); redo(); return; }
      if (mod && k === '0') { e.preventDefault(); fit(); return; }
      if (mod) return;
      if (k === ' ') { e.preventDefault(); if (!S.space) { S.space = true; stage.classList.add('panning-ready'); updateCursor(); } return; }
      const map = { v: 'select', b: 'brush', e: 'erase', r: 'box', p: 'point', a: 'arrow', d: 'pen', t: 'text', m: 'box' };
      const lk = k.toLowerCase();
      if (map[lk]) { e.preventDefault(); setTool(map[lk]); return; }
      if (k === '[' || k === ']') {
        e.preventDefault(); const f = k === ']' ? 1.15 : 1 / 1.15;
        const maxSize = clamp(Math.round(Math.max(S.W, S.H) / 3), 60, 1200);
        S.size = clamp(Math.round(S.size * f + (k === ']' ? 1 : -1)), 2, maxSize);
        const rng = sub.querySelector('[data-k="size"]'); if (rng) { rng.value = S.size; paintRange(rng); sub.querySelector('[data-v="size"]').textContent = S.size; }
        updateCursor(!lastPtr); return;
      }
      if (lk === 'i') { e.preventDefault(); invertMask(); return; }
      if (k === '0') { fit(); return; }
      if (k === '1') { zoomCenter(1); return; }
      if (k === '+' || k === '=') { zoomCenter(S.z * 1.25); return; }
      if (k === '-' || k === '_') { zoomCenter(S.z / 1.25); return; }
      if (k === '?') { toggleKeys(q('[data-act="keys"]')); return; }
      if ((k === 'Delete' || k === 'Backspace') && S.sel != null) { e.preventDefault(); removeMark(S.sel); return; }
      if (k.startsWith('Arrow') && S.sel != null) {
        e.preventDefault(); const m = S.marks.find((x) => x.id === S.sel); if (!m) return; const st = (e.shiftKey ? 10 : 1) / S.z;
        commitMarks(() => moveMark(m, k === 'ArrowLeft' ? -st : k === 'ArrowRight' ? st : 0, k === 'ArrowUp' ? -st : k === 'ArrowDown' ? st : 0)); refresh();
      }
    }
    function onKeyUp(e) { if (e.key === ' ') { S.space = false; stage.classList.remove('panning-ready'); updateCursor(); } }
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyUp, true);
    const onResize = () => { if (S.ready) { if (Math.abs(S.z - S.fitZ) < 1e-3) fit(false); else scheduleOverlay(); } };
    window.addEventListener('resize', onResize);
    // keep the image framed when the prompt dock grows/shrinks (chips wrap, errors), if the user hasn't zoomed
    const dockRO = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (S.ready && !action && Math.abs(S.z - S.fitZ) < 1e-3) fit(true); }) : null;
    if (dockRO) dockRO.observe(q('.gpe-dock'));
    const onBlur = () => { S.space = false; stage.classList.remove('panning-ready'); };
    window.addEventListener('blur', onBlur);

    // ---------- close ----------
    function isDirty() { return S.hasBrush || S.marks.length > 0 || ta.value.trim().length > 0; }
    function requestClose() {
      if (S.generating || !isDirty()) { close('cancel'); return; }
      const parts = []; if (S.hasBrush) parts.push('your mask'); if (S.marks.length) parts.push(`${S.marks.length} mark${S.marks.length > 1 ? 's' : ''}`); if (ta.value.trim()) parts.push('your prompt');
      confirmEl.querySelector('.body').textContent = `You'll lose ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`;
      confirmEl.hidden = false; confirmEl.querySelector('[data-act="discard"]').focus();
    }
    function close(reason = 'cancel') {
      if (S.closed) return; S.closed = true;
      clearInterval(timerId); cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey, true); window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('resize', onResize); window.removeEventListener('blur', onBlur); if (dockRO) dockRO.disconnect();
      untip();
      root.classList.add('leaving');
      setTimeout(() => { root.remove(); document.body.style.overflow = prevOverflow; if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (_) { /* ignore */ } }, 160);
      try { onClose(reason); } catch (e) { console.error(e); }
    }

    // initial UI
    renderSub(); refresh(); autosize();
    setTimeout(() => { if (!S.closed) ta.focus({ preventScroll: true }); }, 50);

    const handle = { close: () => close('api') };
    // Test hooks for dev harness (not part of the public contract).
    handle._test = {
      S, stage, root, toScr: (x, y) => { const r = stageRect(); const [a, b] = toScr(x, y); return [a + r.left, b + r.top]; },
      setTool, setPrompt: (t) => { ta.value = t; autosize(); refresh(); }, generate, fit, zoomAt, buildPayload, setStrict: (v) => { S.strict = !!v; refresh(); },
      setBrush: (size, hard) => { S.size = size; if (hard != null) S.hard = hard; renderSub(); },
      setLabel: (n, label) => { const m = S.marks[n - 1]; if (m) commitMarks(() => { m.label = label; }); refresh(); }, closeNote, hover: setHover,
    };
    GP3.editor._last = handle;
    return handle;
  }

  GP3.editor = { open, buildInstruction, _last: null };
})();
