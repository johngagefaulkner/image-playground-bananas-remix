/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — storage guard (loads first).
 * Some embedded hosts serve pages with a CSP `sandbox` that lacks `allow-same-origin`, which gives the
 * document an opaque origin: touching localStorage / sessionStorage / indexedDB throws SecurityError.
 * When that happens, install in-memory Storage shims so the app keeps working for the life of the page,
 * and flag GP3.storageMode = 'memory' so the UI can explain that nothing is persisted.
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});
  function probe(name) {
    try { const s = window[name]; const k = '__gp3probe'; s.setItem(k, '1'); s.removeItem(k); return true; } catch (e) { return false; }
  }
  function memoryStorage() {
    const m = new Map();
    return {
      get length() { return m.size; },
      key(i) { return [...m.keys()][i] ?? null; },
      getItem(k) { k = String(k); return m.has(k) ? m.get(k) : null; },
      setItem(k, v) { m.set(String(k), String(v)); },
      removeItem(k) { m.delete(String(k)); },
      clear() { m.clear(); },
    };
  }
  let memory = false;
  ['localStorage', 'sessionStorage'].forEach((name) => {
    if (probe(name)) return;
    memory = true;
    try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true, writable: true }); } catch (e) { /* ignore */ }
  });
  let idb = true;
  try { if (!window.indexedDB) idb = false; } catch (e) { idb = false; }
  if (memory || !idb) {
    try { Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true, writable: true }); } catch (e) { /* ignore */ }
  }
  GP3.storageMode = memory ? 'memory' : 'persistent';
  GP3.historyMode = memory || !idb ? 'memory' : 'persistent';

  // Guard AI Studio's iframe fetch proxy against duplicate 'response' / post-close stream messages
  // on MessageChannel ports, which otherwise throw:
  // "TypeError: Failed to construct 'Response': Response body object should not be disturbed or locked".
  if (window.self !== window.top && typeof window.MessageChannel === 'function' && typeof window.MessagePort !== 'undefined') {
    try {
      const OrigMC = window.MessageChannel;
      const desc = Object.getOwnPropertyDescriptor(window.MessagePort.prototype, 'onmessage');
      if (desc && typeof desc.set === 'function') {
        const GuardedMessageChannel = function MessageChannel() {
          if (!new.target) return OrigMC();
          const ch = new OrigMC();
          const port = ch.port1;
          let rawHandler = null;
          Object.defineProperty(port, 'onmessage', {
            configurable: true,
            enumerable: true,
            get() { return rawHandler; },
            set(fn) {
              rawHandler = fn;
              if (typeof fn !== 'function') {
                desc.set.call(this, fn);
                return;
              }
              let src = '';
              try { src = Function.prototype.toString.call(fn); } catch (e) { /* ignore */ }
              if (!(src.includes('body_done') && /new\s+Response\s*\(/.test(src))) {
                desc.set.call(this, fn);
                return;
              }
              let responded = false;
              let bodyClosed = false;
              desc.set.call(this, function (message) {
                const d = message && message.data;
                if (d && typeof d === 'object') {
                  if (d.type === 'response') {
                    if (responded) return;
                    responded = true;
                  } else if (d.type === 'body') {
                    if (bodyClosed) return;
                  } else if (d.type === 'body_done') {
                    if (bodyClosed) return;
                    bodyClosed = true;
                  }
                }
                try {
                  return fn.call(this, message);
                } catch (err) {
                  if (err instanceof TypeError && /disturbed or locked|ReadableStream|closed|enqueue|controller/i.test(err.message)) {
                    if (d && (d.type === 'body' || d.type === 'body_done')) bodyClosed = true;
                    return;
                  }
                  throw err;
                }
              });
            },
          });
          return ch;
        };
        GuardedMessageChannel.prototype = OrigMC.prototype;
        window.MessageChannel = GuardedMessageChannel;
      }
    } catch (e) { /* ignore */ }
  }
})();

