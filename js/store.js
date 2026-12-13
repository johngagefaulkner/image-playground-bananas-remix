/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — persistence (owned by core).
 * Classic script. Exposes window.GP3.store.
 *  - settings: localStorage 'gp3.settings'
 *  - API key: localStorage (remember) or sessionStorage (this tab only)
 *  - sessions: IndexedDB 'gp3' (stores: 'meta' for the list, 'sessions' for full bodies incl. images)
 *    Falls back to an in-memory map if IndexedDB is unavailable.
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});

  const DEFAULT_BASE = '/api/gemini/v1beta';
  const VALID_THEMES = ['dark', 'light', 'system'];
  const MODEL_PRESETS = [
    { id: 'gemini-nano-banana-3', name: 'Nano Banana 3', note: 'Gemini image generation and editing' },
  ];

  const DEFAULT_SETTINGS = {
    baseUrl: DEFAULT_BASE,
    model: 'gemini-nano-banana-3',
    systemInstruction: '',
    aspectRatio: 'auto',
    imageSize: '2K',
    background: 'AUTO',
    thinkingLevel: 'MEDIUM',
    includeThoughts: true,
    modalities: 'TEXT_IMAGE',
    tools: { googleSearch: false, imageSearch: false },
    stream: true,
    layerFormat: 'png',   // 'png' = prompt-based layer decomposition · 'svg' = imageConfig.task SVG_LAYERING
    theme: 'dark',
    runSettingsOpen: true,
  };

  const LS = (() => { try { const k = '__gp3t'; localStorage.setItem(k, '1'); localStorage.removeItem(k); return localStorage; } catch (e) { return null; } })();
  const SS = (() => { try { return sessionStorage; } catch (e) { return null; } })();

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // ---------------- settings ----------------
  function loadSettings() {
    let s = {};
    try { s = JSON.parse((LS && LS.getItem('gp3.settings')) || '{}') || {}; } catch (e) { s = {}; }
    const out = Object.assign(clone(DEFAULT_SETTINGS), s);
    out.baseUrl = DEFAULT_BASE;                                                                                  // always route through same-origin proxy
    out.tools = { googleSearch: !!(s.tools && s.tools.googleSearch), imageSearch: !!(s.tools && s.tools.imageSearch) }; // drop retired tools
    if (!['AUTO', 'TRANSPARENT'].includes(out.background)) out.background = 'AUTO';                             // Opaque was retired
    if (!['MINIMAL', 'MEDIUM', 'HIGH'].includes(out.thinkingLevel)) out.thinkingLevel = 'MEDIUM';
    if (!VALID_THEMES.includes(out.theme)) out.theme = DEFAULT_SETTINGS.theme;
    return out;
  }
  function saveSettings(s) {
    try {
      if (!LS) return;
      const toSave = Object.assign({}, s, { baseUrl: DEFAULT_BASE, theme: VALID_THEMES.includes(s && s.theme) ? s.theme : DEFAULT_SETTINGS.theme });
      LS.setItem('gp3.settings', JSON.stringify(toSave));
    } catch (e) { /* quota */ }
  }

  // ---------------- API key ----------------
  function getKey() { return (SS && SS.getItem('gp3.key')) || (LS && LS.getItem('gp3.key')) || ''; }
  function isKeyRemembered() { return !!(LS && LS.getItem('gp3.key')); }
  function setKey(key, remember) {
    forgetKey();
    if (!key) return;
    if (remember && LS) LS.setItem('gp3.key', key); else if (SS) SS.setItem('gp3.key', key);
  }
  function forgetKey() { try { LS && LS.removeItem('gp3.key'); SS && SS.removeItem('gp3.key'); } catch (e) { /* ignore */ } }
  function maskKey(k) { if (!k) return ''; if (k === 'server') return 'Server-managed'; if (k.length <= 10) return '••••••'; return k.slice(0, 4) + '••••••••' + k.slice(-4); }

  // ---------------- IndexedDB sessions ----------------
  let dbp = null; const mem = { meta: new Map(), sessions: new Map() };
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      let req;
      try { req = indexedDB.open('gp3', 1); } catch (e) { return resolve(null); }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return dbp;
  }
  function tx(d, stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = d.transaction(stores, mode); let out;
      t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
      out = fn(t);
    });
  }

  function metaOf(s) {
    return { id: s.id, title: s.title || 'Untitled session', createdAt: s.createdAt, updatedAt: s.updatedAt, thumb: s.thumb || '', count: (s.turns || []).filter(t => t.role === 'user').length, demo: !!s.demo, model: s.model || '' };
  }

  async function listSessions() {
    const d = await db();
    let list;
    if (!d) list = [...mem.meta.values()];
    else list = await new Promise((res) => { const t = d.transaction(['meta'], 'readonly'); const r = t.objectStore('meta').getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => res([]); });
    return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  async function getSession(id) {
    const d = await db();
    if (!d) return mem.sessions.get(id) ? clone(mem.sessions.get(id)) : null;
    return new Promise((res) => { const t = d.transaction(['sessions'], 'readonly'); const r = t.objectStore('sessions').get(id); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); });
  }
  async function saveSession(s) {
    const d = await db(); const m = metaOf(s);
    if (!d) { mem.sessions.set(s.id, clone(s)); mem.meta.set(s.id, m); return; }
    await tx(d, ['meta', 'sessions'], 'readwrite', t => { t.objectStore('sessions').put(s); t.objectStore('meta').put(m); });
  }
  async function renameSession(id, title) {
    const s = await getSession(id); if (!s) return; s.title = title; s.updatedAt = s.updatedAt || Date.now(); await saveSession(s);
  }
  async function deleteSession(id) {
    const d = await db();
    if (!d) { mem.sessions.delete(id); mem.meta.delete(id); return; }
    await tx(d, ['meta', 'sessions'], 'readwrite', t => { t.objectStore('sessions').delete(id); t.objectStore('meta').delete(id); });
  }
  async function clearSessions() {
    const d = await db();
    if (!d) { mem.sessions.clear(); mem.meta.clear(); return; }
    await tx(d, ['meta', 'sessions'], 'readwrite', t => { t.objectStore('sessions').clear(); t.objectStore('meta').clear(); });
  }
  async function estimate() {
    try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); return e.usage || 0; } } catch (e) { /* ignore */ }
    return 0;
  }

  function uid(p = 's') { return p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  GP3.store = {
    DEFAULT_BASE, MODEL_PRESETS, DEFAULT_SETTINGS,
    loadSettings, saveSettings,
    getKey, setKey, forgetKey, isKeyRemembered, maskKey,
    listSessions, getSession, saveSession, renameSession, deleteSession, clearSessions, estimate,
    uid, clone,
  };
})();
