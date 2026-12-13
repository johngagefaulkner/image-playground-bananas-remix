/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — application (owned by core).
 * Classic script; depends on GP3.img, GP3.store, GP3.api, GP3.mock, GP3.code and (optionally) GP3.viewer,
 * GP3.editor, GP3.layers — every call into those is guarded so the app works while they're absent.
 *
 * Sections:
 *   1. DOM + UI helpers (h, icons, menus, dialogs, toasts, debug overlay)
 *   2. State, settings, theme
 *   3. Connect / onboarding
 *   4. Shell (nav, top bar, model pill)
 *   5. Run settings panel
 *   6. Prompt box + attachments
 *   7. Conversation engine (request building, preview-field fallback, streaming)
 *   8. Image actions (download, edit, upscale, layers, reference, import)
 *   9. Turn rendering
 *  10. Explore, History, Settings views
 *  11. Keyboard, boot, autotest
 */
(function () {
  'use strict';
  const GP3 = (window.GP3 = window.GP3 || {});
  const { img: IMG, store: ST, api: API } = GP3;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  // =====================================================================================
  // 1. DOM + UI helpers
  // =====================================================================================
  function h(sel, props, ...kids) {
    if (props instanceof Node || typeof props === 'string' || Array.isArray(props)) { kids.unshift(props); props = null; }
    const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(sel) || [];
    const el = document.createElement(m[1] || 'div');
    (m[2] && m[2].match(/[.#][\w-]+/g) || []).forEach(t => (t[0] === '.' ? el.classList.add(t.slice(1)) : (el.id = t.slice(1))));
    if (props) for (const k in props) {
      const v = props[k]; if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach(c => el.classList.add(c));
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'src' && el.tagName === 'IMG') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    append(el, kids); return el;
  }
  function append(el, kids) { kids.flat(Infinity).forEach(k => { if (k == null || k === false) return; el.appendChild(k instanceof Node ? k : document.createTextNode(String(k))); }); return el; }
  function ic(name, cls) { return h('span.icon' + (cls ? '.' + cls.split(' ').join('.') : ''), { 'aria-hidden': 'true' }, name); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
  function fmtN(n) { return (n || 0).toLocaleString('en-US'); }
  function fmtMs(ms) { return ms >= 10000 ? Math.round(ms / 1000) + 's' : (ms / 1000).toFixed(1) + 's'; }
  function fmtBytes(n) { return n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B'; }
  function dims(w, h2) { return `${w} × ${h2}`; }
  function ago(t) {
    const s = (Date.now() - t) / 1000; if (s < 50) return 'Just now'; if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago'; if (s < 86400 * 7) return Math.round(s / 86400) + ' d ago';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function slug(s) { return String(s || 'image').toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'image'; }

  const VALID_THEMES = ['dark', 'light', 'system'];
  const RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  function isRasterMime(m) { return RASTER_MIMES.has(String(m || '').toLowerCase().split(';')[0].trim()); }
  function isAutotestHost() { return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname); }

  function safeHttpUrl(u) {
    if (typeof u !== 'string' || !u.trim()) return null;
    try {
      const parsed = new URL(u.trim());
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : null;
    } catch (e) {
      return null;
    }
  }
  function sanitizeHtml(html, opts) {
    const raw = String(html || '');
    if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
      return window.DOMPurify.sanitize(raw, opts);
    }
    return esc(raw);
  }
  function sanitizeSearchEntryPoint(html) {
    return sanitizeHtml(html, {
      ALLOWED_TAGS: ['div', 'span', 'a', 'svg', 'path', 'g', 'circle', 'rect', 'style'],
      ALLOWED_ATTR: ['class', 'href', 'target', 'rel', 'aria-label', 'role', 'viewBox', 'width', 'height', 'fill', 'd', 'cx', 'cy', 'r', 'x', 'y', 'xmlns'],
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'base', 'meta', 'link', 'foreignObject'],
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
      FORCE_BODY: true,
    });
  }

  /** Markdown-lite: paragraphs, **bold**, *italic*, `code`, ```fences```, - lists, # headings, links. Returns sanitized HTML. */
  function md(src) {
    const out = []; const blocks = String(src || '').replace(/\r/g, '').split(/```/);
    blocks.forEach((b, i) => {
      if (i % 2) { const nl = b.indexOf('\n'); const code = nl >= 0 ? b.slice(nl + 1) : b; out.push(`<pre class="code-block">${esc(code.replace(/\n$/, ''))}</pre>`); return; }
      const lines = b.split('\n'); let list = null; let para = [];
      const flush = () => { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } if (list) { out.push(`<${list.t}>` + list.items.map(x => '<li>' + inline(x) + '</li>').join('') + `</${list.t}>`); list = null; } };
      lines.forEach((ln) => {
        const t = ln.trim(); let mm;
        if (!t) { flush(); return; }
        if ((mm = /^(#{1,4})\s+(.*)$/.exec(t))) { flush(); out.push(`<h4>${inline(mm[2])}</h4>`); return; }
        if ((mm = /^[-*•]\s+(.*)$/.exec(t))) { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } if (!list || list.t !== 'ul') { if (list) flush(); list = { t: 'ul', items: [] }; } list.items.push(mm[1]); return; }
        if ((mm = /^\d+[.)]\s+(.*)$/.exec(t))) { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } if (!list || list.t !== 'ol') { if (list) flush(); list = { t: 'ol', items: [] }; } list.items.push(mm[1]); return; }
        if (list) flush();
        para.push(t);
      });
      flush();
    });
    return sanitizeHtml(out.join(''), {
      ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'code', 'pre', 'h4', 'ul', 'ol', 'li', 'a'],
      ALLOWED_ATTR: ['href', 'target', 'rel', 'class'],
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
    });
    function unescAttr(s) { return s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'); }
    function inline(s) {
      return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (m, label, rawUrl) => {
          const safe = safeHttpUrl(unescAttr(rawUrl));
          return safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
        })
        .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, lead, rawUrl) => {
          const safe = safeHttpUrl(unescAttr(rawUrl));
          return safe ? `${lead}<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(safe)}</a>` : m;
        });
    }
  }

  // ---- Overlay stack (menus, dialogs) so Esc closes the top-most thing ----
  const overlays = [];
  function pushOverlay(o) { overlays.push(o); return o; }
  function popOverlay(o) { const i = overlays.indexOf(o); if (i >= 0) overlays.splice(i, 1); }

  let openMenuRef = null;
  /** Open a popover menu anchored to `anchor`. content: Node | (close) => Node. */
  function openMenu(anchor, content, opts = {}) {
    closeMenu();
    const el = h('div.menu.gp-menu' + (opts.cls ? '.' + opts.cls : ''), { role: 'menu' });
    const ref = { el, anchor, close: () => closeMenu(ref) };
    append(el, [typeof content === 'function' ? content(ref.close) : content]);
    if (opts.width) el.style.width = opts.width + 'px';
    document.body.appendChild(el);
    position(el, anchor, opts);
    anchor && anchor.classList.add('menu-open');
    const onDown = (e) => { if (!el.contains(e.target) && !(anchor && anchor.contains(e.target))) ref.close(); };
    setTimeout(() => document.addEventListener('mousedown', onDown, true), 0);
    ref.cleanup = () => document.removeEventListener('mousedown', onDown, true);
    requestAnimationFrame(() => el.classList.add('in'));
    openMenuRef = ref; pushOverlay(ref);
    return ref;
  }
  function closeMenu(ref) {
    const r = ref || openMenuRef; if (!r) return;
    if (r === openMenuRef) openMenuRef = null;
    r.cleanup && r.cleanup(); r.el.remove(); r.anchor && r.anchor.classList.remove('menu-open'); popOverlay(r);
    if (r.onClose) r.onClose();
  }
  function position(el, anchor, { side = 'bottom', align = 'start', offset = 6 } = {}) {
    const r = anchor.getBoundingClientRect(); const mw = el.offsetWidth, mh = el.offsetHeight; const W = innerWidth, H = innerHeight;
    let top = side === 'top' ? r.top - mh - offset : r.bottom + offset;
    if (side === 'bottom' && top + mh > H - 8 && r.top - mh - offset > 8) top = r.top - mh - offset;
    if (side === 'top' && top < 8) top = r.bottom + offset;
    let left = align === 'end' ? r.right - mw : r.left;
    left = Math.max(8, Math.min(left, W - mw - 8)); top = Math.max(8, Math.min(top, H - mh - 8));
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }
  function mi({ icon, label, desc, trail, selected, disabled, onClick, cls, close }) {
    return h('div.mi' + (selected ? '.selected' : '') + (disabled ? '.disabled' : '') + (cls ? '.' + cls : ''), {
      role: 'menuitem', tabindex: disabled ? -1 : 0,
      onclick: (e) => { if (disabled) return; if (close !== false) closeMenu(); onClick && onClick(e); },
    }, icon ? (icon instanceof Node ? icon : ic(icon)) : null,
    h('div.mi-txt', null, h('div', null, label), desc ? h('div.desc', null, desc) : null),
    trail != null ? h('span.trail', null, trail) : null, selected ? ic('check', 'sm mi-check') : null);
  }

  /** Modal dialog. Returns { close, el }. */
  function openDialog({ title, body, actions = [], width = 480, onClose, cls }) {
    const scrim = h('div.scrim.gp-scrim'); const ref = {};
    const dlg = h('div.dialog.gp-dialog' + (cls ? '.' + cls : ''), { role: 'dialog', 'aria-modal': 'true', style: { width: width + 'px' } },
      h('div.dialog-header', null, h('div', null, title), h('button.btn-icon', { 'aria-label': 'Close', onclick: () => ref.close() }, ic('close'))),
      h('div.dialog-body', null, body),
      actions.length ? h('div.dialog-actions', null, actions.map(a => h('button.btn' + (a.primary ? '.primary' : a.danger ? '.danger' : '.outline'), {
        onclick: async () => { const r = a.onClick ? await a.onClick() : undefined; if (r !== false) ref.close(); },
      }, a.label))) : null);
    scrim.appendChild(dlg);
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) ref.close(); });
    ref.el = dlg; ref.close = () => { scrim.remove(); popOverlay(ref); onClose && onClose(); };
    document.body.appendChild(scrim); requestAnimationFrame(() => scrim.classList.add('in'));
    pushOverlay(ref);
    const f = dlg.querySelector('textarea, input'); if (f) setTimeout(() => f.focus(), 30);
    return ref;
  }
  function confirmDialog({ title, message, confirm = 'Confirm', danger }) {
    return new Promise((res) => {
      openDialog({ title, body: h('p.t-body.t-var', { style: { margin: 0 } }, message), width: 420, onClose: () => res(false),
        actions: [{ label: 'Cancel', onClick: () => res(false) }, { label: confirm, primary: !danger, danger, onClick: () => res(true) }] });
    });
  }
  function promptDialog({ title, value = '', label, placeholder = '', confirm = 'Save', multiline, hint }) {
    return new Promise((res) => {
      const input = multiline ? h('textarea.gp-input.gp-textarea', { rows: 8, placeholder }) : h('input.gp-input', { placeholder });
      input.value = value; let done = false;
      if (!multiline) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { done = true; res(input.value); d.close(); } });
      const d = openDialog({ title, width: multiline ? 560 : 420, onClose: () => { if (!done) res(null); },
        body: h('div.col.gap-8', null, label ? h('label.t-label.t-var', null, label) : null, input, hint ? h('div.t-label.t-var', null, hint) : null),
        actions: [{ label: 'Cancel' }, { label: confirm, primary: true, onClick: () => { done = true; res(input.value); } }] });
    });
  }

  function toast(msg, { action, kind, ms = 3800 } = {}) {
    const el = h('div.toast' + (kind ? '.' + kind : ''), null, kind === 'error' ? ic('error', 'sm') : kind === 'ok' ? ic('check_circle', 'sm') : null, h('span', null, msg),
      action ? h('button.toast-act', { onclick: () => { action.onClick(); el.remove(); } }, action.label) : null);
    $('toasts').appendChild(el); requestAnimationFrame(() => el.classList.add('in'));
    setTimeout(() => { el.classList.remove('in'); setTimeout(() => el.remove(), 250); }, ms);
  }

  function tooltip(el, text) { el.setAttribute('title', text); return el; }

  // ---- Debug overlay (?debug=1): collects errors; zero-errors badge for headless checks ----
  const errors = [];
  function recordError(msg) {
    errors.push(String(msg).slice(0, 400)); document.documentElement.dataset.errors = errors.length;
    if (params.has('debug')) renderDebug();
  }
  window.addEventListener('error', (e) => { if (e.message) recordError(`${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`); });
  window.addEventListener('unhandledrejection', (e) => { const r = e.reason; if (r && r.kind === 'aborted') return; recordError('Unhandled: ' + (r && (r.stack || r.message) || r)); });
  const origErr = console.error.bind(console);
  console.error = (...a) => { recordError('console.error: ' + a.map(x => (x && x.message) || String(x)).join(' ')); origErr(...a); };
  function renderDebug() {
    let el = $('gpDebug'); if (!el) { el = h('div#gpDebug.gp-debug'); document.body.appendChild(el); }
    el.className = 'gp-debug ' + (errors.length ? 'bad' : 'good');
    el.innerHTML = errors.length ? `<b>${errors.length} error${errors.length > 1 ? 's' : ''}</b>` + errors.map(e => `<div>${esc(e)}</div>`).join('') : '<b>0 errors</b>';
  }

  // =====================================================================================
  // 2. State, settings, theme
  // =====================================================================================
  const PROXY_BASE = '/api/gemini/v1beta';
  const DIRECT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
  const S = {
    settings: (s => Object.assign(s, {
      model: ST.MODEL_PRESETS.some(p => p.id === s.model) ? s.model : ST.DEFAULT_SETTINGS.model,
      thinkingLevel: ['MINIMAL', 'MEDIUM', 'HIGH'].includes(s.thinkingLevel) ? s.thinkingLevel : 'MEDIUM',
    }))(ST.loadSettings()), // preset models only
    demo: false,
    autotestActive: false,
    serverKeyReady: false,
    transportBase: PROXY_BASE,
    disableAuthBridge: false,
    maskMode: false,
    view: 'studio',
    session: null,
    attachments: [],     // [{id, name, src(dataURL), mime, w, h}]
    running: null,       // { ac, turn }
    lastReq: null,       // { api, body, model, baseUrl, stream, at, label }
    status: 'unknown',   // model status: ok | checking | error | unknown | demo
    statusMsg: '',
    rsGroups: { tools: true },
  };
  function newSession() {
    return { id: ST.uid('s'), title: 'Untitled session', createdAt: Date.now(), updatedAt: Date.now(), turns: [], unsupported: {}, demo: S.demo, model: S.settings.model };
  }
  S.session = newSession();

  function saveSettings() { if (S.autotestActive) return; ST.saveSettings(S.settings); }
  function setSetting(key, value) {
    if (key === 'baseUrl') return;
    if (key === 'theme' && !VALID_THEMES.includes(value)) return;
    S.settings[key] = value; saveSettings(); renderRS(); renderPromptBar();
    if (key === 'model') { configureApi(); renderModelPill(); checkModel(); }
    if (key === 'layerFormat' && S.session) S.session.turns.forEach(t => { if (t.kind === 'import') renderTurn(t); });
  }
  function setTool(key, on) { S.settings.tools[key] = on; saveSettings(); renderRS(); renderPromptBar(); }
  function configureApi() { API.configure({ baseUrl: S.transportBase, model: S.settings.model, demo: S.demo }); }

  function modelName(id) { const p = ST.MODEL_PRESETS.find(x => x.id === id); return p ? p.name : id; }

  // Theme
  const mql = window.matchMedia ? matchMedia('(prefers-color-scheme: light)') : null;
  function effectiveTheme() { const t = VALID_THEMES.includes(S.settings.theme) ? S.settings.theme : 'dark'; return t === 'system' ? (mql && mql.matches ? 'light' : 'dark') : t; }
  function applyTheme() {
    const t = effectiveTheme(); document.documentElement.style.colorScheme = t; document.documentElement.dataset.theme = t;
    // Safety net: if a build tool down-levels light-dark() into --lightningcss-light/--lightningcss-dark toggles
    // (static color-scheme on :root), flip those toggles too so the theme still switches.
    let st = document.getElementById('nb3-theme');
    if (!st) { st = document.createElement('style'); st.id = 'nb3-theme'; document.head.appendChild(st); }
    st.textContent = t === 'light' ? 'html:root{--lightningcss-light:initial;--lightningcss-dark: ;}' : 'html:root{--lightningcss-light: ;--lightningcss-dark:initial;}';
    const b = $('themeBtn'); if (b) { b.querySelector('.icon').textContent = t === 'dark' ? 'light_mode' : 'dark_mode'; b.title = t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'; }
  }
  if (mql && mql.addEventListener) mql.addEventListener('change', applyTheme);

  // Aspect glyph (tiny rectangle with the ratio)
  function ratioGlyph(a, size = 16) {
    const g = h('span.ratio-glyph'); if (!a || a === 'auto') { g.classList.add('auto'); g.style.width = g.style.height = size + 'px'; return g; }
    const [x, y] = a.split(':').map(Number); const r = x / y;
    const w = r >= 1 ? size : Math.max(3, Math.round(size * r)); const hh = r >= 1 ? Math.max(3, Math.round(size / r)) : size;
    g.style.width = w + 'px'; g.style.height = hh + 'px'; return g;
  }

  // =====================================================================================
  // 3. Connect / onboarding
  // =====================================================================================
  function isAuthBridgeDisabled() {
    if (S.disableAuthBridge) return true;
    const pe = (typeof window !== 'undefined' && window.process && window.process.env) || {};
    return String(pe.DISABLE_AUTH_BRIDGE || '').toLowerCase() === 'true';
  }
  function canOpenSelectKey() {
    return !isAuthBridgeDisabled() && !!(window.aistudio && typeof window.aistudio.openSelectKey === 'function');
  }
  function syncConnectBtn() {
    const btn = $('cxConnect');
    if (!btn) return;
    const canSelect = canOpenSelectKey();
    const ico = btn.querySelector('.icon');
    const lbl = btn.querySelector('.lbl');
    if (ico) ico.textContent = canSelect ? 'key' : 'refresh';
    if (lbl) lbl.textContent = canSelect ? 'Select API key' : 'Retry connection';
  }
  async function syncEnvKey() {
    configureApi();
    try {
      await API.resolveModel(S.settings.model);
      S.serverKeyReady = true;
      S.status = 'ok';
      S.statusMsg = modelName(S.settings.model);
      return { ok: true, error: null };
    } catch (e) {
      S.serverKeyReady = false;
      return { ok: false, error: e };
    }
  }
  async function hasNativeKeySelected() {
    if (isAuthBridgeDisabled()) return false;
    if (window.aistudio && typeof window.aistudio.hasSelectedApiKey === 'function') {
      try {
        const res = await Promise.race([
          Promise.resolve(window.aistudio.hasSelectedApiKey()),
          new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
        ]);
        return !!res;
      } catch (e) { return false; }
    }
    return false;
  }
  async function waitForKeySelection(maxMs = 120000) {
    const t0 = Date.now();
    const token = (S._waitToken = (S._waitToken || 0) + 1);
    while (Date.now() - t0 < maxMs) {
      if (S._waitToken !== token || S.demo) return false;
      if (await hasNativeKeySelected()) return true;
      await sleep(500);
    }
    return false;
  }
  function showConnect({ error } = {}) {
    $('app').classList.add('hidden'); $('connect').classList.remove('hidden');
    syncConnectBtn();
    if ($('cxKey')) $('cxKey').value = '';
    if (error) showCxError(error);
    else $('cxError').classList.add('hidden');
    setTimeout(() => { if ($('cxConnect')) $('cxConnect').focus(); }, 50);
  }
  function showCxError(e, { model } = {}) {
    const box = $('cxError'); box.innerHTML = ''; box.classList.remove('hidden');
    if ($('cxKeyWrap')) $('cxKeyWrap').classList.toggle('invalid', e.kind === 'invalid_key');
    const canSelect = canOpenSelectKey();
    const m = model || S.settings.model;
    let title, msg, actions = [];
    if (e.kind === 'invalid_key') {
      title = canSelect ? "That key wasn't accepted" : 'Connection could not be authenticated';
      msg = canSelect ? 'Select a valid API key in Google AI Studio to continue.' : 'The server proxy could not authenticate the Gemini API request. Try reconnecting or explore in demo mode.';
    } else if (e.kind === 'no_access' || e.kind === 'not_found') {
      title = e.kind === 'not_found' ? `Nano Banana 3 wasn't found` : `No access to Nano Banana 3`;
      msg = canSelect ? 'Select an API key from a paid Gemini API project that has access to Nano Banana 3.' : 'The configured server project does not have access to Nano Banana 3. Retry connection or explore in demo mode.';
    } else if (e.kind === 'service_disabled') { title = "The Gemini API isn't enabled for this project"; msg = e.message; }
    else if (e.kind === 'network') { title = "Couldn't reach the API"; msg = 'Check your connection or VPN, then retry.'; }
    else if (e.kind === 'quota') { title = 'Rate limited'; msg = 'The service hit a rate limit. Wait a moment and try again.'; }
    else if (e.kind === 'unavailable') { title = 'Service temporarily unavailable'; msg = 'The model is temporarily overloaded. Retry in a moment.'; }
    else { title = 'Connection failed'; msg = e.message || 'Unexpected error.'; }
    void m;
    append(box, [ic('error', 'sm'), h('div.cx-err-body', null, h('div.cx-err-title', null, title), h('div.cx-err-msg', null, msg),
      e.status ? h('div.cx-err-code.t-code', null, `${e.status} ${e.code || ''}`.trim()) : null,
      actions.length ? h('div.cx-err-actions', null, actions) : null)]);
  }
  async function doConnect() {
    const model = S.settings.model || ST.DEFAULT_SETTINGS.model;
    $('cxError').classList.add('hidden');
    const btn = $('cxConnect');
    try {
      const useSelectKey = canOpenSelectKey();
      if (useSelectKey) {
        await window.aistudio.openSelectKey();
      }
      const selected = useSelectKey
        ? ((await hasNativeKeySelected()) || await waitForKeySelection())
        : true;
      if (!selected || S.demo) return;
      S.transportBase = useSelectKey ? DIRECT_BASE : PROXY_BASE;
      btn.classList.add('busy'); btn.disabled = true; btn.querySelector('.lbl').textContent = 'Checking access…';
      API.configure({ baseUrl: S.transportBase, model, demo: false });
      await API.resolveModel(model);
      S.serverKeyReady = true;
      S.status = 'ok'; S.statusMsg = modelName(model);
      S.settings.baseUrl = ST.DEFAULT_BASE; S.settings.model = model; saveSettings();
      S.demo = false;
      enterApp();
      toast(`Connected · ${modelName(model)}`, { kind: 'ok' });
    } catch (e) {
      S.serverKeyReady = false;
      showCxError(e, { model });
    } finally {
      btn.classList.remove('busy'); btn.disabled = false; syncConnectBtn();
    }
  }
  function wireConnect() {
    syncConnectBtn();
    $('cxForm').addEventListener('submit', (e) => { e.preventDefault(); doConnect(); });
    if ($('cxShow')) $('cxShow').addEventListener('click', () => { const i = $('cxKey'); if (!i) return; const show = i.type === 'password'; i.type = show ? 'text' : 'password'; $('cxShow').querySelector('.icon').textContent = show ? 'visibility_off' : 'visibility'; $('cxShow').title = show ? 'Hide key' : 'Show key'; });
    if ($('cxKey')) {
      $('cxKey').addEventListener('paste', () => setTimeout(() => { $('cxKey').value = $('cxKey').value.trim().replace(/\s+/g, ''); }, 0));
      $('cxKey').addEventListener('input', () => { if ($('cxKeyWrap')) $('cxKeyWrap').classList.remove('invalid'); });
    }
    $('cxDemo').addEventListener('click', () => enterDemo());
  }

  function enterDemo() {
    S.demo = true; S.status = 'demo'; configureApi();
    if (S.session && !S.session.turns.length) S.session.demo = true;
    enterApp();
  }
  function enterApp() {
    $('connect').classList.add('hidden'); $('app').classList.remove('hidden');
    configureApi(); renderShell(); renderRS(); renderPromptBar(); renderChat(); setView(S.view);
  }

  // =====================================================================================
  // 4. Shell
  // =====================================================================================
  function setView(v) {
    if (v === 'history' || v === 'settings') v = 'studio';
    S.view = v;
    document.querySelectorAll('.view').forEach(el => el.classList.toggle('hidden', el.dataset.view !== v));
    document.querySelectorAll('[data-nav]').forEach(el => el.classList.toggle('active', el.dataset.nav === v && el.classList.contains('rail-item')));
    const studio = v === 'studio';
    $('tbTitle').classList.toggle('hidden', !studio); $('tbViewTitle').classList.toggle('hidden', studio);
    $('tbViewTitle').textContent = { explore: 'Explore' }[v] || '';
    applyRS();
    $('rsToggle').classList.toggle('hidden', !studio); $('getCodeBtn').classList.toggle('hidden', !studio);
    if (v === 'explore') renderExplore();
    if (studio) setTimeout(() => $('promptInput').focus({ preventScroll: true }), 0);
  }
  function renderShell() {
    $('demoPill').classList.toggle('hidden', !S.demo);
    renderModelPill(); applyTheme();
    $('sessionTitle').value = S.session.title;
    $('runKbd').innerHTML = (isMac ? '⌘' : 'Ctrl') + ' <span class="icon xs">keyboard_return</span>';
  }
  function renderModelPill() {
    if (!$('modelPill')) return;
    $('mpName').textContent = modelName(S.settings.model);
    $('mpId').textContent = S.settings.model;
    const dot = $('statusDot'); dot.className = 'status-dot ' + S.status;
    $('modelPill').title = S.status === 'ok' ? `Connected · ${S.settings.model}` : S.status === 'error' ? S.statusMsg : S.status === 'checking' ? 'Checking access…' : S.status === 'demo' ? 'Demo mode · sample responses' : S.settings.model;
  }
  async function checkModel() {
    if (S.demo) { S.status = 'demo'; renderModelPill(); renderRS(); return; }
    S.status = 'checking'; renderModelPill(); renderRS();
    try { await API.resolveModel(S.settings.model); S.serverKeyReady = true; S.status = 'ok'; S.statusMsg = modelName(S.settings.model); }
    catch (e) {
      S.status = 'error'; S.statusMsg = e.kind === 'invalid_key' ? 'Authentication failed' : e.kind === 'no_access' ? 'No access to this model' : e.kind === 'not_found' ? 'Model not found' : e.kind === 'network' ? 'Network error' : e.message;
      if (e.kind === 'invalid_key' || e.kind === 'no_access' || e.status === 401) {
        ST.forgetKey(); S.serverKeyReady = false;
        showConnect({ error: canOpenSelectKey() ? undefined : e });
        if (canOpenSelectKey()) doConnect();
      }
    }
    renderModelPill(); renderRS();
  }

  // =====================================================================================
  // 5. Run settings panel
  // =====================================================================================
  const SIZE_INFO = { '512': 'Fastest · drafts', '1K': 'Fast', '2K': 'Default · sharp', '4K': 'Print and hero assets', '8K': 'Large format' };
  const THINK = [['MINIMAL', 'Minimal', 'Fastest, least planning'], ['MEDIUM', 'Medium', 'Balanced'], ['HIGH', 'High', 'Best composition and text']];
  const TOOLS = [
    ['googleSearch', 'Grounding with Google Search', 'Up-to-date facts and references', 'travel_explore'],
    ['imageSearch', 'Image search', 'Find visual references on the web', 'image_search'],
  ];
  function aspectForDims() { const a = S.settings.aspectRatio; if (a !== 'auto') return a; const f = S.attachments[0]; return f && f.w ? IMG.closestAspectRatio(f.w, f.h) : '1:1'; }

  function renderRS() {
    const s = S.settings; const rs = $('runSettings'); rs.innerHTML = '';
    const toggle = (on, fn, label, disabled = false) => h('button.toggle' + (on ? '.on' : ''), { role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, disabled, onclick: () => { if (!disabled) fn(); } });
    const seg = (opts, val, fn, label) => h('div.seg.block', { role: 'radiogroup', 'aria-label': label }, opts.map(([v, l, icon]) => h('button' + (v === val ? '.on' : ''), { role: 'radio', 'aria-checked': String(v === val), onclick: () => fn(v) }, icon ? (icon instanceof Node ? icon : ic(icon)) : null, l)));
    const effectiveSize = S.maskMode ? API.clampMaskSize(s.imageSize) : s.imageSize;
    const svgMode = !S.maskMode && s.layerFormat === 'svg';
    const d = IMG.outputDims(aspectForDims(), effectiveSize);
    void d;

    append(rs, [
      h('div.rs-header', null, h('span.ttl', null, 'Run settings'), h('div.row.gap-4', null,
        h('button.btn-icon', { title: 'Reset to defaults', onclick: resetSettings }, ic('restart_alt', 'sm')),
        h('button.btn-icon.rs-close', { title: 'Close run settings', onclick: () => toggleRS(false) }, ic('close', 'sm')))),
      h('div.rs-body', null,
        h('div.rs-card.model-card', { onclick: (e) => modelMenu(e.currentTarget), role: 'button', tabindex: 0, 'aria-label': 'Model' },
          h('div.name', null, h('span.status-dot.' + S.status), h('span', null, modelName(s.model)), ic('expand_more', 'sm')),
          h('div.sub.t-code', null, s.model)),
        h('div.rs-card.sys-card' + (s.systemInstruction ? '' : '.muted'), { onclick: editSystemInstructions, role: 'button', tabindex: 0 },
          h('div.name', null, 'System instructions'),
          h('div.sub.clamp2', null, s.systemInstruction || 'Optional tone and style instructions for the model')),
        h('div.rs-divider'),

        h('div.rs-item', null, h('div.label', null, 'Aspect ratio'),
          h('button.select', { onclick: (e) => aspectMenu(e.currentTarget) }, h('span.val', null, ratioGlyph(s.aspectRatio), s.aspectRatio === 'auto' ? 'Auto' : s.aspectRatio), ic('expand_more'))),
        h('div.rs-item', null, h('div.label', null, 'Output size'),
          h('button.select', { onclick: (e) => sizeMenu(e.currentTarget) }, h('span.val', null, effectiveSize, effectiveSize === '8K' ? h('span.badge.amber', null, 'Experimental') : S.maskMode ? h('span.badge.neutral', null, 'Mask max 2K') : null), ic('expand_more'))),
        h('div.rs-item', null, h('div.label', null, 'Background'),
          seg([['AUTO', 'Auto', 'auto_awesome'], ['TRANSPARENT', 'Transparent', h('span.glyph-checker')]], s.background, v => setSetting('background', v), 'Background')),
        h('div.rs-item', null, h('div.label', null, 'Thinking level'),
          h('button.select', { onclick: (e) => thinkingMenu(e.currentTarget) }, h('span.val', null, (THINK.find(t => t[0] === s.thinkingLevel) || THINK[1])[1]), ic('expand_more'))),
        h('div.rs-row', null, h('span.lbl', null, 'Show thoughts'), toggle(s.includeThoughts, () => setSetting('includeThoughts', !s.includeThoughts), 'Show thoughts')),
        h('div.rs-item', null, h('div.label', null, 'Output'),
          seg([['TEXT_IMAGE', 'Image + text'], ['IMAGE', 'Image only']], s.modalities, v => setSetting('modalities', v), 'Output')),
        h('div.rs-row.tool-row.svg-row' + (S.maskMode ? '.disabled' : ''), null,
          h('span.lbl.col', null, h('span', null, 'SVG layers'), h('span.t-label.t-var', null, S.maskMode ? 'Disabled in Strict Mask mode' : 'Generate & split into layered SVG with vector text (single-turn, no tools)')),
          toggle(svgMode, () => setSetting('layerFormat', s.layerFormat === 'svg' ? 'png' : 'svg'), 'SVG layers', S.maskMode)),

        h('div.rs-group-header', { onclick: () => { S.rsGroups.tools = !S.rsGroups.tools; renderRS(); } }, h('span', null, 'Tools'), ic(S.rsGroups.tools ? 'expand_less' : 'expand_more', 'sm')),
        S.rsGroups.tools ? h('div', null, TOOLS.map(([k, label, desc]) => h('div.rs-row.tool-row' + (svgMode ? '.disabled' : ''), null,
          h('span.lbl.col', null, h('span', null, label), h('span.t-label.t-var', null, svgMode ? 'Disabled while SVG layers is on' : desc)), toggle(!svgMode && s.tools[k], () => setTool(k, !s.tools[k]), label, svgMode)))) : null,
      ),
    ]);
  }
  function toggleRS(open) {
    S.rsOpen = open == null ? !S.rsOpen : !!open;
    if (!narrowMQ.matches) { S.settings.runSettingsOpen = S.rsOpen; saveSettings(); }
    applyRS();
  }
  function resetSettings() {
    const keep = { baseUrl: S.settings.baseUrl, model: S.settings.model, theme: S.settings.theme, runSettingsOpen: S.settings.runSettingsOpen };
    S.settings = Object.assign(ST.clone(ST.DEFAULT_SETTINGS), keep); saveSettings(); renderRS(); renderPromptBar(); toast('Run settings reset');
  }
  async function editSystemInstructions() {
    const v = await promptDialog({ title: 'System instructions', value: S.settings.systemInstruction, multiline: true, placeholder: 'e.g. You are a product photographer. Prefer natural light, neutral backgrounds and true-to-life color.', hint: 'Sent as systemInstruction with every request in this session.' });
    if (v != null) setSetting('systemInstruction', v.trim());
  }
  function modelMenu(anchor) {
    const s = S.settings;
    openMenu(anchor, () => h('div', null,
      h('div.hdr', null, 'Model'),
      ST.MODEL_PRESETS.map(m => mi({
        label: h('span.row.gap-6', null, m.name, h('span.t-code.t-var', null, m.id)),
        desc: m.note,
        selected: s.model === m.id,
        onClick: () => setSetting('model', m.id),
      }))), { width: 340 });
  }
  function aspectMenu(anchor) {
    const s = S.settings;
    openMenu(anchor, (close) => h('div.aspect-pop', null,
      h('div.hdr', null, 'Aspect ratio'),
      h('button.aspect-auto' + (s.aspectRatio === 'auto' ? '.on' : ''), { onclick: () => { close(); setSetting('aspectRatio', 'auto'); } }, ratioGlyph('auto', 18), h('div', null, h('div', null, 'Auto'), h('div.desc', null, 'Matches your reference image, or the model picks'))),
      h('div.aspect-grid', null, IMG.ASPECTS.slice().sort((a, b) => { const r = x => { const [p, q] = x.split(':').map(Number); return p / q; }; return r(a) - r(b); }).map(a =>
        h('button.aspect-cell' + (s.aspectRatio === a ? '.on' : ''), { onclick: () => { close(); setSetting('aspectRatio', a); }, title: a }, h('span.ag', null, ratioGlyph(a, 22)), h('span', null, a))))
    ), { width: 300 });
  }
  function sizeMenu(anchor) {
    const s = S.settings;
    const active = S.maskMode ? API.clampMaskSize(s.imageSize) : s.imageSize;
    openMenu(anchor, () => h('div', null,
      h('div.hdr', null, 'Output size'),
      ['512', '1K', '2K', '4K', '8K'].map(t => {
        const disabled = S.maskMode && (t === '4K' || t === '8K');
        return mi({
          label: h('span.row.gap-6', null, t, t === '8K' ? h('span.badge.amber', null, 'Experimental') : null),
          desc: disabled ? 'Disabled in Strict Mask mode (max 2K)' : undefined,
          disabled,
          selected: active === t,
          onClick: () => setSetting('imageSize', t),
        });
      })), { width: S.maskMode ? 240 : 200 });
  }
  function thinkingMenu(anchor) {
    openMenu(anchor, () => h('div', null, THINK.map(([v, l, d]) => mi({ label: l, desc: d, selected: S.settings.thinkingLevel === v, onClick: () => setSetting('thinkingLevel', v) }))), { width: 260 });
  }
  function toolsMenu(anchor) {
    const build = () => {
      const svgMode = !S.maskMode && S.settings.layerFormat === 'svg';
      return h('div.tools-pop', null,
        h('div.hdr', null, 'Tools'),
        TOOLS.map(([k, label, desc, icon]) => h('div.mi.tool-mi' + (svgMode ? '.disabled' : ''), {
          'aria-disabled': svgMode ? 'true' : undefined,
          onclick: () => { if (svgMode) return; setTool(k, !S.settings.tools[k]); ref.el.replaceChildren(build()); },
        },
          ic(icon), h('div.mi-txt', null, h('div', null, label), h('div.desc', null, svgMode ? 'Disabled while SVG layers is on' : desc)), h('span.toggle' + (!svgMode && S.settings.tools[k] ? '.on' : '')))),
        h('div.menu-foot.row', null, h('span.t-label.t-var.grow', null, svgMode ? 'Turn off SVG layers to use tools' : 'Applies to every run in this chat'),
          h('button.link-btn', { onclick: () => { closeMenu(); toggleRS(true); S.rsGroups.tools = true; renderRS(); } }, ic('tune', 'xs'), 'Run settings')));
    };
    const ref = openMenu(anchor, build(), { side: 'top', width: 340 });
  }

  // =====================================================================================
  // 6. Prompt box + attachments
  // =====================================================================================
  const MAX_REFS = 14;
  function renderPromptBar() {
    const s = S.settings;
    const svgMode = !S.maskMode && s.layerFormat === 'svg';
    const n = svgMode ? 0 : Object.values(s.tools).filter(Boolean).length;
    $('toolsCount').textContent = n ? String(n) : ''; $('toolsPill').classList.toggle('active', n > 0);
    const qc = $('quickChip'); qc.innerHTML = '';
    append(qc, [ratioGlyph(s.aspectRatio, 13), h('span', null, (s.aspectRatio === 'auto' ? 'Auto' : s.aspectRatio) + ' · ' + s.imageSize),
      s.background === 'TRANSPARENT' ? h('span.glyph-checker.sm', { title: 'Transparent background' }) : s.background === 'OPAQUE' ? ic('square', 'xs') : null,
      svgMode ? h('span.badge.neutral', { title: 'SVG layers mode (single-turn)' }, 'SVG') : null]);
    renderTray(); updateRunBtn();
  }
  function renderTray() {
    if (S.settings.aspectRatio === 'auto') renderRS();
    const tray = $('tray'); tray.innerHTML = ''; tray.classList.toggle('hidden', !S.attachments.length);
    $('attCount').classList.toggle('hidden', !S.attachments.length); $('attCount').textContent = `${S.attachments.length} / ${MAX_REFS}`;
    S.attachments.forEach((a, i) => {
      const th = h('div.att' + (a.alpha ? '.checkerboard' : ''), { draggable: 'true', dataset: { id: a.id } },
        h('img', { src: a.src, alt: a.name, style: { aspectRatio: a.w && a.h ? `${a.w} / ${a.h}` : '' } }),
        h('span.att-n', null, String(i + 1)),
        h('button.att-x', { title: 'Remove', 'aria-label': 'Remove ' + a.name, onclick: (e) => { e.stopPropagation(); S.attachments = S.attachments.filter(x => x.id !== a.id); renderPromptBar(); } }, ic('close', 'xs')),
        h('span.att-name', null, a.name));
      th.addEventListener('click', () => insertAtCaret($('promptInput'), a.name));
      th.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-gp3-att', a.id); e.dataTransfer.effectAllowed = 'move'; th.classList.add('dragging'); });
      th.addEventListener('dragend', () => th.classList.remove('dragging'));
      th.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-gp3-att')) { e.preventDefault(); th.classList.add('drop-before'); } });
      th.addEventListener('dragleave', () => th.classList.remove('drop-before'));
      th.addEventListener('drop', (e) => {
        const id = e.dataTransfer.getData('application/x-gp3-att'); th.classList.remove('drop-before'); if (!id) return;
        e.preventDefault(); e.stopPropagation();
        const from = S.attachments.findIndex(x => x.id === id); const to = S.attachments.findIndex(x => x.id === a.id);
        if (from < 0 || to < 0 || from === to) return; const [it] = S.attachments.splice(from, 1); S.attachments.splice(to, 0, it); renderPromptBar();
      });
      tray.appendChild(th);
    });
  }
  function insertAtCaret(ta, text) {
    const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, s); const pad = before && !/\s$/.test(before) ? ' ' : '';
    ta.value = before + pad + text + ' ' + ta.value.slice(e); const p = (before + pad + text + ' ').length; ta.focus(); ta.setSelectionRange(p, p); autosize();
  }
  async function addAttachment(src, name, { silent } = {}) {
    if (S.attachments.length >= MAX_REFS) { if (!silent) toast(`Up to ${MAX_REFS} reference images per request`, { kind: 'error' }); return false; }
    try {
      const mime = IMG.splitDataURL(src).mimeType;
      if (!isRasterMime(mime)) { if (!silent) toast('Only PNG, JPEG, WebP, and GIF images are supported', { kind: 'error' }); return false; }
      const d = await IMG.size(src); const alpha = /^data:image\/(?:png|webp)/i.test(src) ? await IMG.hasAlpha(src) : false;
      let nm = (name || `image_${S.attachments.length + 1}.png`).replace(/\s+/g, '_'); let k = 2;
      while (S.attachments.some(a => a.name === nm)) nm = nm.replace(/(_\d+)?(\.[^.]+)?$/, `_${k++}$2`);
      S.attachments.push({ id: ST.uid('a'), name: nm, src, mime, w: d.w, h: d.h, alpha });
      renderPromptBar(); return true;
    } catch (e) { toast(`Couldn't read ${name || 'image'}`, { kind: 'error' }); return false; }
  }
  async function addFiles(files) {
    const list = [...files].filter(f => (f.type ? isRasterMime(f.type) : /\.(png|jpe?g|webp|gif)$/i.test(f.name || '')));
    if (!list.length) return;
    const room = MAX_REFS - S.attachments.length;
    if (list.length > room) toast(`Only ${MAX_REFS} reference images fit — added the first ${Math.max(0, room)}`);
    for (const f of list.slice(0, Math.max(0, room))) await addAttachment(await IMG.fileToDataURL(f), f.name || 'pasted.png', { silent: true });
    if (S.view !== 'studio') setView('studio');
  }
  function autosize() { const ta = $('promptInput'); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 220) + 'px'; updateRunBtn(); }
  function updateRunBtn() {
    const b = $('runBtn'); const running = !!S.running;
    b.classList.toggle('stop', running);
    b.querySelector('.lbl').textContent = running ? 'Stop' : 'Run';
    $('runKbd').classList.toggle('hidden', running);
    b.disabled = !running && !$('promptInput').value.trim() && !S.attachments.length;
    b.title = running ? 'Stop generating (Esc)' : `Run (${isMac ? '⌘' : 'Ctrl'}+Enter)`;
  }
  function uploadDisclaimer() {
    return h('div.disclaimer.upload-disclaimer', null,
      h('p', null,
        "By using this feature, you confirm that you have the necessary rights to any content that you upload. Do not generate content that infringes on others' intellectual property or privacy rights. Your use of this generative AI service is subject to our Prohibited Use Policy (",
        h('a', { href: 'https://policies.google.com/terms/generative-ai/use-policy', target: '_blank', rel: 'noopener noreferrer' }, 'https://policies.google.com/terms/generative-ai/use-policy'),
        ').'),
      h('p', null,
        'Please note that uploads, including those from Google Workspace, may be used to develop and improve Google products and services in accordance with our terms (',
        h('a', { href: 'https://ai.google.dev/gemini-api/terms', target: '_blank', rel: 'noopener noreferrer' }, 'https://ai.google.dev/gemini-api/terms'),
        ').'));
  }
  function addMenu(anchor) {
    openMenu(anchor, () => h('div', null,
      mi({ icon: 'upload', label: 'Upload reference images', desc: `Up to ${MAX_REFS} · also drag-drop or paste`, onClick: () => $('filePicker').click() }),
      mi({ icon: 'ink_highlighter', label: 'Open an image to edit', desc: 'Mark up, upscale or split into layers', onClick: () => $('canvasPicker').click() }),
      h('div.sep'),
      h('div.hdr', null, 'Sample images'),
      h('div.sample-grid', null, ['hero_product.jpg', 'living_room.jpg', 'portrait_editorial.jpg', 'cafe_interior.jpg', 'poster_background.jpg', 'poster_subject_cutout.png', 'mug_cutout.png', 'slow_composite.jpg'].map(n =>
        h('button.sample' + (/png$/.test(n) ? '.checkerboard' : ''), { title: n, onclick: async () => { closeMenu(); await addAttachment(await assetDataURL(n), n); } }, h('img', { src: 'assets/' + n, alt: n })))),
      uploadDisclaimer()
    ), { side: 'top', width: 340 });
  }
  async function assetDataURL(name) { return GP3.mock ? GP3.mock.asset(name) : name; }

  function wirePrompt() {
    const ta = $('promptInput');
    ta.addEventListener('input', autosize);
    ta.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData && e.clipboardData.files || [])]; if (files.length) { e.preventDefault(); addFiles(files); }
    });
    $('runBtn').addEventListener('click', onRun);
    $('addBtn').addEventListener('click', (e) => addMenu(e.currentTarget));
    $('toolsPill').addEventListener('click', (e) => toolsMenu(e.currentTarget));
    $('quickChip').addEventListener('click', () => toggleRS(true));
    $('filePicker').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    $('canvasPicker').addEventListener('change', async (e) => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      if (f.type ? !isRasterMime(f.type) : !/\.(png|jpe?g|webp|gif)$/i.test(f.name || '')) {
        toast('Please choose a PNG, JPEG, WebP, or GIF image', { kind: 'error' });
        return;
      }
      importImage(await IMG.fileToDataURL(f), f.name, { ctas: ['edit', 'upscale', 'layers'] });
    });
    // Drag & drop files anywhere in the studio
    const studio = document.querySelector('.view-studio'); let depth = 0;
    studio.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { depth++; $('dropOverlay').classList.remove('hidden'); } });
    studio.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) $('dropOverlay').classList.add('hidden'); });
    studio.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
    studio.addEventListener('drop', (e) => { depth = 0; $('dropOverlay').classList.add('hidden'); if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
  }

  // =====================================================================================
  // 7. Conversation engine
  // =====================================================================================
  const BG_FALLBACK = {
    TRANSPARENT: 'Render the subject on a fully transparent background (PNG alpha channel), no backdrop, no shadow.',
    OPAQUE: 'Use an opaque background.',
  };
  const UPSCALE_TEXT = 'Upscale this image. Reproduce it exactly — do not add, remove or change anything; only increase resolution and fine detail.';

  /** History for multi-turn: every completed in-context user/model pair, model parts passed back unmodified. */
  function historyContents(turns) {
    const out = [];
    for (let i = 0; i < turns.length; i++) {
      const u = turns[i]; if (u.role !== 'user' || !u.ctx) continue;
      const m = turns[i + 1]; if (!m || m.role !== 'model' || m.status !== 'done' || !u.sentParts) continue;
      const mc = API.historyContent(m.parts); if (!mc) continue;
      out.push({ role: 'user', parts: u.sentParts }, mc);
    }
    return out;
  }
  function ensureReady() {
    if (S.demo || S.serverKeyReady) return true;
    showConnect(); return false;
  }

  function onRun() {
    if (S.running) { if (Date.now() - (S.running.at || 0) < 800) return; stopRun(); return; } // ignore the 2nd click of a double-click
    const ta = $('promptInput'); const text = ta.value.trim(); const atts = S.attachments.slice();
    if (!text && !atts.length) { $('promptBox').classList.add('shake'); setTimeout(() => $('promptBox').classList.remove('shake'), 400); return; }
    if (!ensureReady()) return;
    ta.value = ''; S.attachments = []; autosize(); renderPromptBar();
    sendChat({ text, attachments: atts });
  }
  function stopRun() { if (S.running) S.running.ac.abort(); }

  async function partsForAttachments(atts) {
    const parts = [];
    for (let i = 0; i < atts.length; i++) {
      const a = atts[i]; const src = await IMG.limitEdge(a.src, 3072);
      parts.push({ text: `Image ${i + 1}: ${a.name}` }, { inlineData: IMG.splitDataURL(src) });
    }
    return parts;
  }

  async function sendChat({ text, attachments, svg }) {
    const s = ST.clone(S.settings);
    const useSvg = svg !== undefined ? !!svg : (!S.maskMode && s.layerFormat === 'svg');
    const userTurn = { id: ST.uid('t'), role: 'user', kind: 'chat', text, ctx: !useSvg, ts: Date.now(),
      attachments: attachments.map(a => ({ name: a.name, src: a.src, w: a.w, h: a.h, alpha: a.alpha })),
      redo: useSvg ? { type: 'chat', text, attachments, svg: true } : { type: 'chat', text, attachments } };
    const history = historyContents(S.session.turns);
    const imgParts = await partsForAttachments(attachments);
    const bg = s.background;
    const aspect = s.aspectRatio !== 'auto' ? s.aspectRatio : attachments[0] && attachments[0].w ? IMG.closestAspectRatio(attachments[0].w, attachments[0].h) : '1:1';
    if (useSvg) {
      s.model = await svgModel();
      const rawSize = s.imageSize === '8K' ? '4K' : (s.imageSize || '2K');
      const svgSize = rawSize === '512' ? '1K' : (['1K', '2K', '4K'].includes(rawSize) ? rawSize : '2K');
      const thinkingLevel = ['MINIMAL', 'MEDIUM', 'HIGH'].includes(s.thinkingLevel) ? s.thinkingLevel : 'MEDIUM';
      const thinkingConfig = { thinkingLevel, includeThoughts: !!s.includeThoughts };
      const build = ({ preview }) => {
        if (preview) {
          const parts = [...imgParts, ...(text ? [{ text }] : [])];
          userTurn.sentParts = parts;
          const ic = { task: 'SVG_LAYERING', imageSize: svgSize };
          if (s.aspectRatio && s.aspectRatio !== 'auto') ic.aspectRatio = s.aspectRatio;
          return API.buildBody({
            contents: [{ role: 'user', parts }],
            settings: s,
            tools: false,
            generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: ic, thinkingConfig },
          });
        }
        const parts = imgParts.slice(); let t = text;
        if (bg !== 'AUTO') t = (t ? t + '\n\n' : '') + BG_FALLBACK[bg];
        if (t) parts.push({ text: t });
        userTurn.sentParts = parts;
        userTurn.ctx = true;
        if (S.running && S.running.turn) {
          S.running.turn.kind = 'chat';
          S.running.turn.ctx = true;
          S.running.turn.size = s.imageSize;
          S.running.turn.extra.format = 'png';
        }
        return API.buildBody({ contents: [...history, { role: 'user', parts }], settings: s, background: false });
      };
      return runTurn({
        userTurn,
        build,
        preview: 'task',
        kind: 'layers',
        aspect,
        size: svgSize,
        settings: s,
        label: attachments.length ? 'Reference to SVG layers' : 'Text to SVG layers',
        extra: { layers: null, composite: null, w: 0, h: 0, name: titleFrom(text || (attachments[0] && attachments[0].name) || 'svg_design'), format: 'svg' },
        after: async (mt) => {
          if (mt.badges.includes('fallback')) { mt.kind = 'chat'; mt.ctx = true; mt.extra.format = 'png'; return; }
          const markup = svgSource(mt);
          if (!markup) { mt.postError = "The API returned a flattened image without SVG layers. Try again, or turn off SVG layers."; return; }
          const flat = mt.parts.filter(p => isImagePart(p) && !p.thought && !/svg/.test(p.inlineData.mimeType)).pop();
          if (flat) {
            const c = partDataURL(flat); const fd = await IMG.size(c);
            Object.assign(mt.extra, { composite: c, w: fd.w, h: fd.h });
          } else {
            const svgUrl = 'data:image/svg+xml;base64,' + GP3.layers.encodeB64Text(markup);
            const fd = await IMG.size(svgUrl).catch(() => IMG.outputDims(aspect, svgSize));
            Object.assign(mt.extra, { composite: svgUrl, w: fd.w || 1024, h: fd.h || 1024 });
          }
          const L = await GP3.layers.parseSvg(markup, { width: mt.extra.w, height: mt.extra.h });
          mt.extra.layers = L.length ? L : null;
          if (!L.length) mt.postError = "The SVG didn't contain any layers. Try again.";
        },
      });
    }
    const build = ({ preview }) => {
      const parts = imgParts.slice(); let t = text;
      if (!preview && bg !== 'AUTO') t = (t ? t + '\n\n' : '') + BG_FALLBACK[bg];
      if (t) parts.push({ text: t });
      userTurn.sentParts = parts;
      return API.buildBody({ contents: [...history, { role: 'user', parts }], settings: s, background: !!preview });
    };
    return runTurn({ userTurn, build, preview: bg !== 'AUTO' ? 'background' : null, kind: 'chat', aspect, size: s.imageSize, settings: s, label: 'Chat turn' });
  }

  let renderQueued = new Set(); let rafId = 0;
  function scheduleRender(t) { renderQueued.add(t); if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; const q = [...renderQueued]; renderQueued.clear(); q.forEach(renderTurn); maybeStickBottom(); }); }

  /**
   * Run one model turn. `build({preview})` returns the request body; when `preview` names a preview field
   * (background | task) we try it first and, on a 400 "Unknown name", retry once with the prompt fallback.
   */
  async function runTurn({ userTurn, build, preview, kind, aspect, size, settings, extra, after, label, expectImage = true, api = 'generateContent' }) {
    const s = settings || S.settings;
    const isInteractions = api === 'interactions';
    const mt = { id: ST.uid('t'), role: 'model', kind, status: 'pending', parts: [], meta: {}, badges: [], ctx: userTurn ? userTurn.ctx : false,
      aspect: aspect || '1:1', size: size || s.imageSize, extra: extra || {}, imgMeta: {}, startedAt: Date.now(), includeThoughts: kind === 'upscale' ? false : !!s.includeThoughts, expectImage, model: s.model };
    if (userTurn) S.session.turns.push(userTurn);
    S.session.turns.push(mt);
    if (S.session.title === 'Untitled session' && userTurn && (userTurn.text || userTurn.label)) setTitle(titleFrom(userTurn.text || userTurn.label));
    renderChat(); scrollBottom(true);
    const ac = new AbortController(); S.running = { ac, turn: mt, at: Date.now() }; updateRunBtn();
    let usePreview = !!preview && !S.session.unsupported[preview];
    if (preview && !usePreview) mt.badges.push('fallback');
    const req = (body) => ({ api, body, model: s.model, baseUrl: API.cfg.baseUrl, stream: isInteractions ? false : s.stream, at: Date.now(), label: label || kind });
    const call = (body) => isInteractions
      ? API.interact(body, { signal: ac.signal, model: s.model, onUpdate: (agg) => {
        mt.status = 'streaming'; mt.parts = agg.parts; mt.meta = metaOf(agg); scanImages(mt); scheduleRender(mt);
      } })
      : API.generate(body, { stream: s.stream, signal: ac.signal, model: s.model, onUpdate: (agg) => {
        mt.status = 'streaming'; mt.parts = agg.parts; mt.meta = metaOf(agg); scanImages(mt); scheduleRender(mt);
      } });
    let body;
    try {
      body = build({ preview: usePreview }); S.lastReq = req(body);
      let agg;
      try { agg = await call(body); }
      catch (e) {
        if (!isInteractions && usePreview && e.kind === 'unknown_field' && String(e.field || e.message).includes(preview)) {
          S.session.unsupported[preview] = true; mt.badges.push('fallback'); mt.parts = []; mt.meta = {};
          body = build({ preview: false }); S.lastReq = req(body);
          agg = await call(body);
        } else throw e;
      }
      mt.parts = agg.parts; mt.meta = metaOf(agg); mt.status = 'done';
      scanImages(mt);
      if (after) { try { await after(mt, agg); } catch (e) { console.warn('post-process failed', e); mt.postError = e.message; } }
    } catch (e) {
      if (e && e.kind === 'aborted') mt.status = 'stopped';
      else { mt.status = 'error'; mt.error = { kind: e.kind || 'unknown', status: e.status || 0, code: e.code || '', message: e.message || String(e), field: e.field || '', reason: e.reason || '', fieldViolations: e.fieldViolations || [], raw: e.raw || null, model: s.model, size: mt.size }; }
    } finally {
      mt.finishedAt = Date.now(); if (S.running && S.running.turn === mt) S.running = null;
      updateRunBtn(); renderTurn(mt); maybeStickBottom(); autosave();
    }
    return mt;
  }
  function metaOf(agg) {
    return { grounding: agg.groundingMetadata, url: agg.urlContextMetadata, usage: agg.usageMetadata, modelVersion: API.publicModel(agg.modelVersion), responseId: agg.responseId,
      finishReason: agg.finishReason, finishMessage: agg.finishMessage, promptFeedback: agg.promptFeedback, latencyMs: agg.latencyMs, ttfbMs: agg.ttfbMs, citation: agg.citationMetadata,
      interaction: agg.interaction || null };
  }

  // Image part → object URL (cached) for display; data URL for re-sending.
  const urlCache = new WeakMap();
  function partURL(p) {
    if (urlCache.has(p)) return urlCache.get(p);
    let u;
    try {
      const bin = atob(p.inlineData.data); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      u = URL.createObjectURL(new Blob([arr], { type: p.inlineData.mimeType }));
    } catch (e) { u = IMG.b64ToDataURL(p.inlineData.mimeType, p.inlineData.data); }
    urlCache.set(p, u); return u;
  }
  function partDataURL(p) { return IMG.b64ToDataURL(p.inlineData.mimeType, p.inlineData.data); }
  function isImagePart(p) { return !!(p && p.inlineData && isRasterMime(p.inlineData.mimeType)); }

  /** Compute dims + alpha for each image part once, then re-render the turn. */
  function scanImages(t) {
    t.imgMeta = t.imgMeta || {};
    t.parts.forEach((p, i) => {
      if (!isImagePart(p) || t.imgMeta[i]) return;
      t.imgMeta[i] = { pending: true };
      const src = partURL(p);
      Promise.all([IMG.size(src), p.inlineData.mimeType === 'image/png' || p.inlineData.mimeType === 'image/webp' ? IMG.hasAlpha(src) : false])
        .then(([d, alpha]) => { t.imgMeta[i] = { w: d.w, h: d.h, alpha }; scheduleRender(t); autosave(); })
        .catch(() => { t.imgMeta[i] = { w: 0, h: 0, alpha: false }; });
    });
  }

  function retryTurn(mt) {
    const i = S.session.turns.indexOf(mt); if (i < 0) return;
    const u = S.session.turns[i - 1]; const redo = u && u.role === 'user' ? u.redo : mt.redo;
    if (!redo) { toast("This turn can't be retried"); return; }
    S.session.turns.splice(u && u.role === 'user' ? i - 1 : i, u && u.role === 'user' ? 2 : 1);
    renderChat();
    if (redo.type === 'chat') return sendChat({ text: redo.text, attachments: redo.attachments || [], svg: redo.svg });
    if (redo.type === 'upscale') return upscale(redo.src, redo.name, redo.tier);
    if (redo.type === 'layers') return splitLayers(redo.src, redo.name, redo.count, redo.format || 'png');
    if (redo.type === 'edit') return editWithPayload(redo.src, redo.name, redo.payload);
  }
  function deleteTurn(mt) {
    const i = S.session.turns.indexOf(mt); if (i < 0) return;
    const u = S.session.turns[i - 1]; const pair = u && u.role === 'user';
    S.session.turns.splice(pair ? i - 1 : i, pair ? 2 : 1); renderChat(); autosave();
  }

  // =====================================================================================
  // 8. Image actions
  // =====================================================================================
  function imageName(t, idx, ext) { return `nano_banana_${slug(S.session.title)}_${(S.session.turns.indexOf(t) + 1)}${idx ? '_' + idx : ''}.${ext}`; }

  async function downloadImage(src, name, { as } = {}) {
    if (as === 'png-white') return IMG.download(await IMG.flatten(src, '#ffffff', 'image/png'), name.replace(/\.\w+$/, '_white.png'));
    if (as === 'jpeg') return IMG.download(await IMG.flatten(src, '#ffffff', 'image/jpeg'), name.replace(/\.\w+$/, '.jpg'));
    return IMG.download(src, name);
  }
  function downloadMenu(anchor, src, name, meta) {
    openMenu(anchor, () => h('div', null, h('div.hdr', null, 'Download as'),
      mi({ icon: h('span.swatch.checker'), label: 'PNG (transparent)', desc: `Keeps alpha${meta && meta.w ? ' · ' + dims(meta.w, meta.h) : ''}`, onClick: () => downloadImage(src, name) }),
      mi({ icon: h('span.swatch.white'), label: 'PNG on white', desc: 'Flattened onto #FFFFFF', onClick: () => downloadImage(src, name, { as: 'png-white' }) }),
      mi({ icon: h('span.swatch.white'), label: 'JPEG', desc: 'Smallest file · white background', onClick: () => downloadImage(src, name, { as: 'jpeg' }) })), { align: 'end', width: 260 });
  }

  function openViewer(o) {
    if (GP3.viewer && GP3.viewer.open) return GP3.viewer.open(o);
    if (o && typeof o.src === 'string') {
      const m = /^data:([^;,]+)/i.exec(o.src);
      if (m && !isRasterMime(m[1])) return;
      window.open(o.src, '_blank', 'noopener,noreferrer');
    }
  }

  function useAsReference(dataURL, name) {
    addAttachment(dataURL, name).then(ok => { if (ok) $('promptInput').focus(); });
  }

  /** Put an existing image on the canvas (no API call) so it can be edited, upscaled or split. */
  async function importImage(dataURL, name, { ctas } = {}) {
    if (S.view !== 'studio') setView('studio');
    const { mimeType, data } = IMG.splitDataURL(dataURL);
    const t = { id: ST.uid('t'), role: 'model', kind: 'import', status: 'done', parts: [{ inlineData: { mimeType, data } }], meta: {}, badges: [], ctx: false,
      imgMeta: {}, extra: { name, ctas: ctas || ['edit', 'upscale', 'layers'] }, startedAt: Date.now() };
    S.session.turns.push(t); scanImages(t);
    if (S.session.title === 'Untitled session') setTitle(name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' '));
    renderChat(); scrollBottom(true); autosave();
    return t;
  }

  // ---- Upscale -------------------------------------------------------------------------
  function upscaleMenu(anchor, src, name, meta) {
    const sw = meta && meta.w || 0, sh = meta && meta.h || 0; const a = sw ? IMG.closestAspectRatio(sw, sh) : '1:1';
    openMenu(anchor, () => h('div.up-menu', null,
      h('div.hdr.row', null, h('span.grow', null, 'Upscale'), sw ? h('span.t-label.t-var', null, 'from ' + dims(sw, sh)) : null),
      [['2K', 'Sharper for web and slides'], ['4K', 'Print and hero assets'], ['8K', 'Large format · may be rejected']].map(([t, desc]) => {
        const d = IMG.outputDims(a, t); const tooSmall = sw && Math.max(d.w, d.h) <= Math.max(sw, sh);
        return mi({ icon: h('span.tier' + (t === '8K' ? '.exp' : ''), null, t), label: h('span.row.gap-6', null, dims(d.w, d.h), t === '8K' ? h('span.badge.amber', null, 'Experimental') : null),
          desc: tooSmall ? 'Already at or above this size' : desc, disabled: tooSmall, onClick: () => upscale(src, name, t) });
      }),
      h('div.sep'),
      h('div.menu-note', null, ic('verified', 'xs'), h('span', null, 'Faithful — reproduces the image exactly; only resolution and fine detail increase. Your prompt box is left untouched.'))), { align: 'end', width: 320 });
  }
  async function upscale(src, name, tier) {
    if (!ensureReady()) return;
    if (S.view !== 'studio') setView('studio');
    const dataURL = src.startsWith('blob:') ? await blobToDataURL(src) : src;
    const d = await IMG.size(dataURL); const aspect = IMG.closestAspectRatio(d.w, d.h);
    const userTurn = { id: ST.uid('t'), role: 'user', kind: 'upscale', text: '', label: `Upscale to ${tier}`, ctx: false, ts: Date.now(),
      attachments: [{ name, src: dataURL, w: d.w, h: d.h }], redo: { type: 'upscale', src: dataURL, name, tier } };
    const inline = IMG.splitDataURL(await IMG.limitEdge(dataURL, 3072));
    const build = ({ preview }) => {
      const parts = preview ? [{ inlineData: inline }] : [{ inlineData: inline }, { text: UPSCALE_TEXT }];
      userTurn.sentParts = parts;
      return { contents: [{ role: 'user', parts }], generationConfig: preview
        ? { responseModalities: ['IMAGE'], imageConfig: { task: 'UPSCALE', aspectRatio: aspect, imageSize: tier } }
        : { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: aspect, imageSize: tier }, thinkingConfig: { thinkingLevel: 'MINIMAL' } } };
    };
    const s = Object.assign(ST.clone(S.settings), { includeThoughts: false });
    return runTurn({ userTurn, build, preview: 'task', kind: 'upscale', aspect, size: tier, settings: s, label: `Upscale to ${tier}`,
      extra: { upscale: { before: dataURL, bw: d.w, bh: d.h, tier, name } } });
  }
  async function blobToDataURL(u) { const b = await (await fetch(u)).blob(); return IMG.fileToDataURL(b); }

  // ---- Layers --------------------------------------------------------------------------
  function fallbackLayersPrompt(count) {
    const n = count === 'auto' ? 'between 3 and 6' : String(count);
    return `Decompose this image into ${n} separate layers for editing. First output a clean background plate with every foreground object removed and the area behind them reconstructed. Then output each foreground object (and each text block) as its own image on a fully transparent background, at the same canvas size and position as in the original, so the layers stack back into the original exactly. Before each image, write one line of text in the form "Layer: <short name>". Background first.`;
  }
  function parseLayers(parts) {
    if (GP3.layers && GP3.layers.parse) { try { return GP3.layers.parse(parts) || []; } catch (e) { console.warn('layers.parse failed', e); } }
    const out = []; let name = null;
    parts.forEach(p => { if (p.thought) return; if (typeof p.text === 'string') { const m = /Layer:\s*([^\n]+)/i.exec(p.text); if (m) name = m[1].trim(); } else if (isImagePart(p)) { out.push({ name: name || `Layer ${out.length + 1}`, src: partDataURL(p), mimeType: p.inlineData.mimeType }); name = null; } });
    return out;
  }
  async function svgModel() { return S.settings.model; }
  function svgSource(t) {
    const raw = GP3.layers && GP3.layers.svgFromParts ? GP3.layers.svgFromParts(t.parts) : null;
    if (!raw) return null;
    return GP3.layers && GP3.layers.sanitizeSvgMarkup ? GP3.layers.sanitizeSvgMarkup(raw) : raw;
  }
  async function splitLayers(src, name, count = 'auto', format) {
    if (!ensureReady()) return;
    if (S.view !== 'studio') setView('studio');
    const svg = (format || S.settings.layerFormat) === 'svg';
    const dataURL = src.startsWith('blob:') ? await blobToDataURL(src) : src;
    const d = await IMG.size(dataURL); const aspect = IMG.closestAspectRatio(d.w, d.h); const s = ST.clone(S.settings);
    if (svg) s.model = await svgModel();
    const prompt = GP3.layers && GP3.layers.buildPrompt ? GP3.layers.buildPrompt({ count }) : fallbackLayersPrompt(count);
    const svgPrompt = GP3.layers && GP3.layers.buildSvgPrompt ? GP3.layers.buildSvgPrompt({ count }) : 'Split the attached image into separate, editable SVG layers.';
    const countLabel = count === 'auto' ? 'Auto' : count;
    const userTurn = { id: ST.uid('t'), role: 'user', kind: 'layers', text: '', label: `Split into ${svg ? 'SVG ' : ''}layers · ${countLabel}`, ctx: false, ts: Date.now(),
      attachments: [{ name, src: dataURL, w: d.w, h: d.h }], redo: { type: 'layers', src: dataURL, name, count, format: svg ? 'svg' : 'png' } };
    const inline = IMG.splitDataURL(await IMG.limitEdge(dataURL, 3072));
    const size = s.imageSize === '8K' ? '4K' : s.imageSize;
    const svgSize = size === '512' ? '1K' : size; // SVG layering accepts 1K, 2K and 4K
    const thinkingConfig = { thinkingLevel: s.thinkingLevel, includeThoughts: !!s.includeThoughts };
    const build = ({ preview }) => {
      if (svg && preview) { // single fresh turn, no tools: SVG_LAYERING rejects history and tools
        const parts = [{ inlineData: inline }, { text: svgPrompt }]; userTurn.sentParts = parts;
        return { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { task: 'SVG_LAYERING', aspectRatio: aspect, imageSize: svgSize }, thinkingConfig } };
      }
      const parts = [{ inlineData: inline }, { text: prompt }]; userTurn.sentParts = parts;
      return { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: aspect, imageSize: size }, thinkingConfig } };
    };
    return runTurn({ userTurn, build, preview: svg ? 'task' : null, kind: 'layers', aspect, size: svg ? svgSize : size, settings: s, label: svg ? 'Split into SVG layers' : 'Split into layers',
      extra: { layers: null, composite: dataURL, w: d.w, h: d.h, name, format: svg ? 'svg' : 'png' },
      after: async (mt) => {
        const sentSvg = svg && !mt.badges.includes('fallback');
        if (sentSvg) {
          const markup = svgSource(mt);
          if (!markup) { mt.postError = "The API returned a flattened image without SVG layers. Try again, or turn off SVG layers."; return; }
          const flat = mt.parts.filter(p => isImagePart(p) && !p.thought && !/svg/.test(p.inlineData.mimeType)).pop();
          if (flat) { const c = partDataURL(flat); const fd = await IMG.size(c); Object.assign(mt.extra, { composite: c, w: fd.w, h: fd.h }); }
          const L = await GP3.layers.parseSvg(markup, { width: mt.extra.w, height: mt.extra.h });
          mt.extra.layers = L.length ? L : null; if (!L.length) mt.postError = "The SVG didn't contain any layers. Try again.";
          return;
        }
        mt.extra.format = 'png';
        const L = parseLayers(mt.parts); mt.extra.layers = L.length ? L : null; if (!L.length) mt.postError = "The model didn't return any layers. Try again, or pick a fixed layer count.";
      } });
  }
  function openLayers(t) {
    const L = t.extra.layers; if (!L || !L.length) return;
    if (!(GP3.layers && GP3.layers.open)) { toast('Layer editor is not available in this build'); return; }
    const origSvg = t.extra.format === 'svg' ? svgSource(t) : null;
    const ownerSession = S.session;
    const syncEdits = (meta, comp) => {
      if (!meta || meta.ready === false) return;
      const seq = (t._editSeq = (t._editSeq || 0) + 1);
      if (meta.edited) {
        t.extra.edited = true;
        t.extra.editedSvg = meta.svg || null;
        t.extra.svgState = meta.svgState || null;
        if (comp || meta.compositeDataURL) t.extra.editedComposite = comp || meta.compositeDataURL;
        renderTurn(t); autosave(ownerSession);
        if (meta.compositePromise && typeof meta.compositePromise.then === 'function') {
          meta.compositePromise.then((url) => {
            if (t._editSeq !== seq || !url || !t.extra.edited) return;
            t.extra.editedComposite = url;
            renderTurn(t); autosave(ownerSession);
          }).catch(() => {});
        }
      } else if (t.extra.edited && t.extra.format === 'svg') {
        delete t.extra.edited;
        delete t.extra.editedSvg;
        delete t.extra.svgState;
        delete t.extra.editedComposite;
        renderTurn(t); autosave(ownerSession);
      }
    };
    GP3.layers.open({
      layers: L, name: t.extra.name || 'layers', width: t.extra.w, height: t.extra.h,
      svg: t.extra.format === 'svg' ? (t.extra.editedSvg || origSvg) : null,
      originalSvg: origSvg,
      svgState: t.extra.svgState || null,
      onUseInPrompt: (compositeDataURL, layers, meta) => {
        syncEdits(meta, compositeDataURL);
        addAttachment(compositeDataURL, `${slug(t.extra.name)}_layers.png`).then(() => $('promptInput').focus());
      },
      onClose: (meta) => { if (meta && meta.reason !== 'use') syncEdits(meta, null); },
    });
  }

  // ---- Edit with markup ----------------------------------------------------------------
  function openEditor(dataURL, name) {
    if (!(GP3.editor && GP3.editor.open)) { toast('Mask editor is not available in this build'); return; }
    if (!ensureReady()) return;
    S.maskMode = true; renderRS(); renderPromptBar();
    GP3.editor.open({
      src: dataURL,
      name,
      imageSize: S.settings.imageSize,
      onSizeChange: (sz) => setSetting('imageSize', sz),
      onStrictChange: (on) => {
        const next = !!on;
        if (S.maskMode !== next) { S.maskMode = next; renderRS(); renderPromptBar(); }
      },
      onClose: () => {
        if (S.maskMode) { S.maskMode = false; renderRS(); renderPromptBar(); }
      },
      onSubmit: async (payload) => {
        const mt = await editWithPayload(dataURL, name, payload);
        if (mt.status === 'error') throw new Error(errorCopy(mt.error).title);
        if (mt.status === 'stopped') throw new Error('Stopped');
        return mt;
      },
    });
  }
  async function editWithPayload(src, name, payload) {
    if (S.view !== 'studio') setView('studio');
    const dataURL = src.startsWith('blob:') ? await blobToDataURL(src) : src;
    const s = ST.clone(S.settings);
    const strict = !!(payload.strict && payload.hasMask && payload.maskDataURL);

    if (strict) {
      // Native Gemini Interactions API hard-masking:
      // Pass the original lossless dataURL so prepareMaskInputs() bakes EXIF orientation, matches base + lossless RGB
      // white-on-black PNG mask to identical dims (512..2K patch budget, <=8:1), and encodes lossless PNG without an
      // intermediate JPEG round-trip; clamp output size to <=2K, and disable SVG layering.
      const prepared = await IMG.prepareMaskInputs(dataURL || payload.baseDataURL, payload.maskDataURL);
      const maskSize = API.clampMaskSize(payload.imageSize || s.imageSize);
      s.aspectRatio = IMG.closestAspectRatio(prepared.w, prepared.h);
      s.imageSize = maskSize;
      s.layerFormat = 'png';

      const texts = [payload.prompt, payload.instruction].map(x => (x || '').trim()).filter(Boolean);
      const editPrompt = texts.join('\n\n') || 'Apply the requested edit inside the masked region.';
      const userTurn = {
        id: ST.uid('t'), role: 'user', kind: 'edit', text: payload.prompt || '', label: 'Edit · strict mask', ctx: false, ts: Date.now(),
        attachments: [
          { name, src: prepared.baseDataURL, w: prepared.w, h: prepared.h },
          { name: 'mask.png', src: prepared.maskDataURL, w: prepared.w, h: prepared.h },
        ],
        redo: { type: 'edit', src: prepared.baseDataURL, name, payload: Object.assign({}, payload, { baseDataURL: prepared.baseDataURL, maskDataURL: prepared.maskDataURL, imageSize: maskSize }) },
      };
      const build = () => API.buildInteractionBody({
        prompt: editPrompt,
        base: prepared.base,
        mask: prepared.mask,
        settings: s,
        aspectRatio: s.aspectRatio,
        imageSize: maskSize,
        model: s.model,
      });
      return runTurn({
        userTurn, build, api: 'interactions', preview: null, kind: 'edit',
        aspect: s.aspectRatio, size: maskSize, settings: s, label: 'Edit · strict mask',
        extra: { edit: { original: prepared.baseDataURL, mask: prepared.maskDataURL, strict: true, view: 'result', marks: (payload.marks || []).length, w: prepared.w, h: prepared.h, resized: prepared.resized } },
      });
    }

    const baked = payload.baseDataURL
      ? { dataURL: payload.baseDataURL, w: payload.width, h: payload.height }
      : await IMG.bakeExifOrientation(dataURL);
    const d = baked.w && baked.h ? { w: baked.w, h: baked.h } : await IMG.size(baked.dataURL);
    s.aspectRatio = IMG.closestAspectRatio(d.w, d.h);
    const userTurn = { id: ST.uid('t'), role: 'user', kind: 'edit', text: payload.prompt || '', label: 'Edit with markup', ctx: true, ts: Date.now(),
      attachments: [{ name: 'markup_' + name, src: payload.annotatedDataURL || baked.dataURL, w: d.w, h: d.h }], redo: { type: 'edit', src: baked.dataURL, name, payload } };
    const orig = IMG.splitDataURL(await IMG.limitEdge(baked.dataURL, 3072));
    const ann = payload.annotatedDataURL ? IMG.splitDataURL(await IMG.limitEdge(payload.annotatedDataURL, 3072)) : null;
    const history = historyContents(S.session.turns);
    const texts = [payload.instruction, payload.prompt].map(x => (x || '').trim()).filter(Boolean);
    if (!texts.length) texts.push('Apply the marked edits.');
    const bg = s.background;
    const build = ({ preview }) => {
      const parts = [{ text: `Image 1: ${name}` }, { inlineData: orig }];
      if (ann) parts.push({ text: `Image 2: ${name} (annotated copy, guide only — the marks must not appear in the output)` }, { inlineData: ann });
      const tx = texts.slice();
      if (!preview && bg !== 'AUTO') tx[tx.length - 1] += '\n\n' + BG_FALLBACK[bg];
      tx.forEach(t => parts.push({ text: t })); userTurn.sentParts = parts;
      return API.buildBody({ contents: [...history, { role: 'user', parts }], settings: s, background: !!preview });
    };
    return runTurn({ userTurn, build, preview: bg !== 'AUTO' ? 'background' : null, kind: 'edit', aspect: s.aspectRatio, size: s.imageSize, settings: s, label: 'Edit with markup',
      extra: { edit: { original: baked.dataURL, mask: null, strict: false, view: 'result', marks: (payload.marks || []).length } } });
  }

  // ---- Clipboard ----------------------------------------------------------------------
  async function copyImage(src) {
    try {
      const png = /^data:image\/png|blob:/.test(src) ? await IMG.toBlob(src) : await IMG.toBlob(await IMG.flatten(src, '#fff', 'image/png'));
      const blob = png.type === 'image/png' ? png : await IMG.toBlob(await IMG.flatten(src, '#fff', 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); toast('Image copied', { kind: 'ok' });
    } catch (e) { toast("Couldn't copy the image in this browser", { kind: 'error' }); }
  }

  // =====================================================================================
  // 9. Turn rendering
  // =====================================================================================
  const turnEls = new Map();
  let stick = true;

  function renderChat() {
    const inner = $('chatInner'); inner.innerHTML = ''; turnEls.clear();
    const empty = !S.session.turns.length; $('chat').classList.toggle('empty', empty);
    if (empty) { inner.appendChild(emptyState()); return; }
    S.session.turns.forEach(t => { const el = buildTurn(t); turnEls.set(t.id, el); inner.appendChild(el); });
  }
  function renderTurn(t) {
    const old = turnEls.get(t.id); if (!old || !old.isConnected) return;
    const el = buildTurn(t); old.replaceWith(el); turnEls.set(t.id, el);
  }
  function buildTurn(t) { try { return t.role === 'user' ? buildUser(t) : buildModel(t); } catch (e) { console.error('render failed', e); return h('div.turn.callout.error', null, ic('error', 'sm'), h('div', null, 'This turn could not be displayed.')); } }
  function scrollBottom(force) { const c = $('chat'); if (force || stick) c.scrollTop = c.scrollHeight; if (force) stick = true; }
  function maybeStickBottom() { if (stick) scrollBottom(); }

  /** Display box for an image of w×h: long side ≤ 560 wide / 520 tall. */
  function fitBox(w, hh, maxW = 560, maxH = 520) { const r = w / hh; let W = Math.min(maxW, maxH * r); return { width: Math.round(W) + 'px', aspectRatio: `${w} / ${hh}`, maxWidth: '100%' }; }
  function ovBtn(icon, title, onClick, cls) {
    return h('button.ov-btn' + (cls ? '.' + cls : ''), { title, 'aria-label': title, onclick: (e) => { e.stopPropagation(); onClick(e); } }, ic(icon, 'sm'));
  }

  // ---- Empty state ----
  function emptyState() {
    const mark = h('div.empty-mark', { html: '<svg width="40" height="40"><use href="#gp-mark"/></svg>' });
    const picks = ['t2i', 'transparent', 'mask', 'layers'].map(id => RECIPES.find(r => r.id === id)).filter(Boolean);
    return h('div.empty', null, mark,
      h('h2.empty-title', null, 'What will you create?'),
      h('div.starters', null, picks.map(r => h('button.starter', { onclick: () => applyRecipe(r) },
        h('div.starter-art' + (r.checker ? '.checkerboard' : ''), null, h('img', { src: 'assets/' + r.art, alt: '', class: r.layered ? 'top' : '' })),
        h('div.starter-txt', null, h('div.t-body-medium', null, r.title), h('div.t-label.t-var', null, r.short || r.desc))))),
      h('button.link-btn.empty-more', { onclick: () => setView('explore') }, 'See all examples', ic('arrow_forward', 'xs')),
      S.demo ? h('div.demo-note', null, ic('science', 'xs'), h('span', null, 'Demo mode — responses are samples. Add ', h('code', null, 'demo:403'), ', ', h('code', null, 'demo:429'), ' or ', h('code', null, 'demo:safety'), ' to a prompt to preview error handling.')) : null);
  }

  // ---- User turn ----
  const KIND_ICON = { upscale: 'high_res', layers: 'layers', edit: 'ink_highlighter', chat: 'chat' };
  function buildUser(t) {
    const atts = t.attachments || [];
    const el = h('div.turn.turn-user', { dataset: { id: t.id } });
    if (atts.length) el.appendChild(h('div.u-atts' + (atts.length > 4 ? '.many' : ''), null, atts.map((a, i) => h('button.u-att' + (a.alpha ? '.checkerboard' : ''), {
      title: `Image ${i + 1}: ${a.name}`, onclick: () => openViewer({ src: a.src, name: a.name, meta: a.w ? dims(a.w, a.h) : '', alpha: !!a.alpha }),
    }, h('img', { src: a.src, alt: a.name }), atts.length > 1 && t.kind === 'chat' ? h('span.att-n', null, String(i + 1)) : null))));
    if (t.kind !== 'chat' && t.label) el.appendChild(h('div.u-chip', null, ic(KIND_ICON[t.kind] || 'bolt', 'xs'), t.label));
    if (t.text) el.appendChild(h('div.bubble', null, tokenized(t.text, atts)));
    el.appendChild(h('div.u-actions', null,
      t.text ? h('button.btn-icon.sm', { title: 'Copy prompt', onclick: () => copyText(t.text) }, ic('content_copy', 'xs')) : null,
      t.kind === 'chat' ? h('button.btn-icon.sm', { title: 'Reuse prompt and images', onclick: () => reuseTurn(t) }, ic('edit_note', 'xs')) : null));
    return el;
  }
  function tokenized(text, atts) {
    const names = (atts || []).map(a => a.name).filter(Boolean).sort((a, b) => b.length - a.length);
    if (!names.length) return text;
    const re = new RegExp('(' + names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + '|Image \\d+)', 'g');
    return text.split(re).map((seg, i) => (i % 2 ? h('span.token', null, ic('image', 'xs'), seg) : seg));
  }
  function reuseTurn(t) {
    $('promptInput').value = t.text || ''; autosize();
    S.attachments = []; (t.attachments || []).forEach(a => S.attachments.push({ id: ST.uid('a'), name: a.name, src: a.src, mime: IMG.splitDataURL(a.src).mimeType, w: a.w, h: a.h, alpha: a.alpha }));
    renderPromptBar(); $('promptInput').focus();
  }
  function copyText(s) { (navigator.clipboard ? navigator.clipboard.writeText(s) : Promise.reject()).then(() => toast('Copied', { kind: 'ok' }), () => toast("Couldn't access the clipboard", { kind: 'error' })); }

  // ---- Model turn ----
  function buildModel(t) {
    const el = h('div.turn.turn-model', { dataset: { id: t.id, status: t.status, kind: t.kind } });
    const live = t.status === 'pending' || t.status === 'streaming';
    const thoughts = t.parts.filter(p => p.thought && typeof p.text === 'string');
    const body = t.parts.filter(p => !p.thought);
    const hasImage = body.some(isImagePart);
    const hasOutput = hasImage || body.some(p => (typeof p.text === 'string' && p.text.trim()) || p.executableCode);

    // Header row
    const head = h('div.mt-head');
    const kh = kindHeader(t); if (kh) head.appendChild(kh);
    if (thoughts.length || thoughtImgs0(t) || (live && !hasOutput)) {
      const open = live && !hasOutput ? true : !!t._thoughtsOpen;
      const thinkingNow = live && !hasOutput;
      const lastTitle = thoughts.length ? ([...thoughts.map(p => p.text).join('\n').matchAll(/\*\*([^*]+)\*\*/g)].pop() || [])[1] || '' : '';
      head.appendChild(h('button.thought-toggle' + (thinkingNow ? '.live' : ''), {
        onclick: () => { if (thinkingNow) return; t._thoughtsOpen = !t._thoughtsOpen; renderTurn(t); }, 'aria-expanded': String(open),
      }, ic('auto_awesome', 'xs'), h('span.tt-l' + (thinkingNow ? '.shimmer-text' : ''), null, thinkingNow ? (lastTitle || (t.includeThoughts ? 'Thinking' : 'Generating')) : 'Thought'),
      thinkingNow ? null : ic(open ? 'expand_less' : 'expand_more', 'xs')));
    }
    const nCode = body.filter(p => p.executableCode).length;
    if (nCode) head.appendChild(h('span.act-chip', null, ic('terminal', 'xs'), `Ran code ${nCode}×`));
    if (t.meta.grounding && (t.meta.grounding.webSearchQueries || []).length) head.appendChild(h('span.act-chip', null, ic('travel_explore', 'xs'), `Searched ${(t.meta.grounding.webSearchQueries || []).length}×`));
    if (t.badges.includes('fallback')) head.appendChild(tooltip(h('span.badge.neutral.fb-badge', null, 'Prompt fallback · API field not live yet'),
      t.kind === 'upscale' ? 'imageConfig.task: "UPSCALE" was rejected by the API, so this request used a faithful-upscale prompt instead. The playground will try the field again in new sessions.'
        : t.kind === 'layers' ? 'imageConfig.task: "SVG_LAYERING" was rejected by the API, so this request split the image into PNG layers with a prompt instead. The playground will try the field again in new sessions.'
        : 'imageConfig.background was rejected by the API, so this request steered the background with a prompt instruction. The playground will try the field again in new sessions.'));
    if (head.childNodes.length) el.appendChild(head);

    // Thoughts
    const thoughtImgs = t.parts.filter(p => p.thought && isImagePart(p));
    if ((thoughts.length || thoughtImgs.length) && (live && !hasOutput || t._thoughtsOpen)) {
      const tb = h('div.thought-body.md', { html: md(thoughts.map(p => p.text).join('\n\n')) });
      if (thoughtImgs.length) tb.appendChild(h('div.thought-imgs', null, thoughtImgs.map(p => h('img', { src: partURL(p), alt: 'Draft from thinking', title: 'Draft image from thinking', onclick: () => openViewer({ src: partURL(p), name: 'thought_draft.png' }) }))));
      el.appendChild(tb);
    }

    // Body parts
    const out = h('div.mt-body'); let textBuf = '';
    const flush = () => { if (textBuf.trim()) out.appendChild(h('div.mt-text.md', { html: md(textBuf) })); textBuf = ''; };
    let layersDone = false; const liveLayers = t.kind === 'layers' && !t.extra.layers;
    for (let i = 0; i < t.parts.length; i++) {
      const p = t.parts[i]; if (p.thought || p.toolCall || p.toolResponse) continue; // server-side tool invocation parts: kept in data/inspector, not shown inline
      if (typeof p.text === 'string' && Object.keys(p).every(k => k === 'text' || k === 'thoughtSignature')) {
        textBuf += t.kind === 'layers' ? p.text.replace(/^\s*Layer:[^\n]*\n?/gim, '') : p.text; continue;
      }
      flush();
      if (isImagePart(p)) {
        if (t.kind === 'upscale' && t.extra.upscale) out.appendChild(upscaleResult(t, i, p));
        else if (t.kind === 'layers' && t.extra.layers) { if (!layersDone) { out.appendChild(layersResult(t)); layersDone = true; } }
        else if (liveLayers) { /* collected below as a progressive strip */ }
        else if (t.kind === 'edit' && t.extra.edit && t.extra.edit.strict) out.appendChild(editResult(t, i, p));
        else out.appendChild(imageCard(t, i, p));
      } else if (p.inlineData) out.appendChild(h('div.file-chip', null, ic('draft', 'xs'), `${p.inlineData.mimeType} · ${fmtBytes(Math.round(p.inlineData.data.length * 0.75))}`));
      else if (p.executableCode) { const nx = t.parts[i + 1]; const res = nx && nx.codeExecutionResult ? nx : null; out.appendChild(codeStep(t, i, p, res, live && !res)); if (res) i++; }
      else if (p.codeExecutionResult) out.appendChild(codeStep(t, i, null, p, false));
      else out.appendChild(unknownPart(t, i, p));
    }
    flush();
    if (t.kind === 'layers' && t.extra.layers && !layersDone) { out.appendChild(layersResult(t)); layersDone = true; }
    if (liveLayers && body.some(isImagePart)) out.appendChild(liveLayerStrip(t));
    if (live && t.expectImage && (!hasImage || liveLayers)) out.appendChild(placeholder(t));
    if (out.childNodes.length) el.appendChild(out);

    if (t.kind === 'import' && t.extra.ctas) el.appendChild(importCtas(t));
    if (t.meta.grounding) el.appendChild(groundingBlock(t.meta.grounding));
    if (t.meta.url && (t.meta.url.urlMetadata || []).length) el.appendChild(urlBlock(t.meta.url));
    const fin = finishCallout(t, hasImage); if (fin) el.appendChild(fin);
    if (t.status === 'error' && t.error) el.appendChild(errorCallout(t));
    if (t.status === 'stopped') el.appendChild(h('div.stopped-note', null, ic('stop_circle', 'xs'), 'Stopped')); // retry lives in the turn's action bar
    if (t.postError) el.appendChild(h('div.callout.warn', null, ic('warning', 'sm'), h('div', null, 'Post-processing failed: ' + t.postError)));
    if (!live && t.kind !== 'import') el.appendChild(footer(t, hasImage));
    return el;
  }

  function thoughtImgs0(t) { return t.parts.some(p => p.thought && isImagePart(p)); }
  function kindHeader(t) {
    if (t.kind === 'upscale' && t.extra.upscale) return h('span.kind-h', null, ic('high_res', 'xs'), `Upscaled with ${modelName(t.model || S.settings.model)} · no edits`, h('span.badge.neutral', null, `Upscaled · ${t.extra.upscale.tier}`));
    if (t.kind === 'import') return h('span.kind-h', null, ic('upload', 'xs'), 'Opened ', h('span.t-code', null, t.extra.name || 'image'), h('span.badge.neutral', null, 'Not sent to the model'));
    if (t.kind === 'layers') return h('span.kind-h', null, ic('layers', 'xs'), t.extra.format === 'svg' ? 'SVG layers' : 'Layer decomposition',
      t.extra.format === 'svg' && t.model ? h('span.badge.neutral.t-code', null, t.model) : null, t.extra.edited ? h('span.badge.purple', null, 'Edited') : null);
    if (t.kind === 'edit' && t.extra.edit) return h('span.kind-h', null, ic('ink_highlighter', 'xs'), 'Edited with markup', t.extra.edit.strict ? h('span.badge.purple', null, 'Strict mask') : null);
    return null;
  }

  function placeholder(t) {
    const [x, y] = (t.aspect || '1:1').split(':').map(Number); const r = x / y;
    const W = 520, H = 480; let w = W, hh = W / r; if (hh > H) { hh = H; w = H * r; }
    const d = IMG.outputDims(t.aspect, t.size === '8K' ? '8K' : t.size);
    const label = t.kind === 'upscale' ? `Upscaling to ${t.size} · ${dims(d.w, d.h)}` : t.kind === 'layers' ? (t.extra.format === 'svg' && !t.badges.includes('fallback') ? 'Building SVG layers · this can take a few minutes' : 'Separating layers…') : `Generating · ${t.aspect} · ${t.size}`;
    return h('div.ph', { style: { width: Math.round(w) + 'px', height: Math.round(hh) + 'px' } }, h('div.ph-shimmer'), h('div.ph-label', null, h('span.ph-dot'), label));
  }

  // ---- Image card ----
  function metaLine(m, p) { const fmt = (p.inlineData.mimeType || '').split('/')[1].toUpperCase().replace('JPEG', 'JPEG'); return (m && m.w ? dims(m.w, m.h) + ' · ' : '') + fmt + (m && m.alpha ? ' · Transparent' : ''); }
  function imageCard(t, idx, p, o = {}) {
    const m = o.meta || t.imgMeta[idx] || {};
    const src = o.src || partURL(p);
    const actSrc = o.actionSrc || src; // what download/viewer use
    const ext = o.ext || IMG.extFor(p.inlineData.mimeType);
    const name = imageName(t, idx, ext);
    const getData = o.getData || (() => partDataURL(p));
    const alpha = !!m.alpha;
    const viewerOpts = () => ({ src: actSrc, name, meta: metaLine(m, p), alpha, compareWith: o.compareWith, compareLabels: o.compareLabels,
      actions: [{ icon: 'download', label: 'Download', onClick: () => downloadImage(actSrc, name) }, { icon: 'ink_highlighter', label: 'Edit', onClick: () => openEditor(getData(), name) }, { icon: 'add_photo_alternate', label: 'Use as reference', onClick: () => useAsReference(getData(), name) }] });
    const card = h('div.gp-card' + (alpha ? '.checkerboard.alpha' : '') + (o.cls ? '.' + o.cls : ''), { style: m.w ? fitBox(m.w, m.h) : null });
    const im = h('img', { src, alt: 'Generated image', draggable: 'false', onclick: () => openViewer(viewerOpts()) });
    card.appendChild(im);
    if (!o.noActions) card.appendChild(h('div.card-actions', null,
      h('button.ov-btn.text', { title: 'Upscale', onclick: (e) => { e.stopPropagation(); upscaleMenu(e.currentTarget, getData(), name, m); } }, ic('high_res', 'sm'), h('span', null, 'Upscale'), ic('expand_more', 'xs')),
      ovBtn('ink_highlighter', 'Edit with markup', () => openEditor(getData(), name)),
      ovBtn('download', 'Download', (e) => (alpha ? downloadMenu(e.currentTarget, actSrc, name, m) : downloadImage(actSrc, name))),
      ovBtn('open_in_full', 'Open', () => openViewer(viewerOpts())),
      ovBtn('more_vert', 'More', (e) => moreMenu(e.currentTarget, getData, name, m, actSrc))));
    if (m.w && !o.noChip) card.appendChild(h('span.chip-overlay.meta-chip', null, alpha ? h('span.glyph-checker.sm') : null, alpha ? `PNG · Transparent · ${dims(m.w, m.h)}` : dims(m.w, m.h)));
    if (o.chip) card.appendChild(o.chip);
    return card;
  }
  function layersDesc() { return S.maskMode ? 'SVG layering is disabled in Strict Mask mode' : S.settings.layerFormat === 'svg' ? 'Layered SVG file with vector text · can take a few minutes' : 'Clean background plate + transparent objects · uses extra tokens'; }
  function layersMenuItem(getData, name) {
    const desc = h('div.desc', null, layersDesc());
    const svgOn = !S.maskMode && S.settings.layerFormat === 'svg';
    const sw = h('button.toggle' + (svgOn ? '.on' : ''), { role: 'switch', 'aria-checked': String(svgOn), 'aria-label': 'SVG layers', disabled: S.maskMode,
      onclick: (e) => {
        if (S.maskMode) return;
        e.stopPropagation(); setSetting('layerFormat', S.settings.layerFormat === 'svg' ? 'png' : 'svg');
        const on = S.settings.layerFormat === 'svg'; sw.classList.toggle('on', on); sw.setAttribute('aria-checked', String(on)); desc.textContent = layersDesc();
      } });
    return h('div.mi.layers-mi', { role: 'menuitem' }, ic('layers'), h('div.mi-txt', null, h('div', null, 'Split into layers'), desc),
      h('label.svg-switch' + (S.maskMode ? '.disabled' : ''), { title: S.maskMode ? 'Disabled in Strict Mask mode' : 'Return layers as an editable SVG' }, h('span', null, 'SVG'), sw),
      h('div.mini-seg', null, ['auto', 3, 4, 6].map(c => h('button', { onclick: () => { closeMenu(); splitLayers(getData(), name, c, S.maskMode ? 'png' : undefined); } }, c === 'auto' ? 'Auto' : String(c)))));
  }
  function moreMenu(anchor, getData, name, m, actSrc) {
    openMenu(anchor, () => h('div', null,
      mi({ icon: 'add_photo_alternate', label: 'Use as reference', desc: 'Attach to your next prompt', onClick: () => useAsReference(getData(), name) }),
      layersMenuItem(getData, name),
      mi({ icon: 'content_copy', label: 'Copy image', onClick: () => copyImage(actSrc) }),
      h('div.sep'),
      mi({ icon: 'download', label: 'Download as JPEG', desc: m && m.alpha ? 'Flattened onto white' : 'Smaller file', onClick: () => downloadImage(actSrc, name, { as: 'jpeg' }) })), { align: 'end', width: 300 });
  }

  // ---- Upscale result (before/after) ----
  function upscaleResult(t, idx, p) {
    const u = t.extra.upscale; const m = t.imgMeta[idx] || {}; const after = partURL(p); const name = imageName(t, idx, IMG.extFor(p.inlineData.mimeType));
    const labels = ['Original', `Upscaled · ${u.tier}`];
    const wrap = h('div.gp-card.compare-card', { style: fitBox(u.bw, u.bh, 640, 520) });
    let slider = null;
    if (GP3.viewer && GP3.viewer.compareSlider) {
      try { slider = GP3.viewer.compareSlider(wrap, u.before, after, { labels }); if (slider && slider instanceof Node && !wrap.contains(slider)) wrap.appendChild(slider); }
      catch (e) { console.warn('compareSlider failed', e); slider = null; }
    }
    if (!slider) wrap.appendChild(h('img', { src: after, alt: 'Upscaled image', onclick: () => openViewer({ src: after, name, meta: metaLine(m, p), compareWith: u.before, compareLabels: labels }) }));
    wrap.appendChild(h('div.card-actions', null,
      ovBtn('download', 'Download', () => downloadImage(after, name)),
      ovBtn('open_in_full', 'Open with compare', () => openViewer({ src: after, name, meta: metaLine(m, p), alpha: !!m.alpha, compareWith: u.before, compareLabels: ['Original', 'Upscaled'] })),
      ovBtn('more_vert', 'More', (e) => moreMenu(e.currentTarget, () => partDataURL(p), name, m, after))));
    const ratio = m.w ? (m.w / u.bw).toFixed(1) : null;
    return h('div.col.gap-8', null, wrap, h('div.res-line', null, ic('aspect_ratio', 'xs'), `${dims(u.bw, u.bh)} → ${m.w ? dims(m.w, m.h) : u.tier}${ratio ? ` (${ratio}×)` : ''}`, h('span.sep-dot'), ic('toll', 'xs'), 'Image tokens only'));
  }

  // ---- Strict-mask edit result ----
  function editResult(t, idx, p) {
    const e = t.extra.edit; const view = e.view || 'result';
    const result = partURL(p);
    if (view === 'changed' && !t._diff && !t._diffing) {
      t._diffing = true; IMG.diffMap(e.original, result).then(d => { t._diff = d; t._diffing = false; renderTurn(t); }).catch(() => { t._diffing = false; });
    }
    const shown = view === 'original' ? e.original : view === 'changed' ? (t._diff || result) : result;
    const card = imageCard(t, idx, p, { src: shown, actionSrc: result, getData: () => partDataURL(p), ext: IMG.extFor(p.inlineData.mimeType), cls: view === 'changed' && !t._diff ? 'dim' : '',
      compareWith: e.original, compareLabels: ['Original', 'Edited'],
      chip: view !== 'result' ? h('span.chip-overlay.view-chip', null, view === 'original' ? 'Original' : 'Changed pixels') : null });
    const seg = h('div.seg.edit-seg', { role: 'radiogroup' }, [['result', 'Result'], ['original', 'Original'], ['changed', 'Changed pixels']].map(([v, l]) =>
      h('button' + (v === view ? '.on' : ''), { onclick: () => { e.view = v; renderTurn(t); } }, l)));
    return h('div.col.gap-8', null, card, h('div.row.gap-12.edit-bar', null, seg,
      h('span.res-line', null, ic('verified', 'xs'), 'Native hard mask · pixels outside the mask are locked')));
  }

  // ---- Layers ----
  function layerNames(L) {
    const names = L.slice().reverse().map((l, i, arr) => (i === arr.length - 1 && /background/i.test(l.name) ? `${l.name} (clean plate)` : l.name));
    return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0] || '';
  }
  function currentSvgMarkup(t) {
    const raw = (t.extra && t.extra.editedSvg) || svgSource(t);
    if (!raw) return null;
    return GP3.layers && GP3.layers.sanitizeSvgMarkup ? GP3.layers.sanitizeSvgMarkup(raw) : raw;
  }
  function downloadSvg(t) {
    const markup = currentSvgMarkup(t); if (!markup) { toast('No SVG in this response'); return; }
    IMG.download(new Blob([markup], { type: 'image/svg+xml' }), `${slug(t.extra.name)}_layers.svg`);
  }
  function layersResult(t) {
    const L = t.extra.layers; const isSvg = t.extra.format === 'svg';
    let zipBusy = false;
    const card = h('div.gp-card.layers-card', { style: fitBox(t.extra.w, t.extra.h, 560, 460), onclick: () => openLayers(t), title: 'Open layer editor' },
      h('img', { src: t.extra.editedComposite || t.extra.composite, alt: 'Layered composite' }),
      h('span.chip-overlay.meta-chip', null, ic('layers', 'xs'), `${L.length} ${isSvg ? 'SVG ' : ''}layers`),
      h('div.card-actions', null,
        ovBtn('open_in_full', 'Open layer editor', () => openLayers(t)),
        isSvg ? ovBtn('data_object', 'Download SVG', () => downloadSvg(t)) : null,
        ovBtn('folder_zip', 'Download layers (.zip)', async () => {
          if (zipBusy) return;
          zipBusy = true;
          try {
            if (isSvg && t.extra.edited && GP3.layers && GP3.layers.zipEditedSvg) {
              const markup = currentSvgMarkup(t);
              if (markup) {
                const { blob } = await GP3.layers.zipEditedSvg(markup, {
                  name: t.extra.name,
                  width: t.extra.w,
                  height: t.extra.h,
                  svgState: t.extra.svgState,
                });
                IMG.download(blob, `${slug(t.extra.name)}_layers.zip`);
                return;
              }
            }
            const files = L.map((l, i) => ({ name: `${String(i + 1).padStart(2, '0')}_${slug(l.name)}.${l.mimeType === 'image/svg+xml' ? 'svg' : IMG.extFor(l.mimeType)}`, data: l.src }));
            const markup = isSvg ? currentSvgMarkup(t) : null; if (markup) files.unshift({ name: 'layers.svg', data: new Blob([markup], { type: 'image/svg+xml' }) });
            IMG.download(await IMG.makeZip(files), `${slug(t.extra.name)}_layers.zip`);
          } catch (e) {
            console.warn('[layers] card zip download failed', e);
            toast('Couldn’t build layers ZIP — try again');
          } finally {
            zipBusy = false;
          }
        })));
    return h('div.col.gap-10', null, h('div.layers-stack', null, card),
      h('div.layer-strip', null, h('div.ls-thumbs', null, L.map(l => h('div.ls-thumb.checkerboard', { title: l.name }, h('img', { src: l.src, alt: l.name })))),
        h('div.ls-names', null, layerNames(L)),
        isSvg ? h('button.btn.sm.outline', { onclick: () => downloadSvg(t) }, ic('data_object', 'xs'), 'Download SVG') : null,
        h('button.btn.sm.outline', { onclick: () => openLayers(t) }, ic('tune', 'xs'), 'Open layer editor')));
  }
  function liveLayerStrip(t) {
    const imgs = t.parts.filter(isImagePart); const names = []; let nm = null;
    t.parts.forEach(p => { if (typeof p.text === 'string') { const m = /Layer:\s*([^\n]+)/i.exec(p.text); if (m) nm = m[1].trim(); } else if (isImagePart(p)) { names.push(nm || `Layer ${names.length + 1}`); nm = null; } });
    return h('div.layer-strip.live', null, h('div.ls-thumbs', null, imgs.map((p, i) => h('div.ls-thumb.checkerboard', { title: names[i] }, h('img', { src: partURL(p), alt: names[i] })))),
      h('div.ls-names', null, `${imgs.length} layer${imgs.length > 1 ? 's' : ''} so far · ${names[names.length - 1] || ''}`));
  }

  function importCtas(t) {
    const p = t.parts[0]; const m = t.imgMeta[0] || {}; const name = t.extra.name || 'image.png'; const get = () => partDataURL(p);
    const row = h('div.cta-row');
    t.extra.ctas.forEach(c => {
      if (c === 'edit') row.appendChild(h('button.suggest-chip', { onclick: () => openEditor(get(), name) }, ic('ink_highlighter', 'xs'), 'Edit with markup'));
      if (c === 'upscale') ['2K', '4K', '8K'].forEach(tier => { const d = IMG.outputDims(m.w ? IMG.closestAspectRatio(m.w, m.h) : '1:1', tier); if (m.w && Math.max(d.w, d.h) <= Math.max(m.w, m.h)) return; row.appendChild(h('button.suggest-chip', { onclick: () => upscale(get(), name, tier) }, ic('high_res', 'xs'), `Upscale to ${tier}`, h('span.t-var', null, ' ' + dims(d.w, d.h)))); });
      if (c === 'layers') row.appendChild(h('button.suggest-chip', { onclick: () => splitLayers(get(), name, 'auto') }, ic('layers', 'xs'), S.settings.layerFormat === 'svg' ? 'Split into SVG layers' : 'Split into layers'));
      if (c === 'reference') row.appendChild(h('button.suggest-chip', { onclick: () => useAsReference(get(), name) }, ic('add_photo_alternate', 'xs'), 'Use as reference'));
    });
    return row;
  }

  // ---- Code execution step ----
  function codeStep(t, i, codePart, resPart, running) {
    t._open = t._open || {};
    const ok = resPart ? resPart.codeExecutionResult.outcome === 'OUTCOME_OK' : null;
    const lang = codePart ? String(codePart.executableCode.language || 'PYTHON').toLowerCase().replace(/^\w/, c => c.toUpperCase()) : '';
    const det = h('details.step-card'); if (t._open[i]) det.open = true;
    det.addEventListener('toggle', () => { t._open[i] = det.open; });
    const status = running ? h('span.spinner') : ok === true ? ic('check_circle', 'xs ok') : ok === false ? ic('error', 'xs bad') : null;
    det.appendChild(h('summary.step-sum', null, h('span.dot', null, ic('terminal', 'xs')), h('span', null, codePart ? (running ? `Running ${lang}…` : `Ran ${lang}`) : 'Code output'),
      h('span.t-code.t-var', null, 'code_execution'), h('span.grow'), status, ic('expand_more', 'xs chev')));
    const bodyEl = h('div.step-body');
    if (codePart) {
      const code = codePart.executableCode.code || '';
      bodyEl.appendChild(h('div.code-head', null, h('span', null, lang), h('button.btn-icon.sm', { title: 'Copy code', onclick: (e) => { e.preventDefault(); copyText(code); } }, ic('content_copy', 'xs'))));
      bodyEl.appendChild(h('pre.code-block.numbered', null, code.split('\n').map((ln, k) => h('div.ln', null, h('span.lnum', null, String(k + 1)), h('span', { html: GP3.code ? GP3.code.highlight(ln, 'code') : esc(ln) })))));
    }
    if (resPart) {
      const r = resPart.codeExecutionResult;
      bodyEl.appendChild(h('div.code-out', null, h('div.out-lbl', null, ic('output', 'xs'), 'Output'), r.output ? h('pre.code-block', null, r.output.replace(/\n$/, '')) : h('div.t-var.t-label', null, 'No output'),
        h('div.exit' + (ok ? '.ok' : '.bad'), null, ic(ok ? 'check_circle' : 'error', 'xs'), ok ? 'Exited with code 0' : (r.outcome || 'Failed').replace('OUTCOME_', '').toLowerCase().replace(/_/g, ' '))));
    }
    det.appendChild(bodyEl); return det;
  }

  function unknownPart(t, i, p) {
    const keys = Object.keys(p).filter(k => k !== 'thoughtSignature');
    const det = h('details.step-card.unknown');
    det.appendChild(h('summary.step-sum', null, h('span.dot', null, ic('data_object', 'xs')), h('span', null, 'Part: ' + (keys[0] || 'empty')), h('span.t-var.t-label', null, 'not rendered by this playground'), h('span.grow'), ic('expand_more', 'xs chev')));
    det.appendChild(h('div.step-body', null, h('pre.code-block', null, GP3.code ? GP3.code.inspectorJSON(p) : JSON.stringify(p, null, 2))));
    return det;
  }

  // ---- Grounding / URL context ----
  function host(u) { try { return new URL(u).host.replace(/^www\./, ''); } catch (e) { return u; } }
  function groundingBlock(g) {
    const box = h('div.ground');
    const qrow = (icon, label, qs, img) => h('div.g-row', null, h('span.g-lbl', null, ic(icon, 'xs'), label),
      h('div.g-chips', null, qs.map(q => h('a.g-q', { href: `https://www.google.com/search?${img ? 'tbm=isch&' : ''}q=${encodeURIComponent(q)}`, target: '_blank', rel: 'noopener noreferrer' }, q))));
    if ((g.webSearchQueries || []).length) box.appendChild(qrow('travel_explore', 'Google Search', g.webSearchQueries));
    if ((g.imageSearchQueries || []).length) box.appendChild(qrow('image_search', 'Image search', g.imageSearchQueries, true));
    const chunks = (g.groundingChunks || []).map(c => c.web || c.image || c.retrievedContext || c).filter(c => c && (c.uri || c.title));
    if (chunks.length) box.appendChild(h('div.g-row', null, h('span.g-lbl', null, ic('format_quote', 'xs'), 'Sources'),
      h('div.g-sources', null, chunks.map((c, i) => {
        const safeUri = safeHttpUrl(c.uri);
        const displayHost = safeUri ? host(safeUri) : '';
        const kids = [h('span.src-n', null, String(i + 1)), h('span.src-t', null, c.title || displayHost || 'Source'), displayHost && c.title !== displayHost ? h('span.src-h', null, displayHost) : null];
        return safeUri
          ? h('a.source', { href: safeUri, target: '_blank', rel: 'noopener noreferrer', title: safeUri }, kids)
          : h('span.source', null, kids);
      }))));
    if (g.searchEntryPoint && g.searchEntryPoint.renderedContent) {
      const f = h('iframe.g-entry', { sandbox: 'allow-popups', title: 'Google Search suggestions', loading: 'lazy' });
      const cleanEntry = sanitizeSearchEntryPoint(g.searchEntryPoint.renderedContent);
      f.srcdoc = `<!doctype html><html style="color-scheme:${esc(effectiveTheme())}"><head><base target="_blank"><style>body{margin:0;background:transparent}</style></head><body>${cleanEntry}</body></html>`;
      box.appendChild(h('div.g-row', null, h('span.g-lbl', null, ic('search', 'xs'), 'Suggestions'), f));
    }
    return box;
  }
  function urlBlock(u) {
    return h('div.ground', null, h('div.g-row', null, h('span.g-lbl', null, ic('link', 'xs'), 'URL context'),
      h('div.g-sources', null, u.urlMetadata.map(x => {
        const ok = /SUCCESS/.test(x.urlRetrievalStatus || '');
        const safeUri = safeHttpUrl(x.retrievedUrl);
        const statusText = ok ? null : h('span.src-h', null, (x.urlRetrievalStatus || '').replace('URL_RETRIEVAL_STATUS_', '').toLowerCase().replace(/_/g, ' '));
        const kids = [ic(ok ? 'check_circle' : 'error', 'xs'), h('span.src-t', null, safeUri ? host(safeUri) : String(x.retrievedUrl || 'Invalid URL')), statusText];
        return safeUri
          ? h('a.source' + (ok ? '' : '.bad'), { href: safeUri, target: '_blank', rel: 'noopener noreferrer', title: x.urlRetrievalStatus || '' }, kids)
          : h('span.source' + (ok ? '' : '.bad'), { title: x.urlRetrievalStatus || '' }, kids);
      }))));
  }

  // ---- Finish reasons / safety ----
  const FINISH = {
    SAFETY: ['Blocked by safety filters', 'The response was stopped for safety. Try rephrasing the request.'],
    IMAGE_SAFETY: ['Image blocked by safety filters', 'The generated image was filtered. Rephrase the prompt — avoid identifiable real people, explicit content or trademarked characters.'],
    PROHIBITED_CONTENT: ['Prohibited content', 'This request may violate the Generative AI Prohibited Use Policy.'],
    IMAGE_PROHIBITED_CONTENT: ['Prohibited content', 'The image may violate the Generative AI Prohibited Use Policy.'],
    BLOCKLIST: ['Blocked term', 'The request contains a term that is blocked.'],
    SPII: ['Sensitive personal information', 'The response was stopped because it may contain sensitive personal information.'],
    RECITATION: ['Too close to existing content', 'The output closely resembled existing material. Try a more original description.'],
    IMAGE_RECITATION: ['Too close to an existing image', 'The image closely resembled existing material. Try a more original description.'],
    MAX_TOKENS: ['Output hit the token limit', 'The response was cut off. Try asking for less text, or split the task.'],
    NO_IMAGE: ['No image returned', 'The model answered without an image. Ask explicitly, e.g. "Generate an image of …".'],
    IMAGE_OTHER: ['No image returned', 'Image generation stopped for an unspecified reason. Try again or rephrase.'],
    MALFORMED_FUNCTION_CALL: ['Tool call failed', 'The model produced an invalid tool call. Try again.'],
    OTHER: ['Stopped for an unspecified reason', 'Try again, or rephrase the request.'],
    LANGUAGE: ['Unsupported language', 'Try writing the prompt in a supported language.'],
  };
  function finishCallout(t, hasImage) {
    const pf = t.meta.promptFeedback; const fr = t.meta.finishReason;
    let title, msg;
    if (pf && pf.blockReason) { title = 'Your prompt was blocked'; msg = `Reason: ${pf.blockReason.toLowerCase().replace(/_/g, ' ')}. ${pf.blockReasonMessage || 'Rephrase and try again.'}`; }
    else if (fr && fr !== 'STOP' && fr !== 'FINISH_REASON_UNSPECIFIED') { [title, msg] = FINISH[fr] || ['Stopped: ' + fr.toLowerCase().replace(/_/g, ' '), 'Try again, or rephrase the request.']; if (t.meta.finishMessage) msg = t.meta.finishMessage + ' ' + (FINISH[fr] ? '' : msg); }
    else if (t.status === 'done' && t.expectImage && !hasImage && t.kind !== 'import') { title = 'No image in this response'; msg = t.kind === 'chat' ? 'The model replied with text only. Ask explicitly — e.g. "Generate an image of …" — or set Output to "Image only".' : 'The model didn\'t return an image. Try again.'; }
    if (!title) return null;
    return h('div.callout.warn', null, ic(fr && /SAFETY|PROHIBITED|BLOCK|SPII/.test(fr) || pf ? 'shield' : 'info', 'sm'),
      h('div.co-body', null, h('div.co-title', null, title), h('div.co-msg', null, msg), fr && fr !== 'STOP' ? h('div.co-code.t-code', null, 'finishReason: ' + fr) : null,
        h('div.co-actions', null, h('button.btn.sm.outline', { onclick: () => retryTurn(t) }, ic('refresh', 'xs'), 'Try again'))));
  }

  // ---- Errors ----
  function errorCopy(e, t) {
    const canSelect = canOpenSelectKey();
    const keyOrRetry = () => (canSelect
      ? { label: 'Select API key', icon: 'key', run: () => replaceKey() }
      : { label: 'Retry connection', icon: 'refresh', run: () => replaceKey() });
    if (t && t.kind === 'layers' && t.extra && t.extra.format === 'svg' &&
        (e.kind === 'no_access' || e.kind === 'not_found' || /SVG_LAYERING|svg/i.test(String(e.message || '')))) {
      return { title: "SVG layers aren't available right now", msg: `${e.message || ''} You can split the image into PNG layers instead.`.trim(),
        actions: [{ label: 'Retry with PNG layers', icon: 'layers', run: (tt) => { const i = S.session.turns.indexOf(tt); const u = S.session.turns[i - 1]; if (u && u.redo) u.redo.format = 'png'; retryTurn(tt); } },
          keyOrRetry()] };
    }
    switch (e.kind) {
      case 'no_access': return { title: `No access to Nano Banana 3`, msg: canSelect ? 'Select an API key from a paid Gemini API project that has access to Nano Banana 3 — your conversation stays.' : 'The server project could not access Nano Banana 3. Retry connection or try again.', actions: canSelect ? [keyOrRetry(), { label: 'Retry', icon: 'refresh', run: retryTurn }] : [{ label: 'Retry connection', icon: 'refresh', run: retryTurn }] };
      case 'not_found': return { title: `Nano Banana 3 (${e.model}) wasn't found`, msg: 'The model may not be enabled for this project yet.', actions: canSelect ? [keyOrRetry(), { label: 'Retry', icon: 'refresh', run: retryTurn }] : [{ label: 'Retry connection', icon: 'refresh', run: retryTurn }] };
      case 'invalid_key': return { title: canSelect ? 'The API key was rejected' : 'Authentication failed', msg: canSelect ? 'It may have been deleted, restricted, or not selected.' : 'The server proxy could not authenticate this request. Retry connection to reconnect.', actions: [keyOrRetry()] };
      case 'service_disabled': return { title: "The Gemini API isn't enabled for this project", msg: e.message, actions: [keyOrRetry()] };
      case 'quota': return { title: 'Rate limit or quota reached', msg: 'Wait a few seconds and retry. For higher limits, check your project\'s quota and billing in AI Studio.', actions: [{ label: 'Retry', icon: 'refresh', run: retryTurn }, { label: 'Rate limits', icon: 'open_in_new', run: () => window.open('https://ai.google.dev/gemini-api/docs/rate-limits', '_blank', 'noopener,noreferrer') }] };
      case 'network': return { title: "Couldn't reach the API", msg: 'Check your connection or VPN.', actions: canSelect ? [{ label: 'Retry', icon: 'refresh', run: retryTurn }, keyOrRetry()] : [{ label: 'Retry connection', icon: 'refresh', run: retryTurn }] };
      case 'server': case 'unavailable': return { title: e.kind === 'unavailable' ? 'The model is overloaded right now' : 'The API had an internal error', msg: 'This is usually temporary. Retry in a moment.', actions: [{ label: 'Retry', icon: 'refresh', run: retryTurn }] };
      case 'bad_request': case 'unknown_field': {
        const f = (e.field || '') + ' ' + e.message;
        if (/image_size|imageSize/i.test(f) && e.size === '8K') return { title: "8K output isn't available for this model yet", msg: '8K is experimental. 4K is the largest size that is generally supported.', actions: [{ label: 'Use 4K and retry', icon: 'high_res', run: (t) => { if (t.kind === 'upscale') { const u = S.session.turns[S.session.turns.indexOf(t) - 1]; if (u && u.redo) u.redo.tier = '4K'; } else setSetting('imageSize', '4K'); retryTurn(t); } }] };
        if (/image_size|imageSize/i.test(f)) return { title: 'Output size not accepted', msg: e.message, actions: [{ label: 'Use 2K and retry', icon: 'photo_size_select_large', run: (t) => { setSetting('imageSize', '2K'); retryTurn(t); } }] };
        if (/thinking/i.test(f)) return { title: 'Thinking setting not accepted', msg: e.message, actions: [{ label: 'Use Medium and retry', icon: 'psychology', run: (t) => { setSetting('thinkingLevel', 'MEDIUM'); retryTurn(t); } }] };
        if (/aspect/i.test(f)) return { title: 'Aspect ratio not accepted', msg: e.message, actions: [{ label: 'Use Auto and retry', icon: 'aspect_ratio', run: (t) => { setSetting('aspectRatio', 'auto'); retryTurn(t); } }] };
        if (/tool|search|url_context|code_execution/i.test(f)) return { title: 'A tool setting was rejected', msg: e.message, actions: [{ label: 'Turn tools off and retry', icon: 'build', run: (t) => { Object.keys(S.settings.tools).forEach(k => { S.settings.tools[k] = false; }); saveSettings(); renderRS(); renderPromptBar(); retryTurn(t); } }] };
        return { title: 'The API rejected the request', msg: e.message, actions: [{ label: 'Retry', icon: 'refresh', run: retryTurn }] };
      }
      default: return { title: 'Something went wrong', msg: e.message, actions: [{ label: 'Retry', icon: 'refresh', run: retryTurn }] };
    }
  }
  function errorCallout(t) {
    const e = t.error; const c = errorCopy(e, t);
    return h('div.callout.error', null, ic('error', 'sm'), h('div.co-body', null,
      h('div.co-title', null, c.title), c.msg && c.msg !== c.title ? h('div.co-msg', null, c.msg) : null,
      (e.fieldViolations || []).length ? h('ul.co-list', null, e.fieldViolations.map(v => h('li', null, h('span.t-code', null, v.field || ''), ' ', v.description || ''))) : null,
      h('div.co-code.t-code', null, [e.status ? String(e.status) : '', e.code, e.reason].filter(Boolean).join(' · ')),
      h('div.co-actions', null, c.actions.map((a, k) => h('button.btn.sm' + (k === 0 ? '.accent' : '.outline'), { onclick: () => a.run(t) }, ic(a.icon, 'xs'), a.label)),
        h('button.btn.sm.borderless', { onclick: () => openCode({ tab: 'json' }) }, ic('data_object', 'xs'), 'Inspect request'))));
  }

  // ---- Footer: usage + actions ----
  function footer(t, hasImage) {
    const u = t.meta.usage || {}; const bits = [];
    if (t.meta.latencyMs) bits.push(h('span', { title: t.meta.ttfbMs ? `First byte after ${fmtMs(t.meta.ttfbMs)}` : '' }, ic('schedule', 'xs'), fmtMs(t.meta.latencyMs)));
    if (u.promptTokenCount != null) bits.push(h('span', { title: 'Input tokens' }, ic('input', 'xs'), fmtN(u.promptTokenCount) + ' in'));
    if (u.candidatesTokenCount != null) {
      const imgTok = (u.candidatesTokensDetails || []).find(d => d.modality === 'IMAGE');
      bits.push(h('span', { title: 'Output tokens' + (imgTok ? ` (${fmtN(imgTok.tokenCount)} image)` : '') }, ic('output', 'xs'), fmtN(u.candidatesTokenCount) + ' out'));
    }
    if (u.thoughtsTokenCount) bits.push(h('span', { title: 'Thinking tokens' }, ic('psychology', 'xs'), fmtN(u.thoughtsTokenCount) + ' thinking'));
    if (t.meta.modelVersion) bits.push(h('span.t-code', { title: 'modelVersion' }, t.meta.modelVersion));
    const text = t.parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('').trim();
    return h('div.mt-foot', null,
      h('div.mt-actions', null,
        h('button.btn-icon.sm', { title: 'Run again', onclick: () => retryTurn(t) }, ic('refresh', 'xs')),
        text ? h('button.btn-icon.sm', { title: 'Copy text', onclick: () => copyText(text) }, ic('content_copy', 'xs')) : null,
        t.status === 'done' ? h('button.btn-icon.sm', { title: 'View raw response', onclick: () => rawDialog(t) }, ic('data_object', 'xs')) : null,
        h('button.btn-icon.sm', { title: 'Delete turn', onclick: () => deleteTurn(t) }, ic('delete', 'xs'))),
      bits.length ? h('div.usage', null, bits) : null);
    void hasImage;
  }
  function rawDialog(t) {
    const raw = t.meta && t.meta.interaction
      ? t.meta.interaction
      : { candidates: [{ content: { role: 'model', parts: t.parts }, finishReason: t.meta.finishReason, groundingMetadata: t.meta.grounding, urlContextMetadata: t.meta.url }], usageMetadata: t.meta.usage, modelVersion: t.meta.modelVersion, responseId: t.meta.responseId };
    const pre = h('pre.code-pre.raw-pre', { html: GP3.code ? GP3.code.highlight(GP3.code.inspectorJSON(raw), 'json') : esc(JSON.stringify(raw, null, 2)) });
    openDialog({ title: 'Raw response', body: h('div.col.gap-8', null, h('div.t-label.t-var', null, (t.meta && t.meta.interaction ? 'Interactions API response' : 'Aggregated response') + ' · base64 and signatures elided'), pre), width: 760 });
  }

  // =====================================================================================
  // 10. Explore, History, Settings, sessions
  // =====================================================================================
  const RECIPES = [
    { id: 't2i', title: 'Text to image', short: 'Photoreal product shot', desc: 'A photoreal product hero from one prompt — composition, light and material in a single pass.', art: 'hero_product.jpg', tags: ['16:9', '2K'],
      settings: { aspectRatio: '16:9', imageSize: '2K' },
      prompt: 'Product hero shot of an amber glass perfume bottle labeled "TERRA" on a travertine plinth. Late-afternoon palm shadows on a warm plaster wall, 85mm lens, soft natural light, true-to-life color.' },
    { id: 'transparent', title: 'Transparent assets', short: 'Stickers, logos, cutouts', desc: 'Cutouts, stickers and logos returned as PNG with a real alpha channel — ready for any page color.', art: 'mug_cutout.png', checker: true, tags: ['Transparent', '1:1'],
      settings: { aspectRatio: '1:1', background: 'TRANSPARENT' },
      prompt: 'Speckled terracotta ceramic mug, product cutout for an online store. Soft studio light, crisp anti-aliased edges.' },
    { id: 'multiref', title: 'Multi-reference composition', short: 'Combine up to 14 images', desc: 'Combine up to 14 reference images into one coherent scene with matched light and perspective.', art: 'layers_composite.jpg', refs: ['poster_subject_cutout.png', 'poster_background.jpg'], tags: ['2 refs', '3:4'],
      settings: { aspectRatio: '3:4' }, attach: ['poster_subject_cutout.png', 'poster_background.jpg'],
      prompt: 'Place the woman from poster_subject_cutout.png walking across the dunes in poster_background.jpg. Match the warm low sun and haze, add a soft contact shadow, and set "SOLSTICE" as a large serif headline across the top.' },
    { id: 'mask', title: 'Precise mask edit', short: 'Change only what you paint', desc: 'Paint a region or drop numbered marks. Strict mode guarantees every pixel outside the mask is untouched.', art: 'maskv1_result.png', tags: ['Markup', 'Strict mask'], action: 'edit', asset: 'living_room.jpg' },
    { id: 'upscale', title: 'Upscale to 4K', short: 'Faithful, with compare', desc: 'Faithful upscales to 2K, 4K or experimental 8K with a before/after slider. No edits to faces, text or layout.', art: 'hero_product.jpg', zoom: true, tags: ['2K · 4K · 8K'], action: 'upscale', asset: 'hero_product.jpg' },
    { id: 'layers', title: 'Layer decomposition', short: 'Editable transparent layers', desc: 'Split a finished design into a clean background plate plus transparent layers you can move, hide and reorder.', art: 'slow_composite.jpg', layered: true, tags: ['3–6 layers'], action: 'layers', asset: 'slow_composite.jpg' },
    { id: 'search', title: 'Search-grounded infographic', short: 'Live facts, exact numbers', desc: 'Pull current facts with Google Search and render them as a clean editorial infographic.', art: 'codeexec_final.png', tags: ['Search', '16:9'],
      settings: { aspectRatio: '16:9', tools: { googleSearch: true } },
      prompt: "Infographic of today's weather in Tokyo: hourly temperature as a clean line chart, chance of rain, sunrise and sunset times. Editorial style, exact values, cite sources." },
    { id: 'type', title: 'Exact typography & hex colors', short: 'Copy and brand colors, exact', desc: 'Set copy letter-for-letter and match brand colors by hex value.', art: 'poster_background.jpg', overlay: 'layers_headline.png', tags: ['Text', 'Hex', '3:4'],
      settings: { aspectRatio: '3:4' },
      prompt: 'Minimal poster: the word "SOLSTICE" in a high-contrast serif, color #7A2E1F, across the top of a pale dune landscape. Subtitle "The linen edit · Summer 2027" in #3B3B3B small caps near the bottom right. Sky gradient from #F6D9C4 to #E8B9A4.' },
    { id: 'character', title: 'Character consistency', short: 'Same person, many scenes', desc: 'Keep the same person across a multi-turn story — face, hair and wardrobe stay consistent.', art: 'portrait_editorial.jpg', tags: ['Multi-turn', '4:5'],
      settings: { aspectRatio: '4:5' }, attach: ['portrait_editorial.jpg'],
      prompt: 'Keep this exact person — same face, curly hair and denim jacket. Show her at a café counter ordering coffee, warm morning light. I\'ll ask for more scenes next.' },
  ];

  function recipeArt(r) {
    const art = h('div.rc-art' + (r.checker ? '.checkerboard' : '') + (r.zoom ? '.zoom' : '') + (r.layered ? '.layered' : ''));
    art.appendChild(h('img.rc-main', { src: 'assets/' + r.art, alt: '', loading: 'lazy' }));
    if (r.overlay) art.appendChild(h('img.rc-overlay', { src: 'assets/' + r.overlay, alt: '' }));
    if (r.refs) art.appendChild(h('div.rc-refs', null, r.refs.map(n => h('span.rc-ref' + (/png$/.test(n) ? '.checkerboard' : ''), null, h('img', { src: 'assets/' + n, alt: '' })))));
    if (r.zoom) art.appendChild(h('div.rc-zoomline'));
    if (r.urlChip) art.appendChild(h('span.chip-overlay.rc-chip', null, ic('link', 'xs'), r.urlChip));
    if (r.id === 'mask') art.appendChild(h('span.chip-overlay.rc-chip', null, ic('ink_highlighter', 'xs'), 'Strict mask'));
    if (r.layered) art.appendChild(h('span.chip-overlay.rc-chip', null, ic('layers', 'xs'), '5 layers'));
    if (r.zoom) art.appendChild(h('span.chip-overlay.rc-chip', null, ic('high_res', 'xs'), '4K'));
    if (r.checker) art.appendChild(h('span.chip-overlay.rc-chip', null, h('span.glyph-checker.sm'), 'PNG · Transparent'));
    return art;
  }
  function renderExplore() {
    const v = $('viewExplore'); v.innerHTML = '';
    v.appendChild(h('div.page.wide', null,
      h('div.page-head', null, h('h1.page-title', null, 'Explore Nano Banana 3'), h('p.page-sub', null, 'Starter examples for every capability. Each one sets up the run settings, prompt and sample images — review, then press Run.')),
      h('div.recipe-grid', null, RECIPES.map(r => h('button.recipe', { onclick: () => applyRecipe(r), 'data-recipe': r.id },
        recipeArt(r),
        h('div.rc-body', null, h('div.rc-title', null, r.title), h('div.rc-desc', null, r.desc),
          h('div.rc-foot', null, h('div.rc-tags', null, r.tags.map(t => h('span.rc-tag', null, t))), h('span.rc-go', null, r.action ? 'Open' : 'Try it', ic('arrow_forward', 'xs')))))))));
  }
  async function applyRecipe(r) {
    if (!r) return;
    if (S.running) stopRun();
    if (S.session.turns.length) newSession_();
    const s = S.settings;
    s.aspectRatio = 'auto'; s.background = 'AUTO'; s.tools = { googleSearch: false, imageSearch: false };
    if (r.action !== 'layers') s.layerFormat = 'png';
    const rs = r.settings || {}; Object.keys(rs).forEach(k => { if (k === 'tools') Object.assign(s.tools, rs.tools); else s[k] = rs[k]; });
    saveSettings(); renderRS(); S.recipeSettings = recipeKeys(s);
    S.attachments = []; setTitle(r.title); setView('studio');
    $('promptInput').value = r.prompt || ''; autosize();
    for (const n of r.attach || []) await addAttachment(await assetDataURL(n), n, { silent: true });
    renderPromptBar();
    if (r.action) {
      const src = await assetDataURL(r.asset);
      await importImage(src, r.asset, { ctas: r.action === 'edit' ? ['edit', 'reference'] : [r.action] });
      if (r.action === 'edit' && GP3.editor && GP3.editor.open) openEditor(src, r.asset);
    } else { $('promptInput').focus(); }
  }

  // ---- Sessions ----
  function titleFrom(s) { const one = String(s).split('\n')[0].trim(); if (one.length <= 52) return one; const cut = one.slice(0, 52); return cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 52) + '…'; }
  function setTitle(t) { S.session.title = t || 'Untitled session'; $('sessionTitle').value = S.session.title; autosave(); }
  function serialize(s) { return JSON.parse(JSON.stringify(s, (k, v) => (k.startsWith('_') ? undefined : v))); }
  async function makeThumb(s) {
    for (let i = s.turns.length - 1; i >= 0; i--) {
      const t = s.turns[i]; if (t.role !== 'model') continue;
      const ip = t.parts.find(isImagePart);
      const src = t.extra && t.extra.layers && t.extra.composite || (ip ? partURL(ip) : null);
      if (!src) continue;
      if (s._thumbSrc === src && s.thumb) return s.thumb;
      try { const d = await IMG.size(src); const k = 360 / Math.max(d.w, d.h); s.thumb = await IMG.resizeTo(src, Math.round(d.w * k), Math.round(d.h * k), 'image/webp', 0.82); s._thumbSrc = src; return s.thumb; } catch (e) { return ''; }
    }
    return '';
  }
  // Autosave: queue the session object itself so switching sessions never drops pending changes.
  const pendingSaves = new Map();
  async function flushSaves() {
    const list = [...pendingSaves.values()]; pendingSaves.clear();
    for (const s of list) {
      if (!s.turns.length) continue;
      s.updatedAt = Date.now(); s.model = s.model || S.settings.model;
      try { await makeThumb(s); await ST.saveSession(serialize(s)); } catch (e) { console.warn('autosave failed', e); }
    }
  }
  const flushSoon = debounce(flushSaves, 500);
  function autosave(sess = S.session) { if (S.autotestActive || !sess) return; sess.demo = sess.demo || S.demo; pendingSaves.set(sess.id, sess); flushSoon(); }
  const recipeKeys = (s) => JSON.stringify({ a: s.aspectRatio, b: s.background, t: s.tools });
  function newSession_({ resetRecipe } = {}) {
    if (S.running) stopRun();
    if (resetRecipe && S.recipeSettings && S.recipeSettings === recipeKeys(S.settings)) {
      Object.assign(S.settings, { aspectRatio: 'auto', background: 'AUTO', tools: { googleSearch: false, imageSearch: false } });
      saveSettings(); renderRS(); toast('Run settings from the example were reset');
    }
    S.recipeSettings = null;
    if (S.session.turns.length) { pendingSaves.set(S.session.id, S.session); flushSaves(); }
    S.session = newSession(); S.attachments = []; $('sessionTitle').value = S.session.title;
    $('promptInput').value = ''; autosize(); renderPromptBar(); renderChat();
  }
  async function openSession(id) {
    const s = await ST.getSession(id); if (!s) { toast('That session is no longer available', { kind: 'error' }); return; }
    if (S.running) stopRun();
    if (S.session.turns.length && S.session.id !== id) { pendingSaves.set(S.session.id, S.session); await flushSaves(); }
    s.turns.forEach(t => { if (t.status === 'pending' || t.status === 'streaming') t.status = 'stopped'; t.imgMeta = t.imgMeta || {}; t.badges = t.badges || []; t.meta = t.meta || {}; t.extra = t.extra || {}; Object.keys(t.imgMeta).forEach(k => { if (t.imgMeta[k] && t.imgMeta[k].pending) delete t.imgMeta[k]; }); });
    s.unsupported = s.unsupported || {};
    S.session = s; S.attachments = []; $('sessionTitle').value = s.title; renderPromptBar();
    s.turns.forEach(t => { if (t.role === 'model') scanImages(t); });
    setView('studio'); renderChat(); scrollBottom(true);
  }

  // ---- API key selection / reconnection ----
  async function replaceKey() {
    if (canOpenSelectKey()) {
      await window.aistudio.openSelectKey();
      const selected = await waitForKeySelection(60000);
      if (selected) {
        S.transportBase = DIRECT_BASE;
        API.configure({ baseUrl: S.transportBase, demo: false });
        S.demo = false;
        await checkModel();
        if (S.status === 'ok') toast('API key updated', { kind: 'ok' });
      }
      return;
    }
    showConnect();
    await doConnect();
  }

  // ---- Get code ----
  async function openCode({ tab } = {}) {
    if (!GP3.code) return;
    if (tab) localStorage.setItem('gp3.codeTab', tab);
    const text = $('promptInput').value.trim();
    let req, label;
    if (text || S.attachments.length) {
      const s = ST.clone(S.settings); const parts = await partsForAttachments(S.attachments);
      let t = text; const preview = s.background !== 'AUTO' && !S.session.unsupported.background;
      if (!preview && s.background !== 'AUTO') t = (t ? t + '\n\n' : '') + BG_FALLBACK[s.background];
      if (t) parts.push({ text: t });
      req = { body: API.buildBody({ contents: [...historyContents(S.session.turns), { role: 'user', parts }], settings: s, background: preview }), model: s.model, baseUrl: API.cfg.baseUrl, stream: s.stream };
      label = 'Current prompt (not sent yet)';
    } else if (S.lastReq) { req = S.lastReq; label = `Last request · ${new Date(S.lastReq.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`; }
    else {
      const s = S.settings;
      req = { body: API.buildBody({ contents: [{ role: 'user', parts: [{ text: 'A photoreal product shot of a speckled ceramic mug on travertine, soft window light' }] }], settings: s, background: s.background !== 'AUTO' }), model: s.model, baseUrl: API.cfg.baseUrl, stream: s.stream };
      label = 'Example request with your run settings';
    }
    GP3.code.open(req, { label });
  }

  // =====================================================================================
  // 11. Shell wiring, keyboard, boot, autotest
  // =====================================================================================
  const narrowMQ = window.matchMedia ? matchMedia('(max-width: 1240px)') : { matches: false };
  S.rsOpen = S.settings.runSettingsOpen && !narrowMQ.matches;
  function applyRS() {
    $('app').classList.toggle('rs-hidden', !S.rsOpen || S.view !== 'studio');
    $('app').classList.toggle('rs-drawer', !!narrowMQ.matches);
    $('rsToggle').classList.toggle('active', !!S.rsOpen);
  }
  if (narrowMQ.addEventListener) narrowMQ.addEventListener('change', (e) => { S.rsOpen = !e.matches && S.settings.runSettingsOpen; applyRS(); });

  function wireShell() {
    document.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', () => setView(b.dataset.nav)));
    $('themeBtn').addEventListener('click', () => { S.settings.theme = effectiveTheme() === 'dark' ? 'light' : 'dark'; saveSettings(); applyTheme(); });
    const ti = $('sessionTitle');
    ti.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { if (e.key === 'Escape') ti.value = S.session.title; ti.blur(); } });
    ti.addEventListener('change', () => setTitle(ti.value.trim() || 'Untitled session'));
    $('newSessionBtn').addEventListener('click', () => { newSession_({ resetRecipe: true }); setView('studio'); });
    $('getCodeBtn').addEventListener('click', () => openCode());
    $('rsToggle').addEventListener('click', () => toggleRS());
    $('rsScrim').addEventListener('click', () => toggleRS(false));
    $('demoPill').addEventListener('click', () => { showConnect(); if (canOpenSelectKey() || S.serverKeyReady) doConnect(); });
    $('chat').addEventListener('scroll', () => { const c = $('chat'); stick = c.scrollHeight - c.scrollTop - c.clientHeight < 140; }, { passive: true });
    // Images decode after a turn renders, growing the chat without a scroll event: keep following the newest turn.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (stick) { const c = $('chat'); c.scrollTop = c.scrollHeight; } }).observe($('chatInner'));
  }
  function isTyping(el) { return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable); }
  function foreignModalOpen() {
    return [...document.querySelectorAll('[aria-modal="true"]')].some(el => !el.closest('.gp-scrim, .code-scrim') && el.offsetParent !== null);
  }
  function wireKeys() {
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (foreignModalOpen() || $('app').classList.contains('hidden')) return;
        e.preventDefault(); if (S.view !== 'studio') setView('studio'); onRun(); return;
      }
      if (e.key === 'Escape') {
        if (overlays.length) { e.preventDefault(); overlays[overlays.length - 1].close(); return; }
        if (GP3.code && GP3.code.isOpen()) { GP3.code.close(); return; }
        if (foreignModalOpen()) return;
        if (narrowMQ.matches && S.rsOpen) { toggleRS(false); return; }
        if (S.running && document.activeElement === $('promptInput')) stopRun();
        return;
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target) && !foreignModalOpen() && !$('app').classList.contains('hidden')) {
        e.preventDefault(); if (S.view !== 'studio') setView('studio'); $('promptInput').focus();
      }
    });
  }

  // ---- Request validation (dev): checks bodies against CONTRACT §1 ----
  const requestLog = [];
  const FORBIDDEN = ['seed', 'temperature', 'topP', 'topK', 'candidateCount', 'top_p', 'top_k', 'candidate_count'];
  function validateBody(body, info) {
    const issues = [];
    if (info && info.api === 'interactions') {
      JSON.stringify(body, (k, v) => { if (FORBIDDEN.includes(k)) issues.push('forbidden field: ' + k); return v; });
      const items = Array.isArray(body && body.input) ? body.input : [];
      const hasMeta = (ref) => items.some(it => it && it.type === 'image' && Array.isArray(it.annotations) && it.annotations.some(a => a && a.type === 'image_metadata' && a.reference_type === ref));
      if (!hasMeta('base_image')) issues.push('missing base_image annotation');
      const maskItem = items.find(it => it && it.type === 'image' && Array.isArray(it.annotations) && it.annotations.some(a => a && a.type === 'image_metadata' && a.reference_type === 'mask'));
      if (!maskItem) issues.push('missing mask annotation');
      else if (maskItem.mime_type !== 'image/png') issues.push('mask must be image/png');
      const mods = body.response_modalities;
      if (mods && (!Array.isArray(mods) || !mods.every(m => m === 'text' || m === 'image'))) issues.push('bad response_modalities');
      const ic2 = (body.generation_config && body.generation_config.image_config) || {};
      if (ic2.image_size && !['512', '1K', '2K'].includes(ic2.image_size)) issues.push('unsupported mask image_size ' + ic2.image_size);
      if (ic2.task === 'SVG_LAYERING') issues.push('SVG_LAYERING not allowed in mask mode');
      return issues;
    }
    JSON.stringify(body, (k, v) => { if (k && k.includes('_')) issues.push('snake_case key: ' + k); if (FORBIDDEN.includes(k)) issues.push('forbidden field: ' + k); return v; });
    const gc = body.generationConfig || {};
    if (!Array.isArray(gc.responseModalities) || !gc.responseModalities.every(m => m === 'TEXT' || m === 'IMAGE')) issues.push('bad responseModalities');
    const ic2 = gc.imageConfig || {};
    if (ic2.aspectRatio && !IMG.ASPECTS.includes(ic2.aspectRatio)) issues.push('bad aspectRatio ' + ic2.aspectRatio);
    if (ic2.imageSize && !['512', '1K', '2K', '4K', '8K'].includes(ic2.imageSize)) issues.push('bad imageSize ' + ic2.imageSize);
    if (ic2.background && !['AUTO', 'TRANSPARENT'].includes(ic2.background)) issues.push('bad background');
    if (gc.thinkingConfig && gc.thinkingConfig.thinkingLevel && !['MINIMAL', 'MEDIUM', 'HIGH'].includes(gc.thinkingConfig.thinkingLevel)) issues.push('bad thinkingLevel');
    if (body.tools && !(body.toolConfig && body.toolConfig.includeServerSideToolInvocations === true)) issues.push('tools without toolConfig.includeServerSideToolInvocations');
    const last = body.contents[body.contents.length - 1];
    if (!last || last.role !== 'user') issues.push('last content is not user');
    const imgs = (last.parts || []).filter(p => p.inlineData).length; if (imgs > 14) issues.push('more than 14 images');
    body.contents.forEach(c => (c.parts || []).forEach(p => { if (p.inlineData && p.inlineData.data && p.inlineData.data.length * 0.75 > 20e6) issues.push('image > 20MB'); }));
    return issues;
  }
  API.onRequest = (body, info) => {
    const issues = validateBody(body, info);
    requestLog.push({ at: Date.now(), api: (info && info.api) || 'generateContent', model: info.model, stream: info.stream, issues, summary: summarize(body, info) });
    if (issues.length) console.warn('Request issues', issues);
    if (S.demo || params.has('debug')) console.debug('[GP3 request]', GP3.code ? GP3.code.inspectorJSON(body) : body);
  };
  function summarize(b, info) {
    if (info && info.api === 'interactions') {
      const items = Array.isArray(b && b.input) ? b.input : [];
      return { api: 'interactions', input: items.map(it => it.type === 'image' ? 'img:' + it.mime_type + ':' + ((it.annotations && it.annotations[0] && it.annotations[0].reference_type) || '') : it.type === 'text' ? 'text:' + String(it.text || '').slice(0, 60) : it.type),
        generation_config: b.generation_config, response_modalities: b.response_modalities, system_instruction: !!b.system_instruction };
    }
    return { turns: b.contents.length, lastParts: (b.contents[b.contents.length - 1].parts || []).map(p => p.inlineData ? 'img:' + p.inlineData.mimeType : p.text != null ? 'text:' + p.text.slice(0, 60) : Object.keys(p)[0]),
      sigs: b.contents.reduce((n, c) => n + (c.parts || []).filter(p => p.thoughtSignature).length, 0), generationConfig: b.generationConfig, tools: b.tools, toolConfig: b.toolConfig, systemInstruction: !!b.systemInstruction };
  }
  GP3.app = { S, requestLog, validateBody, openSession, applyRecipe, upscale, splitLayers, editWithPayload, importImage, addAttachment, sendChat, setView, openCode, RECIPES };

  // ---- Autotest: self-driving scenarios in demo mode for headless screenshots ----
  async function waitIdle(timeout = 15000) { const t0 = Date.now(); await sleep(30); while (S.running && Date.now() - t0 < timeout) await sleep(40); await sleep(80); }
  async function waitFor(fn, timeout = 6000) { const t0 = Date.now(); while (!fn() && Date.now() - t0 < timeout) await sleep(40); return fn(); }
  function lastModel() { return [...S.session.turns].reverse().find(t => t.role === 'model'); }
  async function prompt(text, atts = []) { $('promptInput').value = text; autosize(); for (const a of atts) await addAttachment(await assetDataURL(a), a, { silent: true }); }
  async function run(text, atts) { await prompt(text, atts); onRun(); await waitIdle(); }
  async function syntheticEditPayload(src) {
    const baked = await IMG.bakeExifOrientation(src);
    const W = baked.w, H = baked.h;
    const mc = IMG.canvasOf(W, H); const mx = mc.getContext('2d'); mx.fillStyle = '#000000'; mx.fillRect(0, 0, W, H); mx.fillStyle = '#ffffff';
    const box = { x: Math.round(W * 0.58), y: Math.round(H * 0.08), w: Math.round(W * 0.2), h: Math.round(H * 0.5) };
    mx.fillRect(box.x, box.y, box.w, box.h);
    return {
      prompt: 'Replace the window with a tall arched window with thin black steel frames',
      strict: true,
      hasMask: true,
      baseDataURL: baked.dataURL,
      maskDataURL: mc.toDataURL('image/png'),
      annotatedDataURL: null,
      marks: [Object.assign({ n: 1, type: 'box', label: 'window' }, box)],
      instruction: '',
    };
  }
  async function runAutotest(name) {
    const doc = document.documentElement; doc.dataset.autotest = 'running';
    const set = (o) => { Object.assign(S.settings, o); saveSettings(); renderRS(); renderPromptBar(); };
    const tools = (o) => { S.settings.tools = Object.assign({ googleSearch: false, imageSearch: false, urlContext: false, codeExecution: false }, o); saveSettings(); renderRS(); renderPromptBar(); };
    const firstCardBtn = (sel) => document.querySelector(`.turn-model:last-of-type ${sel}`) || [...document.querySelectorAll(sel)].pop();
    try {
      if (params.has('hold')) GP3.mock.hold = true;
      if (params.has('w')) { /* layout-only hint for narrow screenshots */ }
      const T2I = 'Product hero shot of an amber perfume bottle on travertine, late-afternoon palm shadows';
      switch (name) {
        case 'empty': break;
        case 't2i': set({ aspectRatio: '16:9', imageSize: '2K' }); await run(T2I); break;
        case 'streaming': set({ aspectRatio: '16:9' }); GP3.mock.hold = true; await prompt(T2I); onRun(); await sleep(2600); break;
        case 'pending': set({ aspectRatio: '3:4', includeThoughts: false }); GP3.mock.hold = true; await prompt('Editorial portrait'); onRun(); await sleep(600); break;
        case 'transparent': set({ background: 'TRANSPARENT', aspectRatio: '1:1' }); await run('Speckled terracotta mug product cutout for our Shopify store'); break;
        case 'transparent2': set({ background: 'TRANSPARENT', aspectRatio: '1:1' }); await run('Speckled terracotta mug product cutout'); await run('Same mug in sage green'); break;
        case 'download-menu': set({ background: 'TRANSPARENT', aspectRatio: '1:1' }); await run('Speckled terracotta mug product cutout'); await sleep(200); firstCardBtn('.card-actions [title="Download"]').click(); break;
        case 'upscale-menu': set({ aspectRatio: '16:9', imageSize: '1K' }); await run(T2I); await sleep(200); firstCardBtn('.card-actions .ov-btn.text').click(); break;
        case 'more-menu': set({ aspectRatio: '16:9', imageSize: '1K' }); await run(T2I); await sleep(200); firstCardBtn('.card-actions [title="More"]').click(); break;
        case 'upscale': {
          set({ aspectRatio: '16:9', imageSize: '1K' }); await run(T2I); await sleep(150);
          const t = lastModel(); await upscale(partDataURL(t.parts.find(isImagePart)), 'hero.png', '4K'); await waitIdle(); break;
        }
        case 'import-upscale': await applyRecipe(RECIPES.find(r => r.id === 'upscale')); break;
        case 'code': tools({ codeExecution: true, googleSearch: true }); set({ aspectRatio: '16:9' }); await run('Infographic: Q3 revenue by region as a bar chart with exact values — NA $4.2M, EMEA $3.1M, APAC $2.6M, LATAM $0.9M'); lastModel()._open = { 1: true }; lastModel()._thoughtsOpen = true; renderTurn(lastModel()); break;
        case 'search': tools({ googleSearch: true, imageSearch: true }); set({ aspectRatio: '16:9' }); await run("Infographic of today's weather in Tokyo with hourly temperatures"); break;
        case 'url': tools({ urlContext: true }); set({ aspectRatio: '21:9' }); await run('Make a launch banner for https://blog.google/technology/ai/ using its headline and colors'); break;
        case 'multi': set({ aspectRatio: '3:4' }); await run('Place the woman from poster_subject_cutout.png walking across the dunes in poster_background.jpg', ['poster_subject_cutout.png', 'poster_background.jpg']); break;
        case 'refs': await prompt('Combine living_room.jpg with the mug and the portrait', ['living_room.jpg', 'mug_cutout.png', 'portrait_editorial.jpg', 'hero_product.jpg']); break;
        case 'multiturn': set({ aspectRatio: '4:5' }); await run('Editorial portrait of a woman with curly hair in a denim jacket'); await run('Now show her at a café counter ordering coffee'); break;
        case 'layers': { await applyRecipe(RECIPES.find(r => r.id === 'layers')); const t = lastModel(); if (!t || !t.parts[0]) break; await splitLayers(partDataURL(t.parts[0]), 'slow_composite.jpg', 'auto'); await waitIdle(); break; }
        case 'layers-open': { await applyRecipe(RECIPES.find(r => r.id === 'layers')); const t = lastModel(); if (!t || !t.parts[0]) break; await splitLayers(partDataURL(t.parts[0]), 'slow_composite.jpg', 'auto'); await waitIdle(); openLayers(lastModel()); break; }
        case 'svg-layers': case 'svg-layers-open': {
          set({ layerFormat: 'svg' }); await applyRecipe(RECIPES.find(r => r.id === 'layers')); const t = lastModel(); if (!t || !t.parts[0]) break;
          await splitLayers(partDataURL(t.parts[0]), 'slow_composite.jpg', 'auto'); await waitIdle(30000); await waitFor(() => lastModel().extra.layers || lastModel().postError);
          if (name === 'svg-layers-open') openLayers(lastModel()); break;
        }
        case 'svg-error': { GP3.mock.svgError = true; set({ layerFormat: 'svg' }); await applyRecipe(RECIPES.find(r => r.id === 'layers')); const t = lastModel(); if (!t || !t.parts[0]) break; await splitLayers(partDataURL(t.parts[0]), 'slow_composite.jpg', 'auto'); await waitIdle(); break; }
        case 'viewer': set({ aspectRatio: '16:9', imageSize: '1K' }); await run(T2I); await sleep(200); firstCardBtn('.card-actions [title="Open"]').click(); await sleep(500); break;
        case 'viewer-compare': { set({ aspectRatio: '16:9', imageSize: '1K' }); await run(T2I); await sleep(150); const t = lastModel(); await upscale(partDataURL(t.parts.find(isImagePart)), 'hero.png', '4K'); await waitIdle(); firstCardBtn('.card-actions [title="Open with compare"]').click(); await sleep(500); break; }
        case 'dblclick-run': { await prompt(T2I); $('runBtn').click(); await sleep(60); $('runBtn').click(); await waitIdle(); document.documentElement.dataset.check = lastModel().status; break; }
        case 'recipe-reset': { await applyRecipe(RECIPES.find(r => r.id === 'transparent')); const before = S.settings.background + '/' + S.settings.aspectRatio; $('newSessionBtn').click(); await sleep(100); document.documentElement.dataset.check = before + ' -> ' + S.settings.background + '/' + S.settings.aspectRatio; break; }
        case 'svg-menu': set({ layerFormat: 'svg' }); await run(T2I); await sleep(200); firstCardBtn('.card-actions [title="More"]').click(); await sleep(500); break;
        case 'edit': case 'edit-original': case 'edit-changed': {
          const src = await assetDataURL('living_room.jpg'); await importImage(src, 'living_room.jpg', { ctas: ['edit', 'reference'] });
          await editWithPayload(src, 'living_room.jpg', await syntheticEditPayload(src)); await waitIdle();
          if (name !== 'edit') { lastModel().extra.edit.view = name === 'edit-original' ? 'original' : 'changed'; renderTurn(lastModel()); await waitFor(() => name !== 'edit-changed' || lastModel()._diff); await sleep(100); }
          break;
        }
        case 'editor': await applyRecipe(RECIPES.find(r => r.id === 'mask')); break;
        case 'editor-touch': { // finger stroke across the image (touch pointer events) must paint a mask
          await applyRecipe(RECIPES.find(r => r.id === 'mask')); await waitFor(() => GP3.editor._last && GP3.editor._last._test.S.ready);
          const T = GP3.editor._last._test; const W = T.S.W, H = T.S.H; const pt = (fx, fy) => T.toScr(W * fx, H * fy);
          const fire = (type, [x, y]) => T.stage.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true }));
          fire('pointerdown', pt(0.3, 0.5)); for (let i = 1; i <= 12; i++) { fire('pointermove', pt(0.3 + i * 0.03, 0.5)); await sleep(16); } fire('pointerup', pt(0.66, 0.5)); await sleep(300);
          document.documentElement.dataset.maskpct = String(T.S.maskPct); document.documentElement.dataset.hasbrush = String(T.S.hasBrush); break;
        }
        case 'error403': await run('Poster of a lighthouse demo:403'); break;
        case 'error429': await run('Poster of a lighthouse demo:429'); break;
        case 'error400': await run('Poster of a lighthouse demo:400'); break;
        case 'error500': await run('Poster of a lighthouse demo:500'); break;
        case 'network': await run('Poster of a lighthouse demo:network'); break;
        case 'safety': await run('Poster of a lighthouse demo:safety'); break;
        case 'unknown': await run('Poster of a lighthouse demo:unknown'); break;
        case '8k': set({ imageSize: '8K', aspectRatio: '16:9' }); await run(T2I); break;
        case 'getcode': set({ aspectRatio: '16:9', imageSize: '2K' }); tools({ googleSearch: true }); await run(T2I, ['hero_product.jpg']); await openCode(); break;
        case 'inspector': set({ aspectRatio: '16:9', imageSize: '2K', background: 'TRANSPARENT' }); await run('Mug cutout', ['mug_cutout.png']); await openCode({ tab: 'json' }); break;
        case 'getcode-curl': set({ aspectRatio: '16:9' }); await run(T2I, ['hero_product.jpg']); await openCode({ tab: 'curl' }); break;
        case 'getcode-js': set({ aspectRatio: '16:9' }); await run(T2I); await run('Make it night'); await openCode({ tab: 'js' }); break;
        case 'explore': setView('explore'); break;
        case 'history': await run(T2I); newSession_(); set({ background: 'TRANSPARENT' }); await run('Speckled mug cutout'); await sleep(700); newSession_(); await run('Portrait of a woman, editorial'); await sleep(800); setView('history'); await sleep(300); break;
        case 'settings': break;
        case 'aspect-menu': $('runSettings').querySelector('.select').click(); break;
        case 'size-menu': $('runSettings').querySelectorAll('.select')[1].click(); break;
        case 'tools-menu': tools({ codeExecution: true, googleSearch: true }); $('toolsPill').click(); break;
        case 'add-menu': $('addBtn').click(); break;
        case 'model-menu': if ($('runSettings').querySelector('.model-card')) $('runSettings').querySelector('.model-card').click(); break;
        case 'sysinst': $('runSettings').querySelector('.sys-card').click(); break;
        case 'drawer': toggleRS(true); break;
        case 'light': S.settings.theme = 'light'; applyTheme(); set({ aspectRatio: '16:9' }); await run(T2I); break;
        case 'light-explore': S.settings.theme = 'light'; applyTheme(); setView('explore'); break;
        case 'connect': break;
        case 'connect-error': if ($('cxKey')) $('cxKey').value = 'demo-example-key-1234567890abcd'; showCxError({ kind: 'no_access', status: 403, code: 'PERMISSION_DENIED', message: '' }, { model: ST.DEFAULT_SETTINGS.model }); break;
        case 'connect-adv': break; // Advanced section was removed from the connect screen
        case 'recipe': await applyRecipe(RECIPES.find(r => r.id === (params.get('id') || 'multiref'))); break;
        default: console.warn('Unknown autotest scenario', name);
      }
    } catch (e) { recordError('autotest: ' + (e.stack || e.message)); }
    const log = h('pre#autotestLog', { style: { display: 'none' } }, JSON.stringify({ scenario: name, errors, requests: requestLog, turns: S.session.turns.map(t => ({ role: t.role, kind: t.kind, status: t.status, badges: t.badges, error: t.error && t.error.kind, parts: (t.parts || []).map(p => Object.keys(p).join('+')) })) }, null, 1));
    if (S.view === 'studio' && !/menu|getcode|inspector/.test(name)) scrollBottom(true);
    document.body.appendChild(log); doc.dataset.autotest = 'done';
    if (params.has('debug')) renderDebug();
  }

  async function boot() {
    wireConnect(); wireShell(); wirePrompt(); wireKeys(); applyTheme();
    const at = isAutotestHost() ? params.get('autotest') : null;
    S.autotestActive = !!at;
    if (params.has('theme')) {
      const pt = params.get('theme');
      if (VALID_THEMES.includes(pt)) { S.settings.theme = pt; applyTheme(); }
    }
    ST.forgetKey();
    if (params.has('demo') || (at && !/^connect/.test(at))) {
      enterDemo();
    } else if (at && /^connect/.test(at)) {
      showConnect();
    } else {
      const probe = await syncEnvKey();
      if (probe.ok) {
        enterApp();
      } else {
        const err = probe.error;
        const isAuthFailure = !!(err && (err.status === 401 || err.kind === 'no_access' || err.kind === 'invalid_key'));
        if (isAuthFailure) {
          const hasSelected = await hasNativeKeySelected();
          if (hasSelected) {
            S.transportBase = DIRECT_BASE;
            const directProbe = await syncEnvKey();
            if (directProbe.ok) {
              enterApp();
            } else {
              showConnect({ error: directProbe.error });
            }
          } else {
            showConnect({ error: canOpenSelectKey() ? undefined : err });
          }
        } else {
          showConnect({ error: err });
        }
      }
    }
    applyRS();
    if (params.get('view')) setView(params.get('view'));
    if (params.has('debug')) renderDebug();
    if (at) runAutotest(at);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
