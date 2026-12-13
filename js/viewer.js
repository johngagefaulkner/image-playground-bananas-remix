/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — full-screen viewer + inline compare slider (owned by editor builder).
 * Classic script. Exposes:
 *   GP3.viewer.open({src, name, meta, alpha, compareWith, compareLabels, actions}) -> {close()}
 *   GP3.viewer.compareSlider(container, beforeSrc, afterSrc, {labels, loupe, actions, dims}) -> element
 */
(function () {
  'use strict';
  const GP3 = (window.GP3 = window.GP3 || {});
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const icon = (n, cls = '') => `<span class="icon ${cls}">${n}</span>`;
  const BG_KEY = 'gp3.viewer.bg';

  // floating tooltips (shared helper; same impl in editor.js)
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

  const RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  function mimeOf(src) { const m = /^data:([^;,]+)/.exec(src || ''); if (m) return m[1]; const e = (/\.(\w+)(?:[?#]|$)/.exec(src || '') || [])[1]; return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' })[(e || '').toLowerCase()] || 'image/png'; }
  function fmtLabel(mime) { return ({ 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/gif': 'GIF' })[mime] || 'Image'; }
  function baseName(name) { return String(name || 'image').replace(/\.[a-z0-9]{2,5}$/i, ''); }

  // =====================================================================
  // Full-screen viewer
  // =====================================================================
  function open(opts) {
    opts = opts || {};
    const src = opts.src; const name = opts.name || 'image';
    const hasCmp = !!opts.compareWith;
    const labels = opts.compareLabels || ['Before', 'After'];
    const actions = Array.isArray(opts.actions) ? opts.actions : [];
    const mime = mimeOf(src);

    const root = document.createElement('div');
    root.className = 'gpv'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', name);
    root.innerHTML = `
      <header class="gpv-top">
        <div class="gpv-title"><span class="nm">${esc(name)}</span><span class="meta">${esc(opts.meta || '')}</span></div>
        <div class="r">
          ${hasCmp ? `<div class="seg gpv-mode" role="tablist"><button data-mode="single" class="on">${icon('image')}${esc(labels[1])}</button><button data-mode="split" data-tip="Compare side by side" data-key="C">${icon('compare')}Compare</button></div><div class="gpe-vdiv"></div>` : ''}
          ${actions.map((a, i) => `<button class="${a.label ? 'btn borderless' : 'btn-icon'}" data-action="${i}" ${a.label ? '' : `aria-label="${esc(a.tip || a.icon)}"`} ${a.tip ? `data-tip="${esc(a.tip)}"` : ''}>${a.icon ? icon(a.icon) : ''}${a.label ? esc(a.label) : ''}</button>`).join('')}
          <div class="gpv-split"><button class="btn" data-act="dl">${icon('download')}Download ${fmtLabel(mime)}</button><button class="btn" data-act="dlmenu" aria-label="More download options" data-tip="More options">${icon('expand_more')}</button></div>
          <button class="btn-icon" data-act="close" aria-label="Close" data-tip="Close" data-key="Esc">${icon('close')}</button>
        </div>
      </header>
      <div class="gpv-stage fits">
        <div class="gpv-layer a"><div class="gpv-world shadow"><div class="bg"></div><img class="ia" alt="${esc(name)}" draggable="false"></div></div>
        <div class="gpv-layer b" hidden><div class="gpv-world"><div class="bg"></div><img class="ib" alt="" draggable="false"></div></div>
        <div class="gpv-splitline" hidden><div class="line"></div><div class="knob" role="slider" tabindex="0" aria-label="Compare split" aria-valuemin="0" aria-valuemax="100">${icon('unfold_more')}</div></div>
        <span class="chip-overlay gpv-cmp-lbl l" hidden>${esc(labels[0])}</span><span class="chip-overlay gpv-cmp-lbl r" hidden>${esc(labels[1])}</span>
        <div class="gpv-loading">${icon('progress_activity', 'spin')}</div>
        <div class="draw-controls gpv-tools">
          <div class="group gpv-bg" hidden>
            <span class="lbl">Preview on</span>
            <button class="bgsw" data-bg="checker" aria-label="Checkerboard" data-tip="Checkerboard" data-tip-side="top"><span class="chip checker"></span></button>
            <button class="bgsw" data-bg="light" aria-label="Light" data-tip="Light" data-tip-side="top"><span class="chip light"></span></button>
            <button class="bgsw" data-bg="dark" aria-label="Dark" data-tip="Dark" data-tip-side="top"><span class="chip dark"></span></button>
            <label class="bgsw" data-bg="custom" data-tip="Custom color" data-tip-side="top"><span class="chip"></span><span class="hex"></span><input type="color" aria-label="Custom background color"></label>
          </div>
          <div class="separator gpv-bg" hidden></div>
          ${hasCmp ? `<div class="group"><button class="gpv-hold" data-tip="Hold to see ${esc(labels[0].toLowerCase())}" data-key="Space" data-tip-side="top">${icon('compare')}Hold to compare</button></div><div class="separator"></div>` : ''}
          <div class="group">
            <button data-act="zoomout" aria-label="Zoom out" data-tip="Zoom out" data-key="−" data-tip-side="top">${icon('zoom_out')}</button>
            <button class="pct" data-act="zoomtoggle" data-tip="Toggle fit / 100%" data-key="0 · 1" data-tip-side="top">Fit</button>
            <button data-act="zoomin" aria-label="Zoom in" data-tip="Zoom in" data-key="+" data-tip-side="top">${icon('zoom_in')}</button>
          </div>
        </div>
        <div class="gpv-note" hidden>${icon('visibility')}Preview only — download keeps transparency</div>
      </div>
      <div class="menu gpv-dl-menu" hidden></div>`;
    document.body.appendChild(root);
    const prevOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const prevFocus = document.activeElement;
    const q = (s) => root.querySelector(s);
    const stage = q('.gpv-stage'), layA = q('.gpv-layer.a'), layB = q('.gpv-layer.b');
    const worlds = [layA.firstElementChild, layB.firstElementChild];
    const ia = q('.ia'), ib = q('.ib'), splitEl = q('.gpv-splitline'), knob = splitEl.querySelector('.knob'), menu = q('.gpv-dl-menu');
    const untip = GP3.uiTips(root);

    const S = { W: 0, H: 0, z: 1, tx: 0, ty: 0, fitZ: 1, atFit: true, alpha: !!opts.alpha, bg: 'checker', custom: '#2f6f62', mode: 'single', split: 0.5, hold: false, closed: false };
    try { const saved = JSON.parse(localStorage.getItem(BG_KEY) || 'null'); if (saved) { S.bg = saved.bg || S.bg; S.custom = saved.custom || S.custom; } } catch (_) { /* ignore */ }

    // ---------- load ----------
    Promise.all([GP3.img.loadImage(src), hasCmp ? GP3.img.loadImage(opts.compareWith).catch(() => null) : null]).then(async ([im, before]) => {
      if (S.closed) return;
      S.W = im.naturalWidth; S.H = im.naturalHeight;
      ia.src = src; worlds.forEach((w) => { w.style.width = S.W + 'px'; w.style.height = S.H + 'px'; });
      if (before) ib.src = opts.compareWith;
      if (!opts.meta) q('.gpv-title .meta').textContent = `${S.W} × ${S.H} · ${fmtLabel(mime)}`;
      if (opts.alpha === undefined) { try { S.alpha = await GP3.img.hasAlpha(im); } catch (_) { S.alpha = false; } }
      root.querySelectorAll('.gpv-bg').forEach((e) => { e.hidden = !S.alpha; });
      q('.gpv-note').hidden = !S.alpha;
      q('.gpv-loading').remove();
      applyBg(); fit(false);
    }).catch(() => { const l = q('.gpv-loading'); if (l) l.innerHTML = `${icon('broken_image')}<span>Couldn't load this image</span>`; });

    // ---------- background ----------
    function applyBg() {
      const bgs = root.querySelectorAll('.gpv-world .bg');
      bgs.forEach((b) => { b.className = 'bg'; b.style.background = ''; });
      if (S.alpha) {
        bgs.forEach((b) => {
          if (S.bg === 'checker') b.classList.add('checker');
          else b.style.background = S.bg === 'light' ? '#ffffff' : S.bg === 'dark' ? '#161616' : S.custom;
        });
      }
      root.querySelectorAll('.bgsw').forEach((b) => b.classList.toggle('active', b.dataset.bg === S.bg));
      const lab = q('label.bgsw'); lab.querySelector('.chip').style.background = S.custom; lab.querySelector('.hex').textContent = S.custom.toUpperCase(); lab.querySelector('input').value = S.custom;
      try { localStorage.setItem(BG_KEY, JSON.stringify({ bg: S.bg, custom: S.custom })); } catch (_) { /* ignore */ }
    }
    q('label.bgsw input').addEventListener('input', (e) => { S.custom = e.target.value; S.bg = 'custom'; applyBg(); });

    // ---------- view ----------
    const rect = () => stage.getBoundingClientRect();
    function fit(anim = true) {
      if (!S.W) return; const r = rect(); const narrow = r.width <= 640; const padX = narrow ? 8 : 48, padTop = narrow ? 12 : 32, padBottom = narrow ? 84 : 112;
      const z = Math.min((r.width - padX * 2) / S.W, (r.height - padTop - padBottom) / S.H, 1);
      S.fitZ = z; setView(z, (r.width - S.W * z) / 2, padTop + (r.height - padTop - padBottom - S.H * z) / 2, anim); S.atFit = true; stage.classList.add('fits');
    }
    function zoomAt(nz, sx, sy, anim) {
      nz = clamp(nz, Math.min(S.fitZ, 0.05), 32); const k = nz / S.z;
      setView(nz, sx - (sx - S.tx) * k, sy - (sy - S.ty) * k, anim); S.atFit = false; stage.classList.remove('fits');
    }
    function zoomCenter(nz) { const r = rect(); zoomAt(nz, r.width / 2, (r.height - 80) / 2, true); }
    function setView(z, tx, ty, anim) {
      const r = rect(); const W = S.W * z, H = S.H * z;
      // center small images, clamp large ones to edges
      tx = W <= r.width ? (r.width - W) / 2 : clamp(tx, r.width - W - 40, 40);
      ty = H <= r.height - 80 ? clamp(ty, 0, r.height - H) : clamp(ty, r.height - H - 120, 40);
      S.z = z; S.tx = tx; S.ty = ty;
      worlds.forEach((w) => { w.classList.toggle('anim', !!anim); w.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`; w.classList.toggle('px', z * (window.devicePixelRatio || 1) >= 3); });
      q('.pct').textContent = S.atFit && Math.abs(z - S.fitZ) < 1e-3 ? 'Fit' : `${Math.round(z * 100)}%`;
      if (anim) { clearTimeout(setView.t); setView.t = setTimeout(paintSplit, 210); }
      paintSplit();
    }
    // ---------- compare ----------
    function setMode(m) {
      if (!hasCmp) return; S.mode = m;
      root.querySelectorAll('.gpv-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
      paintSplit();
    }
    function paintSplit() {
      if (!hasCmp) return;
      const r = rect(); const split = S.mode === 'split'; const showB = split || S.hold;
      layB.hidden = !showB; splitEl.hidden = !split || S.hold;
      root.querySelectorAll('.gpv-cmp-lbl').forEach((l) => { l.hidden = !split && !S.hold; });
      // split position is relative to the visible image box
      const x0 = Math.max(0, S.tx), x1 = Math.min(r.width, S.tx + S.W * S.z);
      const sx = x0 + (x1 - x0) * S.split;
      layB.style.clipPath = S.hold ? 'none' : `inset(0 ${Math.max(0, r.width - sx)}px 0 0)`;
      const y0 = Math.max(0, S.ty), y1 = Math.min(r.height, S.ty + S.H * S.z);
      splitEl.style.left = sx + 'px'; splitEl.style.top = y0 + 'px'; splitEl.style.height = Math.max(0, y1 - y0) + 'px';
      knob.setAttribute('aria-valuenow', Math.round(S.split * 100));
      q('.gpv-cmp-lbl.l').style.opacity = S.hold ? 1 : (S.split < 0.12 ? 0 : 1);
      q('.gpv-cmp-lbl.r').style.opacity = S.hold ? 0 : (S.split > 0.88 ? 0 : 1);
      q('.gpv-cmp-lbl.l').style.left = Math.max(14, x0 + 14) + 'px'; q('.gpv-cmp-lbl.r').style.right = Math.max(14, r.width - x1 + 14) + 'px';
      const yTop = Math.max(14, S.ty + 14); root.querySelectorAll('.gpv-cmp-lbl').forEach((l) => { l.style.top = yTop + 'px'; });
      const hb = q('.gpv-hold'); if (hb) hb.classList.toggle('active', S.hold);
    }
    function setHold(v) { if (!hasCmp || S.hold === v) return; S.hold = v; paintSplit(); }

    // ---------- pointer ----------
    let act = null;
    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.gpv-tools, .gpv-note')) return;
      if (!S.W) return;
      try { stage.setPointerCapture(e.pointerId); } catch (_) { /* synthetic */ }
      if (e.target.closest('.knob')) { act = { k: 'split' }; stage.classList.add('dragging'); e.preventDefault(); return; }
      act = { k: 'pan', sx: e.clientX, sy: e.clientY, tx: S.tx, ty: S.ty, moved: false };
    });
    stage.addEventListener('pointermove', (e) => {
      if (!act) return; const r = rect();
      if (act.k === 'split') { const x0 = Math.max(0, S.tx), x1 = Math.min(r.width, S.tx + S.W * S.z); S.split = clamp((e.clientX - r.left - x0) / Math.max(1, x1 - x0), 0, 1); paintSplit(); return; }
      const dx = e.clientX - act.sx, dy = e.clientY - act.sy;
      if (!act.moved && Math.hypot(dx, dy) < 3) return;
      act.moved = true; stage.classList.add('panning');
      setView(S.z, act.tx + dx, act.ty + dy, false);
    });
    const end = (e) => {
      if (!act) return; const a = act; act = null; stage.classList.remove('panning', 'dragging');
      if (a.k === 'pan' && !a.moved && e.type === 'pointerup' && S.atFit && S.fitZ < 1 && e.target.closest('.gpv-layer, .gpv-stage') === stage) {
        const r = rect(); zoomAt(1, e.clientX - r.left, e.clientY - r.top, true);
      }
    };
    stage.addEventListener('pointerup', end); stage.addEventListener('pointercancel', end);
    stage.addEventListener('dblclick', (e) => { if (e.target.closest('.gpv-tools')) return; const r = rect(); if (S.atFit) zoomAt(1, e.clientX - r.left, e.clientY - r.top, true); else fit(); });
    stage.addEventListener('wheel', (e) => {
      if (!S.W) return; e.preventDefault(); const r = rect();
      const trackpadPan = !e.ctrlKey && !e.metaKey && (Math.abs(e.deltaX) > 0.5 || (e.deltaMode === 0 && Math.abs(e.deltaY) < 40 && !Number.isInteger(e.deltaY)));
      if (trackpadPan && !S.atFit) { setView(S.z, S.tx - e.deltaX, S.ty - e.deltaY, false); return; }
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(S.z * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)), e.clientX - r.left, e.clientY - r.top, false);
    }, { passive: false });
    const hold = q('.gpv-hold');
    if (hold) {
      hold.addEventListener('pointerdown', (e) => { e.preventDefault(); setHold(true); try { hold.setPointerCapture(e.pointerId); } catch (_) { /* */ } });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => hold.addEventListener(t, () => setHold(false)));
    }

    // ---------- download menu ----------
    async function doDownload(kind) {
      const base = baseName(name);
      try {
        if (kind === 'orig') await GP3.img.download(src, `${base}.${GP3.img.extFor(mime)}`);
        else if (kind === 'jpeg') { const color = !S.alpha ? '#ffffff' : S.bg === 'dark' ? '#161616' : S.bg === 'custom' ? S.custom : '#ffffff'; await GP3.img.download(await GP3.img.flatten(src, color, 'image/jpeg'), `${base}.jpg`); }
        else if (kind === 'png') { const c = GP3.img.canvasOf(S.W, S.H); c.getContext('2d').drawImage(ia, 0, 0); await GP3.img.download(c.toDataURL('image/png'), `${base}.png`); }
        else if (kind === 'copy') {
          const c = GP3.img.canvasOf(S.W, S.H); c.getContext('2d').drawImage(ia, 0, 0);
          const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); flash('Copied to clipboard');
        } else if (kind === 'tab') {
          const b = await GP3.img.toBlob(src);
          const m = String((b && b.type) || mime || '').toLowerCase().split(';')[0].trim();
          if (!RASTER_MIMES.has(m)) {
            flash('Only raster images (PNG, JPEG, WebP, GIF) can be opened in a new tab');
            return;
          }
          window.open(URL.createObjectURL(b), '_blank', 'noopener,noreferrer');
        }
      } catch (err) { flash(kind === 'copy' ? "Couldn't copy — your browser blocked clipboard access" : `Download failed: ${err.message || err}`); }
    }
    function openMenu(btn) {
      const flatOn = S.alpha ? (S.bg === 'dark' ? 'dark' : S.bg === 'custom' ? S.custom.toUpperCase() : 'white') : '';
      menu.innerHTML = `
        <div class="mi" data-dl="orig">${icon('download')}<div><div>${fmtLabel(mime)} · original</div><div class="desc">${S.W} × ${S.H}${S.alpha ? ' · keeps transparency' : ''}</div></div></div>
        ${mime !== 'image/png' ? `<div class="mi" data-dl="png">${icon('image')}<div><div>PNG</div><div class="desc">Lossless copy</div></div></div>` : ''}
        ${mime !== 'image/jpeg' ? `<div class="mi" data-dl="jpeg">${icon('photo')}<div><div>JPEG</div><div class="desc">${S.alpha ? `Flattened on ${esc(flatOn)}` : 'Smaller file'}</div></div></div>` : ''}
        <div class="sep"></div>
        <div class="mi" data-dl="copy">${icon('content_copy')}Copy image</div>
        <div class="mi" data-dl="tab">${icon('open_in_new')}Open in new tab</div>`;
      menu.hidden = false; const r = btn.closest('.gpv-split').getBoundingClientRect();
      menu.style.top = r.bottom + 6 + 'px'; menu.style.right = Math.max(8, innerWidth - r.right) + 'px';
    }
    let flashEl = null;
    function flash(msg) { if (!flashEl) { flashEl = document.createElement('div'); flashEl.className = 'gpe-toast'; flashEl.style.position = 'fixed'; flashEl.style.top = '70px'; root.appendChild(flashEl); } flashEl.textContent = msg; flashEl.classList.add('show'); clearTimeout(flash.t); flash.t = setTimeout(() => flashEl.classList.remove('show'), 1800); }

    root.addEventListener('click', (e) => {
      const mi = e.target.closest('[data-dl]'); if (mi) { menu.hidden = true; doDownload(mi.dataset.dl); return; }
      const b = e.target.closest('button, label'); if (!b) return;
      if (b.dataset.bg && b.tagName === 'BUTTON') { S.bg = b.dataset.bg; applyBg(); return; }
      if (b.dataset.mode) { setMode(b.dataset.mode); return; }
      if (b.dataset.action) { const a = actions[+b.dataset.action]; if (a && a.onClick) a.onClick(handle); return; }
      switch (b.dataset.act) {
        case 'close': close(); break;
        case 'dl': doDownload('orig'); break;
        case 'dlmenu': if (menu.hidden) openMenu(b); else menu.hidden = true; break;
        case 'zoomin': zoomCenter(S.z * 1.25); break;
        case 'zoomout': zoomCenter(S.z / 1.25); break;
        case 'zoomtoggle': if (S.atFit) zoomCenter(1); else fit(); break;
      }
    });
    root.addEventListener('pointerdown', (e) => { if (!menu.hidden && !e.target.closest('.gpv-dl-menu, [data-act="dlmenu"]')) menu.hidden = true; }, true);

    // ---------- keyboard ----------
    function onKey(e) {
      if (S.closed) return; const t = document.activeElement; if (t && (t.tagName === 'INPUT' && t.type === 'text')) return;
      const k = e.key;
      if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!menu.hidden) { menu.hidden = true; return; } close(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === ' ') { e.preventDefault(); setHold(true); return; }
      if (k === '0') { fit(); return; }
      if (k === '1') { zoomCenter(1); return; }
      if (k === '+' || k === '=') { zoomCenter(S.z * 1.25); return; }
      if (k === '-' || k === '_') { zoomCenter(S.z / 1.25); return; }
      if ((k === 'c' || k === 'C') && hasCmp) { setMode(S.mode === 'split' ? 'single' : 'split'); return; }
      if ((k === 'ArrowLeft' || k === 'ArrowRight') && S.mode === 'split') { e.preventDefault(); S.split = clamp(S.split + (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.1 : 0.02), 0, 1); paintSplit(); }
    }
    function onKeyUp(e) { if (e.key === ' ') setHold(false); }
    window.addEventListener('keydown', onKey, true); window.addEventListener('keyup', onKeyUp, true);
    const onResize = () => { if (S.atFit) fit(false); else setView(S.z, S.tx, S.ty, false); };
    window.addEventListener('resize', onResize);

    function close() {
      if (S.closed) return; S.closed = true;
      window.removeEventListener('keydown', onKey, true); window.removeEventListener('keyup', onKeyUp, true); window.removeEventListener('resize', onResize);
      untip(); root.classList.add('leaving');
      setTimeout(() => { root.remove(); document.body.style.overflow = prevOverflow; if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (_) { /* */ } }, 150);
      if (typeof opts.onClose === 'function') try { opts.onClose(); } catch (err) { console.error(err); }
    }
    const handle = { close, setMode, _test: { S, fit, zoomAt, setMode, setHold, setBg: (b, c) => { S.bg = b; if (c) S.custom = c; applyBg(); }, openMenu: () => openMenu(q('[data-act="dlmenu"]')), setSplit: (v) => { S.split = v; paintSplit(); } } };
    GP3.viewer._last = handle;
    root.tabIndex = -1; setTimeout(() => { if (!S.closed) root.focus({ preventScroll: true }); }, 30);
    return handle;
  }

  // =====================================================================
  // Inline compare slider
  // =====================================================================
  function compareSlider(container, beforeSrc, afterSrc, o) {
    o = o || {};
    const labels = o.labels || ['Before', 'After'];
    const withDims = o.dims !== false;
    const el = document.createElement('div');
    el.className = 'gpc'; el.tabIndex = 0; el.setAttribute('role', 'slider'); el.setAttribute('aria-label', `Compare ${labels[0]} and ${labels[1]}`);
    el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100');
    el.style.aspectRatio = o.aspect || '4 / 3';
    const acts = (o.actions || []);
    el.innerHTML = `
      <div class="ph"></div>
      <img class="before" alt="${esc(labels[0])}" draggable="false"><img class="after" alt="${esc(labels[1])}" draggable="false">
      <div class="line"></div><div class="handle" title="Drag to compare">${icon('unfold_more')}</div>
      <span class="chip-overlay lbl l"><span>${esc(labels[0])}</span><span class="dim"></span></span>
      <span class="chip-overlay lbl r"><span>${esc(labels[1])}</span><span class="dim"></span></span>
      <div class="acts">${o.loupe !== false ? `<button class="icon-overlay-btn" data-k="loupe" aria-label="View at 100%" data-tip="View at 100%">${icon('zoom_in', 'sm')}</button>` : ''}${acts.map((a, i) => `<button class="icon-overlay-btn" data-k="act" data-i="${i}" aria-label="${esc(a.label || a.tip || a.icon)}" data-tip="${esc(a.label || a.tip || '')}">${icon(a.icon, 'sm')}</button>`).join('')}</div>
      <div class="loupe"><div class="ly b"></div><div class="ly a"></div><div class="ll"></div></div>
      <span class="chip-overlay loupe-tag">100%</span>`;
    if (container) container.appendChild(el);
    const ib = el.querySelector('img.before'), ia = el.querySelector('img.after'), loupe = el.querySelector('.loupe'), tag = el.querySelector('.loupe-tag');
    const lb = loupe.querySelector('.ly.b'), la = loupe.querySelector('.ly.a'), ll = loupe.querySelector('.ll');
    const S = { x: typeof o.split === 'number' ? o.split : 0.5, loupe: !!o.loupeOn, lx: 0.5, ly: 0.5, hover: false, aw: 0, ah: 0, bw: 0, bh: 0 };
    const untip = GP3.uiTips(el);

    Promise.all([GP3.img.loadImage(beforeSrc), GP3.img.loadImage(afterSrc)]).then(([b, a]) => {
      S.aw = a.naturalWidth; S.ah = a.naturalHeight; S.bw = b.naturalWidth; S.bh = b.naturalHeight;
      ib.src = beforeSrc; ia.src = afterSrc; el.style.aspectRatio = `${S.aw} / ${S.ah}`;
      if (withDims) { el.querySelector('.lbl.l .dim').textContent = `${S.bw} × ${S.bh}`; el.querySelector('.lbl.r .dim').textContent = `${S.aw} × ${S.ah}`; }
      lb.style.backgroundImage = `url("${beforeSrc}")`; la.style.backgroundImage = `url("${afterSrc}")`;
      el.classList.add('ready'); paint();
    }).catch(() => { el.querySelector('.ph').style.animation = 'none'; });

    function paint() {
      el.style.setProperty('--x', `${S.x * 100}%`); el.setAttribute('aria-valuenow', Math.round(S.x * 100));
      el.querySelector('.lbl.l').style.opacity = S.x < 0.16 ? 0 : 1; el.querySelector('.lbl.r').style.opacity = S.x > 0.84 ? 0 : 1;
      const on = S.loupe && S.hover && S.aw > 0; loupe.classList.toggle('on', on); tag.classList.toggle('on', on);
      el.classList.toggle('loupe-on', S.loupe);
      const lbtn = el.querySelector('[data-k="loupe"]'); if (lbtn) lbtn.classList.toggle('on', S.loupe);
      if (!on) return;
      const r = el.getBoundingClientRect(); const dw = r.width, dh = r.height; const R = 84;
      const k = Math.max(2, S.aw / dw); const fw = dw * k, fh = dh * k;           // 100% of the after image (≥2× if it's small)
      const cx = S.lx * dw, cy = S.ly * dh;
      loupe.style.transform = ''; loupe.style.left = cx + 'px'; loupe.style.top = cy + 'px';
      const bx = R - S.lx * fw, by = R - S.ly * fh;
      [lb, la].forEach((ly) => { ly.style.backgroundSize = `${fw}px ${fh}px`; ly.style.backgroundPosition = `${bx}px ${by}px`; });
      const lineX = R + (S.x * dw - cx) * k;
      la.style.clipPath = `inset(0 0 0 ${clamp(lineX, 0, 2 * R)}px)`; ll.style.left = clamp(lineX, -4, 2 * R + 4) + 'px'; ll.style.display = lineX < 0 || lineX > 2 * R ? 'none' : '';
      tag.textContent = `${Math.round((k * dw / S.aw) * 100)}%`;
      tag.style.left = cx + 'px'; tag.style.top = (cy - R - 6) + 'px';
    }
    let drag = false;
    const rel = (e) => { const r = el.getBoundingClientRect(); return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)]; };
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.acts')) return;
      const onHandle = !!e.target.closest('.handle');
      if (S.loupe && !onHandle) return;
      drag = true; el.classList.add('dragging'); try { el.setPointerCapture(e.pointerId); } catch (_) { /* */ }
      S.x = rel(e)[0]; paint(); if (e.pointerType !== 'touch') e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      const [px, py] = rel(e);
      if (drag) { S.x = px; }
      if (!e.target.closest('.acts')) { S.lx = px; S.ly = py; S.hover = true; } else S.hover = false;
      paint();
    });
    const up = () => { drag = false; el.classList.remove('dragging'); };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', () => { S.hover = false; paint(); });
    el.addEventListener('keydown', (e) => {
      const st = e.shiftKey ? 0.1 : 0.02;
      if (e.key === 'ArrowLeft') S.x = clamp(S.x - st, 0, 1); else if (e.key === 'ArrowRight') S.x = clamp(S.x + st, 0, 1);
      else if (e.key === 'Home') S.x = 0; else if (e.key === 'End') S.x = 1; else if (e.key === 'z' || e.key === 'Z') S.loupe = !S.loupe; else return;
      e.preventDefault(); paint();
    });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('.acts button'); if (!b) return; e.stopPropagation();
      if (b.dataset.k === 'loupe') { S.loupe = !S.loupe; S.hover = false; paint(); }
      else { const a = acts[+b.dataset.i]; if (a && a.onClick) a.onClick(el); }
    });
    el.setSplit = (v) => { S.x = clamp(v, 0, 1); paint(); };
    el.setLoupe = (on, lx, ly) => { S.loupe = !!on; if (lx != null) { S.lx = lx; S.ly = ly; S.hover = true; } paint(); };
    el.destroy = () => { untip(); el.remove(); };
    paint();
    return el;
  }

  GP3.viewer = { open, compareSlider, _last: null };
})();
